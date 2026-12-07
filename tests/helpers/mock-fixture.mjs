/**
 * Shared fixtures of the mock-exam tests (issue #710, proposal A7, PR1): synthetic courses with a mock block, banks
 * built from them, a clock the tests control, and a dump of every row a learner owns in the six tables, with xmin,
 * so that "no write" can be asserted as "no row version moved". Synthetic data only; no real question.
 */
import { createSessionService } from "../../server/academy/session/service.mjs";
import { bankOf, dumpDb, lcg, question } from "./session-fixture.mjs";

const LETTERS = ["a", "b", "c", "d"];

/**
 * A course of the catalogue with a mock block, and its questions.
 *
 * @param {string} id
 * @param {Array<{ need: number, bank: number }>} domains the quota and the number of eligible questions of each
 * @param {{ timeLimitMinutes?: number, questionCount?: number, keyShift?: number }} [options] `questionCount`
 *   defaults to the sum of the quotas; `keyShift` moves every key that many letters on (a bank that differs from
 *   another only in its keys)
 */
export function mockCourse(id, domains, { timeLimitMinutes = 60, questionCount, keyShift = 0 } = {}) {
  const sum = domains.reduce((n, d) => n + d.need, 0);
  const questions = domains.flatMap((d, di) =>
    Array.from({ length: d.bank }, (_, n) =>
      question(
        `q-${id}-d${di + 1}-${String(n).padStart(2, "0")}`,
        `domain-${di + 1}`,
        id,
        LETTERS[(n + di + keyShift) % 4],
      ),
    ),
  );
  return {
    catalog: {
      id,
      title: `Course ${id}`,
      publishedQuestionCount: questions.length,
      available: questions.length > 0,
      mock: {
        questionCount: questionCount ?? sum,
        timeLimitMinutes,
        discloseBankSize: true,
        domains: domains.map((d, di) => ({
          id: `domain-${di + 1}`,
          title: `Domain ${di + 1}`,
          weight: Math.round(100 / domains.length),
          mockQuestions: d.need,
          objectives: [{ id: "alpha", title: "Alpha" }],
        })),
      },
    },
    questions,
  };
}

/** @param {ReturnType<typeof mockCourse>[]} courses */
export const mockBankOf = (courses) =>
  bankOf(
    courses.flatMap((c) => c.questions),
    courses.map((c) => c.catalog),
  );

/** The course of most tests: three domains with quotas 3, 2, 2 out of banks of 6, 5, 4; a ten minute limit. */
export const courseM = (options = {}) =>
  mockCourse(
    "course-m",
    [
      { need: 3, bank: 6 },
      { need: 2, bank: 5 },
      { need: 2, bank: 4 },
    ],
    { timeLimitMinutes: 10, ...options },
  );

/** The key of a question of `courseM`, written out from the fixture rule (not read from a bank). */
export const keyOf = (/** @type {string} */ questionId, keyShift = 0) => {
  const m = /^q-course-m-d(\d)-(\d\d)$/.exec(questionId);
  if (!m) throw new Error(`not a course-m question: ${questionId}`);
  return LETTERS[(Number(m[2]) + Number(m[1]) - 1 + keyShift) % 4];
};

/** A mock service on a pool, with the policy on and a seeded source of randomness. */
export const mockService = (/** @type {any} */ pool, /** @type {any} */ bank, over = {}) =>
  createSessionService({ pool, bank, mockEnabled: true, mockRandom: lcg(11), random: lcg(7), ...over });

/** The body of a mock start. */
export const startMock = (key, courseId = "course-m", over = {}) => ({
  idempotencyKey: key,
  courseId,
  mode: "mock_exam",
  ...over,
});

/**
 * The body of an action on the item at `position` of a snapshot's `items`, with the question named by the
 * snapshot's current item or by `questionId`.
 */
export const act = (
  /** @type {any} */ snap,
  /** @type {string} */ action,
  /** @type {string} */ key,
  /** @type {{ questionId: string, questionRevision: string }} */ item,
  /** @type {any} */ over = {},
) => ({
  sessionId: snap.sessionId,
  expectedSessionVersion: snap.sessionVersion,
  questionId: item.questionId,
  questionRevision: item.questionRevision,
  action,
  ...(action === "answer" ? { optionId: over.optionId ?? "a" } : {}),
  idempotencyKey: key,
  ...over,
});

/**
 * Every row a learner owns in the six tables with xmin: equal dumps mean nothing was written.
 *
 * @param {import("pg").Pool} pool
 * @param {string} userId
 */
export async function dumpAll(pool, userId) {
  const base = await dumpDb(pool, userId);
  const action = (
    await pool.query(
      `SELECT a.xmin::text AS xmin, a.* FROM academy_session_action a JOIN academy_session s ON s.id = a.session_id
        WHERE s.user_id = $1 ORDER BY a.session_id, a.action_key`,
      [userId],
    )
  ).rows;
  return { ...base, action };
}

/**
 * Sets the deadline of a session to `ms` milliseconds from the database clock (negative: in the past).
 *
 * @param {import("pg").Pool} pool
 * @param {string} sessionId
 * @param {number} ms
 */
export const setDeadline = (pool, sessionId, ms) =>
  pool.query(
    `UPDATE academy_session
        SET expires_at = date_trunc('milliseconds', clock_timestamp()) + ($2 || ' milliseconds')::interval
      WHERE id = $1`,
    [sessionId, String(ms)],
  );

/** The six statements' worth of rows a test most often reads. */
export const rowsOf = {
  sessions: async (/** @type {import("pg").Pool} */ pool, /** @type {string} */ userId) =>
    (await pool.query(`SELECT * FROM academy_session WHERE user_id = $1 ORDER BY created_at`, [userId])).rows,
  items: async (/** @type {import("pg").Pool} */ pool, /** @type {string} */ sessionId) =>
    (
      await pool.query(`SELECT * FROM academy_session_item WHERE session_id = $1 ORDER BY position`, [
        sessionId,
      ])
    ).rows,
  attempts: async (/** @type {import("pg").Pool} */ pool, /** @type {string} */ userId) =>
    (
      await pool.query(`SELECT * FROM attempts WHERE user_id = $1 ORDER BY attempted_at, question_id`, [
        userId,
      ])
    ).rows,
  actions: async (/** @type {import("pg").Pool} */ pool, /** @type {string} */ sessionId) =>
    (await pool.query(`SELECT * FROM academy_session_action WHERE session_id = $1`, [sessionId])).rows,
};
