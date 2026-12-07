// The clear-history transaction of the server-side practice sessions (issue #707,
// proposal A4, slice 1f; design "Erasure" and "Implementation clarifications" 11
// and 14). Pure of the pool: it runs on a client that the caller owns, so that
// server/db.mjs keeps the only pool and the tests can show the lock order with
// real concurrent connections.

/**
 * The advisory lock class shared by every session write and the clear ("Implementation
 * clarifications", item 11). It differs from the two classes in use today (1755400000, the
 * OAuth pair lock; 1755500000, the ledger sweep lease), so the lock families cannot collide.
 * The key is the pair (class, hashtext(user_id)); a session write tries it, the clear waits.
 */
export const LEARNING_LOCK_CLASS = 1755900000;

/** `lock_timeout` of the clear: each lock wait of its transaction is bounded by it separately. */
export const CLEAR_LOCK_TIMEOUT = "5s";

/**
 * A lock wait of the clear (the learner lock, the user row, or a delete waiting for a row
 * lock) exceeded `lock_timeout` (`55P03`). The whole transaction was rolled back, so nothing
 * was deleted. The route answers 503 `temporarily_unavailable`. The clear is not retried: a
 * failed or timed-out lock is an error, never "deleted nothing".
 */
export class ClearHistoryUnavailableError extends Error {
  /** @param {unknown} cause */
  constructor(cause) {
    super("clear history is temporarily unavailable: a lock wait timed out");
    this.name = "ClearHistoryUnavailableError";
    this.code = "temporarily_unavailable";
    this.cause = cause;
  }
}

/**
 * Deletes everything of one learner that "Clear history" removes, in ONE transaction on
 * `client`, in this order ([AM-4], [AM-13]):
 *
 *   1. `SET LOCAL lock_timeout`: bounds each lock wait below separately; no statement timeout,
 *      so a large history is deleted as it is today;
 *   2. the learner advisory lock, waiting (a session write only tries it);
 *   3. the user row, `FOR KEY SHARE`: no row means the account is gone and nothing is deleted.
 *      It stops a clear that has deleted the sessions and an account deletion whose cascade has
 *      reached attempts from waiting for each other;
 *   4. the learner's sessions (items and receipts cascade);
 *   5. the learner's attempts.
 *
 * The sessions go before the attempts: a purge holds sessions without the learner lock, and a
 * clear that deleted the attempts first would reach the items of such a session through
 * `attempt_id`, and its trigger would then wait for that session (a deadlock, or a lock
 * timeout on the purge). The quota rows stay.
 *
 * A `55P03` from any wait rolls the transaction back whole and becomes
 * {@link ClearHistoryUnavailableError}. Any other database error (`40P01`, `57014`, a lost
 * connection) is rethrown unchanged after the rollback, so a deadlock stays visible; the
 * caller must discard the client after any error.
 *
 * @param {{ query: (text: string, values?: unknown[]) => Promise<{ rowCount: number | null }> }} client
 * @param {string} userId
 * @returns {Promise<number>} the number of attempts deleted; 0 also when the account is gone
 */
export async function clearLearnerHistory(client, userId) {
  await client.query("BEGIN");
  try {
    await client.query(`SET LOCAL lock_timeout = '${CLEAR_LOCK_TIMEOUT}'`);
    await client.query("SELECT pg_advisory_xact_lock($1::int, hashtext($2))", [LEARNING_LOCK_CLASS, userId]);
    const account = await client.query(`SELECT 1 FROM "user" WHERE id = $1 FOR KEY SHARE`, [userId]);
    let deleted = 0;
    if (account.rowCount) {
      await client.query(`DELETE FROM academy_session WHERE user_id = $1`, [userId]);
      deleted = (await client.query(`DELETE FROM attempts WHERE user_id = $1`, [userId])).rowCount ?? 0;
    }
    await client.query("COMMIT");
    return deleted;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    if (/** @type {any} */ (err)?.code === "55P03") throw new ClearHistoryUnavailableError(err);
    throw err;
  }
}

/**
 * {@link clearLearnerHistory} on a client lent by `pool`, with the care a lent client needs. A pooled
 * client has no 'error' listener while it is checked out (pg-pool removes its own on checkout), and
 * pg emits 'error' on a client whose socket ends or that gets a FATAL while no query is in flight:
 * with no listener that is an unhandled event and the process dies instead of failing one request.
 * The listener keeps the first such error; the clear's next statement fails on the dead connection
 * and is rejected as any lost connection is. The connection of a failed clear, and of one that saw a
 * client error, is destroyed on release, not reused.
 *
 * @param {{ connect: () => Promise<any> }} pool
 * @param {string} userId
 * @returns {Promise<number>}
 */
export async function clearLearnerHistoryOnPool(pool, userId) {
  const client = await pool.connect();
  /** @type {unknown} */
  let failure;
  /** @type {unknown} */
  let clientError;
  const onClientError = (/** @type {unknown} */ e) => {
    clientError ??= e;
  };
  const listening = typeof client.on === "function";
  if (listening) client.on("error", onClientError);
  try {
    return await clearLearnerHistory(client, userId);
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    // Before the release: pg-pool puts its own idle listener back on release.
    if (listening) client.removeListener("error", onClientError);
    client.release(/** @type {any} */ (failure ?? clientError));
  }
}
