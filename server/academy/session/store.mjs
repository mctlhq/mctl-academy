/**
 * The database layer of the practice-session domain (issue #707, slices 1d and
 * 1e): the SQL of start, get, submit, finish, results, replace and the purge,
 * behind functions that take a client or a pool. Nothing imports it yet, so it changes nothing in production; the
 * service (service.mjs) calls it and policy.mjs decides. Nothing here decides
 * policy: it reads rows, maps them to the camelCase objects the policy reads,
 * and writes what the policy said to write.
 *
 * Every statement is parameterised. A column that a read did not return maps
 * to `undefined`, never to `null` ("could not observe" is not "observed
 * absent"): the policy refuses it as unreadable. A statement that must touch
 * exactly one row and touches none throws; it is never a silent no-op.
 *
 * Locks of a write, in this order, which is the order of the design ("Web write
 * transaction", steps 2 to 5; "Implementation clarifications", line 21):
 *
 *   1. the learner advisory lock, TRIED (pg_try_advisory_xact_lock), class
 *      LEARNING_LOCK_CLASS, key hashtext(user id); not taken is `session_busy`
 *   2. the "user" row, FOR KEY SHARE; no row means the account is gone
 *   3. the session rows the write judges or returns, FOR UPDATE with the
 *      `user_id` predicate, before their status, expiry or version is read:
 *      the session of a start's receipt, then the learner's active session of
 *      the course and mode; for a submit, the session it names
 *   4. the rows the write changes (item, attempt, session), after those
 *
 * A write runs under statement_timeout 2 s and lock_timeout 1 s (SET LOCAL),
 * and a deadlock (40P01) or a serialization failure (40001) is retried once, a
 * whole transaction at a time. The retry of a lock-wait deadlock is reached only
 * when the database detects the cycle before lock_timeout: with PostgreSQL's
 * default deadlock_timeout of 1 s, equal to this lock_timeout, the timeout wins and
 * a real deadlock ends as 55P03 after about 1 s (temporarily_unavailable, nothing
 * written), never retried. Either way nothing is half-written.
 *
 * The purge (slice 1e) takes its locks in the order of "Implementation
 * clarifications", line 6 ([AM-13]): it holds the "user" row of a session's owner
 * (FOR KEY SHARE SKIP LOCKED) before it locks that owner's session (FOR UPDATE
 * SKIP LOCKED), and it never takes the learner advisory lock. Its transaction is
 * the write transaction of a start without the retry: a failed purge rolls back
 * whole and leaves its rows to a later start.
 *
 * A read of one snapshot (get, results) runs in one REPEATABLE READ READ ONLY transaction
 * on one client, so that a write that commits meanwhile shows wholly or not at
 * all. No path here holds one pool connection while asking for another.
 *
 * The attempt that an answer records is the row `recordUserAttempt` of
 * server/db.mjs records (user_id, question_id, domain, correct), copied here as
 * one statement because that function runs on the module's own pool and cannot
 * join a transaction; the only difference is `attempted_at`, the time of the
 * insert (clock_timestamp()), as the design says, rather than the transaction
 * start. The latest-attempt read is copied as well, not imported: server/db.mjs is
 * a file with a listed outbound exception, and tests/no-model-call.test.mjs pins
 * its importers (SERVER_OUTBOUND_IMPORTERS), which a slice that touches no existing
 * file cannot extend. tests/session-store.test.mjs pins the copy to db.mjs's own
 * `LATEST_ATTEMPTS_IN_SQL`, byte for byte, so the two cannot drift apart.
 */
import { SessionPolicyError, utcDay } from "./policy.mjs";

/** The advisory lock class of every session write and of the clear ("Implementation clarifications", line 11). */
export const LEARNING_LOCK_CLASS = 1755900000;
/** The bounds of a write transaction (step 2). */
export const WRITE_TIMEOUTS = Object.freeze({ statement: "2s", lock: "1s" });
/** A learner's resumed receipts of one session never exceed this; the creating receipt is not counted. */
export const MAX_RESUMED_RECEIPTS = 20;
/** The database errors that a transaction is repeated for, once. */
export const RETRYABLE_DB_CODES = Object.freeze(["40P01", "40001"]);

/**
 * @typedef {{ query: (text: string, params?: any[]) => Promise<{ rows: any[], rowCount: number | null }> }} Queryable
 * A pg client, a pool client or a pool.
 */

// -------------------------------------------------------------- transactions

