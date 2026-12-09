/**
 * The operator step that must come before any rollback below the release that accepts the practice scopes
 * (issue #746, the "scope floor"): revoke every (learner, client) pair whose consent names a practice scope.
 * Without it an older image could narrow those consents, after which the refresh tokens fail `invalid_scope` and the
 * learner loses progress reading too until they reconnect.
 *
 * Revoking a pair is what the learner's own "disconnect" does (server/academy/oauth-revoke.mjs): the consent, its
 * grants, codes and tokens go in one transaction. Sessions and answers stay (A4 D10). The result is counts only: no
 * learner id, client id or scope list leaves this function.
 */
import { MCP_AUTH_INVARIANTS } from "./mcp-auth.mjs";
import { revokePairWithRetry } from "./oauth-revoke.mjs";

/** @param {{ query: (text: string, values: unknown[]) => Promise<{ rows: any[] }> }} pool */
async function practicePairs(pool) {
  const { rows } = await pool.query(
    `SELECT "userId", "clientId" FROM "oauthConsent" WHERE scopes ?| $1::text[] ORDER BY "userId", "clientId"`,
    [MCP_AUTH_INVARIANTS.practiceScopes],
  );
  return rows.map((r) => ({ userId: String(r.userId), clientId: String(r.clientId) }));
}

/**
 * @param {any} pool
 * @param {{ dryRun?: boolean }} [options]
 * @returns {Promise<{ pairs: number, revoked: number, failed: number, remaining: number }>}
 */
export async function revokePracticeGrants(pool, { dryRun = false } = {}) {
  const pairs = await practicePairs(pool);
  if (dryRun) return { pairs: pairs.length, revoked: 0, failed: 0, remaining: pairs.length };
  let revoked = 0;
  let failed = 0;
  for (const { userId, clientId } of pairs) {
    try {
      await revokePairWithRetry(pool, userId, clientId, 2);
      revoked += 1;
    } catch {
      failed += 1;
    }
  }
  // A grant made while this ran is found by the second read; the operator runs it again until it says zero.
  return { pairs: pairs.length, revoked, failed, remaining: (await practicePairs(pool)).length };
}
