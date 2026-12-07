/**
 * Database side of scripts/oauth-client.mjs. Imported only by that script and the
 * tests: no file under server/ may import it (tests/oauth-client-script.test.mjs).
 * The pool is injected. Nothing here prints; callers decide what is safe to show.
 */
import { randomUUID } from "node:crypto";
import { MCP_ME_PATH } from "./mcp-auth.mjs";
import { withPoolClient } from "./pool-client.mjs";
import { revokePairWithRetry } from "./oauth-revoke.mjs";

const TABLES = [
  "oauthClient",
  "oauthResource",
  "oauthClientResource",
  "oauthRefreshToken",
  "oauthAccessToken",
  "oauthConsent",
  "verification",
  "academy_oauth_grant",
  "academy_oauth_pair_fence",
];
const PROCEDURES = [
  "academy_oauth_lock_pair(text,text,boolean)",
  "academy_oauth_revoke_pair(text,text)",
  "academy_oauth_fence_bump(text,text,text)",
];
export const MAX_SWEEP_PASSES = 3;
/** Seconds a consent query signed before a disable stays valid (D1). */
export const SIGNED_QUERY_WINDOW_SECONDS = 600;

/**
 * A Job pod can be refused for a few seconds after it starts, before the network
 * policy admits its address. Only that refusal is retried, and only here, before
 * the first statement of a command: nothing that writes is ever repeated.
 * @param {any} pool
 * @param {{ attempts?: number, delayMs?: number }} [opts]
 */
