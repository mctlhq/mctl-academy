/**
 * Practice-session service (issue #707, slice 1d): start, get and submit over a
 * real database. Covers the 1d cases of T1 (the mode guard on start, get and
 * submit; start on an expired session; `get` with no active or an expired
 * session), T2, T3 (replay, completion by the last answer), T4, T6 and T8 (caps
 * per channel, filters, start checks, resumed start). Finish, results, replace
 * and the purge are slice 1e; the cases that need them are listed there.
 *
 * Expected values are written out from the design, not computed with the module:
 * counts, caps, key sets of the projections and the two stored hashes (typed-out
 * canonical JSON, hashed with node:crypto). "No write" is asserted two ways: the
 * statements the service ran contain no INSERT, UPDATE or DELETE, and a dump of
 * every row of the learner, with xmin, is equal before and after.
 *
 * Classes swept on purpose: every cap at n-1, n and n+1 on both channels and both
 * counters; every resumed-receipt count around 20; each refusal that follows an
 * expiry stored (all of them, one by one); each unreadable-stored-state mapping;
 * each fault point of a transaction with each SQLSTATE the design maps.
 *
 * The database is a throwaway one, migrated by the repository's migrations;
 * the file skips without one, and throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { createSessionService, SessionError } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import {
  BIG_BUNDLE,
  BUNDLE,
  DAY,
  FIXTURE_CATALOG,
  KEY_OF,
  NOW,
  bankOf,
  cleanBanks,
  clearFaults,
  clockAt,
  dumpDb,
  injectFault,
  installFaults,
  key,
  lcg,
  newUser,
  question,
  recordingPool,
  rekeyed,
  rewritingPool,
  revised,
  seedSession,
  sid,
  tbl,
  without,
  withoutPurge,
  writesOf,
} from "./helpers/session-fixture.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 12 });
  await installFaults(pool);
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (name, fn) => test(name, { skip: SKIP }, fn);

const bank0 = bankOf(BUNDLE());
let keys = 1000;
const nextKey = () => key(keys++);
const service = (bank = bank0, clock = clockAt(), over = {}) =>
  createSessionService({ pool, bank, now: clock.now, random: lcg(7), ...over });

/** @param {Promise<any>} p @param {string} code @param {boolean} [withSnapshot] */
async function refused(p, code, withSnapshot = false) {
  const err = await p.then(
    () => assert.fail(`accepted, expected ${code}`),
    (/** @type {any} */ e) => e,
  );
  assert.ok(err instanceof SessionError, `expected a SessionError, got ${err?.stack ?? err}`);
  assert.equal(err.code, code);
  assert.equal(Object.hasOwn(err, "snapshot"), withSnapshot, `${code}: snapshot presence`);
  return err;
}

const startBody = (over = {}, k = nextKey()) => ({ idempotencyKey: k, courseId: "course-one", ...over });
/** The body of an answer or a skip to the current item of a snapshot. */
const act = (snap, action, k = nextKey(), over = {}) => ({
  sessionId: snap.sessionId,
  expectedSessionVersion: snap.sessionVersion,
  questionId: snap.currentItem.questionId,
  questionRevision: snap.currentItem.questionRevision,
  action,
  ...(action === "answer" ? { optionId: KEY_OF[snap.currentItem.questionId] } : {}),
  idempotencyKey: k,
  ...over,
});
const sessionRows = async (userId) =>
  (await pool.query(`SELECT * FROM academy_session WHERE user_id = $1 ORDER BY created_at`, [userId])).rows;
const itemRows = async (sessionId) =>
  (
    await pool.query(`SELECT * FROM academy_session_item WHERE session_id = $1 ORDER BY position`, [
      sessionId,
    ])
  ).rows;
const attemptRows = async (userId) =>
  (await pool.query(`SELECT * FROM attempts WHERE user_id = $1 ORDER BY attempted_at, id`, [userId])).rows;
const quotaRows = async (userId) =>
  (
    await pool.query(
      `SELECT day::text, channel, sessions, items FROM academy_session_quota WHERE user_id = $1 ORDER BY day, channel`,
      [userId],
    )
  ).rows;
const receipts = async (userId) =>
  (
    await pool.query(
      `SELECT * FROM academy_session_start WHERE user_id = $1 ORDER BY created_at, start_key`,
      [userId],
    )
  ).rows;
const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** Runs `fn` with a service over a recording pool, asserts it wrote nothing and that no row version moved. */
async function writesNothing(userId, fn, bank = bank0, clock = clockAt()) {
  const before = await dumpDb(pool, userId);
  const rec = recordingPool(pool);
  const svc = createSessionService({ pool: rec, bank, now: clock.now, random: lcg(7) });
  let outcome;
  try {
    outcome = { value: await fn(svc) };
  } catch (error) {
    outcome = { error };
  }
  assert.deepEqual(writesOf(rec.statements), [], "no INSERT, UPDATE or DELETE ran");
  assert.deepEqual(await dumpDb(pool, userId), before, "no row of the learner moved");
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

// ------------------------------------------------------------ start: the basics

it("start defaults: 6 of 10 items, filter remaining, public card only, one receipt, quota 1/6", async () => {
  const user = await newUser(pool);
  const { snapshot, resumed } = await service().start(user, startBody());
  assert.equal(resumed, false);
  assert.equal(snapshot.status, "active");
  assert.equal(snapshot.mode, "practice");
  assert.equal(snapshot.courseId, "course-one");
  assert.equal(snapshot.domainId, null);
  assert.equal(snapshot.filter, "remaining");
  assert.equal(snapshot.sessionVersion, 1);
  assert.equal(snapshot.expiresAt, "2027-01-09T12:00:00.000Z");
  assert.deepEqual(snapshot.counts, {
    total: 6,
    answered: 0,
    correct: 0,
    skipped: 0,
    withdrawn: 0,
    remaining: 6,
  });
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "counts",
    "courseId",
    "currentItem",
    "domainId",
    "expiresAt",
    "filter",
    "mode",
    "sessionId",
    "sessionVersion",
    "status",
  ]);
  const card = snapshot.currentItem;
  assert.deepEqual(Object.keys(card).sort(), [
    "domainTitle",
    "options",
    "position",
    "questionId",
    "questionRevision",
    "stem",
  ]);
  assert.equal(card.position, 0);
  assert.equal(card.options.length, 4);
  for (const o of card.options) assert.deepEqual(Object.keys(o).sort(), ["id", "text"]);
  const wire = JSON.stringify({ snapshot, resumed });
  for (const secret of [
    "EXPLAIN",
    "SRC-TITLE",
    "EXCERPT",
    "content_mac",
    "contentMac",
    "bank_version",
    bank0.bankVersion,
    '"correct":true',
    '"correct":false',
  ]) {
    assert.ok(!wire.includes(secret), `the start answer leaks ${secret}`);
  }

  const [row] = await sessionRows(user);
  assert.equal(row.id, snapshot.sessionId);
  assert.equal(row.bank_version, bank0.bankVersion);
  assert.equal(row.version, 1);
  assert.equal(row.expires_at.toISOString(), "2027-01-09T12:00:00.000Z");
  const items = await itemRows(row.id);
  assert.equal(items.length, 6);
  assert.deepEqual(
    items.map((i) => i.position),
    [0, 1, 2, 3, 4, 5],
  );
  for (const item of items) {
    assert.deepEqual([...item.option_order].sort(), ["a", "b", "c", "d"]);
    assert.equal(item.selected_option_id, null);
    assert.equal(item.attempt_id, null);
  }
  assert.deepEqual(
    (await receipts(user)).map((r) => [r.resumed, r.session_id]),
    [[false, row.id]],
  );
  assert.deepEqual(await quotaRows(user), [{ day: "2026-12-10", channel: "web", sessions: 1, items: 6 }]);
  assert.deepEqual(await attemptRows(user), []);
});

it("start: size is min(requested, selected), 1 to 50, never shortened; domain filter is honoured (D13)", async () => {
  for (const [size, expected] of tbl([
    [1, 1],
    [4, 4],
    [6, 6],
    [7, 6],
    [50, 6],
  ])) {
    const user = await newUser(pool);
    const { snapshot } = await service().start(user, startBody({ size }));
    assert.equal(snapshot.counts.total, expected, `size ${size}`);
  }
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ domainId: "domain-2" }));
  assert.equal(snapshot.domainId, "domain-2");
  const ids = (await itemRows(snapshot.sessionId)).map((i) => i.question_id).sort();
  assert.deepEqual(ids, ["q-p-b1", "q-p-b2", "q-p-b3"]);
  assert.equal((await sessionRows(user))[0].domain_id, "domain-2");
});

it("start: checks, in order, each refusal alone creates and stores nothing", async () => {
  const user = await newUser(pool);
  const bad = tbl([
    [{ idempotencyKey: "nope", courseId: "course-one" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", mode: "exam" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", filter: "some" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", size: 1.5 }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", domainId: "" }, "invalid_input"],
    [
      {
        idempotencyKey: nextKey(),
        courseId: "course-one",
        replace: { sessionId: "x", expectedSessionVersion: 1 },
      },
      "invalid_input",
    ],
    [{ idempotencyKey: nextKey(), courseId: "course-one", size: 0 }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", size: 51 }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", size: -3 }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "no-such-course" }, "invalid_input"],
    // A U+0000 can never be stored; the course is simply unlisted, not a database error.
    [{ idempotencyKey: nextKey(), courseId: "a\u0000b" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "\u0000" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-one\u0000" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", domainId: "domain-9" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-two", domainId: "domain-2" }, "invalid_input"],
    [{ idempotencyKey: nextKey(), courseId: "course-two" }, "no_eligible_questions"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", filter: "mistakes" }, "no_eligible_questions"],
    [{ idempotencyKey: nextKey(), courseId: "course-one", mode: "mock_exam" }, "mode_not_available"],
  ]);
  for (const [body, code] of bad) {
    await writesNothing(user, (svc) => refused(svc.start(user, body), code));
  }
  await assert.rejects(service().start(user, null), (/** @type {any} */ e) => e.code === "invalid_input");
  assert.deepEqual(await sessionRows(user), []);
  assert.deepEqual(await quotaRows(user), []);
});

it("start: key reused with another payload is idempotency_conflict, a size out of bounds included; mock_exam wins over both", async () => {
  const user = await newUser(pool);
  const k = nextKey();
  await service().start(user, startBody({}, k));
  for (const other of [
    { size: 3 },
    { filter: "all" },
    { domainId: "domain-1" },
    { courseId: "course-two" },
    { size: 51 },
    { size: 0 },
  ]) {
    await writesNothing(user, (svc) => refused(svc.start(user, startBody(other, k)), "idempotency_conflict"));
  }
  await writesNothing(user, (svc) =>
    refused(svc.start(user, startBody({ mode: "mock_exam" }, k)), "mode_not_available"),
  );
  const fresh = nextKey();
  await writesNothing(user, (svc) =>
    refused(svc.start(user, startBody({ size: 51, mode: "mock_exam" }, fresh)), "mode_not_available"),
  );
});

it("start: a second start returns the active session as it is (resumed), whatever filter, domain or size it names", async () => {
  const user = await newUser(pool);
  const clock = clockAt();
  const first = await service(bank0, clock).start(user, startBody());
  // Two days on: the quota row of the first day is not yet stale (a day is stale when more than two UTC days old,
  // and every start purges), so "claims nothing" below is still readable from the learner's own row.
  clock.date = new Date(NOW.getTime() + 2 * DAY);
  const before = await sessionRows(user);
  const again = await service(bank0, clock).start(
    user,
    startBody({ filter: "all", domainId: "domain-2", size: 2 }),
  );
  assert.equal(again.resumed, true);
  assert.deepEqual(
    again.snapshot,
    (await service(bank0, clock).get(user, { sessionId: first.snapshot.sessionId })).snapshot,
  );
  assert.equal(again.snapshot.sessionId, first.snapshot.sessionId);
  assert.equal(again.snapshot.filter, "remaining");
  assert.equal(again.snapshot.domainId, null);
  assert.equal(again.snapshot.counts.total, 6);
  const after = await sessionRows(user);
  assert.equal(after.length, 1);
  assert.equal(after[0].version, before[0].version, "a resumed start does not raise the version");
  assert.deepEqual(after[0].expires_at, before[0].expires_at, "a resumed start does not move expires_at");
  assert.deepEqual(
    (await receipts(user)).map((r) => r.resumed),
    [false, true],
  );
  assert.deepEqual(
    await quotaRows(user),
    [{ day: "2026-12-10", channel: "web", sessions: 1, items: 6 }],
    "a resumed start claims nothing",
  );
});

it("start: an active session of a course the catalogue no longer lists is still returned", async () => {
  const user = await newUser(pool);
  const first = await service().start(user, startBody());
  const noCourseOne = bankOf([question("q-z-1", "domain-1", "course-two")], [FIXTURE_CATALOG[1]]);
  const again = await service(noCourseOne).start(user, startBody());
  assert.equal(again.resumed, true);
  assert.equal(again.snapshot.sessionId, first.snapshot.sessionId);
});

// ------------------------------------------------- start: resumed receipts (T3)

it("resumed receipts: at most 20 per session, the oldest by (created_at, start_key) goes, the creating one never", async () => {
  for (const existing of [0, 1, 18, 19, 20, 21]) {
    const user = await newUser(pool);
    const first = await service().start(user, startBody());
    const sessionId = first.snapshot.sessionId;
    // Index 0 is the oldest. The two oldest share a timestamp, and the one with the smaller key is the older.
    const seeded = [];
    for (let i = 0; i < existing; i += 1) {
      const startKey = i === 0 ? key(9002) : i === 1 ? key(9001) : key(9100 + i);
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, i === 1 ? 0 : i));
      seeded.push(startKey);
      await pool.query(
        `INSERT INTO academy_session_start (user_id, start_key, start_hash, session_id, resumed, created_at)
         VALUES ($1, $2, $3, $4, true, $5)`,
        [user, startKey, "7".repeat(64), sessionId, at],
      );
    }
    const fresh = nextKey();
    const again = await service().start(user, startBody({}, fresh));
    assert.equal(again.resumed, true);
    const rows = await receipts(user);
    const resumedKeys = rows.filter((r) => r.resumed).map((r) => r.start_key);
    const expectedKept =
      existing === 21 ? seeded.slice(2) : existing === 20 ? seeded.filter((k) => k !== key(9001)) : seeded;
    assert.deepEqual(resumedKeys.sort(), [...expectedKept, fresh].sort(), `with ${existing} before`);
    assert.ok(resumedKeys.length <= 20);
    assert.equal(rows.filter((r) => !r.resumed).length, 1, "the creating receipt survives");
  }
});

