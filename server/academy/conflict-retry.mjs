// Bounded retry on a PostgreSQL deadlock (40P01) or serialization failure
// (40001), for operations that are safe to repeat: a revocation, an account
// deletion, a sign-out (#666). Nothing stale passes either way: a losing
// transaction is rolled back, so a repeat starts from a clean state.
import { emitLog } from "./runtime-report.mjs";

export const RETRYABLE_DB_CODES = new Set(["40P01", "40001"]);

/**
 * Runs `fn`; on a retryable database error runs it again, at most `retries`
 * more times. Any other error, and the last retryable one, is rethrown.
 * @template T
 * @param {string} op short operation name for the log line
 * @param {() => Promise<T>} fn
 * @param {number} [retries]
 * @returns {Promise<T>}
 */
export async function withConflictRetry(op, fn, retries = 1) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = err?.code;
      if (!RETRYABLE_DB_CODES.has(code)) throw err;
      const retried = attempt < retries;
      emitLog({ level: "warn", msg: "oauth_db_conflict", op, code, outcome: retried ? "retried" : "failed" });
      if (!retried) throw err;
    }
  }
}
