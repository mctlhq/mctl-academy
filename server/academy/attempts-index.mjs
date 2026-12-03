/**
 * Guard for attempts_user_question_latest_idx (#674).
 *
 * The personal progress read is only viable with that index (migration
 * 1755500000000). The boot migration already refuses to start on an INVALID or
 * differently defined index, so the remaining gap is after boot: a DROP INDEX, a
 * migration down, a restore that lost the index. This reads the catalog and
 * answers one of five states. Only a successful read that returns no row is
 * "absent"; a thrown, timed-out or malformed read is "unknown", never absent and
 * never valid.
 */

export const ATTEMPTS_INDEX_NAME = "attempts_user_question_latest_idx";

/** @typedef {"valid" | "invalid" | "absent" | "mismatch" | "unknown"} AttemptsIndexState */

/**
 * One statement, no lock on attempts. The expected definition is built exactly
 * as the migration builds it, so the two cannot drift apart silently.
 */
export const ATTEMPTS_INDEX_STATE_SQL = `SELECT
    CASE
      WHEN NOT i.indisvalid OR NOT i.indisready THEN 'invalid'
      WHEN pg_get_indexdef(i.indexrelid) IS DISTINCT FROM format(
        'CREATE INDEX ${ATTEMPTS_INDEX_NAME} ON %I.%I USING btree (user_id, question_id, attempted_at DESC, id DESC) INCLUDE (correct, domain)',
        n.nspname, t.relname)
        THEN 'mismatch'
      ELSE 'valid'
    END AS state
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_class t ON t.oid = i.indrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
 WHERE c.relname = '${ATTEMPTS_INDEX_NAME}' AND i.indrelid = 'attempts'::regclass`;

const READ_TIMEOUT_MS = 5000;

const KNOWN = new Set(["valid", "invalid", "mismatch"]);

/**
 * @param {(sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>} query
 * @param {number} [timeoutMs]
 * @returns {Promise<AttemptsIndexState>}
 */
export async function readAttemptsIndexState(query, timeoutMs = READ_TIMEOUT_MS) {
  let timer;
  try {
    // A hung pool must not stall the tool call: past the deadline the read is unknown.
    const res = await Promise.race([
      query(ATTEMPTS_INDEX_STATE_SQL),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("attempts index read timed out")), timeoutMs);
      }),
    ]);
    if (!res || !Array.isArray(res.rows)) return "unknown";
    if (res.rows.length === 0) return "absent";
    if (res.rows.length !== 1) return "unknown";
    const state = res.rows[0]?.state;
    return typeof state === "string" && KNOWN.has(state)
      ? /** @type {AttemptsIndexState} */ (state)
      : "unknown";
  } catch {
    return "unknown";
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Only "valid" is cached, so a repair is seen on the next call.
 * @param {{ read: () => Promise<AttemptsIndexState>, ttlMs?: number, now?: () => number }} options
 * @returns {() => Promise<AttemptsIndexState>}
 */
export function createAttemptsIndexGuard({ read, ttlMs = 30_000, now = Date.now }) {
  let validUntil = 0;
  /** @type {Promise<AttemptsIndexState> | null} */
  let inflight = null;
  return async () => {
    if (now() < validUntil) return "valid";
    // Concurrent misses share one catalog read.
    inflight ??= read()
      .then((state) => {
        if (state === "valid") validUntil = now() + ttlMs;
        return state;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };
}
