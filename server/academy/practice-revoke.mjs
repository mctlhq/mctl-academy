/**
 * The operator step that must come before any rollback below the release that accepts the practice scopes
 * (issue #746, the "scope floor"; tasks.md PR2, design.md rollback step 6): remove both practice scopes from every
 * consent row that holds one.
 *
 * Only the practice scopes go. The baseline scopes (academy:progress.read, offline_access, ...) stay, so the learner
 * keeps reading progress without reconnecting. The tokens of each narrowed pair are revoked by the existing narrowing
 * trigger (academy_oauth_consent_narrowed, migrations/1755300000000_oauth-revocation.mjs): a consent whose new scopes
 * no longer contain the old ones revokes that pair's grants and tokens in the same transaction. The pair is never
 * revoked as a whole here. Sessions and answers stay (A4 D10).
 *
 * Each row is narrowed in its own transaction that takes the pair lock the learner's own disconnect takes
 * (server/academy/oauth-revoke.mjs) before the consent row, so a concurrent consent write of that pair serialises
 * with it. The UPDATE re-checks the match under the lock, so a row narrowed meanwhile is not counted twice.
 *
 * The result is counts only, plus the distinct SQLSTATE codes of any failed row: no learner id, client id or scope list
 * leaves this module.
 */
import { MCP_AUTH_INVARIANTS } from "./mcp-auth.mjs";
import { dbErrorSummary } from "./oauth-client-policy.mjs";
import { withPoolClient } from "./pool-client.mjs";

const RETRYABLE = new Set(["40P01", "40001"]);

/** @param {{ query: (text: string, values: unknown[]) => Promise<{ rows: any[] }> }} pool */
async function practiceConsents(pool) {
  const { rows } = await pool.query(
    `SELECT id, "userId", "clientId" FROM "oauthConsent"
      WHERE "userId" IS NOT NULL AND jsonb_typeof(scopes) = 'array' AND scopes ?| $1::text[]
      ORDER BY "userId", "clientId", id`,
    [MCP_AUTH_INVARIANTS.practiceScopes],
  );
  return rows.map((r) => ({ id: String(r.id), userId: String(r.userId), clientId: String(r.clientId) }));
}

/**
 * Every consent row that still holds a practice scope in any form, with no userId or shape filter. The matcher above
 * narrows only well-formed rows; a row it cannot handle (no user, scopes not an array) still counts here, so it keeps
 * the run incomplete instead of being reported as clean.
 */
async function remainingCount(pool) {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM "oauthConsent" WHERE scopes ?| $1::text[]`,
    [MCP_AUTH_INVARIANTS.practiceScopes],
  );
  return Number(rows[0].n);
}

/**
 * One UPDATE for one consent row, in one transaction.
 * @returns {Promise<boolean>} whether the row was narrowed
 */
async function narrowOne(pool, { id, userId, clientId }) {
  return withPoolClient(pool, async (client) => {
    try {
      await client.query("BEGIN");
      // The exclusive pair lock first, then the consent row: the lock order of a revocation.
      await client.query("SELECT academy_oauth_lock_pair($1, $2)", [userId, clientId]);
      const res = await client.query(
        `UPDATE "oauthConsent" SET scopes = scopes - $4::text[], "updatedAt" = now()
          WHERE id = $1 AND "userId" = $2 AND "clientId" = $3
            AND jsonb_typeof(scopes) = 'array' AND scopes ?| $4::text[]`,
        [id, userId, clientId, MCP_AUTH_INVARIANTS.practiceScopes],
      );
      await client.query("COMMIT");
      return res.rowCount === 1;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The connection is broken; releasing with the error destroys it.
      }
      throw err;
    }
  });
}

async function narrowWithRetry(pool, row, retries = 2) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await narrowOne(pool, row);
    } catch (err) {
      if (RETRYABLE.has(err?.code) && attempt < retries) continue;
      throw err;
    }
  }
}

/**
 * Dry run unless `apply` is true.
 * @param {any} pool
 * @param {{ apply?: boolean }} [options]
 * @returns {Promise<{ matched: number, narrowed: number, failed: number, failedCodes: string[], remaining: number }>}
 */
export async function revokePracticeScopes(pool, { apply = false } = {}) {
  const rows = await practiceConsents(pool);
  if (!apply) {
    return {
      matched: rows.length,
      narrowed: 0,
      failed: 0,
      failedCodes: [],
      remaining: await remainingCount(pool),
    };
  }
  let narrowed = 0;
  let failed = 0;
  const failedCodes = new Set();
  for (const row of rows) {
    try {
      if (await narrowWithRetry(pool, row)) narrowed += 1;
    } catch (err) {
      failed += 1;
      // The SQLSTATE only, as the other commands report a database error: no id, no message text.
      failedCodes.add(String(dbErrorSummary(err).code));
    }
  }
  // A consent granted while this ran is found by the second read; the operator reruns until it says zero.
  return {
    matched: rows.length,
    narrowed,
    failed,
    failedCodes: [...failedCodes].sort(),
    remaining: await remainingCount(pool),
  };
}
