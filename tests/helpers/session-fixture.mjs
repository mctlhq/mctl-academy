/**
 * Shared fixtures of the practice-session store and service tests (issue #707,
 * slice 1d): a small question bank with keys on different letters, learners,
 * seeded sessions in any state, a dump of every row a learner owns (with xmin, so
 * that "no write" can be asserted as "no row version moved"), a pool that records
 * its statements, and the fault triggers. Synthetic data only; the secret is a
 * literal fake one.
 */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { loadQuestionBank } from "../../server/academy/session/question-bank.mjs";
import { FIXTURE_CATALOG, writeGeneratedFixture } from "./academy-generated-fixture.mjs";

export const SECRET = "t1d-literal-secret-not-for-production-0123456789abcdef";
export { FIXTURE_CATALOG };

/** The key of each question, written out; keys sit on different letters so a grade cannot match by accident. */
export const KEY_OF = {
  "q-p-a1": "a",
  "q-p-a2": "b",
  "q-p-a3": "c",
  "q-p-b1": "d",
  "q-p-b2": "b",
  "q-p-b3": "c",
};
const LETTERS = ["a", "b", "c", "d"];

/** A question with four options, two sources and markers that must never leak before an answer. */
export const question = (id, domain, courseId = "course-one", correctId = KEY_OF[id] ?? "a") => ({
  id,
  course_id: courseId,
  domain,
  objective: `${domain}/alpha`,
  objectiveTitle: "Alpha",
  stem: `STEM ${id}`,
  sources: ["one", "two"].map((n) => ({
    title: `SRC-TITLE ${id} ${n}`,
    url: `https://example.test/${id}/${n}`,
    excerpt: `EXCERPT ${id} ${n}`,
  })),
  options: LETTERS.map((optionId) => ({
    id: optionId,
    text: `TEXT ${id} ${optionId}`,
    correct: optionId === correctId,
    explanation: `EXPLAIN ${id} ${optionId}`,
  })),
});

/** course-one lists domain-1 ("First") and domain-2 ("Second"); course-two lists domain-1 and holds nothing. */
export const BUNDLE = () => [
  question("q-p-a1", "domain-1"),
  question("q-p-a2", "domain-1"),
  question("q-p-a3", "domain-1"),
  question("q-p-b1", "domain-2"),
  question("q-p-b2", "domain-2"),
  question("q-p-b3", "domain-2"),
];
/** 60 questions of course-one, domain-1, ids `q-big-00` to `q-big-59`, keys cycling a b c d. */
export const BIG_BUNDLE = () =>
  Array.from({ length: 60 }, (_, n) =>
    question(`q-big-${String(n).padStart(2, "0")}`, "domain-1", "course-one", LETTERS[n % 4]),
  );

const scratch = [];
export const cleanBanks = () => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
};
/** @param {any[]} bundle @param {any[]} [catalog] */
export function bankOf(bundle, catalog = FIXTURE_CATALOG) {
  const dir = writeGeneratedFixture({ bundle, catalog });
  scratch.push(dir);
  return loadQuestionBank({ dir, secret: SECRET });
}
/** The bundle with some questions gone. */
export const without = (...ids) => bankOf(BUNDLE().filter((q) => !ids.includes(q.id)));
/** The same question with a reworded stem: the public revision moves. */
export const revised = (id) =>
  bankOf(BUNDLE().map((q) => (q.id === id ? { ...q, stem: `${q.stem} (edited)` } : q)));
/** The same question with the key moved to the next letter: only the keyed MAC moves. */
export const rekeyed = (id) =>
  bankOf(
    BUNDLE().map((q) =>
      q.id === id
        ? {
            ...q,
            options: q.options.map((o) => ({
              ...o,
              correct: o.id === LETTERS[(LETTERS.indexOf(KEY_OF[id]) + 1) % 4],
            })),
          }
        : q,
    ),
  );

/** A deterministic [0, 1) source. */
export function lcg(seed = 1) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