it("resumed receipts: a dropped key is treated as new, a kept key is a replay", async () => {
  const user = await newUser(pool);
  const first = await service().start(user, startBody());
  const body = startBody();
  const keys20 = Array.from({ length: 20 }, () => nextKey());
  const clock = clockAt();
  const svc = service(bank0, clock);
  const recorded = [];
  for (const k of keys20) recorded.push(await svc.start(user, startBody({}, k)));
  // 20 resumed receipts now; one more start pushes the oldest (keys20[0]) out.
  const k21 = nextKey();
  await svc.start(user, startBody({}, k21));
  const kept = await writesNothing(user, (s) => s.start(user, startBody({}, keys20[1])));
  assert.equal(kept.resumed, true, "a kept resumed key is a replay of a resumed start");
  const rowsBefore = await receipts(user);
  assert.ok(!rowsBefore.some((r) => r.start_key === keys20[0]));
  const dropped = await svc.start(user, startBody({}, keys20[0]));
  assert.equal(dropped.resumed, true);
  assert.equal(dropped.snapshot.sessionId, first.snapshot.sessionId);
  assert.ok(
    (await receipts(user)).some((r) => r.start_key === keys20[0]),
    "treated as new: a receipt is recorded again",
  );
  assert.ok(body);
});

// ----------------------------------------------------------- start: filters (T8)

