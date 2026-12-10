/**
 * Bearer verifier for the personal /mcp/me endpoint (W1b task 7).
 *
 * Pure apart from an injected `pool`: it imports nothing but node:crypto, makes
 * no outbound request, keeps no cache and logs nothing. Every verification is
 * one SQL statement, so a revoked token, a deleted consent, a disabled client
 * or a deleted user is refused on the very next call.
 *
 * Errors come back as codes; the token, its hash and the SQL parameters never
 * reach a log line.
 */
import { createHash } from "node:crypto";
import { MCP_AUTH_INVARIANTS } from "./mcp-auth.mjs";

// RFC 6750 section 2.1: "Bearer" 1*SP b64token. The scheme is case-insensitive.
// Exactly one space, one credential: a comma-joined list of repeated headers,
// another scheme or an empty value does not match.
const BEARER_PATTERN = /^bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

/**
 * @param {Request} request
 * @returns {{ token: string } | { missing: true } | { invalid: true }}
 */
export function extractBearer(request) {
  const header = request.headers.get("authorization");
  if (new URL(request.url).searchParams.has("access_token")) return { invalid: true };
  if (header === null) return { missing: true };
  if (header.length > MCP_AUTH_INVARIANTS.maxBearerLength + "Bearer ".length) return { invalid: true };
  const m = BEARER_PATTERN.exec(header);
  if (!m || m[1].length > MCP_AUTH_INVARIANTS.maxBearerLength) return { invalid: true };
  return { token: m[1] };
}

/**
 * True when the body is a second place a token is being sent: a form-encoded
 * body (RFC 6750 section 2.2) or a top-level `access_token` JSON member.
 *
 * @param {string | null} contentType
 * @param {unknown} parsedBody
 */
export function bodyCarriesToken(contentType, parsedBody) {
  if ((contentType ?? "").toLowerCase().includes("application/x-www-form-urlencoded")) return true;
  return (
    parsedBody !== null &&
    typeof parsedBody === "object" &&
    !Array.isArray(parsedBody) &&
    Object.prototype.hasOwnProperty.call(parsedBody, "access_token")
  );
}

/** The hash the OAuth provider plugin (1.7.29) stores: base64url SHA-256, no padding. */
export function hashBearer(token) {
  return createHash("sha256").update(token).digest("base64url");
}

/**
 * The one statement that says a token is live: the client enabled, the account there, the token and its refresh token
 * not revoked, not expired, its session not ended, issued for this resource alone, and the pair's consent holding the
 * required scope.
 *
 * @param {string} column the column of the token row that $1 names; a constant of this module
 * @param {"now()" | "clock_timestamp()"} instant the time the expiries are compared with. now() is the start of the
 *   transaction, so a read inside a longer one names the clock
 */
const liveTokenSql = (column, instant) => `
SELECT t.id, t."userId", t."clientId", t.scopes
FROM "oauthAccessToken" t
JOIN "oauthClient" c ON c."clientId" = t."clientId" AND c.disabled IS NOT TRUE
  AND ($4::boolean OR c."clientDiscoveryId" IS NULL)
  AND ($5::boolean OR left(c."clientId", 4) <> 'dcr_')
JOIN "user" u ON u.id = t."userId"
LEFT JOIN "oauthRefreshToken" r ON r.id = t."refreshId"
LEFT JOIN "session" s ON s.id = t."sessionId"
WHERE ${column} = $1
  AND t.revoked IS NULL
  AND t."expiresAt" > ${instant}
  AND t.confirmation IS NULL
  AND t.resources = jsonb_build_array($2::text)
  AND (t."refreshId" IS NULL OR r.revoked IS NULL)
  AND (t."sessionId" IS NULL OR s."expiresAt" > ${instant})
  AND EXISTS (
    SELECT 1 FROM "oauthConsent" k
    WHERE k."clientId" = t."clientId" AND k."userId" = t."userId"
      AND k.scopes ? $3::text
  )`;
const VERIFY_SQL = liveTokenSql("t.token", "now()");
const RECHECK_SQL = liveTokenSql("t.id", "clock_timestamp()");

/**
 * Reads the token row of an already verified request again, inside the caller's write transaction (issue #746, R19),
 * by the rules of the bearer check itself: a token revoked, expired or cut off since then, also while that transaction
 * waited for its locks, is not live. False is the
 * database's answer that this account and client have no such live row; a read that fails throws.
 *
 * @param {{ query: (text: string, values: unknown[]) => Promise<{ rows: any[] }> }} tx
 * @param {{ rowId: string, userId: string, clientId: string, scopes: readonly string[], resource: string,
 *   allowDiscovered?: boolean, allowDynamic?: boolean }} who `scopes`: what the token itself must carry
 * @returns {Promise<boolean>}
 */
export async function tokenRowIsLive(
  tx,
  { rowId, userId, clientId, scopes, resource, allowDiscovered = false, allowDynamic = false },
) {
  const { rows } = await tx.query(RECHECK_SQL, [
    rowId,
    resource,
    MCP_AUTH_INVARIANTS.requiredScope,
    allowDiscovered,
    allowDynamic,
  ]);
  if (rows.length !== 1) return false;
  const [row] = rows;
  return (
    row.userId === userId &&
    row.clientId === clientId &&
    Array.isArray(row.scopes) &&
    scopes.every((scope) => row.scopes.includes(scope))
  );
}

/**
 * `allowDiscovered`: whether tokens of a CIMD-discovered client are accepted.
 * False unless the CIMD flag is on, so turning the flag off cuts those clients
 * off at once, not only when their access tokens expire. `allowDynamic` does the
 * same for clients registered by DCR (the `dcr_` class, server/academy/dcr.mjs).
 *
 * @param {{ pool: { query: (text: string, values: unknown[]) => Promise<{ rows: any[] }> },
 *   resource: string, allowDiscovered?: boolean, allowDynamic?: boolean }} deps
 */
export function createBearerVerifier({ pool, resource, allowDiscovered = false, allowDynamic = false }) {
  const requiredScope = MCP_AUTH_INVARIANTS.requiredScope;
  /**
   * @param {string} token a syntactically valid bearer
   * @returns {Promise<
   *   { ok: true, rowId: string, authInfo: { token: string, clientId: string, scopes: string[], resource: URL, extra: { userId: string } } }
   *   | { ok: false, status: 401 | 403, error: "invalid_token" | "insufficient_scope" }>}
   */
  return {
    async verify(token) {
      const { rows } = await pool.query(VERIFY_SQL, [
        hashBearer(token),
        resource,
        requiredScope,
        allowDiscovered,
        allowDynamic,
      ]);
      if (rows.length === 0) return { ok: false, status: 401, error: "invalid_token" };
      const row = rows[0];
      const scopes = Array.isArray(row.scopes) ? row.scopes : [];
      if (!scopes.includes(requiredScope)) return { ok: false, status: 403, error: "insufficient_scope" };
      return {
        ok: true,
        rowId: String(row.id),
        authInfo: {
          // A fixed placeholder: no tool handler can read the bearer through `extra`.
          token: "redacted",
          clientId: row.clientId,
          scopes,
          resource: new URL(resource),
          extra: { userId: row.userId },
        },
      };
    },
  };
}
