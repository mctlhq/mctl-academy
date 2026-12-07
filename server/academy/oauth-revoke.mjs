// One-transaction revocation of a (learner, client) pair, shared by the learner's
// DELETE /api/account/connections/:clientId and the operator script. Lock order is
// that of migrations/1755400000000_oauth-request-fence.mjs; keep it in one place.
import { withPoolClient } from "./pool-client.mjs";

const RETRYABLE = new Set(["40P01", "40001"]);

export async function revokePair(pool, userId, clientId) {
  // The lent client has an 'error' listener for the whole transaction (server/academy/pool-client.mjs): a
  // backend that ends between two statements fails the next one instead of killing the process.
  await withPoolClient(pool, async (client) => {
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
      throw err;
    }
  });
}

/** Retries on deadlock or serialization failure, `retries` times. */
export async function revokePairWithRetry(pool, userId, clientId, retries = 1, onConflict) {
  for (let attempt = 0; ; attempt++) {
    try {
      await revokePair(pool, userId, clientId);
      return;
    } catch (err) {
      const retryable = RETRYABLE.has(err?.code);
      if (retryable && attempt < retries) {
        onConflict?.({ code: err.code, outcome: "retried" });
        continue;
      }
      if (retryable) onConflict?.({ code: err.code, outcome: "failed" });
      throw err;
    }
  }
}
