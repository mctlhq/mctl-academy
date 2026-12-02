import { Hono } from "hono";
import { requireSameOrigin } from "../middleware/csrf.mjs";
import { rateLimit } from "../middleware/rate-limit.mjs";
import { emitLog } from "../academy/runtime-report.mjs";

const CLIENT_ID_RE = /^[A-Za-z0-9._~-]{1,255}$/;
const RETRYABLE = new Set(["40P01", "40001"]);

// One row per client: the union of the scopes of the learner's consents for it
// and the earliest consent time. oauthConsent has no unique (user, client)
// index, so duplicates must not under-report access.
const LIST_SQL = `
  SELECT p."clientId", c.name AS "clientName", p.scopes, p."consentedAt" FROM (
    SELECT k."clientId",
           coalesce(jsonb_agg(DISTINCT s.scope) FILTER (WHERE s.scope IS NOT NULL), '[]'::jsonb) AS scopes,
           min(k."createdAt") AS "consentedAt"
      FROM "oauthConsent" k
      LEFT JOIN LATERAL jsonb_array_elements_text(k.scopes) AS s(scope) ON true
     WHERE k."userId" = $1
     GROUP BY k."clientId") p
    JOIN "oauthClient" c ON c."clientId" = p."clientId"
   ORDER BY p."consentedAt" DESC, p."clientId"`;

function toItem(row) {
  const scopes = Array.isArray(row.scopes) ? row.scopes.filter((s) => typeof s === "string") : [];
  const at = row.consentedAt instanceof Date ? row.consentedAt : new Date(row.consentedAt);
  return {
    clientId: String(row.clientId),
    clientName: typeof row.clientName === "string" ? row.clientName : null,
    scopes,
    consentedAt: at.toISOString(),
  };
}

async function revokeOnce(pool, userId, clientId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // Holds off a first-time consent insert of this pair until the commit.
    await client.query("SELECT academy_oauth_lock_pair($1, $2)", [userId, clientId]);
    // The consent trigger deletes the pair's grants, codes and tokens.
    await client.query('DELETE FROM "oauthConsent" WHERE "userId" = $1 AND "clientId" = $2', [
      userId,
      clientId,
    ]);
    // Sweeps orphaned tokens of a pair that has no consent row.
    await client.query("SELECT academy_oauth_revoke_pair($1, $2)", [userId, clientId]);
    // Also fences requests in flight when there was no consent row to delete.
    await client.query("SELECT academy_oauth_fence_bump($1, $2)", [userId, clientId]);
    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // The connection is broken; releasing with the error destroys it.
    }
    client.release(err);
    throw err;
  }
  client.release();
}

/**
 * Connected apps: the MCP apps a learner connected to Academy, and revocation.
 * Mounted only while ACADEMY_MCP_AUTH=on (server/app.mjs).
 *
 * GET /          -> 200 { connections: [{ clientId, clientName, scopes, consentedAt }] }
 *                   with Cache-Control: no-store. Exactly these four fields, never a
 *                   token, hash, code, secret, redirect URI, session or user id.
 * DELETE /:clientId -> 204. Idempotent: the answer is identical whether or not a
 *                   consent existed (first, repeat, unknown client, another learner's
 *                   client, lost race). In one transaction it takes the pair lock,
 *                   deletes the caller's consent for the client, sweeps the pair's
 *                   tokens and records the change, so requests already in flight are
 *                   refused (migration 1755400000000_oauth-request-fence). Database
 *                   triggers (migration 1755300000000_oauth-revocation) delete the
 *                   pair's grants, codes, refresh and access tokens. Retries once on
 *                   40P01/40001 and answers 500 if the retry fails too. Two known
 *                   deadlocks can reach that: a PostgreSQL row-lock race against an
 *                   account or client deletion, and a sign-out on a database whose
 *                   foreign-key triggers fire in an unfavourable order. See
 *                   docs/mcp-oauth-request-fence.md.
 *
 * No input names a user: the user is always the session's.
 *
 * @param {{ pool: any, getSession: (headers: Headers) => Promise<any>, revokeRetries?: number }} deps
 */
export function createConnectionsRouter({ pool, getSession, revokeRetries = 1 }) {
  const router = new Hono();
  router.get("/", requireSameOrigin, async (c) => {
    const session = await getSession(c.req.raw.headers);
    if (!session?.user?.id) return c.json({ error: "Authentication required" }, 401);
    c.header("Cache-Control", "no-store");
    try {
      const { rows } = await pool.query(LIST_SQL, [session.user.id]);
      return c.json({ connections: rows.map(toItem) });
    } catch (err) {
      console.error("[connections] list failed:", err?.code || err?.message);
      return c.json({ error: "connections_unavailable" }, 500);
    }
  });

  router.delete(
    "/:clientId",
    requireSameOrigin,
    rateLimit({ windowMs: 10 * 60 * 1000, max: 30, store: new Map() }),
    async (c) => {
      const session = await getSession(c.req.raw.headers);
      if (!session?.user?.id) return c.json({ error: "Authentication required" }, 401);
      const clientId = c.req.param("clientId");
      if (!CLIENT_ID_RE.test(clientId)) return c.json({ error: "invalid_client_id" }, 400);
      for (let attempt = 0; ; attempt++) {
        try {
          await revokeOnce(pool, session.user.id, clientId);
          return c.body(null, 204);
        } catch (err) {
          const retryable = RETRYABLE.has(err?.code);
          if (retryable && attempt < revokeRetries) {
            emitLog({
              level: "warn",
              msg: "oauth_db_conflict",
              op: "revoke",
              code: err.code,
              outcome: "retried",
            });
            continue;
          }
          if (retryable) {
            emitLog({
              level: "warn",
              msg: "oauth_db_conflict",
              op: "revoke",
              code: err.code,
              outcome: "failed",
            });
          }
          console.error("[connections] revocation failed:", err?.code || err?.message);
          return c.json({ error: "revocation_failed" }, 500);
        }
      }
    },
  );

  return router;
}