export async function waitForConnection(pool, { attempts = 11, delayMs = 2000 } = {}) {
  for (let i = 1; ; i += 1) {
    try {
      await pool.query("SELECT 1");
      return;
    } catch (err) {
      if (err?.code !== "ECONNREFUSED" || i >= attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

/** @returns {Promise<{ ok: boolean, missing: string[] }>} */
export async function preflight(pool) {
  const missing = [];
  for (const t of TABLES) {
    const { rows } = await pool.query("SELECT to_regclass($1) IS NOT NULL AS ok", [`public."${t}"`]);
    if (!rows[0].ok) missing.push(t);
  }
  for (const p of PROCEDURES) {
    const { rows } = await pool.query("SELECT to_regprocedure($1) IS NOT NULL AS ok", [p]);
    if (!rows[0].ok) missing.push(p);
  }
  try {
    const { rows } = await pool.query(
      "SELECT has_function_privilege(current_user, 'pg_control_system()', 'execute') AS ok",
    );
    if (!rows[0].ok) missing.push("EXECUTE on pg_control_system()");
  } catch {
    missing.push("EXECUTE on pg_control_system()");
  }
  return { ok: missing.length === 0, missing };
}

/**
 * The canonical resource: oauthResource holds exactly one row, ending in /mcp/me
 * and, when PUBLIC_BASE_URL is set, equal to ${PUBLIC_BASE_URL}/mcp/me. Never writes.
 * @param {any} pool
 * @param {{ publicBaseUrl?: string }} [opts]
 * @returns {Promise<{ resource?: string, problem?: string }>}
 */
export async function resolveResource(pool, { publicBaseUrl } = {}) {
  const { rows } = await pool.query('SELECT identifier FROM "oauthResource"');
  if (rows.length !== 1) {
    return { problem: `oauthResource must hold exactly one row, found ${rows.length}` };
  }
  const resource = rows[0].identifier;
  if (typeof resource !== "string" || !resource.endsWith(MCP_ME_PATH)) {
    return { problem: `oauthResource identifier does not end in ${MCP_ME_PATH}` };
  }
  if (publicBaseUrl) {
    const expected = `${String(publicBaseUrl).trim().replace(/\/+$/, "")}${MCP_ME_PATH}`;
    if (resource !== expected) return { problem: "oauthResource identifier differs from PUBLIC_BASE_URL" };
  }
  return { resource };
}

const COLUMNS = [
  "id",
  "clientId",
  "name",
  "uri",
  "redirectUris",
  "scopes",
  "tokenEndpointAuthMethod",
  "requirePKCE",
  "skipConsent",
  "grantTypes",
  "responseTypes",
  "applicationType",
  "clientSecret",
  "contacts",
  "icon",
  "tos",
  "policy",
  "jwks",
  "jwksUri",
  "softwareStatement",
  "userId",
  "enableEndSession",
  "metadata",
  "createdAt",
  "updatedAt",
];
const JSON_COLUMNS = new Set(["redirectUris", "scopes", "grantTypes", "responseTypes", "metadata"]);

/**
 * @param {any} existing
 * @param {string} digest
 * @returns {{ result: "refused_disabled" | "unchanged" | "conflict" }}
 */
function classifyExisting(existing, digest) {
  if (existing.disabled === true) return { result: "refused_disabled" };
  if (existing.metadata?.academy?.specDigest === digest) return { result: "unchanged" };
  return { result: "conflict" };
}

/**
 * @param {any} pool
 * @param {{ row: any, link: any, specDigest: string, actor: string, script: string, now?: Date }} spec a validated spec
 * @returns {Promise<{ result: "created" | "unchanged" | "conflict" | "refused_disabled" | "refused_reused_id" }>}
 */
export async function createClient(pool, { row, link, specDigest, actor, script, now = new Date() }) {
  // The lent client has an 'error' listener for the whole transaction (server/academy/pool-client.mjs): a
  // backend that ends between two statements fails the next one instead of killing the process.
  return withPoolClient(pool, async (client) => {
    try {
      await client.query("BEGIN");
      const find = () =>
        client.query('SELECT disabled, metadata FROM "oauthClient" WHERE "clientId" = $1 FOR UPDATE', [
          row.clientId,
        ]);
      let { rows } = await find();
      if (rows.length > 0) {
        await client.query("ROLLBACK");
        return classifyExisting(rows[0], specDigest);
      }
      const fenced = await client.query(
        'SELECT 1 FROM academy_oauth_pair_fence WHERE "clientId" = $1 LIMIT 1',
        [row.clientId],
      );
      if (fenced.rows.length > 0) {
        await client.query("ROLLBACK");
        return { result: "refused_reused_id" };
      }
      const metadata = {
        academy: { v: 1, specDigest, createdBy: actor, createdAt: now.toISOString(), script },
      };
      const values = { ...row, id: randomUUID(), metadata, createdAt: now, updatedAt: now };
      const cols = COLUMNS.map((c) => `"${c}"`).join(", ");
      const params = COLUMNS.map((c) => (JSON_COLUMNS.has(c) ? JSON.stringify(values[c]) : values[c]));
      const marks = COLUMNS.map((_, i) => `$${i + 1}`).join(", ");
      const ins = await client.query(
        `INSERT INTO "oauthClient" (${cols}) VALUES (${marks}) ON CONFLICT ("clientId") DO NOTHING`,
        params,
      );
      if (ins.rowCount === 0) {
        // A concurrent create committed between the read and the insert.
        ({ rows } = await find());
        await client.query("ROLLBACK");
        return rows.length ? classifyExisting(rows[0], specDigest) : { result: "conflict" };
      }
      await client.query(
        'INSERT INTO "oauthClientResource" (id, "clientId", "resourceId", "createdAt") VALUES ($1, $2, $3, $4)',
        [link.id, link.clientId, link.resourceId, now],
      );
      await client.query("COMMIT");
      return { result: "created" };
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

const PAIRS_SQL = `
  SELECT DISTINCT "userId" FROM (
    SELECT "userId" FROM "oauthConsent" WHERE "clientId" = $1
    UNION SELECT "userId" FROM academy_oauth_grant WHERE "clientId" = $1
    UNION SELECT "userId" FROM "oauthAccessToken" WHERE "clientId" = $1
    UNION SELECT "userId" FROM "oauthRefreshToken" WHERE "clientId" = $1
    UNION SELECT "userId" FROM academy_oauth_pair_fence WHERE "clientId" = $1
  ) p WHERE "userId" IS NOT NULL ORDER BY "userId"`;

const COUNTS_SQL = `
  SELECT
    (SELECT count(*) FROM "oauthConsent" WHERE "clientId" = $1)::int AS consent,
    (SELECT count(*) FROM academy_oauth_grant WHERE "clientId" = $1)::int AS grants,
    (SELECT count(*) FROM "oauthAccessToken" WHERE "clientId" = $1)::int AS access,
    (SELECT count(*) FROM "oauthRefreshToken" WHERE "clientId" = $1)::int AS refresh,
    (SELECT count(*) FROM verification
      WHERE CASE WHEN starts_with(value, '{"type":"authorization_code",')
                 THEN (value::jsonb -> 'query' ->> 'client_id') = $1
                 ELSE false END)::int AS codes`;

/**
 * Mark first, then sweep every pair with the learner's own revocation, then verify.
 * Never deletes the client.
 * @returns {Promise<{ status: "not_found" } | { status: "disabled" | "incomplete", pairs: number, counts: object, alreadyDisabled: boolean, disabledAt: string }>}
 */
export async function disableClient(pool, { clientId, actor, reason, now = new Date(), retries = 1 }) {
  const audit = JSON.stringify({
    academy: { disabledBy: actor, disabledAt: now.toISOString(), disableReason: reason },
  });
  const marked = await pool.query(
    `WITH prev AS (SELECT disabled FROM "oauthClient" WHERE "clientId" = $1 FOR UPDATE)
     UPDATE "oauthClient" c
        SET disabled = true,
            "updatedAt" = CASE WHEN prev.disabled IS TRUE THEN c."updatedAt" ELSE now() END,
            metadata = CASE WHEN prev.disabled IS TRUE THEN c.metadata
                       ELSE jsonb_set(coalesce(c.metadata, '{}'::jsonb), '{academy}',
                              coalesce(c.metadata -> 'academy', '{}'::jsonb) || ($2::jsonb -> 'academy')) END
       FROM prev
      WHERE c."clientId" = $1
  RETURNING prev.disabled AS "wasDisabled", c.metadata -> 'academy' ->> 'disabledAt' AS "disabledAt"`,
    [clientId, audit],
  );
  if (marked.rowCount === 0) return { status: "not_found" };
  const { wasDisabled, disabledAt } = marked.rows[0];

  let pairs = 0;
  let counts = null;
  for (let pass = 0; pass < MAX_SWEEP_PASSES; pass++) {
    const { rows } = await pool.query(PAIRS_SQL, [clientId]);
    pairs = Math.max(pairs, rows.length);
    for (const { userId } of rows) await revokePairWithRetry(pool, userId, clientId, retries);
    counts = (await pool.query(COUNTS_SQL, [clientId])).rows[0];
    if (Object.values(counts).every((n) => n === 0)) break;
  }
  const clean = Object.values(counts).every((n) => n === 0);
  return {
    status: clean ? "disabled" : "incomplete",
    pairs,
    counts,
    alreadyDisabled: wasDisabled === true,
    disabledAt,
  };
}

/** Allow-list projection and aggregates only: never a token, user id or secret. */
export async function listClients(pool) {
  const { rows } = await pool.query(`
    SELECT c."clientId", c.name, c.uri, c."redirectUris", c.scopes,
           coalesce(c.disabled, false) AS disabled, c."createdAt", c."updatedAt",
           c.metadata -> 'academy' ->> 'createdBy' AS "createdBy",
           c.metadata -> 'academy' ->> 'createdAt' AS "auditCreatedAt",
           c.metadata -> 'academy' ->> 'disabledBy' AS "disabledBy",
           c.metadata -> 'academy' ->> 'disabledAt' AS "disabledAt",
           (SELECT count(DISTINCT k."userId") FROM "oauthConsent" k WHERE k."clientId" = c."clientId")::int AS "consentingLearners",
           (SELECT count(*) FROM "oauthAccessToken" a WHERE a."clientId" = c."clientId"
              AND a."revoked" IS NULL AND a."expiresAt" > now())::int AS "liveAccess",
           (SELECT count(*) FROM "oauthRefreshToken" r WHERE r."clientId" = c."clientId"
              AND r."revoked" IS NULL AND r."expiresAt" > now())::int AS "liveRefresh"
      FROM "oauthClient" c ORDER BY c."createdAt", c."clientId"`);
  const iso = (d) => (d instanceof Date ? d.toISOString() : (d ?? null));
  return rows.map((r) => ({
    clientId: r.clientId,
    name: r.name,
    uri: r.uri,
    redirectUris: r.redirectUris,
    scopes: r.scopes,
    disabled: r.disabled,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
    createdBy: r.createdBy,
    disabledBy: r.disabledBy,
    disabledAt: r.disabledAt,
    consentingLearners: r.consentingLearners,
    liveAccess: r.liveAccess,
    liveRefresh: r.liveRefresh,
  }));
}