export const NOW = new Date("2026-12-10T12:00:00.000Z");
export const DAY = 24 * 60 * 60 * 1000;
export const key = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const sid = (n) => `bbbbbbbb-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A controllable clock. */
export function clockAt(date = NOW) {
  const c = { date, now: () => new Date(c.date.getTime()) };
  return c;
}

/** @param {import("pg").Pool} pool @returns {Promise<string>} */
export async function newUser(pool) {
  const id = randomUUID();
  await pool.query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [id],
  );
  return id;
}

/** Every row a learner owns in the five tables, with xmin: equal dumps mean nothing was written. */
export async function dumpDb(/** @type {import("pg").Pool} */ pool, /** @type {string} */ userId) {
  /** @type {(sql: string) => Promise<any[]>} */
  const q = async (sql) => /** @type {any} */ ((await pool.query(sql, [userId])).rows);
  return {
    session: await q(
      `SELECT xmin::text AS xmin, * FROM academy_session WHERE user_id = $1 ORDER BY created_at, id`,
    ),
    item: await q(
      `SELECT i.xmin::text AS xmin, i.* FROM academy_session_item i JOIN academy_session s ON s.id = i.session_id
        WHERE s.user_id = $1 ORDER BY i.session_id, i.position`,
    ),
    start: await q(
      `SELECT xmin::text AS xmin, * FROM academy_session_start WHERE user_id = $1 ORDER BY created_at, start_key`,
    ),
    quota: await q(
      `SELECT xmin::text AS xmin, * FROM academy_session_quota WHERE user_id = $1 ORDER BY day, channel`,
    ),
    attempts: await q(
      `SELECT xmin::text AS xmin, * FROM attempts WHERE user_id = $1 ORDER BY attempted_at, id`,
    ),
  };
}

/** A pool whose clients record the text of every statement they run. */
export function recordingPool(/** @type {import("pg").Pool} */ pool) {
  /** @type {string[]} */
  const statements = [];
  return {
    statements,
    connect: async () => {
      const client = await pool.connect();
      return {
        query: (/** @type {any} */ text, /** @type {any} */ params) => {
          statements.push(typeof text === "string" ? text : text.text);
          return client.query(text, params);
        },
        release: (/** @type {any} */ err) => client.release(err),
      };
    },
  };
}
/**
 * A pool whose clients pass every statement to the real database and hand back the result that
 * `rewrite(text, result, n)` returns: `n` counts the statements of one connection since it was lent, so a
 * test can change what the second read of a transaction answers. `rewrite` returns the result it was given to
 * leave a statement alone. It makes a stored state that the real constraints would never let into a table.
 *
 * @param {import("pg").Pool} pool
 * @param {(text: string, result: any, n: number) => any} rewrite
 */
export function rewritingPool(pool, rewrite) {
  /** @type {string[]} */
  const statements = [];
  return {
    statements,
    connect: async () => {
      const client = await pool.connect();
      let n = 0;
      return {
        query: async (/** @type {any} */ text, /** @type {any} */ params) => {
          const sql = typeof text === "string" ? text : text.text;
          statements.push(sql);
          n += 1;
          return rewrite(sql, await client.query(text, params), n);
        },
        release: (/** @type {any} */ err) => client.release(err),
      };
    },
  };
}
/**
 * The statements of a start without its purge: the purge is the last transaction a start runs, in its own
 * (slice 1e), so this drops the last transaction, that is, everything from the last `BEGIN`.
 */
export function withoutPurge(/** @type {string[]} */ statements) {
  const begins = statements.flatMap((s, n) => (/^\s*BEGIN\b/.test(s) ? [n] : []));
  return begins.length === 0 ? statements : statements.slice(0, begins[begins.length - 1]);
}
export const WRITE_RE = /^\s*(INSERT|UPDATE|DELETE)\b/i;
export const writesOf = (/** @type {string[]} */ statements) =>
  statements.filter((s) => WRITE_RE.test(s.replace(/^BEGIN;[^]*?lock_timeout = '1s'/, "")));

/**
 * Inserts a session in any state, for a learner and a bank. Items are
 * `{ questionId, state: "pending" | "answered" | "skipped", selected?, correct?, actionKey?, actionHash? }`;
 * an answered item gets its attempt row. Returns the session id.
 */
export async function seedSession(pool, bank, o) {
  const id = o.id ?? randomUUID();
  const status = o.status ?? "active";
  const score = o.score ?? null;
  await pool.query(
    `INSERT INTO academy_session (id, user_id, mode, course_id, domain_id, filter, status, finished_reason,
        version, bank_version, expires_at, finished_at, score_correct, score_denominator, withdrawn_count)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      id,
      o.userId,
      o.mode ?? "practice",
      o.courseId ?? "course-one",
      o.domainId ?? null,
      o.filter ?? "remaining",
      status,
      o.finishedReason ?? null,
      o.version ?? 1,
      bank.bankVersion,
      o.expiresAt ?? new Date(NOW.getTime() + 30 * DAY),
      o.finishedAt ?? null,
      score?.correct ?? null,
      score?.denominator ?? null,
      score?.withdrawn ?? null,
    ],
  );
  let position = 0;
  for (const item of o.items) {
    const entry = bank.getQuestion(item.questionId);
    const revision = item.questionRevision ?? entry.questionRevision;
    const mac = item.contentMac ?? entry.contentMac;
    let attemptId = null;
    if (item.state === "answered" && item.withAttempt !== false) {
      attemptId = (
        await pool.query(
          `INSERT INTO attempts (user_id, question_id, domain, correct) VALUES ($1, $2, $3, $4) RETURNING id`,
          [o.userId, item.questionId, entry.domain, item.correct],
        )
      ).rows[0].id;
    }
    await pool.query(
      `INSERT INTO academy_session_item (session_id, position, question_id, question_revision, content_mac,
          option_order, selected_option_id, correct, attempt_id, skipped_at, answered_via, action_key, action_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        id,
        position,
        item.questionId,
        revision,
        mac,
        ["c", "a", "d", "b"],
        item.state === "answered" ? item.selected : null,
        item.state === "answered" ? item.correct : null,
        attemptId,
        item.state === "skipped" ? NOW : null,
        item.state === "answered" ? "web" : null,
        item.actionKey ?? null,
        item.actionHash ?? null,
      ],
    );
    position += 1;
  }
  return id;
}

/** A trigger that raises, on demand, the SQLSTATE in `test_fault` for a table and operation (or sleeps). */
export async function installFaults(/** @type {import("pg").Pool} */ pool) {
  await pool.query(`
    CREATE TABLE test_fault (tbl text NOT NULL, op text NOT NULL, code text NOT NULL);
    CREATE FUNCTION test_fault_fn() RETURNS trigger LANGUAGE plpgsql AS $f$
    DECLARE c text;
    BEGIN
      SELECT code INTO c FROM test_fault WHERE tbl = TG_TABLE_NAME AND op = TG_OP LIMIT 1;
      IF c = 'sleep' THEN PERFORM pg_sleep(5);
      ELSIF c IS NOT NULL THEN RAISE EXCEPTION 'injected %', c USING ERRCODE = c;
      END IF;
      RETURN NEW;
    END $f$;
    CREATE TRIGGER test_fault_s BEFORE INSERT OR UPDATE ON academy_session FOR EACH ROW EXECUTE FUNCTION test_fault_fn();
    CREATE TRIGGER test_fault_i BEFORE INSERT OR UPDATE ON academy_session_item FOR EACH ROW EXECUTE FUNCTION test_fault_fn();
    CREATE TRIGGER test_fault_a BEFORE INSERT ON attempts FOR EACH ROW EXECUTE FUNCTION test_fault_fn();
    CREATE TRIGGER test_fault_r BEFORE INSERT OR UPDATE ON academy_session_start FOR EACH ROW EXECUTE FUNCTION test_fault_fn();
    CREATE FUNCTION test_no_attempt_update() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN RAISE EXCEPTION 'an attempt row was updated' USING ERRCODE = 'XX001'; END $f$;
    CREATE TRIGGER test_no_attempt_update BEFORE UPDATE ON attempts FOR EACH ROW EXECUTE FUNCTION test_no_attempt_update();
  `);
}
/** @param {import("pg").Pool} pool @param {string} tbl @param {string} op @param {string} code */
export const injectFault = (pool, tbl, op, code) =>
  pool.query(`INSERT INTO test_fault VALUES ($1, $2, $3)`, [tbl, op, code]);
export const clearFaults = (/** @type {import("pg").Pool} */ pool) => pool.query(`DELETE FROM test_fault`);

/** A table of cases whose rows hold values of different types. */
export const tbl = (/** @type {any[][]} */ rows) => rows;
