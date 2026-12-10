/**
 * The database layer of the mock-exam policy (issue #710, proposal A7, PR1): the SQL that store.mjs does not have,
 * behind functions that take a client. It decides nothing: mock-policy.mjs says what to write, mock-service.mjs
 * orders the calls inside the transaction and the locks of store.mjs. The locks, the transactions, the receipts of
 * a start, the session and quota rows, the attempt insert of a first answer and the purge are store.mjs's and are
 * reused as they are.
 *
 * The same conventions: every statement is parameterised; a column that a read did not return maps to
 * `undefined`, never to `null`; a statement that must touch exactly one row and touches none throws.
 *
 * The clock. A mock's deadline is judged on the database clock, read AFTER the session lock (`databaseNow`), so a
 * late request cannot be let through by a clock that was read before it waited for a lock. `clock_timestamp()` is
 * the real time, unlike `now()`, which is the start of the transaction.
 */

/**
 * @typedef {import("./store.mjs").Queryable} Queryable
 */

/** @param {{ rowCount: number | null }} res @param {string} what */
function exactlyOne(res, what) {
  if (res.rowCount !== 1) throw new Error(`${what}: expected one row, changed ${res.rowCount}`);
}

/**
 * The database clock at this moment, to the millisecond (what a JavaScript Date holds, rounded down).
 *
 * @param {Queryable} db
 * @returns {Promise<Date>}
 */
export async function databaseNow(db) {
  const { rows } = await db.query(`SELECT clock_timestamp() AS now`);
  if (rows.length !== 1 || !(rows[0].now instanceof Date) || !Number.isFinite(rows[0].now.getTime())) {
    throw new Error("database clock: no answer");
  }
  return rows[0].now;
}

/**
 * @param {any} row an item with the `attempted_at` of its attempt
 */
export function mockItemFromRow(row) {
  return {
    position: row.position,
    questionId: row.question_id,
    questionRevision: row.question_revision,
    contentMac: row.content_mac,
    optionOrder: row.option_order,
    domainId: row.domain_id,
    flagged: row.flagged,
    selectedOptionId: row.selected_option_id,
    correct: row.correct,
    attemptedAt: row.attempted_at,
    skippedAt: row.skipped_at,
    actionKey: row.action_key,
    actionHash: row.action_hash,
    finalizedWithdrawn: row.finalized_withdrawn,
  };
}

/**
 * Every item of a mock session in position order, each with the `attempted_at` of its attempt (null until the
 * finalization links one). An empty answer is returned as it is: the policy refuses it.
 *
 * @param {Queryable} db
 * @param {string} sessionId
 */
export async function readMockItems(db, sessionId) {
  const { rows } = await db.query(
    `SELECT i.position, i.question_id, i.question_revision, i.content_mac, i.option_order, i.domain_id, i.flagged,
            i.selected_option_id, i.correct, a.attempted_at, i.skipped_at, i.action_key, i.action_hash,
            i.finalized_withdrawn
       FROM academy_session_item i
       LEFT JOIN attempts a ON a.id = i.attempt_id
      WHERE i.session_id = $1
      ORDER BY i.position`,
    [sessionId],
  );
  return rows.map(mockItemFromRow);
}

/**
 * The items of a new mock, in one statement, with their domains.
 *
 * @param {Queryable} db
 * @param {string} sessionId
 * @param {Array<{ position: number, questionId: string, questionRevision: string, contentMac: string,
 *   optionOrder: string[], domainId: string }>} items the plan's `items`
 */
export async function insertMockItems(db, sessionId, items) {
  if (items.length === 0) throw new TypeError("a mock needs at least one item");
  /** @type {any[]} */
  const params = [sessionId];
  const tuples = items.map((item) => {
    const base = params.length;
    params.push(
      item.position,
      item.questionId,
      item.questionRevision,
      item.contentMac,
      item.optionOrder,
      item.domainId,
    );
    return `($1, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`;
  });
  const res = await db.query(
    `INSERT INTO academy_session_item
       (session_id, position, question_id, question_revision, content_mac, option_order, domain_id)
     VALUES ${tuples.join(", ")}`,
    params,
  );
  if (res.rowCount !== items.length)
    throw new Error(`insert mock items: wrote ${res.rowCount} of ${items.length}`);
}

/**
 * The receipt of an action key in this session, or null: looked up, there is none. The caller holds the session
 * lock, so the receipt cannot appear meanwhile.
 *
 * @param {Queryable} db
 * @param {string} sessionId
 * @param {string} actionKey
 * @returns {Promise<{ hash: string, position: number, resultingVersion: number } | null>}
 */
export async function readActionReceipt(db, sessionId, actionKey) {
  const { rows } = await db.query(
    `SELECT action_hash, position, resulting_version FROM academy_session_action
      WHERE session_id = $1 AND action_key = $2`,
    [sessionId, actionKey],
  );
  if (rows.length === 0) return null;
  return {
    hash: rows[0].action_hash,
    position: rows[0].position,
    resultingVersion: rows[0].resulting_version,
  };
}

/**
 * @param {Queryable} db
 * @param {{ sessionId: string, actionKey: string, actionHash: string, position: number, resultingVersion: number }} receipt
 */
export async function insertActionReceipt(
  db,
  { sessionId, actionKey, actionHash, position, resultingVersion },
) {
  exactlyOne(
    await db.query(
      `INSERT INTO academy_session_action (session_id, action_key, action_hash, position, resulting_version)
       VALUES ($1, $2, $3, $4, $5)`,
      [sessionId, actionKey, actionHash, position, resultingVersion],
    ),
    "insert action receipt",
  );
}