let attemptSeries = 1;
/** An attempt with a chosen id: unique across learners by its first group, ordered within a learner by its last. */
const attemptId = (series, n) =>
  `${series.toString(16).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const insertAttempt = (user, id, questionId, correct, at) =>
  pool.query(
    `INSERT INTO attempts (id, user_id, question_id, domain, correct, attempted_at) VALUES ($1, $2, $3, 'd', $4, $5)`,
    [id, user, questionId, correct, new Date(at)],
  );
/**
 * a1 correct; a2 incorrect; a3 incorrect then correct; b1 correct then incorrect; b2 a pair with one timestamp
 * that the greater id decides (`b2Greater` is the outcome of the greater id); b3 never attempted.
 */
async function seedHistory(user, b2Greater) {
  const sid = (n) => attemptId(attemptSeries, n);
  attemptSeries += 1;
  await insertAttempt(user, sid(11), "q-p-a1", true, "2026-12-01T10:00:00Z");
  await insertAttempt(user, sid(12), "q-p-a2", false, "2026-12-01T10:01:00Z");
  await insertAttempt(user, sid(13), "q-p-a3", false, "2026-12-01T10:02:00Z");
  await insertAttempt(user, sid(14), "q-p-a3", true, "2026-12-01T10:03:00Z");
  await insertAttempt(user, sid(15), "q-p-b1", true, "2026-12-01T10:04:00Z");
  await insertAttempt(user, sid(16), "q-p-b1", false, "2026-12-01T10:05:00Z");
  await insertAttempt(user, sid(17), "q-p-b2", !b2Greater, "2026-12-01T10:06:00Z");
  await insertAttempt(user, sid(18), "q-p-b2", b2Greater, "2026-12-01T10:06:00Z");
}
const questionsOf = async (snapshot) => (await itemRows(snapshot.sessionId)).map((i) => i.question_id);

it("filters: all, remaining and mistakes by the latest attempt; the greater id decides a tie; unseen first", async () => {
  const table = tbl([
    // [b2Greater, filter, expected set]
    [false, "all", ["q-p-a1", "q-p-a2", "q-p-a3", "q-p-b1", "q-p-b2", "q-p-b3"]],
    [false, "remaining", ["q-p-a2", "q-p-b1", "q-p-b2", "q-p-b3"]],
    [false, "mistakes", ["q-p-a2", "q-p-b1", "q-p-b2"]],
    [true, "all", ["q-p-a1", "q-p-a2", "q-p-a3", "q-p-b1", "q-p-b2", "q-p-b3"]],
    [true, "remaining", ["q-p-a2", "q-p-b1", "q-p-b3"]],
    [true, "mistakes", ["q-p-a2", "q-p-b1"]],
  ]);
  for (const [b2Greater, filter, expected] of table) {
    const user = await newUser(pool);
    await seedHistory(user, b2Greater);
    const { snapshot } = await service().start(user, startBody({ filter }));
    const got = await questionsOf(snapshot);
    assert.deepEqual([...got].sort(), expected, `${filter} with b2 ${b2Greater}`);
    assert.equal(snapshot.filter, filter);
    if (filter !== "mistakes") assert.equal(got[0], "q-p-b3", `${filter}: the unseen question is first`);
  }
});

it("filters: seen questions follow unseen ones, and `mistakes` with no incorrect latest attempt is no_eligible_questions", async () => {
  const user = await newUser(pool);
  const sid = (n) => attemptId(attemptSeries++, n);
  await insertAttempt(user, sid(21), "q-p-a1", true, "2026-12-01T10:00:00Z");
  await insertAttempt(user, sid(22), "q-p-a2", true, "2026-12-01T10:00:00Z");
  const { snapshot } = await service().start(user, startBody({ filter: "all" }));
  const got = await questionsOf(snapshot);
  assert.deepEqual([...got.slice(0, 4)].sort(), ["q-p-a3", "q-p-b1", "q-p-b2", "q-p-b3"]);
  assert.deepEqual([...got.slice(4)].sort(), ["q-p-a1", "q-p-a2"]);

  const solo = await newUser(pool);
  await insertAttempt(solo, attemptId(attemptSeries++, 23), "q-p-a1", true, "2026-12-01T10:00:00Z");
  await writesNothing(solo, (s) =>
    refused(s.start(solo, startBody({ filter: "mistakes" })), "no_eligible_questions"),
  );
  assert.deepEqual(await sessionRows(solo), []);
});

it("filters: another learner's attempts do not count", async () => {
  const other = await newUser(pool);
  await seedHistory(other, true);
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ filter: "remaining" }));
  assert.equal(snapshot.counts.total, 6);
});

// ------------------------------------------------------------ start: caps (T8)

const CAPS = tbl([
  ["web", { sessions: 40, items: 1000 }],
  ["mcp", { sessions: 20, items: 200 }],
]);
const seedQuota = (user, channel, sessions, items, day = "2026-12-10") =>
  pool.query(
    `INSERT INTO academy_session_quota (user_id, day, channel, sessions, items) VALUES ($1, $2, $3, $4, $5)`,
    [user, day, channel, sessions, items],
  );

it("caps: every session and item cap of each channel at n-1, n and n+1; a start is refused, never shortened", async () => {
  const big = bankOf(BIG_BUNDLE());
  for (const [channel, cap] of CAPS) {
    // Sessions: with `cap - 1` claimed one more is accepted, with `cap` or more it is refused.
    for (const [claimed, ok] of tbl([
      [cap.sessions - 1, true],
      [cap.sessions, false],
      [cap.sessions + 1, false],
    ])) {
      const user = await newUser(pool);
      await seedQuota(user, channel, claimed, 0);
      const start = service(big).start(user, startBody({ size: 1 }), { channel });
      if (ok) {
        await start;
        assert.deepEqual(await quotaRows(user), [
          { day: "2026-12-10", channel, sessions: claimed + 1, items: 1 },
        ]);
      } else {
        await refused(start, "daily_limit_reached");
        assert.deepEqual(await sessionRows(user), []);
        assert.deepEqual(await quotaRows(user), [
          { day: "2026-12-10", channel, sessions: claimed, items: 0 },
        ]);
      }
    }
    // Items: a session of 50 takes the counter to exactly the cap, one more item is refused.
    for (const [claimed, ok] of tbl([
      [cap.items - 51, true],
      [cap.items - 50, true],
      [cap.items - 49, false],
      [cap.items - 1, false],
    ])) {
      const user = await newUser(pool);
      await seedQuota(user, channel, 0, claimed);
      const start = service(big).start(user, startBody({ size: 50 }), { channel });
      if (ok) {
        const { snapshot } = await start;
        assert.equal(snapshot.counts.total, 50, "a session is not shortened");
        assert.deepEqual(await quotaRows(user), [
          { day: "2026-12-10", channel, sessions: 1, items: claimed + 50 },
        ]);
      } else {
        await refused(start, "daily_limit_reached");
        assert.deepEqual(await sessionRows(user), []);
        assert.deepEqual(await quotaRows(user), [
          { day: "2026-12-10", channel, sessions: 0, items: claimed },
        ]);
      }
    }
    // The same at the items cap with a session of 3: n-1, n, n+1.
    for (const [claimed, ok] of tbl([
      [cap.items - 4, true],
      [cap.items - 3, true],
      [cap.items - 2, false],
    ])) {
      const user = await newUser(pool);
      await seedQuota(user, channel, 0, claimed);
      const start = service().start(user, startBody({ size: 3 }), { channel });
      if (ok) await start;
      else await refused(start, "daily_limit_reached");
      assert.equal((await sessionRows(user)).length, ok ? 1 : 0, `${channel} items ${claimed}`);
    }
  }
});

it("caps: the channels count apart, and the UTC day starts at its midnight", async () => {
  const user = await newUser(pool);
  await seedQuota(user, "web", 40, 1000);
  await service().start(user, startBody({ size: 2 }), { channel: "mcp" });
  assert.deepEqual(await quotaRows(user), [
    { day: "2026-12-10", channel: "mcp", sessions: 1, items: 2 },
    { day: "2026-12-10", channel: "web", sessions: 40, items: 1000 },
  ]);

  const late = clockAt(new Date("2026-12-10T23:59:59.999Z"));
  const second = await newUser(pool);
  await seedQuota(second, "web", 40, 0);
  await refused(service(bank0, late).start(second, startBody()), "daily_limit_reached");
  late.date = new Date("2026-12-11T00:00:00.000Z");
  await service(bank0, late).start(second, startBody());
  assert.deepEqual(await quotaRows(second), [
    { day: "2026-12-10", channel: "web", sessions: 40, items: 0 },
    { day: "2026-12-11", channel: "web", sessions: 1, items: 6 },
  ]);
});

it("caps: real starts and completions add up in the counters", async () => {
  const user = await newUser(pool);
  const svc = service();
  for (let n = 1; n <= 3; n += 1) {
    let { snapshot } = await svc.start(user, startBody({ size: 2 }));
    for (let i = 0; i < 2; i += 1) ({ snapshot } = await svc.submit(user, act(snapshot, "skip")));
    assert.equal(snapshot.status, "finished");
    assert.deepEqual(await quotaRows(user), [
      { day: "2026-12-10", channel: "web", sessions: n, items: 2 * n },
    ]);
  }
});

// --------------------------------------------------------- submit: T2 and T3

const DOMAIN_OF = (id) => (id.startsWith("q-p-a") ? "domain-1" : "domain-2");
const wrongOption = (id) => (KEY_OF[id] === "a" ? "b" : "a");
const wire = (value) => JSON.parse(JSON.stringify(value));

it("T2: the first answer writes one attempt, the item and the version, and no attempt row is ever updated", async () => {
  // The guard that makes "no UPDATE of attempts" mean something: any update of an attempts row fails here.
  const probe = await newUser(pool);
  const probeRow = (
    await pool.query(
      `INSERT INTO attempts (user_id, question_id, domain, correct) VALUES ($1, 'q', 'd', true) RETURNING id`,
      [probe],
    )
  ).rows[0];
  await assert.rejects(
    pool.query(`UPDATE attempts SET correct = false WHERE id = $1`, [probeRow.id]),
    (/** @type {any} */ e) => e.code === "XX001",
  );

  const user = await newUser(pool);
  const clock = clockAt();
  const svc = service(bank0, clock);
  const { snapshot } = await svc.start(user, startBody({ size: 3 }));
  clock.date = new Date(NOW.getTime() + DAY);
  const k = nextKey();
  const qid = snapshot.currentItem.questionId;
  const answerKey = KEY_OF[qid];
  const first = await svc.submit(user, act(snapshot, "answer", k));
  assert.equal(first.replayed, false);

  const attempts = await attemptRows(user);
  assert.equal(attempts.length, 1, "exactly one attempt");
  assert.deepEqual(
    {
      user_id: attempts[0].user_id,
      question_id: attempts[0].question_id,
      domain: attempts[0].domain,
      correct: attempts[0].correct,
    },
    { user_id: user, question_id: qid, domain: DOMAIN_OF(qid), correct: true },
  );
  // The feedback of an answer to an unchanged item: all four explanations (D8), the key, the sources, the time.
  const fb = first.feedback;
  assert.deepEqual(Object.keys(fb).sort(), [
    "attemptedAt",
    "correct",
    "correctOptionId",
    "options",
    "position",
    "questionId",
    "selectedOptionId",
    "sources",
    "stem",
  ]);
  assert.equal(fb.correct, true);
  assert.equal(fb.selectedOptionId, answerKey);
  assert.equal(fb.correctOptionId, answerKey);
  assert.equal(fb.position, 0);
  assert.equal(fb.stem, `STEM ${qid}`);
  assert.deepEqual(
    fb.options.map((o) => [o.id, o.text, o.explanation]).sort(),
    ["a", "b", "c", "d"].map((o) => [o, `TEXT ${qid} ${o}`, `EXPLAIN ${qid} ${o}`]),
  );
  assert.deepEqual(
    fb.sources.map((s) => Object.keys(s).sort()),
    [
      ["excerpt", "title", "url"],
      ["excerpt", "title", "url"],
    ],
  );
  // `attemptedAt` serializes as GET /api/attempts serializes the stored attempt_at.
  assert.equal(wire(fb).attemptedAt, wire({ attemptedAt: attempts[0].attempted_at }).attemptedAt);

  // The snapshot, the session row and the item row.
  assert.equal(first.snapshot.sessionVersion, 2);
  assert.equal(first.snapshot.expiresAt, "2027-01-10T12:00:00.000Z", "an accepted answer moves expires_at");
  assert.deepEqual(first.snapshot.counts, {
    total: 3,
    answered: 1,
    correct: 1,
    skipped: 0,
    withdrawn: 0,
    remaining: 2,
  });
  assert.equal(first.snapshot.currentItem.position, 1);
  const [row] = await sessionRows(user);
  assert.equal(row.version, 2);
  assert.equal(row.expires_at.toISOString(), "2027-01-10T12:00:00.000Z");
  const [item] = await itemRows(snapshot.sessionId);
  assert.equal(item.selected_option_id, answerKey);
  assert.equal(item.correct, true);
  assert.equal(item.attempt_id, attempts[0].id);
  assert.deepEqual(item.answered_at, attempts[0].attempted_at);
  assert.equal(item.answered_via, "web");
  assert.equal(item.skipped_at, null);
  assert.equal(item.action_key, k);
  // The stored hash is that of the typed-out canonical JSON of the payload, key and receipt excluded (line 10).
  assert.equal(
    item.action_hash,
    sha(
      `{"action":"answer","expectedSessionVersion":1,"optionId":"${answerKey}","questionId":"${qid}",` +
        `"questionRevision":"${snapshot.currentItem.questionRevision}","sessionId":"${snapshot.sessionId}"}`,
    ),
  );
  assert.equal(
    (await receipts(user))[0].start_hash,
    sha(
      '{"courseId":"course-one","domainId":null,"filter":"remaining","mode":"practice","replace":null,"size":3}',
    ),
  );
});

it("T2: a wrong answer is graded by the bank, never by the client; a skip writes no attempt", async () => {
  const user = await newUser(pool);
  const clock = clockAt();
  const svc = service(bank0, clock);
  const { snapshot } = await svc.start(user, startBody({ size: 3 }));
  const qid = snapshot.currentItem.questionId;
  const wrong = await svc.submit(user, act(snapshot, "answer", nextKey(), { optionId: wrongOption(qid) }));
  assert.equal(wrong.feedback.correct, false);
  assert.equal(wrong.feedback.correctOptionId, KEY_OF[qid]);
  assert.equal(wrong.feedback.selectedOptionId, wrongOption(qid));
  assert.equal((await attemptRows(user))[0].correct, false);

  clock.date = new Date(NOW.getTime() + 2 * DAY);
  const skipKey = nextKey();
  const second = wrong.snapshot;
  const skipped = await svc.submit(user, act(second, "skip", skipKey));
  assert.equal((await attemptRows(user)).length, 1, "a skip writes no attempt");
  // The feedback of a skip, first response and replay: exactly position, questionId and status.
  const skipQid = second.currentItem.questionId;
  assert.deepEqual(skipped.feedback, { position: 1, questionId: skipQid, status: "skipped" });
  assert.deepEqual(Object.keys(skipped.feedback), ["position", "questionId", "status"]);
  assert.equal(skipped.snapshot.sessionVersion, 3);
  assert.equal(skipped.snapshot.expiresAt, "2027-01-11T12:00:00.000Z", "an accepted skip moves expires_at");
  assert.deepEqual(skipped.snapshot.counts, {
    total: 3,
    answered: 1,
    correct: 0,
    skipped: 1,
    withdrawn: 0,
    remaining: 1,
  });
  const item = (await itemRows(snapshot.sessionId))[1];
  assert.equal(item.selected_option_id, null);
  assert.equal(item.correct, null);
  assert.equal(item.attempt_id, null);
  assert.equal(item.answered_via, null);
  assert.deepEqual(item.skipped_at, clock.date);
  assert.equal(item.action_key, skipKey);
  assert.equal(
    item.action_hash,
    sha(
      `{"action":"skip","expectedSessionVersion":2,"optionId":null,"questionId":"${skipQid}",` +
        `"questionRevision":"${second.currentItem.questionRevision}","sessionId":"${snapshot.sessionId}"}`,
    ),
  );
  const replay = await writesNothing(user, (s) => s.submit(user, act(second, "skip", skipKey)));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.feedback, { position: 1, questionId: skipQid, status: "skipped" });
  // A skip without `optionId` and one with `optionId` null are one payload.
  const replayNull = await writesNothing(user, (s) =>
    s.submit(user, { ...act(second, "skip", skipKey), optionId: null }),
  );
  assert.equal(replayNull.replayed, true);
});

it("T3: completion by the last answer finishes the session in the same write, the version rises once", async () => {
  for (const [last, expected] of tbl([
    ["answer", { correct: 2, denominator: 2 }],
    ["wrong", { correct: 1, denominator: 2 }],
    ["skip", { correct: 1, denominator: 2 }],
  ])) {
    const user = await newUser(pool);
    const clock = clockAt();
    const svc = service(bank0, clock);
    let { snapshot } = await svc.start(user, startBody({ size: 2 }));
    ({ snapshot } = await svc.submit(user, act(snapshot, "answer")));
    assert.equal(snapshot.status, "active");
    clock.date = new Date(NOW.getTime() + 5 * DAY);
    const sub =
      last === "answer"
        ? act(snapshot, "answer")
        : last === "wrong"
          ? act(snapshot, "answer", nextKey(), { optionId: wrongOption(snapshot.currentItem.questionId) })
          : act(snapshot, "skip");
    const done = await svc.submit(user, sub);
    assert.equal(done.snapshot.status, "finished");
    assert.equal(done.snapshot.finishedReason, "completed");
    assert.equal(done.snapshot.currentItem, null);
    assert.equal(done.snapshot.sessionVersion, 3, "one higher, not two");
    assert.equal("blocked" in done.snapshot, false);
    const [row] = await sessionRows(user);
    assert.deepEqual(
      [
        row.status,
        row.finished_reason,
        row.version,
        row.score_correct,
        row.score_denominator,
        row.withdrawn_count,
      ],
      ["finished", "completed", 3, expected.correct, expected.denominator, 0],
    );
    assert.deepEqual(row.finished_at, clock.date, "finished_at is the time of the write");
    assert.equal(row.expires_at.toISOString(), "2027-01-14T12:00:00.000Z");
  }
});

it("T3: a replay of a submit returns the recorded result with zero writes, after an advance and after completion", async () => {
  const user = await newUser(pool);
  const svc = service();
  const first = await svc.start(user, startBody({ size: 3 }));
  const k1 = nextKey();
  const b1 = act(first.snapshot, "answer", k1);
  const r1 = await svc.submit(user, b1);
  const k2 = nextKey();
  const b2 = act(r1.snapshot, "skip", k2);
  const r2 = await svc.submit(user, b2);
  // After the session advanced past the first answer, its key still returns its recorded result.
  const again1 = await writesNothing(user, (s) => s.submit(user, b1));
  assert.equal(again1.replayed, true);
  assert.deepEqual(again1.feedback, r1.feedback);
  assert.deepEqual(again1.snapshot, r2.snapshot, "with the current snapshot, not the recorded one");
  // After the session finished by its last answer, both keys still replay.
  const last = await svc.submit(user, act(r2.snapshot, "answer"));
  assert.equal(last.snapshot.status, "finished");
  for (const [body, recorded] of tbl([
    [b1, r1.feedback],
    [b2, r2.feedback],
  ])) {
    const replay = await writesNothing(user, (s) => s.submit(user, body));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.feedback, recorded);
    assert.deepEqual(replay.snapshot, last.snapshot);
  }
  assert.equal((await attemptRows(user)).length, 2);
});

it("T3: the same key with another payload is idempotency_conflict, and writes nothing", async () => {
  const user = await newUser(pool);
  const svc = service();
  const { snapshot } = await svc.start(user, startBody({ size: 3 }));
  const k = nextKey();
  const body = act(snapshot, "answer", k);
  await svc.submit(user, body);
  const qid = snapshot.currentItem.questionId;
  const variants = [
    { ...body, optionId: wrongOption(qid) },
    { ...body, expectedSessionVersion: 2 },
    { ...body, action: "skip", optionId: undefined },
    { ...body, questionRevision: "e".repeat(64) },
    { ...body, questionId: "q-p-zz" },
  ];
  for (const variant of variants) {
    await writesNothing(user, (s) => refused(s.submit(user, variant), "idempotency_conflict"));
  }
});

it("T3: a submit key counts within its session; the same key on another session is a new submit", async () => {
  const user = await newUser(pool);
  const svc = service();
  const a = await svc.start(user, startBody({ size: 1 }));
  const k = nextKey();
  const doneA = await svc.submit(user, act(a.snapshot, "answer", k));
  assert.equal(doneA.snapshot.status, "finished");
  const b = await svc.start(user, startBody({ size: 1 }));
  assert.notEqual(b.snapshot.sessionId, a.snapshot.sessionId);
  const onB = await svc.submit(user, act(b.snapshot, "answer", k));
  assert.equal(onB.replayed, false, "judged as a new submit");
  assert.equal(onB.snapshot.sessionId, b.snapshot.sessionId);
  assert.equal((await attemptRows(user)).length, 2);
  const items = await pool.query(`SELECT session_id FROM academy_session_item WHERE action_key = $1`, [k]);
  assert.equal(items.rowCount, 2);
});

it("T3: a replay of a start (new and resumed) returns the recorded result with zero writes, also after advance and completion", async () => {
  const user = await newUser(pool);
  const svc = service();
  const k1 = nextKey();
  const created = await svc.start(user, startBody({ size: 2 }, k1));
  const k2 = nextKey();
  const resumed = await svc.start(user, startBody({}, k2));
  assert.equal(resumed.resumed, true);
  let { snapshot } = created;
  // `size: 2` was the creating payload: the resumed key was sent with defaults, so it replays only with them.
  const replayNew = await writesNothing(user, (s) => s.start(user, startBody({ size: 2 }, k1)));
  assert.equal(replayNew.resumed, false);
  assert.deepEqual(replayNew.snapshot, snapshot);
  const replayResumed = await writesNothing(user, (s) => s.start(user, startBody({}, k2)));
  assert.equal(replayResumed.resumed, true);
  ({ snapshot } = await svc.submit(user, act(snapshot, "skip")));
  ({ snapshot } = await svc.submit(user, act(snapshot, "skip")));
  assert.equal(snapshot.status, "finished");
  for (const [body, expectResumed] of tbl([
    [startBody({ size: 2 }, k1), false],
    [startBody({}, k2), true],
  ])) {
    const replay = await writesNothing(user, (s) => s.start(user, body));
    assert.equal(replay.resumed, expectResumed, "the recorded `resumed`");
    assert.deepEqual(replay.snapshot, snapshot, "the current snapshot");
  }
});

// ------------------------------------------------------------- submit: T4

/** A learner with an answered item 0, a skipped item 1 and the session at version 3 (current item: position 2). */
async function advanced(svc = service()) {
  const user = await newUser(pool);
  let { snapshot } = await svc.start(user, startBody({ size: 6 }));
  const sessionId = snapshot.sessionId;
  ({ snapshot } = await svc.submit(user, act(snapshot, "answer")));
  ({ snapshot } = await svc.submit(user, act(snapshot, "skip")));
  const items = await itemRows(sessionId);
  return { user, snapshot, sessionId, items, q: items.map((i) => i.question_id) };
}

it("T4: each refusal by its code, with the caller's snapshot and no write", async () => {
  const { user, snapshot: s3, q } = await advanced();
  assert.equal(s3.sessionVersion, 3);
  assert.equal(s3.currentItem.position, 2);
  const cur = s3.currentItem;
  const table = tbl([
    ["version_conflict: a stale version", { expectedSessionVersion: 2 }, "version_conflict"],
    ["version_conflict: a version ahead", { expectedSessionVersion: 4 }, "version_conflict"],
    [
      "item_already_answered",
      { questionId: q[0], questionRevision: "0".repeat(64) },
      "item_already_answered",
    ],
    ["stale_item: a skipped item", { questionId: q[1] }, "stale_item"],
    ["stale_item: a skipped item with an unknown option", { questionId: q[1], optionId: "z" }, "stale_item"],
    ["stale_item: a pending item that is not the current one", { questionId: q[3] }, "stale_item"],
    [
      "stale_item: a pending item that is not current, unknown option",
      { questionId: q[4], optionId: "z" },
      "stale_item",
    ],
    ["stale_item: a question that is not an item of the session", { questionId: "q-nope" }, "stale_item"],
    [
      "stale_item: the current item with another revision",
      { questionRevision: "f".repeat(64) },
      "stale_item",
    ],
  ]);
  for (const [name, over, code] of table) {
    const body = act(s3, "answer", nextKey(), over);
    const err = await writesNothing(user, (s) => refused(s.submit(user, body), code, true));
    assert.deepEqual(err.snapshot, s3, name);
  }
  // The option id is the last check alone, and carries no snapshot.
  await writesNothing(user, (s) =>
    refused(s.submit(user, act(s3, "answer", nextKey(), { optionId: "z" })), "unknown_option"),
  );
  assert.ok(cur);
});

it("T4: a pending item that the serving bundle changed or dropped is question_unavailable, the snapshot offers the next one", async () => {
  const { user, snapshot: s3, q } = await advanced();
  const cur = s3.currentItem.questionId;
  for (const [name, bank] of tbl([
    ["dropped", without(cur)],
    ["revised", revised(cur)],
    ["key moved", rekeyed(cur)],
  ])) {
    const err = await writesNothing(
      user,
      (s) => refused(s.submit(user, act(s3, "answer")), "question_unavailable", true),
      bank,
    );
    assert.equal(err.snapshot.status, "active", name);
    assert.equal(err.snapshot.currentItem.questionId, q[3], `${name}: the next available item`);
    assert.equal(err.snapshot.counts.withdrawn, 1);
    assert.equal(err.snapshot.counts.remaining, 3);
  }
  // The same submit against the unchanged bundle is accepted.
  const ok = await service().submit(user, act(s3, "answer"));
  assert.equal(ok.replayed, false);
});

it("T4: when every pending item is unavailable the snapshot is blocked, with no current item", async () => {
  const { user, snapshot: s3, q } = await advanced();
  const bank = without(q[2], q[3], q[4], q[5]);
  const err = await writesNothing(
    user,
    (s) => refused(s.submit(user, act(s3, "answer")), "question_unavailable", true),
    bank,
  );
  assert.equal(err.snapshot.currentItem, null);
  assert.equal(err.snapshot.blocked, "all_remaining_withdrawn");
  assert.equal(err.snapshot.status, "active");
  assert.deepEqual(err.snapshot.counts, {
    total: 6,
    answered: 1,
    correct: 1,
    skipped: 1,
    withdrawn: 4,
    remaining: 0,
  });
});

it("T4: a fresh-key submit to a session stored finished (completed by the last answer) is session_finished with the snapshot, before the version, the item and the option are looked at, and writes nothing", async () => {
  const user = await newUser(pool);
  const svc = service();
  const first = await svc.start(user, startBody({ size: 2 }));
  const mid = await svc.submit(user, act(first.snapshot, "answer"));
  const last = await svc.submit(user, act(mid.snapshot, "answer"));
  const done = last.snapshot;
  assert.deepEqual([done.status, done.finishedReason, done.sessionVersion], ["finished", "completed", 3]);
  const [row] = await sessionRows(user);
  assert.deepEqual([row.status, row.finished_reason, row.version], ["finished", "completed", 3]);
  const some = first.snapshot.currentItem.questionId;
  const bodies = tbl([
    ["the stored version", {}],
    ["a stale version", { expectedSessionVersion: 1 }],
    ["an old version", { expectedSessionVersion: 2 }],
    ["a version ahead", { expectedSessionVersion: 99 }],
    ["an unknown option", { optionId: "zz" }],
    ["an unknown question", { questionId: "nope" }],
    ["an answered question", { questionId: some }],
    ["another revision", { questionRevision: "f".repeat(64) }],
  ]);
  for (const [name, over] of bodies) {
    const body = {
      sessionId: done.sessionId,
      expectedSessionVersion: 3,
      questionId: some,
      questionRevision: first.snapshot.currentItem.questionRevision,
      action: "answer",
      optionId: KEY_OF[some],
      idempotencyKey: nextKey(),
      ...over,
    };
    const err = await writesNothing(user, (s) => refused(s.submit(user, body), "session_finished", true));
    assert.deepEqual(err.snapshot, done, name);
  }
  const skip = { ...act(first.snapshot, "skip", nextKey()), expectedSessionVersion: 3 };
  await writesNothing(user, (s) => refused(s.submit(user, skip), "session_finished", true));
  assert.equal((await attemptRows(user)).length, 2, "no attempt was added");
});

it("T4: input is judged before any lock or statement, by shape only", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody());
  const good = act(snapshot, "answer");
  const { optionId: _drop, ...noOption } = good;
  const bad = [
    null,
    "x",
    noOption,
    { ...good, optionId: null },
    { ...good, optionId: "" },
    { ...act(snapshot, "skip"), optionId: "a" },
    { ...good, sessionId: "not-a-uuid" },
    { ...good, expectedSessionVersion: "1" },
    { ...good, expectedSessionVersion: 1.5 },
    { ...good, questionId: "" },
    { ...good, questionRevision: "" },
    { ...good, action: "other" },
    { ...good, idempotencyKey: "nope" },
  ];
  const rec = recordingPool(pool);
  const svc = createSessionService({ pool: rec, bank: bank0, now: clockAt().now });
  for (const body of bad) await refused(svc.submit(user, body), "invalid_input");
  assert.deepEqual(rec.statements, [], "no connection was used");
});

it("T4: a submit to an expired session stores the expiry and answers session_finished, at the stored and at a stale version", async () => {
  for (const version of [1, 7]) {
    const user = await newUser(pool);
    const clock = clockAt();
    const svc = service(bank0, clock);
    const { snapshot } = await svc.start(user, startBody({ size: 3 }));
    clock.date = new Date(NOW.getTime() + 31 * DAY);
    const before = await itemRows(snapshot.sessionId);
    const err = await refused(
      svc.submit(user, act(snapshot, "answer", nextKey(), { expectedSessionVersion: version })),
      "session_finished",
      true,
    );
    assert.equal(err.snapshot.status, "finished");
    assert.equal(err.snapshot.finishedReason, "expired");
    assert.equal(err.snapshot.currentItem, null);
    assert.equal(err.snapshot.sessionVersion, 2, "a stored expiry raises the version");
    const [row] = await sessionRows(user);
    assert.deepEqual(
      [
        row.status,
        row.finished_reason,
        row.version,
        row.score_correct,
        row.score_denominator,
        row.withdrawn_count,
      ],
      ["finished", "expired", 2, 0, 3, 0],
    );
    assert.deepEqual(row.finished_at, clock.date, "finished_at is the time of the write, not expires_at");
    assert.equal(row.expires_at.toISOString(), "2027-01-09T12:00:00.000Z", "expires_at stays");
    assert.deepEqual(await attemptRows(user), []);
    assert.deepEqual(await itemRows(snapshot.sessionId), before, "no item changed");
  }
});

it("T4: a replay of a submit accepted before the expiry returns the recorded result, nothing is written, the snapshot reports the expiry", async () => {
  const user = await newUser(pool);
  const clock = clockAt();
  const svc = service(bank0, clock);
  const { snapshot } = await svc.start(user, startBody({ size: 3 }));
  const body = act(snapshot, "answer");
  const first = await svc.submit(user, body);
  clock.date = new Date(NOW.getTime() + 40 * DAY);
  const replay = await writesNothing(user, (s) => s.submit(user, body), bank0, clock);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.feedback, first.feedback);
  assert.equal(replay.snapshot.status, "finished");
  assert.equal(replay.snapshot.finishedReason, "expired");
  assert.equal(replay.snapshot.currentItem, null);
  assert.equal("blocked" in replay.snapshot, false);
  assert.equal(replay.snapshot.sessionVersion, 2, "the stored version");
  assert.equal((await sessionRows(user))[0].status, "active", "still stored active");
});

it("T4: a session whose last pending item is gone is not finished by a read or a refusal; it is blocked", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 1 }));
  const only = (await itemRows(snapshot.sessionId))[0].question_id;
  const blocked = await writesNothing(
    user,
    (s) => s.get(user, { sessionId: snapshot.sessionId }),
    without(only),
  );
  assert.equal(blocked.snapshot.status, "active");
  assert.equal(blocked.snapshot.blocked, "all_remaining_withdrawn");
  assert.equal(blocked.snapshot.currentItem, null);
});

// ----------------------------------------------- submit: mode guard, ownership

const mockItem = (n) => ({
  questionId: "q-p-a1",
  state: "answered",
  selected: "a",
  correct: true,
  withAttempt: false,
  actionKey: key(n),
  actionHash: "6".repeat(64),
});

it("T1: a mock_exam row is refused by get (id and course), submit and start, with no content, no snapshot and no write", async () => {
  const user = await newUser(pool);
  const mock = sid(41);
  await seedSession(pool, bank0, {
    id: mock,
    userId: user,
    mode: "mock_exam",
    expiresAt: new Date(NOW.getTime() - DAY),
    items: [mockItem(5001), { questionId: "q-p-a2", state: "pending" }],
  });
  const noRow = await newUser(pool);
  const svc = (s) => s;
  // get by id; by course with mode mock_exam, with and without a row.
  await writesNothing(user, (s) => refused(s.get(user, { sessionId: mock }), "mode_not_available"));
  await writesNothing(user, (s) =>
    refused(s.get(user, { courseId: "course-one", mode: "mock_exam" }), "mode_not_available"),
  );
  await writesNothing(noRow, (s) =>
    refused(s.get(noRow, { courseId: "course-one", mode: "mock_exam" }), "mode_not_available"),
  );
  // by course without mode is a practice lookup: it neither selects nor discloses the mock row.
  const withMock = await writesNothing(user, (s) =>
    refused(s.get(user, { courseId: "course-one" }), "not_found"),
  );
  const withoutRow = await writesNothing(noRow, (s) =>
    refused(s.get(noRow, { courseId: "course-one" }), "not_found"),
  );
  assert.deepEqual(
    [withMock.code, Object.keys(withMock), withMock.message],
    [withoutRow.code, Object.keys(withoutRow), withoutRow.message],
  );
  // `mode` sent with `sessionId` is invalid_input, like both ids.
  await refused(svc(service()).get(user, { sessionId: mock, mode: "practice" }), "invalid_input");
  await refused(service().get(user, { sessionId: mock, courseId: "course-one" }), "invalid_input");
  await refused(service().get(user, {}), "invalid_input");
  await refused(service().get(user, { courseId: "course-one", mode: "bogus" }), "invalid_input");

  // submit: whatever the key, also one that matches a seeded item of the row, byte for byte.
  const q = "q-p-a2";
  const body = {
    sessionId: mock,
    expectedSessionVersion: 1,
    questionId: q,
    questionRevision: bank0.getQuestion(q).questionRevision,
    action: "answer",
    optionId: "b",
    idempotencyKey: nextKey(),
  };
  await writesNothing(user, (s) => refused(s.submit(user, body), "mode_not_available"));
  const matching = {
    ...body,
    questionId: "q-p-a1",
    questionRevision: bank0.getQuestion("q-p-a1").questionRevision,
    optionId: "a",
    idempotencyKey: key(5001),
  };
  const hashOf = sha(
    `{"action":"answer","expectedSessionVersion":1,"optionId":"a","questionId":"q-p-a1",` +
      `"questionRevision":"${matching.questionRevision}","sessionId":"${mock}"}`,
  );
  await pool.query(
    `UPDATE academy_session_item SET action_hash = $2 WHERE session_id = $1 AND position = 0`,
    [mock, hashOf],
  );
  await writesNothing(user, (s) => refused(s.submit(user, matching), "mode_not_available"));

  // The stored mode is judged before the items are read: nothing of a mock row's items is queried.
  for (const [what, run] of tbl([
    ["get by id", (/** @type {any} */ svc) => svc.get(user, { sessionId: mock })],
    ["submit", (/** @type {any} */ svc) => svc.submit(user, body)],
  ])) {
    const recorded = recordingPool(pool);
    const probeSvc = createSessionService({ pool: recorded, bank: bank0, now: clockAt().now });
    await refused(run(probeSvc), "mode_not_available");
    assert.deepEqual(
      recorded.statements.filter((text) => /academy_session_item/.test(text)),
      [],
      `${what}: no item of a mock row is read`,
    );
  }

  // start with mode mock_exam: before any receipt or session is read, also under a key that has a receipt.
  const startKey = nextKey();
  const mockStart = { idempotencyKey: startKey, courseId: "course-one", mode: "mock_exam" };
  const mockHash = sha(
    '{"courseId":"course-one","domainId":null,"filter":"remaining","mode":"mock_exam","replace":null,"size":10}',
  );
  await pool.query(
    `INSERT INTO academy_session_start (user_id, start_key, start_hash, session_id, resumed) VALUES ($1, $2, $3, $4, false)`,
    [user, startKey, mockHash, mock],
  );
  const rec = recordingPool(pool);
  const noIo = createSessionService({ pool: rec, bank: bank0, now: clockAt().now });
  await refused(noIo.start(user, mockStart), "mode_not_available");
  assert.deepEqual(withoutPurge(rec.statements), [], "refused before anything is read");
  await writesNothing(user, (s) =>
    refused(s.start(user, { ...mockStart, idempotencyKey: nextKey() }), "mode_not_available"),
  );
});

it("T1: foreign and unknown sessions are one not_found; an account that is gone is not_found and writes nothing", async () => {
  const owner = await newUser(pool);
  const { snapshot } = await service().start(owner, startBody());
  const intruder = await newUser(pool);
  const foreign = await writesNothing(intruder, (s) =>
    refused(s.get(intruder, { sessionId: snapshot.sessionId }), "not_found"),
  );
  const unknown = await refused(service().get(intruder, { sessionId: sid(99) }), "not_found");
  assert.deepEqual([foreign.message, Object.keys(foreign)], [unknown.message, Object.keys(unknown)]);
  const body = act(snapshot, "answer");
  const before = await dumpDb(pool, owner);
  const f = await refused(service().submit(intruder, body), "not_found");
  const u = await refused(service().submit(intruder, { ...body, sessionId: sid(98) }), "not_found");
  assert.deepEqual([f.message, Object.keys(f)], [u.message, Object.keys(u)]);
  assert.deepEqual(await dumpDb(pool, owner), before);

  const ghost = randomUUID();
  const rec = recordingPool(pool);
  const svc = createSessionService({ pool: rec, bank: bank0, now: clockAt().now });
  await refused(svc.start(ghost, startBody()), "not_found");
  await refused(svc.submit(ghost, body), "not_found");
  assert.deepEqual(writesOf(rec.statements), []);
  assert.deepEqual(await sessionRows(ghost), []);
  assert.deepEqual(await quotaRows(ghost), []);
});

it("a write that finds the learner lock held is session_busy and writes nothing; another learner is unaffected", async () => {
  const user = await newUser(pool);
  const other = await newUser(pool);
  const { snapshot } = await service().start(user, startBody());
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(`SELECT pg_advisory_xact_lock(1755900000, hashtext($1))`, [user]);
    await writesNothing(user, (s) => refused(s.start(user, startBody()), "session_busy"));
    await writesNothing(user, (s) => refused(s.submit(user, act(snapshot, "answer")), "session_busy"));
    await service().start(other, startBody());
    // A read does not take the learner lock.
    assert.equal(
      (await service().get(user, { sessionId: snapshot.sessionId })).snapshot.sessionId,
      snapshot.sessionId,
    );
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
  assert.equal((await service().submit(user, act(snapshot, "answer"))).replayed, false);
});

// ------------------------------------------------------------------- get (T1)

it("T1: get by id and by course answer alike; no active session is not_found, also when a finished one exists", async () => {
  const user = await newUser(pool);
  const svc = service();
  await refused(svc.get(user, { courseId: "course-one" }), "not_found");
  // A course id with U+0000 is not stored anywhere: not_found, as for any course without an active session.
  for (const courseId of ["a\u0000b", "\u0000", "course-one\u0000"]) {
    await writesNothing(user, (s) => refused(s.get(user, { courseId }), "not_found"));
  }
  const a = await svc.start(user, startBody({ size: 1 }));
  for (const courseId of ["a\u0000b", "course-one\u0000"]) {
    await writesNothing(user, (s) => refused(s.get(user, { courseId }), "not_found"));
  }
  const byId = await writesNothing(user, (s) => s.get(user, { sessionId: a.snapshot.sessionId }));
  const byCourse = await writesNothing(user, (s) => s.get(user, { courseId: "course-one" }));
  const byCourseMode = await svc.get(user, { courseId: "course-one", mode: "practice" });
  assert.deepEqual(byId, { snapshot: a.snapshot });
  assert.deepEqual(byCourse, byId);
  assert.deepEqual(byCourseMode, byId);
  const done = await svc.submit(user, act(a.snapshot, "answer"));
  assert.equal(done.snapshot.status, "finished");
  assert.deepEqual((await svc.get(user, { sessionId: a.snapshot.sessionId })).snapshot, done.snapshot);
  await refused(svc.get(user, { courseId: "course-one" }), "not_found");
  await refused(svc.get(user, { courseId: "course-two" }), "not_found");
  const b = await svc.start(user, startBody({ size: 1 }));
  assert.equal((await svc.get(user, { courseId: "course-one" })).snapshot.sessionId, b.snapshot.sessionId);
});

it("T1: get of an expired, still stored active session reports finished/expired with no write, by id and by course", async () => {
  const user = await newUser(pool);
  const clock = clockAt();
  const svc = service(bank0, clock);
  const { snapshot } = await svc.start(user, startBody({ size: 3 }));
  const { snapshot: s2 } = await svc.submit(user, act(snapshot, "answer"));
  clock.date = new Date(NOW.getTime() + 31 * DAY);
  for (const body of [{ sessionId: snapshot.sessionId }, { courseId: "course-one" }]) {
    const { snapshot: seen } = await writesNothing(user, (s) => s.get(user, body), bank0, clock);
    assert.equal(seen.status, "finished");
    assert.equal(seen.finishedReason, "expired");
    assert.equal(seen.currentItem, null);
    assert.equal("blocked" in seen, false);
    assert.equal(seen.sessionVersion, s2.sessionVersion, "the stored version");
    assert.deepEqual(seen.counts, {
      total: 3,
      answered: 1,
      correct: 1,
      skipped: 0,
      withdrawn: 0,
      remaining: 2,
    });
  }
  // The counts follow the serving bundle: a pending item that is gone is withdrawn.
  const pendingQ = (await itemRows(snapshot.sessionId))[1].question_id;
  const { snapshot: skewed } = await writesNothing(
    user,
    (s) => s.get(user, { sessionId: snapshot.sessionId }),
    without(pendingQ),
    clock,
  );
  assert.deepEqual(skewed.counts, {
    total: 3,
    answered: 1,
    correct: 1,
    skipped: 0,
    withdrawn: 1,
    remaining: 1,
  });
  assert.equal((await sessionRows(user))[0].status, "active");
});

it("get shows one committed state: a write that commits between its reads shows wholly or not at all", async () => {
  const { createStatementHold } = await import("./helpers/oauth-hold.mjs");
  const hold = createStatementHold();
  try {
    const user = await newUser(pool);
    const svc = service();
    const started = await svc.start(user, startBody({ size: 2 }));
    const { snapshot: s2 } = await svc.submit(user, act(started.snapshot, "answer"));
    assert.equal(s2.counts.remaining, 1);
    // The read is paused after its session statement and before its items statement; the last answer commits meanwhile.
    const seen = await hold.held(
      /FROM academy_session_item i/,
      () => svc.get(user, { sessionId: s2.sessionId }),
      async () => {
        const done = await svc.submit(user, act(s2, "answer"));
        assert.equal(done.snapshot.status, "finished");
      },
    );
    assert.deepEqual(seen.snapshot, s2, "wholly the old state, not an active session with no pending item");
    assert.equal((await svc.get(user, { sessionId: s2.sessionId })).snapshot.status, "finished");
  } finally {
    hold.restore();
  }
});

// ------------------------------------------------ start on an expired session

/** A session of 3 items with the first answered, expired 10 days ago at `clock`. */
async function expiredSession(over = {}) {
  const user = await newUser(pool);
  const clock = clockAt();
  const svc = service(bank0, clock);
  const startKeyValue = nextKey();
  const { snapshot } = await svc.start(user, startBody({ size: 3, ...over }, startKeyValue));
  const { snapshot: s2 } = await svc.submit(user, act(snapshot, "answer"));
  clock.date = new Date(NOW.getTime() + 40 * DAY);
  // 40 days on, the quota row of the first day is stale and the purge that every later start runs removes it
  // (slice 1e, line 6). These tests are about what the start's own transaction writes, so they begin without it.
  await pool.query(`DELETE FROM academy_session_quota WHERE user_id = $1`, [user]);
  return { user, clock, svc, snapshot: s2, startKey: startKeyValue, sessionId: snapshot.sessionId };
}
const oldRow = async (user) => (await sessionRows(user))[0];

it("T1: a start on an expired active session stores the expiry and its score, then creates the new session", async () => {
  const { user, clock, svc, sessionId } = await expiredSession();
  const before = await oldRow(user);
  const { snapshot, resumed } = await svc.start(user, startBody());
  assert.equal(resumed, false);
  assert.notEqual(snapshot.sessionId, sessionId, "the expired session is never returned as the active one");
  assert.equal(snapshot.sessionVersion, 1);
  assert.equal(snapshot.status, "active");
  const rows = await sessionRows(user);
  assert.equal(rows.length, 2);
  const [old, fresh] = rows;
  assert.deepEqual(
    [
      old.status,
      old.finished_reason,
      old.version,
      old.score_correct,
      old.score_denominator,
      old.withdrawn_count,
    ],
    ["finished", "expired", 3, 1, 3, 0],
  );
  assert.deepEqual(old.finished_at, clock.date, "finished_at is the time of the write");
  assert.deepEqual(old.expires_at, before.expires_at, "expires_at stays");
  assert.ok(old.finished_at > old.expires_at);
  assert.equal(fresh.status, "active");
  assert.equal(rows.filter((r) => r.status === "active").length, 1, "exactly one active row");
  assert.deepEqual(
    (await receipts(user)).map((r) => [r.session_id, r.resumed]),
    [
      [old.id, false],
      [fresh.id, false],
    ],
  );
  assert.deepEqual(await quotaRows(user), [{ day: "2027-01-19", channel: "web", sessions: 1, items: 5 }]);
});

it("T1: an expiry stored late scores with the serving bundle: a pending item that is gone counts as withdrawn", async () => {
  const { user, clock, sessionId } = await expiredSession();
  const items = await itemRows(sessionId);
  const gone = items[2].question_id;
  const served = without(gone);
  await service(served, clock).start(user, startBody());
  const [old] = await sessionRows(user);
  assert.deepEqual(
    [old.finished_reason, old.score_correct, old.score_denominator, old.withdrawn_count],
    ["expired", 1, 2, 1],
  );
  assert.deepEqual(old.finished_at, clock.date);
  // A later change of the serving bundle leaves the stored counts as they were.
  const { snapshot } = await service(bank0, clock).get(user, { sessionId });
  assert.deepEqual(snapshot.counts, {
    total: 3,
    answered: 1,
    correct: 1,
    skipped: 0,
    withdrawn: 1,
    remaining: 1,
  });
});

it("T1: a start refused after it stored the expiry keeps the expiry and creates nothing, for each refusal", async () => {
  const noCourse = bankOf([question("q-z-1", "domain-1", "course-two")], [FIXTURE_CATALOG[1]]);
  const table = tbl([
    ["daily session cap", { quota: [40, 0] }, {}, bank0, "daily_limit_reached"],
    ["daily item cap", { quota: [0, 996] }, {}, bank0, "daily_limit_reached"],
    ["no eligible question", {}, { filter: "mistakes" }, bank0, "no_eligible_questions"],
    ["a domain the course does not list", {}, { domainId: "domain-9" }, bank0, "invalid_input"],
    ["a course the catalogue no longer lists", {}, {}, noCourse, "invalid_input"],
  ]);
  for (const [name, seed, body, bank, code] of table) {
    const { user, clock, sessionId } = await expiredSession();
    if (seed.quota) await seedQuota(user, "web", seed.quota[0], seed.quota[1], "2027-01-19");
    const quotaBefore = await quotaRows(user);
    await refused(service(bank, clock).start(user, startBody(body)), code);
    const rows = await sessionRows(user);
    assert.equal(rows.length, 1, `${name}: no session was created`);
    assert.deepEqual(
      [rows[0].id, rows[0].status, rows[0].finished_reason, rows[0].version],
      [sessionId, "finished", "expired", 3],
      name,
    );
    assert.equal((await receipts(user)).length, 1, `${name}: no receipt`);
    assert.deepEqual(await quotaRows(user), quotaBefore, `${name}: no quota claimed`);
    // The next start without the refused part creates the new session.
    if (!seed.quota) {
      const next = await service(bank0, clock).start(user, startBody());
      assert.notEqual(next.snapshot.sessionId, sessionId);
    }
  }
});

it("T1: a start refused before it reads the session stores nothing: size 51, idempotency_conflict, a replay", async () => {
  const { user, clock, svc, startKey: k, snapshot } = await expiredSession();
  const stored = await dumpDb(pool, user);
  await refused(svc.start(user, startBody({ size: 51 })), "invalid_input");
  assert.deepEqual(await dumpDb(pool, user), stored, "size 51 under a fresh key");
  await refused(svc.start(user, startBody({ size: 2 }, k)), "idempotency_conflict");
  assert.deepEqual(await dumpDb(pool, user), stored, "a key reused with another payload");
  assert.equal((await oldRow(user)).status, "active");
  assert.equal((await oldRow(user)).version, 2);
  // The creating key replays: no expiry is stored, and the snapshot reports it as a read does.
  const replay = await writesNothing(user, (s) => s.start(user, startBody({ size: 3 }, k)), bank0, clock);
  assert.equal(replay.resumed, false);
  assert.equal(replay.snapshot.status, "finished");
  assert.equal(replay.snapshot.finishedReason, "expired");
  assert.equal(replay.snapshot.sessionVersion, snapshot.sessionVersion);
});

it("T1: a resumed start over a live session and a start over a finished one are not expiries", async () => {
  const user = await newUser(pool);
  const svc = service();
  const a = await svc.start(user, startBody({ size: 1 }));
  const done = await svc.submit(user, act(a.snapshot, "answer"));
  assert.equal(done.snapshot.status, "finished");
  const b = await svc.start(user, startBody({ size: 1 }));
  assert.notEqual(b.snapshot.sessionId, a.snapshot.sessionId);
  assert.equal((await sessionRows(user))[0].version, 2, "the finished session is untouched");
});

// --------------------------------------------------------- T6: faults, mapping

it("T6: a fault after the attempt insert leaves no attempt and no version change, at every point and SQLSTATE", async () => {
  const points = tbl([
    ["academy_session_item", "UPDATE", "after the attempt insert"],
    ["academy_session", "UPDATE", "after the item update"],
  ]);
  for (const [tbl, op, where] of points) {
    for (const code of ["XX000", "57014", "55P03", "23505"]) {
      const user = await newUser(pool);
      const { snapshot } = await service().start(user, startBody({ size: 2 }));
      const before = await dumpDb(pool, user);
      await injectFault(pool, tbl, op, code);
      try {
        const attempt = service().submit(user, act(snapshot, "answer"));
        if (code === "57014" || code === "55P03") {
          const err = await refused(attempt, "temporarily_unavailable");
          assert.equal(Object.hasOwn(err, "snapshot"), false);
        } else {
          // A database error the design does not map is never turned into a domain answer.
          const err = await attempt.then(
            () => assert.fail("accepted"),
            (/** @type {any} */ e) => e,
          );
          assert.ok(!(err instanceof SessionError), `${where} ${code}`);
          assert.equal(err.code, code);
        }
      } finally {
        await clearFaults(pool);
      }
      assert.deepEqual(
        await dumpDb(pool, user),
        before,
        `${where}, ${code}: nothing moved, no attempt, no version change`,
      );
      assert.equal(
        (await service().submit(user, act(snapshot, "answer"))).replayed,
        false,
        "the key was never used",
      );
    }
  }
});

it("T6: a fault at the attempt insert itself, and a skip with a fault at the session update, leave nothing", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const before = await dumpDb(pool, user);
  await injectFault(pool, "attempts", "INSERT", "57014");
  try {
    await refused(service().submit(user, act(snapshot, "answer")), "temporarily_unavailable");
  } finally {
    await clearFaults(pool);
  }
  await injectFault(pool, "academy_session", "UPDATE", "55P03");
  try {
    await refused(service().submit(user, act(snapshot, "skip")), "temporarily_unavailable");
  } finally {
    await clearFaults(pool);
  }
  assert.deepEqual(await dumpDb(pool, user), before);
});

it("a statement that touches no row it had to touch is a plain error, never a domain answer, and nothing is committed", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 3 }));
  const before = await dumpDb(pool, user);
  await pool.query(`CREATE FUNCTION test_skip_row() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN RETURN NULL; END $f$`);
  await pool.query(
    `CREATE TRIGGER test_skip_row BEFORE UPDATE ON academy_session_item FOR EACH ROW EXECUTE FUNCTION test_skip_row()`,
  );
  try {
    for (const action of ["answer", "skip"]) {
      const err = await service()
        .submit(user, act(snapshot, action))
        .then(
          () => assert.fail("accepted"),
          (/** @type {any} */ e) => e,
        );
      assert.ok(!(err instanceof SessionError), `${action}: not a domain answer: ${err}`);
      assert.equal(err.code, undefined, `${action}: no code`);
      assert.match(err.message, /expected one row, changed 0/);
      assert.deepEqual(await dumpDb(pool, user), before, `${action}: nothing was committed`);
    }
  } finally {
    await pool.query(`DROP TRIGGER test_skip_row ON academy_session_item`);
    await pool.query(`DROP FUNCTION test_skip_row()`);
  }
});

it("T6: a real statement timeout after the attempt insert is temporarily_unavailable and rolls everything back", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const before = await dumpDb(pool, user);
  await injectFault(pool, "academy_session_item", "UPDATE", "sleep");
  try {
    await refused(service().submit(user, act(snapshot, "answer")), "temporarily_unavailable");
  } finally {
    await clearFaults(pool);
  }
  assert.deepEqual(await dumpDb(pool, user), before);
});

it("T6: a start over an expired session whose transaction fails after the expiry was written writes nothing at all", async () => {
  const points = tbl([
    ["academy_session", "INSERT"],
    ["academy_session_item", "INSERT"],
    ["academy_session_start", "INSERT"],
  ]);
  for (const [tbl, op] of points) {
    for (const code of ["57014", "55P03"]) {
      const { user, clock } = await expiredSession();
      const before = await dumpDb(pool, user);
      await injectFault(pool, tbl, op, code);
      try {
        await refused(service(bank0, clock).start(user, startBody()), "temporarily_unavailable");
      } finally {
        await clearFaults(pool);
      }
      const after = await dumpDb(pool, user);
      assert.deepEqual(
        after,
        before,
        `${tbl} ${code}: the row is still stored active at its version, no session, receipt or quota`,
      );
      assert.equal(after.session[0].status, "active");
    }
  }
  // An error that is not mapped surfaces as it is.
  const { user, clock } = await expiredSession();
  await injectFault(pool, "academy_session", "INSERT", "XX000");
  try {
    const err = await service(bank0, clock)
      .start(user, startBody())
      .then(
        () => assert.fail("accepted"),
        (/** @type {any} */ e) => e,
      );
    assert.ok(!(err instanceof SessionError));
    assert.equal(err.code, "XX000");
  } finally {
    await clearFaults(pool);
  }
});

/** A pool whose first `n` transactions fail with `code` at their learner-lock statement. */
function flakyPool(real, n, code) {
  let begun = 0;
  let failures = 0;
  return {
    connections: () => begun,
    connect: async () => {
      const client = await real.connect();
      begun += 1;
      const failing = failures < n;
      if (failing) failures += 1;
      return {
        query: (text, params) =>
          failing && typeof text === "string" && text.includes("pg_try_advisory_xact_lock")
            ? Promise.reject(Object.assign(new Error(`injected ${code}`), { code }))
            : client.query(text, params),
        release: (/** @type {any} */ e) => client.release(e),
      };
    },
  };
}

it("a deadlock or serialization failure is retried once; the second one is temporarily_unavailable", async () => {
  for (const code of ["40P01", "40001"]) {
    const user = await newUser(pool);
    const once = flakyPool(pool, 1, code);
    const svc = createSessionService({ pool: once, bank: bank0, now: clockAt().now, random: lcg(3) });
    const { snapshot } = await svc.start(user, startBody({ size: 2 }));
    assert.equal(once.connections(), 3, `${code}: the transaction twice, and the purge that follows it`);
    const twice = flakyPool(pool, 2, code);
    const failing = createSessionService({ pool: twice, bank: bank0, now: clockAt().now });
    await refused(failing.submit(user, act(snapshot, "answer")), "temporarily_unavailable");
    assert.equal(twice.connections(), 2, `${code}: not retried a second time`);
    assert.deepEqual(await attemptRows(user), []);
    // A retry of a submit that did commit must not write twice: the key is judged again from the top.
    const ok = await service().submit(user, act(snapshot, "answer"));
    assert.equal(ok.replayed, false);
    assert.equal((await attemptRows(user)).length, 1);
  }
});

it("a pool that cannot lend a connection, a refused or a lost connection, are temporarily_unavailable on every operation", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody());
  const errors = [
    Object.assign(new Error("timeout exceeded when trying to connect"), {}),
    Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
    Object.assign(new Error("Connection terminated unexpectedly"), {}),
    Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }),
  ];
  for (const err of errors) {
    const broken = { connect: () => Promise.reject(err) };
    // The purge of a start cannot lend a connection either; its error is swallowed (here: not logged).
    const svc = createSessionService({
      pool: broken,
      bank: bank0,
      now: clockAt().now,
      onPurgeError: () => {},
    });
    await refused(svc.start(user, startBody()), "temporarily_unavailable");
    await refused(svc.submit(user, act(snapshot, "answer")), "temporarily_unavailable");
    await refused(svc.get(user, { sessionId: snapshot.sessionId }), "temporarily_unavailable");
  }
  // A programming error, or a database error the design does not map, is not a domain answer.
  const boom = createSessionService({
    pool: { connect: () => Promise.reject(new TypeError("boom")) },
    bank: bank0,
    now: clockAt().now,
  });
  await assert.rejects(boom.get(user, { sessionId: snapshot.sessionId }), TypeError);
  const syntax = createSessionService({
    pool: { connect: () => Promise.reject(Object.assign(new Error("syntax"), { code: "42601" })) },
    bank: bank0,
    now: clockAt().now,
    onPurgeError: () => {},
  });
  await assert.rejects(
    syntax.start(user, startBody()),
    (/** @type {any} */ e) => !(e instanceof SessionError) && e.code === "42601",
  );
});

it("stored state that cannot be read is temporarily_unavailable, never empty, never finished, never a created session", async () => {
  const tampers = tbl([
    [
      "a finished session whose stored score is not its correct answers",
      async (user, sessionId) => {
        await pool.query(`UPDATE academy_session SET score_correct = 0 WHERE id = $1`, [sessionId]);
      },
      "finished",
    ],
    [
      "a finished session whose denominator and withdrawn count are not its items",
      async (user, sessionId) => {
        await pool.query(`UPDATE academy_session SET score_denominator = 1 WHERE id = $1`, [sessionId]);
      },
      "finished",
    ],
    [
      "a session with no items",
      async (user, sessionId) => {
        await pool.query(`DELETE FROM academy_session_item WHERE session_id = $1`, [sessionId]);
      },
      "active",
    ],
    [
      "an active session whose items are all answered",
      async (user, sessionId) => {
        await pool.query(
          `UPDATE academy_session_item SET skipped_at = now(), action_key = gen_random_uuid(), action_hash = repeat('1', 64) WHERE session_id = $1`,
          [sessionId],
        );
      },
      "active",
    ],
    [
      "an item whose option order is not a permutation of the options",
      async (_user, sessionId) => {
        await pool.query(
          `UPDATE academy_session_item SET option_order = ARRAY['a','b','c','x'] WHERE session_id = $1`,
          [sessionId],
        );
      },
      "active",
    ],
  ]);
  for (const [name, tamper, kind] of tampers) {
    const user = await newUser(pool);
    const svc = service();
    const startRequest = startBody({ size: 2 });
    let { snapshot } = await svc.start(user, startRequest);
    const sessionId = snapshot.sessionId;
    if (kind === "finished") {
      ({ snapshot } = await svc.submit(user, act(snapshot, "answer")));
      ({ snapshot } = await svc.submit(user, act(snapshot, "answer")));
      assert.equal(snapshot.status, "finished");
    }
    const submitBody = {
      sessionId,
      expectedSessionVersion: snapshot.sessionVersion,
      questionId: "q-p-a1",
      questionRevision: bank0.getQuestion("q-p-a1").questionRevision,
      action: "skip",
      idempotencyKey: nextKey(),
    };
    await tamper(user, sessionId);
    // A submit reads the row under its lock and binds the stored score to the items before it judges anything:
    // a finished session with a score that does not fit is unreadable, not "session_finished" with a snapshot.
    const refusedSubmit = await refused(svc.submit(user, submitBody), "temporarily_unavailable");
    assert.ok(!Object.hasOwn(refusedSubmit, "snapshot"), `${name}: a submit discloses no snapshot`);
    const err = await refused(svc.get(user, { sessionId }), "temporarily_unavailable");
    assert.ok(!Object.hasOwn(err, "snapshot"), name);
    await refused(
      svc.get(user, { courseId: "course-one" }),
      kind === "finished" ? "not_found" : "temporarily_unavailable",
    );
    if (kind !== "finished") {
      await refused(svc.start(user, startBody()), "temporarily_unavailable");
    }
    // The repeat of the start that created the session replays its receipt: the session as it is stored now, and
    // a stored state that cannot be read is no more a snapshot here than on get or submit.
    const replay = await refused(svc.start(user, startRequest), "temporarily_unavailable");
    assert.ok(!Object.hasOwn(replay, "snapshot"), `${name}: a replayed start discloses no snapshot`);
  }
});

/** A session row of a result as the store selects it: one with both a `mode` and a `course_id`. */
const isSessionRow = (/** @type {any} */ row) => "mode" in row && "course_id" in row;
const MISSING = Symbol("a column the statement did not return");

it("a stored mode that cannot be read is temporarily_unavailable on get and submit, before any item is read, never mode_not_available", async () => {
  // The CHECK on the column keeps these out of the table, so the rows are rewritten on their way out of the
  // database: a column that did not come back, a null, and two texts that are not a mode.
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 3 }));
  const runs = tbl([
    ["get by id", (/** @type {any} */ svc) => svc.get(user, { sessionId: snapshot.sessionId })],
    ["get by course", (/** @type {any} */ svc) => svc.get(user, { courseId: "course-one" })],
    ["submit", (/** @type {any} */ svc) => svc.submit(user, act(snapshot, "answer"))],
  ]);
  for (const [label, mode] of tbl([
    ["no column", MISSING],
    ["null", null],
    ["an unknown text", "zzz"],
    ["an empty text", ""],
    ["another case", "PRACTICE"],
  ])) {
    for (const [what, run] of runs) {
      const before = await dumpDb(pool, user);
      const rewriting = rewritingPool(pool, (_sql, result) =>
        !Array.isArray(result.rows)
          ? result
          : {
              ...result,
              rows: result.rows.map((/** @type {any} */ row) => {
                if (!isSessionRow(row)) return row;
                if (mode !== MISSING) return { ...row, mode };
                const { mode: _gone, ...rest } = row;
                return rest;
              }),
            },
      );
      const svc = createSessionService({ pool: rewriting, bank: bank0, now: clockAt().now });
      await refused(run(svc), "temporarily_unavailable");
      assert.deepEqual(
        rewriting.statements.filter((text) => /academy_session_item/.test(text)),
        [],
        `${label}, ${what}: the mode is judged before any item is read`,
      );
      assert.deepEqual(writesOf(rewriting.statements), [], `${label}, ${what}: nothing written`);
      assert.deepEqual(await dumpDb(pool, user), before, `${label}, ${what}: no row moved`);
    }
  }
});

it("a session or an item that cannot be read back inside the transaction that wrote it is temporarily_unavailable and the whole transaction is rolled back", async () => {
  // The read after the writes asks for the session by id with no lock; empty, it is not "the session is gone":
  // it is a state that could not be observed, and what was written under it is not committed.
  const vanished = (/** @type {string} */ sql, /** @type {any} */ result) =>
    Array.isArray(result.rows) && /WHERE id = \$1 AND user_id = \$2\s*$/.test(sql)
      ? { ...result, rows: [], rowCount: 0 }
      : result;
  const user = await newUser(pool);
  const asked = async (
    /** @type {string} */ who,
    /** @type {(svc: any) => Promise<any>} */ run,
    rewrite = vanished,
  ) => {
    const before = await dumpDb(pool, who);
    const svc = createSessionService({
      pool: rewritingPool(pool, rewrite),
      bank: bank0,
      now: clockAt().now,
      random: lcg(3),
    });
    await refused(run(svc), "temporarily_unavailable");
    assert.deepEqual(await dumpDb(pool, who), before, "nothing of the transaction was committed");
  };
  // start, new session: no session, no items, no receipt, no quota
  await asked(user, (svc) => svc.start(user, startBody({ size: 3 })));
  assert.deepEqual(await sessionRows(user), []);
  assert.deepEqual(await quotaRows(user), []);
  // submit: no attempt, no answered item, no version change
  const { snapshot } = await service().start(user, startBody({ size: 3 }));
  await asked(user, (svc) => svc.submit(user, act(snapshot, "answer")));
  assert.equal((await attemptRows(user)).length, 0);
  // submit on an expired session: the expiry that this request would store is rolled back with it
  const later = clockAt(new Date(NOW.getTime() + 40 * DAY));
  const before = await dumpDb(pool, user);
  const svc = createSessionService({ pool: rewritingPool(pool, vanished), bank: bank0, now: later.now });
  await refused(svc.submit(user, act(snapshot, "answer")), "temporarily_unavailable");
  assert.deepEqual(await dumpDb(pool, user), before);
  assert.equal((await sessionRows(user))[0].status, "active");
  // submit whose answered or skipped item is missing from the read-back: the feedback cannot be built, so
  // nothing is committed. (The second read of the items in a transaction is the read-back.)
  let reads = 0;
  const itemMissing = (/** @type {string} */ sql, /** @type {any} */ result) => {
    if (/^BEGIN/.test(sql)) reads = 0;
    if (!Array.isArray(result.rows) || !/FROM academy_session_item i/.test(sql)) return result;
    reads += 1;
    if (reads !== 2) return result;
    const rows = result.rows.filter((/** @type {any} */ row) => row.position !== 0);
    return { ...result, rows, rowCount: rows.length };
  };
  for (const action of ["answer", "skip"]) {
    await asked(user, (svc) => svc.submit(user, act(snapshot, action)), itemMissing);
    assert.equal((await attemptRows(user)).length, 0, `${action}: no attempt`);
    assert.equal((await sessionRows(user))[0].version, 1, `${action}: no version change`);
  }
  // The read-back of a session that this very write finished carries its stored score bound to its items too:
  // a score that is not the one just written (a read-back that is not the committed state) is not shown.
  const solo = await newUser(pool);
  const lone = await service().start(solo, startBody({ size: 1 }));
  const wrongScore = (/** @type {string} */ sql, /** @type {any} */ result) =>
    Array.isArray(result.rows) && /WHERE id = \$1 AND user_id = \$2\s*$/.test(sql)
      ? { ...result, rows: result.rows.map((/** @type {any} */ r) => ({ ...r, score_correct: 0 })) }
      : result;
  await asked(solo, (svc) => svc.submit(solo, act(lone.snapshot, "answer")), wrongScore);
  assert.equal((await sessionRows(solo))[0].status, "active", "the finishing write was rolled back");
  assert.deepEqual(await attemptRows(solo), []);
  // Control: the same submit with a faithful read-back finishes the session.
  const finished = await service().submit(solo, act(lone.snapshot, "answer"));
  assert.equal(finished.snapshot.status, "finished");
});

it("submit records the channel it came in on as answered_via, web by default, mcp when the caller says so", async () => {
  for (const [options, via] of tbl([
    [undefined, "web"],
    [{ channel: "web" }, "web"],
    [{ channel: "mcp", hooks: { clientId: "https://chatgpt.com/oauth/client.json" } }, "mcp"],
  ])) {
    const user = await newUser(pool);
    const svc = service();
    const { snapshot } = await svc.start(user, startBody({ size: 2 }));
    await svc.submit(user, act(snapshot, "answer"), options);
    const rows = await itemRows(snapshot.sessionId);
    assert.deepEqual(
      rows.map((r) => r.answered_via),
      [via, null],
      `${JSON.stringify(options)}`,
    );
  }
  await assert.rejects(service().submit(await newUser(pool), {}, { channel: "sms" }), TypeError);
});

/** A pool whose clients read no quota row: the state of a read that a concurrent claim has overtaken. */
function staleQuotaPool(/** @type {import("pg").Pool} */ real) {
  return {
    connect: async () => {
      const client = await real.connect();
      return {
        query: (/** @type {any} */ text, /** @type {any} */ params) =>
          /FROM academy_session_quota/.test(typeof text === "string" ? text : text.text)
            ? Promise.resolve({ rows: [], rowCount: 0 })
            : client.query(text, params),
        release: (/** @type {any} */ err) => client.release(err),
      };
    },
  };
}

it("the quota claim is the backstop of the policy's cap check: with a stale read every cap of each channel still holds", async () => {
  for (const [channel, cap] of CAPS) {
    for (const [seed, size, ok] of tbl([
      [[cap.sessions - 1, 0], 1, true],
      [[cap.sessions, 0], 1, false],
      [[cap.sessions + 1, 0], 1, false],
      [[0, cap.items - 3], 3, true],
      [[0, cap.items - 2], 3, false],
    ])) {
      const user = await newUser(pool);
      await seedQuota(user, channel, seed[0], seed[1]);
      const svc = createSessionService({
        pool: staleQuotaPool(pool),
        bank: bank0,
        now: clockAt().now,
        random: lcg(3),
      });
      const start = svc.start(user, startBody({ size }), { channel });
      const label = `${channel} ${seed} size ${size}`;
      if (ok) {
        await start;
        assert.equal((await sessionRows(user)).length, 1, label);
      } else {
        const err = await refused(start, "daily_limit_reached");
        assert.equal(/** @type {any} */ (err).detail, "claim", label);
        assert.deepEqual(await sessionRows(user), [], `${label}: the claim failed, so nothing was created`);
        assert.deepEqual(await receipts(user), [], `${label}: and no receipt`);
        assert.deepEqual(
          await quotaRows(user),
          [{ day: "2026-12-10", channel, sessions: seed[0], items: seed[1] }],
          `${label}: and the counters did not move`,
        );
      }
    }
  }
});

it("the quota claim that fails behind a stale read refuses like any cap after an expiry: the expiry is committed, nothing is created, on each channel and each cap", async () => {
  for (const [channel, cap] of CAPS) {
    for (const [seed, size] of tbl([
      [[cap.sessions, 0], 1],
      [[cap.sessions + 1, 0], 1],
      [[0, cap.items - 2], 3],
      [[0, cap.items], 1],
    ])) {
      const { user, clock, sessionId } = await expiredSession();
      await seedQuota(user, channel, seed[0], seed[1], "2027-01-19");
      const quotaBefore = await quotaRows(user);
      assert.ok(
        quotaBefore.some((r) => r.day === "2027-01-19" && r.channel === channel && r.sessions === seed[0]),
        "the seed is on the day of the start",
      );
      const label = `${channel} ${seed} size ${size}`;
      const svc = createSessionService({
        pool: staleQuotaPool(pool),
        bank: bank0,
        now: clock.now,
        random: lcg(3),
      });
      const err = await refused(svc.start(user, startBody({ size }), { channel }), "daily_limit_reached");
      assert.equal(/** @type {any} */ (err).detail, "claim", `${label}: it was the claim that refused`);
      const rows = await sessionRows(user);
      assert.deepEqual(
        rows.map((r) => [r.id, r.status, r.finished_reason, r.version]),
        [[sessionId, "finished", "expired", 3]],
        `${label}: the expiry is stored and no session was created`,
      );
      assert.equal((await receipts(user)).length, 1, `${label}: no receipt`);
      assert.deepEqual(await quotaRows(user), quotaBefore, `${label}: the counters did not move`);
    }
  }
});

it("T1/T8: a start of each channel that the policy refuses at that channel's cap commits the expiry it met, and the cap judged is the channel's own", async () => {
  for (const [channel, cap] of CAPS) {
    for (const [name, seed, body, code] of tbl([
      ["sessions at the cap", [cap.sessions, 0], { size: 1 }, "daily_limit_reached"],
      ["sessions over the cap", [cap.sessions + 1, 0], { size: 1 }, "daily_limit_reached"],
      ["items one over", [0, cap.items - 2], { size: 3 }, "daily_limit_reached"],
      ["items at the cap", [0, cap.items], { size: 1 }, "daily_limit_reached"],
      // The session cap is judged before the selection, the item cap after it.
      [
        "sessions at the cap, empty selection",
        [cap.sessions, 0],
        { filter: "mistakes" },
        "daily_limit_reached",
      ],
      ["items at the cap, empty selection", [0, cap.items], { filter: "mistakes" }, "no_eligible_questions"],
    ])) {
      const { user, clock, sessionId } = await expiredSession();
      await seedQuota(user, channel, seed[0], seed[1], "2027-01-19");
      const quotaBefore = await quotaRows(user);
      const label = `${channel}: ${name}`;
      const err = await refused(service(bank0, clock).start(user, startBody(body), { channel }), code);
      assert.notEqual(
        /** @type {any} */ (err).detail,
        "claim",
        `${label}: the policy refused, not the claim`,
      );
      assert.deepEqual(
        (await sessionRows(user)).map((r) => [r.id, r.status, r.finished_reason, r.version]),
        [[sessionId, "finished", "expired", 3]],
        `${label}: the expiry is stored and nothing was created`,
      );
      assert.equal((await receipts(user)).length, 1, `${label}: no receipt`);
      assert.deepEqual(await quotaRows(user), quotaBefore, `${label}: no quota claimed`);
    }
  }
});

it("the guards of the service: a missing pool or bank, a learner id that did not come from the web session, an unknown channel", async () => {
  for (const bad of [undefined, null, {}, { connect: 1 }, "pool"]) {
    assert.throws(() => createSessionService({ pool: /** @type {any} */ (bad), bank: bank0 }), TypeError);
  }
  for (const bad of [undefined, null]) {
    assert.throws(() => createSessionService({ pool, bank: bad }), TypeError);
  }
  const rec = recordingPool(pool);
  const svc = createSessionService({ pool: rec, bank: bank0, now: clockAt().now });
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  for (const who of [undefined, null, "", 0, 42, {}, ["u"], "a\u0000b", "\u0000"]) {
    await assert.rejects(svc.start(/** @type {any} */ (who), startBody()), TypeError, `start ${who}`);
    await assert.rejects(svc.get(/** @type {any} */ (who), { sessionId: snapshot.sessionId }), TypeError);
    await assert.rejects(svc.submit(/** @type {any} */ (who), act(snapshot, "answer")), TypeError);
  }
  for (const channel of ["ios", "", "WEB", "Web", null, 1]) {
    await assert.rejects(
      svc.start(user, startBody(), { channel: /** @type {any} */ (channel) }),
      TypeError,
      `start channel ${channel}`,
    );
    await assert.rejects(
      svc.submit(user, act(snapshot, "answer"), { channel: /** @type {any} */ (channel) }),
      TypeError,
      `submit channel ${channel}`,
    );
  }
  assert.deepEqual(rec.statements, [], "none of them reached the database");
});

it("SessionError: a snapshot goes with exactly the five codes that carry one, a detail never enumerates", () => {
  // Written out from the design ("Session operations and conflict contract"), not read from the policy.
  const withSnapshot = [
    "version_conflict",
    "stale_item",
    "question_unavailable",
    "session_finished",
    "item_already_answered",
  ];
  const plain = [
    "not_found",
    "invalid_input",
    "unknown_option",
    "mode_not_available",
    "no_eligible_questions",
    "daily_limit_reached",
    "idempotency_conflict",
    "session_busy",
    "temporarily_unavailable",
  ];
  const snap = { sessionId: sid(1) };
  for (const code of withSnapshot) {
    const err = /** @type {any} */ (new SessionError(code, { snapshot: snap, detail: "why" }));
    assert.equal(err.code, code);
    assert.equal(err.message, code);
    assert.equal(err.name, "SessionError");
    assert.equal(err.snapshot, snap);
    assert.equal(err.detail, "why");
    assert.deepEqual(
      Object.keys(err).sort(),
      ["code", "name", "snapshot"],
      `${code}: detail is not enumerable`,
    );
    assert.throws(() => new SessionError(code), TypeError, `${code} without its snapshot`);
    assert.throws(() => new SessionError(code, { detail: "why" }), TypeError);
  }
  for (const code of plain) {
    const err = /** @type {any} */ (new SessionError(code, { detail: "why" }));
    assert.equal(err.code, code);
    assert.equal(Object.hasOwn(err, "snapshot"), false);
    assert.equal(err.detail, "why");
    assert.deepEqual(Object.keys(err).sort(), ["code", "name"], `${code}: detail is not enumerable`);
    assert.throws(() => new SessionError(code, { snapshot: snap }), TypeError, `${code} with a snapshot`);
    assert.equal(/** @type {any} */ (new SessionError(code)).detail, undefined);
  }
});

it("the log-only detail of a refusal stays off the error's enumerable fields, and out of a serialization", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const cases = tbl([
    [() => service().start(user, { idempotencyKey: "nope", courseId: "course-one" }), "invalid_input", false],
    [
      () => service().get(user, { courseId: "course-one", sessionId: snapshot.sessionId }),
      "invalid_input",
      false,
    ],
    [
      () => service().submit(user, act(snapshot, "answer", nextKey(), { expectedSessionVersion: 9 })),
      "version_conflict",
      true,
    ],
    [() => service().get(user, { sessionId: sid(404) }), "not_found", false],
  ]);
  let withDetail = 0;
  for (const [run, code, withSnapshot] of cases) {
    const err = /** @type {any} */ (await refused(run(), code, withSnapshot));
    assert.deepEqual(
      Object.keys(err).sort(),
      withSnapshot ? ["code", "name", "snapshot"] : ["code", "name"],
      `${code}: enumerable fields`,
    );
    assert.equal(Object.keys(JSON.parse(JSON.stringify(err))).includes("detail"), false);
    assert.equal(JSON.stringify(err).includes("detail"), false);
    if (typeof err.detail === "string" && err.detail.length > 0) {
      withDetail += 1;
      assert.equal(JSON.stringify(err).includes(err.detail), false, "the detail text is not serialized");
      assert.equal(Object.getOwnPropertyDescriptor(err, "detail")?.enumerable, false);
    }
  }
  assert.ok(withDetail >= 1, "at least one of the refusals carries a detail, so the check was not vacuous");
});