const BEGIN_WRITE = `BEGIN; SET LOCAL statement_timeout = '${WRITE_TIMEOUTS.statement}'; SET LOCAL lock_timeout = '${WRITE_TIMEOUTS.lock}'`;
const BEGIN_READ = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY; SET LOCAL statement_timeout = '${WRITE_TIMEOUTS.statement}'`;

/**
 * One transaction on one connection: `begin`, `fn(client)`, COMMIT; ROLLBACK
 * on any throw. A rollback that itself fails destroys the connection instead
 * of returning it to the pool.
 *
 * @template T
 * @param {{ connect: () => Promise<any> }} pool
 * @param {string} begin
 * @param {(client: any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function transactionOnce(pool, begin, fn) {
  const client = await pool.connect();
  /** @type {unknown} */
  let destroy;
  // A pooled client has no 'error' listener while it is checked out (pg-pool removes its own on checkout), and
  // pg emits 'error' on a client whose socket ends or that gets a FATAL while no query is in flight: with no
  // listener that is an unhandled event and the process dies. The listener keeps the first such error, and the
  // transaction does not commit over it: it is thrown before COMMIT, where the caller maps it to
  // temporarily_unavailable like any other lost connection (a client that fails its ROLLBACK is destroyed below).
  /** @type {unknown} */
  let clientError;
  const onClientError = (/** @type {unknown} */ e) => {
    clientError ??= e;
  };
  const listening = typeof client.on === "function";
  if (listening) client.on("error", onClientError);
  try {
    await client.query(begin);
    const result = await fn(client);
    if (clientError !== undefined) throw clientError;
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackErr) {
      destroy = rollbackErr;
    }
    throw err;
  } finally {
    // Before the release: pg-pool puts its own idle listener back on release.
    if (listening) client.removeListener("error", onClientError);
    client.release(destroy);
  }
}

/**
 * @template T
 * @param {{ connect: () => Promise<any> }} pool
 * @param {string} begin
 * @param {(client: any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function transactionWithRetry(pool, begin, fn) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await transactionOnce(pool, begin, fn);
    } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      if (attempt >= 1 || !RETRYABLE_DB_CODES.includes(code)) throw err;
    }
  }
}

/**
 * A write transaction: statement_timeout 2 s and lock_timeout 1 s from its first
 * statement, one retry of the whole of it on 40P01 or 40001. `fn` runs again from
 * the top on the retry, so it must read the clock and every row itself.
 *
 * @template T
 * @param {{ connect: () => Promise<any> }} pool
 * @param {(client: any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export const withWriteTransaction = (pool, fn) => transactionWithRetry(pool, BEGIN_WRITE, fn);

/**
 * The same transaction with no retry, for the purge: it is maintenance apart from a start, its errors are
 * logged and swallowed, and a deadlock or a serialization failure leaves its rows to a later start.
 *
 * @template T
 * @param {{ connect: () => Promise<any> }} pool
 * @param {(client: any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export const withWriteTransactionOnce = (pool, fn) => transactionOnce(pool, BEGIN_WRITE, fn);

/**
 * A read of one committed state: REPEATABLE READ READ ONLY on one client, so every
 * statement of `fn` sees the snapshot of its first one.
 *
 * @template T
 * @param {{ connect: () => Promise<any> }} pool
 * @param {(client: any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export const withReadTransaction = (pool, fn) => transactionWithRetry(pool, BEGIN_READ, fn);

const UNAVAILABLE_SQLSTATES = new Set([
  "55P03", // lock_not_available: lock_timeout
  "57014", // query_canceled: statement_timeout
  "40P01", // deadlock_detected, still there after the one retry
  "40001", // serialization_failure, likewise
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "53300", // too_many_connections
]);
const UNAVAILABLE_ERRNOS = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);
const UNAVAILABLE_MESSAGES = [
  /timeout exceeded when trying to connect/i, // the pool's connection timeout
  /connection terminated/i,
  /client has encountered a connection error/i,
  /client was closed and is not queryable/i,
  /connection (?:refused|reset)/i,
];

/**
 * True for the database failures the design maps to `temporarily_unavailable`
 * ("Web write transaction"; "Implementation clarifications", line 22): a lock or
 * statement timeout, a wait for a pool connection that exceeded the pool's
 * connection timeout, a deadlock or serialization failure that the one retry met
 * again, and a refused or lost connection. An error with a string code is judged by
 * the code alone (a SQLSTATE, a socket errno); the message is read only for an
 * error with none, which is how the pool and the client report themselves. Any
 * other error is not one: it is not a domain answer and must surface as it is.
 *
 * @param {unknown} err
 */
export function isUnavailableDbError(err) {
  const e = /** @type {any} */ (err);
  if (e === null || typeof e !== "object") return false;
  // An error that carries a code is judged by its code alone: a database error with a SQLSTATE that the design
  // does not map is not a domain answer whatever its message says. Only an error with no string code (the
  // pool's and the socket's own) is judged by its message.
  if (typeof e.code === "string") {
    return UNAVAILABLE_SQLSTATES.has(e.code) || e.code.startsWith("08") || UNAVAILABLE_ERRNOS.has(e.code);
  }
  return typeof e.message === "string" && UNAVAILABLE_MESSAGES.some((re) => re.test(e.message));
}

// -------------------------------------------------------------------- locks

/**
 * Step 3: the learner advisory lock, tried and never waited for.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @returns {Promise<boolean>} false: someone else holds it
 */
export async function tryLearnerLock(db, userId) {
  const { rows } = await db.query(`SELECT pg_try_advisory_xact_lock($1::int, hashtext($2)) AS taken`, [
    LEARNING_LOCK_CLASS,
    userId,
  ]);
  if (rows.length !== 1 || typeof rows[0].taken !== "boolean") throw new Error("advisory lock: no answer");
  return rows[0].taken;
}

/**
 * Step 4: the learner's "user" row, FOR KEY SHARE.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @returns {Promise<boolean>} false: no such row, the account is gone
 */
export async function lockUserRow(db, userId) {
  const { rows } = await db.query(`SELECT 1 AS present FROM "user" WHERE id = $1 FOR KEY SHARE`, [userId]);
  return rows.length === 1;
}

// ------------------------------------------------------------------- mapping

const SESSION_COLUMNS = `id, mode, course_id, domain_id, filter, status, finished_reason, version,
  expires_at, finished_at, score_correct, score_denominator, withdrawn_count`;
/** The same columns of `academy_session s`, for the statements that join it. */
const SESSION_COLUMNS_S = SESSION_COLUMNS.split(",")
  .map((c) => `s.${c.trim()}`)
  .join(", ");

/**
 * The columns of `academy_session` as the policy's SessionRow. A column the
 * statement did not return is `undefined`, which the policy refuses.
 *
 * @param {any} row
 */
export function sessionFromRow(row) {
  return {
    id: row.id,
    mode: row.mode,
    courseId: row.course_id,
    domainId: row.domain_id,
    filter: row.filter,
    status: row.status,
    finishedReason: row.finished_reason,
    version: row.version,
    expiresAt: row.expires_at,
    finishedAt: row.finished_at,
    scoreCorrect: row.score_correct,
    scoreDenominator: row.score_denominator,
    withdrawnCount: row.withdrawn_count,
  };
}

/**
 * @param {any} row an item with the `attempted_at` of its attempt
 */
export function itemFromRow(row) {
  return {
    position: row.position,
    questionId: row.question_id,
    questionRevision: row.question_revision,
    contentMac: row.content_mac,
    optionOrder: row.option_order,
    selectedOptionId: row.selected_option_id,
    correct: row.correct,
    attemptedAt: row.attempted_at,
    skippedAt: row.skipped_at,
    actionKey: row.action_key,
    actionHash: row.action_hash,
  };
}

// --------------------------------------------------------------------- reads

/**
 * A text with a U+0000 can never be stored in a PostgreSQL text column, so no row
 * can carry it: a lookup by such a value has a provable answer (nothing), which
 * is answered here without a statement. Sent to the database it would raise
 * 22021 (invalid byte sequence), a server error for what the design maps to
 * `invalid_input` (a start of an unlisted course) or `not_found` (a get by a
 * course with no active session). Every lookup of a client-chosen text by value
 * goes through this.
 *
 * @param {unknown} value
 */
export const cannotBeStored = (value) => typeof value === "string" && value.includes("\u0000");

/**
 * The receipt of a start key and the session it names, the session locked FOR
 * UPDATE in the same statement, with the `user_id` predicate on both. A session
 * that a purge removed between the read and the lock takes its receipt with it,
 * so a vanished row answers null: the receipt is gone and the start is new
 * ("Implementation clarifications", line 21).
 *
 * @param {Queryable} db
 * @param {string} userId
 * @param {string} startKey
 * @returns {Promise<{ receipt: { hash: string, resumed: boolean }, session: any } | null>}
 */
export async function lockStartReceipt(db, userId, startKey) {
  if (cannotBeStored(startKey)) return null;
  const { rows } = await db.query(
    `SELECT r.start_hash AS receipt_hash, r.resumed AS receipt_resumed, ${SESSION_COLUMNS_S}
       FROM academy_session_start r
       JOIN academy_session s ON s.id = r.session_id AND s.user_id = r.user_id
      WHERE r.user_id = $1 AND r.start_key = $2
        FOR UPDATE OF s`,
    [userId, startKey],
  );
  if (rows.length === 0) return null;
  if (rows.length > 1) throw new Error("one start key has several receipts");
  const row = rows[0];
  return {
    receipt: { hash: row.receipt_hash, resumed: row.receipt_resumed },
    session: sessionFromRow(row),
  };
}

/**
 * The learner's active session of a course and mode, locked FOR UPDATE.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @param {string} courseId
 * @param {string} mode
 * @returns {Promise<any | null>} a SessionRow, or null: looked up, there is none
 */
export async function lockActiveSession(db, userId, courseId, mode) {
  if (cannotBeStored(courseId) || cannotBeStored(mode)) return null;
  const { rows } = await db.query(
    `SELECT ${SESSION_COLUMNS} FROM academy_session
      WHERE user_id = $1 AND course_id = $2 AND mode = $3 AND status = 'active'
        FOR UPDATE`,
    [userId, courseId, mode],
  );
  if (rows.length > 1) throw new Error("several active sessions of one learner, course and mode");
  return rows.length === 0 ? null : sessionFromRow(rows[0]);
}

/**
 * A session of this learner by id, locked FOR UPDATE; null for an unknown id and
 * for another learner's, which cannot be told apart.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @param {string} sessionId
 */
export async function lockSessionById(db, userId, sessionId) {
  if (cannotBeStored(sessionId)) return null;
  const { rows } = await db.query(
    `SELECT ${SESSION_COLUMNS} FROM academy_session WHERE id = $1 AND user_id = $2 FOR UPDATE`,
    [sessionId, userId],
  );
  return rows.length === 0 ? null : sessionFromRow(rows[0]);
}

/**
 * The same two lookups without a lock, for a read.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @param {string} sessionId
 */
export async function readSessionById(db, userId, sessionId) {
  if (cannotBeStored(sessionId)) return null;
  const { rows } = await db.query(
    `SELECT ${SESSION_COLUMNS} FROM academy_session WHERE id = $1 AND user_id = $2`,
    [sessionId, userId],
  );
  return rows.length === 0 ? null : sessionFromRow(rows[0]);
}

/**
 * @param {Queryable} db
 * @param {string} userId
 * @param {string} courseId
 * @param {string} mode
 */
export async function readActiveSession(db, userId, courseId, mode) {
  if (cannotBeStored(courseId) || cannotBeStored(mode)) return null;
  const { rows } = await db.query(
    `SELECT ${SESSION_COLUMNS} FROM academy_session
      WHERE user_id = $1 AND course_id = $2 AND mode = $3 AND status = 'active'`,
    [userId, courseId, mode],
  );
  if (rows.length > 1) throw new Error("several active sessions of one learner, course and mode");
  return rows.length === 0 ? null : sessionFromRow(rows[0]);
}

/**
 * Every item of a session in position order, each with the `attempted_at` of its
 * attempt. An empty answer is returned as it is: the policy refuses it.
 *
 * @param {Queryable} db
 * @param {string} sessionId
 */
export async function readItems(db, sessionId) {
  const { rows } = await db.query(
    `SELECT i.position, i.question_id, i.question_revision, i.content_mac, i.option_order,
            i.selected_option_id, i.correct, a.attempted_at, i.skipped_at, i.action_key, i.action_hash
       FROM academy_session_item i
       LEFT JOIN attempts a ON a.id = i.attempt_id
      WHERE i.session_id = $1
      ORDER BY i.position`,
    [sessionId],
  );
  return rows.map(itemFromRow);
}

/**
 * The stored score of a finished session is bound to its items here, not in the
 * policy (the review of slice 1c): the correct count is the correct answers, the
 * denominator and the withdrawn count together are the items, the denominator
 * holds every answered and skipped item, the withdrawn count is not more than
 * the pending ones, and a completed session has none pending. A score that does
 * not fit is a stored state that cannot be trusted, which the caller reports as
 * unreadable rather than shows. Rows stored `active` carry no score.
 *
 * @param {any} session a SessionRow
 * @param {any[]} items the session's items as readItems returns them
 */
export function checkStoredScore(session, items) {
  if (session.status !== "finished") return;
  const unreadable = (/** @type {string} */ what) =>
    new SessionPolicyError("temporarily_unavailable", `stored state unreadable: ${what}`);
  const { scoreCorrect, scoreDenominator, withdrawnCount } = session;
  let answered = 0;
  let correct = 0;
  let skipped = 0;
  for (const item of items) {
    // An item is counted only when what it says is readable: an option id is null or a non-empty text (a column
    // that did not come back is `undefined`, neither), the skip time is not `undefined`, and an answer carries a
    // boolean verdict. Anything else is not "unanswered" or "not correct", it is a value that could not be observed.
    if (item.skippedAt === undefined) throw unreadable("an item whose skip time was not read");
    if (item.selectedOptionId !== null) {
      if (typeof item.selectedOptionId !== "string" || item.selectedOptionId === "") {
        throw unreadable("an item with a selected option that is not an option id");
      }
      if (typeof item.correct !== "boolean") throw unreadable("an answered item with no boolean verdict");
      answered += 1;
      if (item.correct) correct += 1;
    } else if (item.skippedAt !== null) {
      skipped += 1;
    }
  }
  const pending = items.length - answered - skipped;
  if (scoreCorrect !== correct) throw unreadable("stored score_correct is not the correct answers");
  // A count that is not a non-negative integer (a null or a negative number that the sum below would coerce or
  // absorb) is a value that could not be observed, not zero.
  for (const [name, value] of [
    ["denominator", scoreDenominator],
    ["withdrawn count", withdrawnCount],
  ]) {
    if (!Number.isInteger(value) || value < 0)
      throw unreadable(`stored ${name} is not a non-negative integer`);
  }
  if (scoreDenominator + withdrawnCount !== items.length) {
    throw unreadable("stored denominator and withdrawn count do not add up to the items");
  }
  // With the sum above this is also "the withdrawn count is not more than the pending items".
  if (scoreDenominator < answered + skipped) throw unreadable("stored denominator misses answered items");
  if (session.finishedReason === "completed" && pending !== 0) {
    throw unreadable("a completed session with a pending item");
  }
}

/**
 * The counts of the learner's day and channel; zeros when there is no row yet,
 * which is an answer of the database, not a failed read (that throws).
 *
 * @param {Queryable} db
 * @param {string} userId
 * @param {string} day `YYYY-MM-DD`, UTC
 * @param {string} channel
 */
export async function readQuota(db, userId, day, channel) {
  const { rows } = await db.query(
    `SELECT sessions, items FROM academy_session_quota WHERE user_id = $1 AND day = $2::date AND channel = $3`,
    [userId, day, channel],
  );
  if (rows.length === 0) return { sessions: 0, items: 0 };
  return { sessions: rows[0].sessions, items: rows[0].items };
}

/**
 * The statement of server/db.mjs (`LATEST_ATTEMPTS_IN_SQL`), copied: the latest
 * attempt, by `attempted_at` then `id`, of each distinct question id in `$2`.
 */
export const LATEST_ATTEMPTS_SQL = `SELECT q.question_id, a.domain, a.correct, a.attempted_at
     FROM (SELECT DISTINCT unnest($2::text[]) AS question_id) q
    CROSS JOIN LATERAL (
          SELECT domain, correct, attempted_at
            FROM attempts
           WHERE user_id = $1 AND question_id = q.question_id
           ORDER BY attempted_at DESC, id DESC
           LIMIT 1) a
    ORDER BY q.question_id COLLATE "C";`;

/**
 * The learner's latest attempt at each of `questionIds` they have answered: the
 * statement of server/db.mjs (`getUserLatestAttemptsIn`), on this client.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @param {string[]} questionIds
 */
export async function readLatestAttempts(db, userId, questionIds) {
  if (!Array.isArray(questionIds) || !questionIds.every((id) => typeof id === "string")) {
    throw new TypeError("questionIds must be an array of strings");
  }
  if (questionIds.length === 0) return [];
  const { rows } = await db.query(LATEST_ATTEMPTS_SQL, [userId, questionIds]);
  return rows.map((r) => ({
    questionId: r.question_id,
    domain: r.domain,
    correct: r.correct,
    attemptedAt: r.attempted_at,
  }));
}

// -------------------------------------------------------------------- writes

/** @param {{ rowCount: number | null }} res @param {string} what */
function exactlyOne(res, what) {
  if (res.rowCount !== 1) throw new Error(`${what}: expected one row, changed ${res.rowCount}`);
}

/**
 * The creating write of a session: version and expiry as the plan says.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @param {{ mode: string, courseId: string, domainId: string | null, filter: string, status: string,
 *   version: number, expiresAt: Date }} session the plan's `session`
 * @param {string} bankVersion
 * @returns {Promise<string>} the new session's id
 */
export async function insertSession(db, userId, session, bankVersion) {
  const { rows } = await db.query(
    `INSERT INTO academy_session
       (user_id, mode, course_id, domain_id, filter, status, version, bank_version, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING id`,
    [
      userId,
      session.mode,
      session.courseId,
      session.domainId,
      session.filter,
      session.status,
      session.version,
      bankVersion,
      session.expiresAt,
    ],
  );
  if (rows.length !== 1 || typeof rows[0].id !== "string") throw new Error("insert session: no id returned");
  return rows[0].id;
}

/**
 * The items of a new session, in one statement.
 *
 * @param {Queryable} db
 * @param {string} sessionId
 * @param {Array<{ position: number, questionId: string, questionRevision: string, contentMac: string,
 *   optionOrder: string[] }>} items the plan's `items`
 */
export async function insertItems(db, sessionId, items) {
  if (items.length === 0) throw new TypeError("a session needs at least one item");
  /** @type {any[]} */
  const params = [sessionId];
  const tuples = items.map((item) => {
    const base = params.length;
    params.push(item.position, item.questionId, item.questionRevision, item.contentMac, item.optionOrder);
    return `($1, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`;
  });
  const res = await db.query(
    `INSERT INTO academy_session_item
       (session_id, position, question_id, question_revision, content_mac, option_order)
     VALUES ${tuples.join(", ")}`,
    params,
  );
  if (res.rowCount !== items.length)
    throw new Error(`insert items: wrote ${res.rowCount} of ${items.length}`);
}

/**
 * The receipt of an accepted start. `created_at` is the time of the insert (the
 * column default, clock_timestamp()), which orders the receipts of a session.
 *
 * @param {Queryable} db
 * @param {{ userId: string, startKey: string, startHash: string, sessionId: string, resumed: boolean }} receipt
 */
export async function insertStartReceipt(db, { userId, startKey, startHash, sessionId, resumed }) {
  exactlyOne(
    await db.query(
      `INSERT INTO academy_session_start (user_id, start_key, start_hash, session_id, resumed)
       VALUES ($1, $2, $3, $4, $5)`,
      [userId, startKey, startHash, sessionId, resumed],
    ),
    "insert start receipt",
  );
}

/**
 * Recording another resumed receipt deletes the oldest ones so that, with the new
 * one, at most MAX_RESUMED_RECEIPTS remain ("Resumed starts keep at most 20
 * receipts per session"). "Oldest" is the order `(created_at, start_key)`
 * ([AM-1]), which is total within a session. The creating receipt is not
 * `resumed`, so it is never a candidate.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @param {string} sessionId
 */
export async function trimResumedReceipts(db, userId, sessionId) {
  await db.query(
    `DELETE FROM academy_session_start
      WHERE session_id = $1 AND user_id = $2 AND resumed
        AND (created_at, start_key) NOT IN (
              SELECT created_at, start_key FROM academy_session_start
               WHERE session_id = $1 AND user_id = $2 AND resumed
               ORDER BY created_at DESC, start_key DESC
               LIMIT $3)`,
    [sessionId, userId, MAX_RESUMED_RECEIPTS - 1],
  );
}

/**
 * Claims the day's quota in one statement: the counters are raised only if the
 * result stays within both caps, so that the check and the claim cannot be
 * separated by a concurrent claim. The caller has judged the caps already (the
 * policy); this is the claim that cannot be overtaken.
 *
 * @param {Queryable} db
 * @param {{ userId: string, day: string, channel: string, sessions: number, items: number,
 *   caps: { sessions: number, items: number } }} claim
 * @returns {Promise<boolean>} false: a cap would be passed, nothing was claimed
 */
export async function claimQuota(db, { userId, day, channel, sessions, items, caps }) {
  if (sessions > caps.sessions || items > caps.items) return false;
  const res = await db.query(
    `INSERT INTO academy_session_quota AS q (user_id, day, channel, sessions, items)
     VALUES ($1, $2::date, $3, $4, $5)
     ON CONFLICT (user_id, day, channel) DO UPDATE
        SET sessions = q.sessions + EXCLUDED.sessions, items = q.items + EXCLUDED.items
      WHERE q.sessions + EXCLUDED.sessions <= $6 AND q.items + EXCLUDED.items <= $7`,
    [userId, day, channel, sessions, items, caps.sessions, caps.items],
  );
  return res.rowCount === 1;
}

/**
 * The attempt of a first answer: the row `recordUserAttempt` records, with the
 * time of the insert as `attempted_at`.
 *
 * @param {Queryable} db
 * @param {{ userId: string, questionId: string, domain: string, correct: boolean }} attempt
 * @returns {Promise<string>} the attempt's id
 */
export async function insertAttempt(db, { userId, questionId, domain, correct }) {
  const { rows } = await db.query(
    `INSERT INTO attempts (user_id, question_id, domain, correct, attempted_at)
     VALUES ($1, $2, $3, $4, clock_timestamp())
     RETURNING id`,
    [userId, questionId, domain, correct],
  );
  if (rows.length !== 1 || typeof rows[0].id !== "string") throw new Error("insert attempt: no id returned");
  return rows[0].id;
}

/**
 * The first answer to a pending item. `answered_at` is the time of its attempt.
 * Touches the item only while it is still pending.
 *
 * @param {Queryable} db
 * @param {{ sessionId: string, position: number, selectedOptionId: string, correct: boolean, attemptId: string,
 *   answeredVia: string, clientId?: string | null, actionKey: string, actionHash: string }} write
 *   `clientId` is the OAuth client of an answer given over MCP; null (the default) for the web.
 */
export async function answerItem(
  db,
  {
    sessionId,
    position,
    selectedOptionId,
    correct,
    attemptId,
    answeredVia,
    clientId = null,
    actionKey,
    actionHash,
  },
) {
  // The web statement is the one it always was, byte for byte (tests/session-flag-off-identity.test.mjs pins it);
  // only an answer that carries an OAuth client takes the second.
  const base = [
    sessionId,
    position,
    selectedOptionId,
    correct,
    attemptId,
    answeredVia,
    actionKey,
    actionHash,
  ];
  exactlyOne(
    clientId === null
      ? await db.query(
          `UPDATE academy_session_item
          SET selected_option_id = $3, correct = $4, attempt_id = $5,
              answered_at = (SELECT attempted_at FROM attempts WHERE id = $5),
              answered_via = $6, action_key = $7, action_hash = $8
        WHERE session_id = $1 AND position = $2 AND selected_option_id IS NULL AND skipped_at IS NULL`,
          base,
        )
      : await db.query(
          `UPDATE academy_session_item
          SET selected_option_id = $3, correct = $4, attempt_id = $5,
              answered_at = (SELECT attempted_at FROM attempts WHERE id = $5),
              answered_via = $6, action_key = $7, action_hash = $8, client_id = $9
        WHERE session_id = $1 AND position = $2 AND selected_option_id IS NULL AND skipped_at IS NULL`,
          [...base, clientId],
        ),
    "answer item",
  );
}

/**
 * A skip: no attempt, no selected option. Touches the item only while pending.
 *
 * @param {Queryable} db
 * @param {{ sessionId: string, position: number, skippedAt: Date, actionKey: string, actionHash: string }} write
 */
export async function skipItem(db, { sessionId, position, skippedAt, actionKey, actionHash }) {
  exactlyOne(
    await db.query(
      `UPDATE academy_session_item
          SET skipped_at = $3, action_key = $4, action_hash = $5
        WHERE session_id = $1 AND position = $2 AND selected_option_id IS NULL AND skipped_at IS NULL`,
      [sessionId, position, skippedAt, actionKey, actionHash],
    ),
    "skip item",
  );
}

/**
 * The columns of a write that advances or ends a session: the policy's
 * SessionAfter. A finished session carries its finish time and its three score
 * columns, an active one none of them, which migration 1755900000000 also
 * enforces ([AM-12]); a combination that cannot be stored is a wrong call and
 * throws before it reaches the database. The row is touched only at the version
 * the caller read and only while it is stored `active`.
 *
 * @param {Queryable} db
 * @param {{ userId: string, sessionId: string, expectedVersion: number,
 *   after: { status: string, finishedReason: string | null, version: number, expiresAt: Date,
 *   finishedAt: Date | null, score: { correct: number, denominator: number, withdrawn: number } | null } }} write
 */
export async function updateSession(db, { userId, sessionId, expectedVersion, after }) {
  const finished = after.status === "finished";
  if (after.status !== "active" && !finished) throw new TypeError(`unknown status ${after.status}`);
  const complete = after.finishedReason !== null && after.finishedAt !== null && after.score !== null;
  const empty = after.finishedReason === null && after.finishedAt === null && after.score === null;
  if (finished ? !complete : !empty) {
    throw new TypeError("a finished session carries its reason, time and score, an active one none of them");
  }
  if (after.score !== null) {
    const { correct, denominator, withdrawn } = after.score;
    if (
      ![correct, denominator, withdrawn].every((n) => Number.isInteger(n) && n >= 0) ||
      correct > denominator
    ) {
      throw new TypeError("a score is non-negative integers with correct not above the denominator");
    }
  }
  if (!Number.isInteger(after.version) || after.version !== expectedVersion + 1) {
    throw new TypeError("a stored change raises the version by one");
  }
  exactlyOne(
    await db.query(
      `UPDATE academy_session
          SET status = $4, finished_reason = $5, version = $6, expires_at = $7, finished_at = $8,
              score_correct = $9, score_denominator = $10, withdrawn_count = $11, updated_at = now()
        WHERE id = $1 AND user_id = $2 AND version = $3 AND status = 'active'`,
      [
        sessionId,
        userId,
        expectedVersion,
        after.status,
        after.finishedReason,
        after.version,
        after.expiresAt,
        after.finishedAt,
        after.score === null ? null : after.score.correct,
        after.score === null ? null : after.score.denominator,
        after.score === null ? null : after.score.withdrawn,
      ],
    ),
    "update session",
  );
}

// ---------------------------------------------------------------------- purge

/**
 * The bounds and the ages of one purge ("Implementation clarifications", line 6): at most 20 sessions and
 * 500 quota rows; a session is purgeable more than 90 days after it finished (any reason but expiry) or
 * after its `expires_at` (finished as expired, or still stored active); the redundant `expires_at` bound of
 * 60 days lets one index serve both branches; a quota row is purgeable when its day is more than two UTC
 * days old.
 */
export const PURGE = Object.freeze({
  sessions: 20,
  quotaRows: 500,
  retentionDays: 90,
  redundantExpiryDays: 60,
  quotaDays: 2,
});
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The cutoffs of a purge at `now`, as the parameters of its statements. A row is purgeable when its time is
 * strictly before the cutoff, so "more than 90 days old" is exclusive of exactly 90 days.
 *
 * @param {Date} now
 * @returns {{ retention: Date, redundant: Date, quotaDay: string }}
 */
export function purgeCutoffs(now) {
  const t = now.getTime();
  const today = Date.parse(`${utcDay(now)}T00:00:00.000Z`);
  return {
    retention: new Date(t - PURGE.retentionDays * DAY_MS),
    redundant: new Date(t - PURGE.redundantExpiryDays * DAY_MS),
    quotaDay: new Date(today - PURGE.quotaDays * DAY_MS).toISOString().slice(0, 10),
  };
}

/**
 * The predicate of a purgeable session, over `$1` (the retention cutoff) and `$2` (the redundant cutoff).
 * The two kinds do not overlap: `expires_at` alone never makes purgeable a session finished for another
 * reason than expiry. An unfinished `mock_exam` row is purgeable only where the mock policy is on
 * (`includeUnfinishedMocks`, A7-D8): then, like any session stored `active`, 90 days after its `expires_at`,
 * removed without being finalized and with no attempt written. Without the policy (the default, and the A4
 * image) it is never purgeable.
 *
 * @param {boolean} includeUnfinishedMocks
 */
const purgeable = (includeUnfinishedMocks) => `(
        (status = 'finished' AND finished_reason <> 'expired' AND finished_at < $1)
     OR ((status = 'active' OR (status = 'finished' AND finished_reason = 'expired')) AND expires_at < $1)
      )
      AND expires_at < $2${
        includeUnfinishedMocks
          ? ``
          : `
      AND NOT (status = 'active' AND mode = 'mock_exam')`
      }`;
const PURGEABLE = purgeable(false);

/** @param {boolean} excluding */
const notThe = (excluding) => (excluding ? ` AND id <> $3::uuid` : ``);

/**
 * (i) The owners of at most 20 purgeable sessions, read without a lock. Exported as text so that a test can
 * ask the planner about exactly this statement.
 *
 * @param {boolean} excluding a session id is excluded (`$3`)
 * @param {boolean} [includeUnfinishedMocks] the mock policy is on: an unfinished mock is purgeable (A7-D8)
 */
export const purgeOwnersSql = (excluding, includeUnfinishedMocks = false) => `SELECT DISTINCT user_id FROM (
    SELECT user_id FROM academy_session
     WHERE ${includeUnfinishedMocks ? purgeable(true) : PURGEABLE}${notThe(excluding)}
     ORDER BY expires_at, id
     LIMIT ${PURGE.sessions}) q`;

/** (ii) The owners' "user" rows, FOR KEY SHARE SKIP LOCKED, in a statement of their own. */
export const PURGE_LOCK_USERS_SQL = `SELECT id FROM "user" WHERE id = ANY($1::text[]) ORDER BY id FOR KEY SHARE SKIP LOCKED`;

/**
 * (iii) At most 20 purgeable sessions of the owners now held (the last parameter), FOR UPDATE SKIP LOCKED.
 *
 * @param {boolean} excluding
 * @param {boolean} [includeUnfinishedMocks]
 */
export const purgeSelectSql = (excluding, includeUnfinishedMocks = false) => `SELECT id FROM academy_session
     WHERE user_id = ANY($${excluding ? 4 : 3}::text[]) AND ${includeUnfinishedMocks ? purgeable(true) : PURGEABLE}${notThe(excluding)}
     ORDER BY expires_at, id
     LIMIT ${PURGE.sessions}
       FOR UPDATE SKIP LOCKED`;

/** The stale quota rows, at most 500, FOR UPDATE SKIP LOCKED: rows that a deletion holds are left alone. */
export const PURGE_QUOTA_SELECT_SQL = `SELECT user_id, day::text AS day, channel FROM academy_session_quota
     WHERE day < $1::date
     ORDER BY day
     LIMIT ${PURGE.quotaRows}
       FOR UPDATE SKIP LOCKED`;

/**
 * One purge on a client inside its own transaction (store.withWriteTransactionOnce): the owners, their
 * "user" rows, their purgeable sessions (receipts and items cascade), the stale quota rows. The order of
 * the locks is the design's ([AM-13]): a session is locked only after its owner's "user" row is held, and
 * the sessions of an owner whose row is held by a deletion are left to a later purge.
 *
 * @param {Queryable} db
 * @param {{ now: Date, excludeSessionId?: string | null, includeUnfinishedMocks?: boolean }} options
 *   `excludeSessionId`: the session that a replayed start returned, which the purge leaves alone;
 *   `includeUnfinishedMocks`: the mock policy is on, so an unfinished mock 90 days past its `expires_at` goes too
 * @returns {Promise<{ sessions: number, quotaRows: number }>} what this purge removed
 */
export async function purgeStale(db, { now, excludeSessionId = null, includeUnfinishedMocks = false }) {
  const cut = purgeCutoffs(now);
  const excluding = excludeSessionId !== null && excludeSessionId !== undefined;
  /** @type {any[]} */
  const exclusion = excluding ? [excludeSessionId] : [];

  const owners = await db.query(purgeOwnersSql(excluding, includeUnfinishedMocks), [
    cut.retention,
    cut.redundant,
    ...exclusion,
  ]);
  let sessions = 0;
  if (owners.rows.length > 0) {
    const held = await db.query(PURGE_LOCK_USERS_SQL, [owners.rows.map((/** @type {any} */ r) => r.user_id)]);
    if (held.rows.length > 0) {
      const chosen = await db.query(purgeSelectSql(excluding, includeUnfinishedMocks), [
        cut.retention,
        cut.redundant,
        ...exclusion,
        held.rows.map((/** @type {any} */ r) => r.id),
      ]);
      if (chosen.rows.length > 0) {
        const ids = chosen.rows.map((/** @type {any} */ r) => r.id);
        const res = await db.query(`DELETE FROM academy_session WHERE id = ANY($1::uuid[])`, [ids]);
        // The rows are locked by this transaction: every one of them goes.
        if (res.rowCount !== ids.length)
          throw new Error(`purge: removed ${res.rowCount} of ${ids.length} sessions`);
        sessions = ids.length;
      }
    }
  }

  let quotaRows = 0;
  const stale = await db.query(PURGE_QUOTA_SELECT_SQL, [cut.quotaDay]);
  if (stale.rows.length > 0) {
    const res = await db.query(
      `DELETE FROM academy_session_quota
        WHERE (user_id, day, channel) IN (SELECT * FROM unnest($1::text[], $2::date[], $3::text[]))`,
      [
        stale.rows.map((/** @type {any} */ r) => r.user_id),
        stale.rows.map((/** @type {any} */ r) => r.day),
        stale.rows.map((/** @type {any} */ r) => r.channel),
      ],
    );
    if (res.rowCount !== stale.rows.length) {
      throw new Error(`purge: removed ${res.rowCount} of ${stale.rows.length} quota rows`);
    }
    quotaRows = stale.rows.length;
  }
  return { sessions, quotaRows };
}