/**
 * The state of one item after an accepted action: its selection, the stored outcome and its flag. `answered_at`
 * is the time of the answer (cleared with the selection; a flag or an unflag leaves it where it was); no attempt is written here.
 *
 * @param {Queryable} db
 * @param {{ sessionId: string, position: number, selectedOptionId: string | null, correct: boolean | null,
 *   flagged: boolean }} write
 */
export async function applyMockAction(db, { sessionId, position, selectedOptionId, correct, flagged }) {
  if ((selectedOptionId === null) !== (correct === null)) {
    throw new TypeError("a selection and its stored outcome go together");
  }
  exactlyOne(
    await db.query(
      `UPDATE academy_session_item
          SET selected_option_id = $3, correct = $4, flagged = $5,
              answered_at = CASE WHEN $3::varchar IS NULL THEN NULL
                                 WHEN selected_option_id IS NOT DISTINCT FROM $3::varchar THEN answered_at
                                 ELSE clock_timestamp() END,
              answered_via = CASE WHEN $3::varchar IS NULL THEN NULL ELSE 'web' END
        WHERE session_id = $1 AND position = $2 AND attempt_id IS NULL`,
      [sessionId, position, selectedOptionId, correct, flagged],
    ),
    "apply mock action",
  );
}

/**
 * The write that advances or ends a mock session: the version, and for a finish the status, reason, time and the
 * three score columns. `expires_at` is NOT in it: no write moves the deadline of a mock. The row is touched only
 * at the version the caller read and only while it is stored `active`, so a second finalization of one session
 * changes nothing and fails here, before any attempt is written.
 *
 * @param {Queryable} db
 * @param {{ userId: string, sessionId: string, expectedVersion: number,
 *   after: { status: string, finishedReason: string | null, version: number,
 *   finishedAt: Date | null, score: { correct: number, denominator: number, withdrawn: number } | null } }} write
 */
export async function updateMockSession(db, { userId, sessionId, expectedVersion, after }) {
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
          SET status = $4, finished_reason = $5, version = $6, finished_at = $7,
              score_correct = $8, score_denominator = $9, withdrawn_count = $10, updated_at = now()
        WHERE id = $1 AND user_id = $2 AND version = $3 AND status = 'active' AND mode = 'mock_exam'`,
      [
        sessionId,
        userId,
        expectedVersion,
        after.status,
        after.finishedReason,
        after.version,
        after.finishedAt,
        after.score === null ? null : after.score.correct,
        after.score === null ? null : after.score.denominator,
        after.score === null ? null : after.score.withdrawn,
      ],
    ),
    "update mock session",
  );
}

/**
 * Writes a finalization plan (mock-policy.mjs, planMockFinalization) in the caller's transaction, after the
 * session lock. The session is updated FIRST, with its `status = 'active'` and version guard, so that a session
 * that was already finalized fails before a single attempt exists; then the attempts (one insert, ids assigned by
 * the caller so each answered item can be linked to its own), then the items: the attempt of each answered one,
 * the mark of each unanswered one.
 *
 * @param {Queryable} db
 * @param {{ userId: string, sessionId: string, expectedVersion: number, plan: import("./mock-policy.mjs").MockFinalization,
 *   attemptIds: string[] }} write `attemptIds[n]` is the id of `plan.attempts[n]`
 */
export async function writeFinalization(db, { userId, sessionId, expectedVersion, plan, attemptIds }) {
  if (attemptIds.length !== plan.attempts.length) throw new TypeError("one attempt id per planned attempt");
  await updateMockSession(db, { userId, sessionId, expectedVersion, after: plan.session });

  if (plan.attempts.length > 0) {
    const res = await db.query(
      `INSERT INTO attempts (id, user_id, question_id, domain, correct, attempted_at)
       SELECT t.id, $1, t.question_id, t.domain, t.correct, $6::timestamptz
         FROM unnest($2::uuid[], $3::text[], $4::text[], $5::boolean[]) AS t(id, question_id, domain, correct)`,
      [
        userId,
        attemptIds,
        plan.attempts.map((a) => a.questionId),
        plan.attempts.map((a) => a.domain),
        plan.attempts.map((a) => a.correct),
        plan.instant,
      ],
    );
    if (res.rowCount !== plan.attempts.length) {
      throw new Error(`finalization: wrote ${res.rowCount} of ${plan.attempts.length} attempts`);
    }
  }

  const linked = plan.attempts.flatMap((a, n) =>
    a.linked ? [{ position: a.position, id: attemptIds[n] }] : [],
  );
  if (linked.length > 0) {
    const res = await db.query(
      `UPDATE academy_session_item i
          SET attempt_id = t.attempt_id
         FROM unnest($2::int[], $3::uuid[]) AS t(position, attempt_id)
        WHERE i.session_id = $1 AND i.position = t.position AND i.selected_option_id IS NOT NULL
          AND i.attempt_id IS NULL`,
      [sessionId, linked.map((l) => l.position), linked.map((l) => l.id)],
    );
    if (res.rowCount !== linked.length)
      throw new Error(`finalization: linked ${res.rowCount} of ${linked.length} items`);
  }

  if (plan.marks.length > 0) {
    const res = await db.query(
      `UPDATE academy_session_item i
          SET finalized_withdrawn = t.withdrawn
         FROM unnest($2::int[], $3::boolean[]) AS t(position, withdrawn)
        WHERE i.session_id = $1 AND i.position = t.position AND i.selected_option_id IS NULL`,
      [sessionId, plan.marks.map((m) => m.position), plan.marks.map((m) => m.withdrawn)],
    );
    if (res.rowCount !== plan.marks.length)
      throw new Error(`finalization: marked ${res.rowCount} of ${plan.marks.length} items`);
  }
}
