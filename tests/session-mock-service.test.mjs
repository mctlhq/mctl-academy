/**
 * The mock-exam policy on a real database (issue #710, proposal A7, PR1): start, actions with receipts, finish,
 * get and results; the cases of T1 (start with quotas, `mock_unavailable`), T5 (revision and receipts), T7 (the
 * finalization instant) and T8 (unanswered items, zero-answer abandonment, withdrawn items, the denominator and the
 * domains stored once). T4 (key recovery) is tests/session-mock-key-recovery.test.mjs, T6 (the expiry race with
 * held locks) tests/session-mock-expiry.test.mjs, T9 tests/session-mock-retention.test.mjs, T10
 * tests/session-mock-migration.test.mjs, T11 tests/session-mock-latency.test.mjs.
 *
 * Expected values are written out from the design, not computed with the module: the quotas, the denominators and
 * the key of each question come from the fixture rule (tests/helpers/mock-fixture.mjs), never from the bank.
 *
 * The database is a throwaway one, migrated by the repository's migrations; the file skips without one, and
 * throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SessionError } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { cleanBanks, dumpDb, key, newUser } from "./helpers/session-fixture.mjs";
import {
  act,
  courseM,
  dumpAll,
  keyOf,
  mockBankOf,
  mockCourse,
  mockService,
  rowsOf,
  setDeadline,
  startMock,
} from "./helpers/mock-fixture.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 10 });
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP }, fn);

const bank = mockBankOf([courseM()]);
let keys = 5000;
const nextKey = () => key(keys++);
const service = (over = {}) => mockService(pool, bank, over);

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

/** Starts a mock for a new learner. */
async function begin(svc = service()) {
  const userId = await newUser(pool);
  const { snapshot, resumed } = await svc.start(userId, startMock(nextKey()));
  assert.equal(resumed, false);
  return { svc, userId, snap: snapshot };
}
/** The card of the item at `position`: a get with `position`. */
const card = async (svc, userId, snap, position) =>
  (await svc.get(userId, { sessionId: snap.sessionId, position })).snapshot.currentItem;
/** Answers the item at `position` with `optionId` (default: its key, written out from the fixture rule). */
async function answerAt(svc, userId, snap, position, optionId, k = nextKey()) {
  const item = await card(svc, userId, snap, position);
  const body = act(snap, "answer", k, item, { optionId: optionId ?? keyOf(item.questionId) });
  return { item, body, ...(await svc.submit(userId, body)) };
}

// ------------------------------------------------------------------------ T1

it("T1 start: exactly the quotas per domain, unique questions, grouped by domain in configuration order, the row of a mock", async () => {
  const { userId, snap } = await begin();
  assert.equal(snap.mode, "mock_exam");
  assert.equal(snap.filter, "all");
  assert.equal(snap.domainId, null);
  assert.equal(snap.status, "active");
  assert.equal(snap.sessionVersion, 1);
  assert.deepEqual(snap.counts, { total: 7, answered: 0, withdrawn: 0, remaining: 7 });
  assert.equal(snap.items.length, 7);
  const [row] = await rowsOf.sessions(pool, userId);
  assert.equal(row.mode, "mock_exam");
  assert.equal(row.filter, "all");
  assert.equal(row.domain_id, null);
  assert.equal(row.status, "active");
  const items = await rowsOf.items(pool, row.id);
  assert.deepEqual(
    items.map((i) => i.domain_id),
    ["domain-1", "domain-1", "domain-1", "domain-2", "domain-2", "domain-3", "domain-3"],
  );
  assert.equal(new Set(items.map((i) => i.question_id)).size, 7);
  for (const i of items) {
    assert.equal(i.flagged, false);
    assert.equal(i.selected_option_id, null);
    assert.equal(i.finalized_withdrawn, null);
    assert.deepEqual([...i.option_order].sort(), ["a", "b", "c", "d"]);
  }
  // Ten minutes from the database clock at the start, to the millisecond.
  assert.equal(new Date(row.expires_at).getTime() - new Date(row.created_at).getTime() > 599_000, true);
  assert.equal(new Date(row.expires_at).getTime() - new Date(row.created_at).getTime() < 601_000, true);
  assert.equal(snap.expiresAt, new Date(row.expires_at).toISOString());
  // The daily counter holds the mock's whole question count.
  const quota = (
    await pool.query(`SELECT sessions, items FROM academy_session_quota WHERE user_id = $1`, [userId])
  ).rows;
  assert.deepEqual(quota, [{ sessions: 1, items: 7 }]);
});

it("T1 start: a mock is refused with `filter`, `size` or `domainId` and writes nothing; practice is unaffected", async () => {
  const userId = await newUser(pool);
  const svc = service();
  for (const extra of [
    { filter: "all" },
    { filter: "remaining" },
    { size: 7 },
    { domainId: "domain-1" },
    { domainId: null },
  ]) {
    const before = await dumpAll(pool, userId);
    await refused(svc.start(userId, startMock(nextKey(), "course-m", extra)), "invalid_input");
    assert.deepEqual(await dumpAll(pool, userId), before);
  }
  const practice = await svc.start(userId, { idempotencyKey: nextKey(), courseId: "course-m" });
  assert.equal(practice.snapshot.mode, "practice");
});

it("T1 start: a course the catalogue does not list is invalid_input", async () => {
  const userId = await newUser(pool);
  await refused(service().start(userId, startMock(nextKey(), "no-such-course")), "invalid_input");
});

it("T1 start: a deficit is `mock_unavailable` with the per-domain need and eligible count, nothing written, practice starts", async () => {
  const short = mockBankOf([
    mockCourse("course-s", [
      { need: 6, bank: 4 },
      { need: 10, bank: 8 },
      { need: 3, bank: 9 },
    ]),
  ]);
  const svc = mockService(pool, short);
  const userId = await newUser(pool);
  const before = await dumpAll(pool, userId);
  const err = await refused(svc.start(userId, startMock(nextKey(), "course-s")), "mock_unavailable");
  assert.deepEqual(err.deficits, [
    { domainId: "domain-1", need: 6, eligible: 4 },
    { domainId: "domain-2", need: 10, eligible: 8 },
  ]);
  assert.equal(err.reason, "deficit");
  assert.deepEqual(await dumpAll(pool, userId), before);
  const practice = await svc.start(userId, { idempotencyKey: nextKey(), courseId: "course-s" });
  assert.equal(practice.snapshot.mode, "practice");
});

it("T1 start: a quota sum that is not the question count fails closed as mock_unavailable, with no deficit", async () => {
  const bad = mockBankOf([
    mockCourse(
      "course-q",
      [
        { need: 2, bank: 5 },
        { need: 2, bank: 5 },
      ],
      { questionCount: 5 },
    ),
  ]);
  const userId = await newUser(pool);
  const err = await refused(
    mockService(pool, bad).start(userId, startMock(nextKey(), "course-q")),
    "mock_unavailable",
  );
  assert.deepEqual(err.deficits, []);
  assert.equal(err.reason, "quota_mismatch");
  assert.equal((await rowsOf.sessions(pool, userId)).length, 0);
});

it("T1 start: a mock never starts over MCP, and `mode_not_available` is the answer", async () => {
  const userId = await newUser(pool);
  await refused(service().start(userId, startMock(nextKey()), { channel: "mcp" }), "mode_not_available");
  assert.equal((await rowsOf.sessions(pool, userId)).length, 0);
});

it("T1 start: a mock start over MCP by a learner whose own mock has expired is refused before anything is finalized", async () => {
  const { svc, userId, snap } = await begin();
  await setDeadline(pool, snap.sessionId, -1000);
  const before = await dumpAll(pool, userId);
  await refused(svc.start(userId, startMock(nextKey()), { channel: "mcp" }), "mode_not_available");
  assert.deepEqual(await dumpAll(pool, userId), before, "the expired mock was not finalized by an MCP start");
});

it("T1 channel: every operation on a stored mock from the MCP channel is `mode_not_available`, and nothing is written or finalized", async () => {
  const { svc, userId, snap } = await begin();
  const c0 = await card(svc, userId, snap, 0);
  const before = await dumpAll(pool, userId);
  const mcp = { channel: "mcp", hooks: { clientId: "https://chatgpt.com/oauth/client.json" } };
  await refused(svc.submit(userId, act(snap, "answer", nextKey(), c0), mcp), "mode_not_available");
  await refused(svc.submit(userId, act(snap, "flag", nextKey(), c0), mcp), "mode_not_available");
  for (const action of ["unflag", "skip", "clear"])
    await refused(svc.submit(userId, act(snap, action, nextKey(), c0), mcp), "mode_not_available");
  await refused(
    svc.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion }, mcp),
    "mode_not_available",
  );
  await refused(svc.get(userId, { sessionId: snap.sessionId }, mcp), "mode_not_available");
  await refused(svc.get(userId, { courseId: "course-m", mode: "mock_exam" }, mcp), "mode_not_available");
  await refused(svc.results(userId, { sessionId: snap.sessionId }, mcp), "mode_not_available");
  assert.deepEqual(await dumpAll(pool, userId), before, "not one row version moved");
  // A learner with no mock at all gets the same answer, so the channel does not tell whether a mock exists.
  const other = await newUser(pool);
  await refused(svc.get(other, { courseId: "course-m", mode: "mock_exam" }, mcp), "mode_not_available");
  // The mock was not touched: the web channel still answers on it, and records the answer as a web answer.
  const r = await svc.submit(userId, act(snap, "answer", nextKey(), c0, { optionId: "a" }));
  assert.equal(r.snapshot.items[0].selectedOptionId, "a");
  assert.equal((await rowsOf.items(pool, snap.sessionId))[0].answered_via, "web");
  // A practice session is not a mock: the MCP channel keeps serving it.
  const p = await svc.start(userId, { idempotencyKey: nextKey(), courseId: "course-m" }, mcp);
  assert.equal(p.snapshot.mode, "practice");
  assert.equal((await svc.get(userId, { sessionId: p.snapshot.sessionId }, mcp)).snapshot.mode, "practice");
});

it("T1 channel: an MCP read of an expired mock does not finalize it (A7-D3); the web read does", async () => {
  const { svc, userId, snap } = await begin();
  await answerAt(svc, userId, snap, 0);
  const c1 = await card(svc, userId, snap, 1);
  await setDeadline(pool, snap.sessionId, -1000);
  const before = await dumpAll(pool, userId);
  for (const action of ["answer", "flag"])
    await refused(
      svc.submit(userId, act(snap, action, nextKey(), c1, action === "answer" ? { optionId: "a" } : {}), {
        channel: "mcp",
        hooks: { clientId: "https://chatgpt.com/oauth/client.json" },
      }),
      "mode_not_available",
    );
  await refused(
    svc.finish(
      userId,
      { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion },
      { channel: "mcp" },
    ),
    "mode_not_available",
  );
  await refused(svc.get(userId, { sessionId: snap.sessionId }, { channel: "mcp" }), "mode_not_available");
  await refused(svc.results(userId, { sessionId: snap.sessionId }, { channel: "mcp" }), "mode_not_available");
  assert.deepEqual(await dumpAll(pool, userId), before);
  assert.equal((await rowsOf.sessions(pool, userId))[0].status, "active");
  assert.equal((await rowsOf.attempts(pool, userId)).length, 0);
  const web = await svc.get(userId, { sessionId: snap.sessionId });
  assert.equal(web.snapshot.status, "finished");
  assert.equal((await rowsOf.attempts(pool, userId)).length, 7);
});

// ------------------------------------------------------------------------ T5

it("T5 start: a second start resumes the active mock, a replayed key replays, another payload under the key conflicts", async () => {
  const { svc, userId, snap } = await begin();
  const resumed = await svc.start(userId, startMock(nextKey()));
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.snapshot.sessionId, snap.sessionId);
  const k = nextKey();
  const first = await svc.start(userId, startMock(k));
  const replay = await svc.start(userId, startMock(k));
  assert.deepEqual(replay.snapshot.sessionId, first.snapshot.sessionId);
  assert.equal(replay.resumed, true);
  // The same key with another payload (the course, then a practice start) is a conflict.
  await refused(svc.start(userId, startMock(k, "course-other")), "idempotency_conflict");
  await refused(svc.start(userId, { idempotencyKey: k, courseId: "course-m" }), "idempotency_conflict");
  assert.equal((await rowsOf.sessions(pool, userId)).length, 1);
});

it("T5 actions: answer, change, clear, flag and unflag any item in any order; each is one version; the receipts are kept", async () => {
  const { svc, userId, snap: s0 } = await begin();
  const c5 = await card(svc, userId, s0, 5);
  const c2 = await card(svc, userId, s0, 2);
  // Item 5 first, then item 2: any order.
  let r = await svc.submit(userId, act(s0, "answer", nextKey(), c5, { optionId: "b" }));
  assert.equal(r.snapshot.sessionVersion, 2);
  assert.equal(r.action.position, 5);
  assert.equal(r.action.sessionVersion, 2);
  assert.equal(r.replayed, false);
  assert.equal(Object.hasOwn(r, "feedback"), false);
  r = await svc.submit(userId, act(r.snapshot, "answer", nextKey(), c2, { optionId: "c" }));
  assert.equal(r.snapshot.sessionVersion, 3);
  // Change item 5, then flag it, then clear it, then unflag it.
  r = await svc.submit(userId, act(r.snapshot, "answer", nextKey(), c5, { optionId: "d" }));
  assert.equal(r.snapshot.items[5].selectedOptionId, "d");
  r = await svc.submit(userId, act(r.snapshot, "flag", nextKey(), c5));
  assert.equal(r.snapshot.items[5].flagged, true);
  assert.equal(r.snapshot.items[5].selectedOptionId, "d");
  assert.equal(r.snapshot.currentItem.flagged, true);
  r = await svc.submit(userId, act(r.snapshot, "clear", nextKey(), c5));
  assert.equal(r.snapshot.items[5].selectedOptionId, null);
  assert.equal(r.snapshot.items[5].answered, false);
  assert.equal(r.snapshot.items[5].flagged, true);
  r = await svc.submit(userId, act(r.snapshot, "unflag", nextKey(), c5));
  assert.equal(r.snapshot.items[5].flagged, false);
  assert.equal(r.snapshot.sessionVersion, 7);
  assert.deepEqual(r.snapshot.counts, { total: 7, answered: 1, withdrawn: 0, remaining: 6 });
  const [session] = await rowsOf.sessions(pool, userId);
  assert.equal(session.version, 7);
  assert.equal((await rowsOf.actions(pool, session.id)).length, 6);
  // Nothing was recorded as an attempt while the mock is active.
  assert.equal((await rowsOf.attempts(pool, userId)).length, 0);
});

it("T5 answered_at: it moves when the selection changes and stays put on a flag or an unflag; a clear empties it", async () => {
  const { svc, userId, snap: s0 } = await begin();
  const c0 = await card(svc, userId, s0, 0);
  const at = async () => (await rowsOf.items(pool, s0.sessionId))[0].answered_at?.getTime() ?? null;
  assert.equal(await at(), null);
  let r = await svc.submit(userId, act(s0, "answer", nextKey(), c0, { optionId: "a" }));
  const first = await at();
  assert.ok(first !== null);
  await new Promise((done) => setTimeout(done, 20));
  r = await svc.submit(userId, act(r.snapshot, "flag", nextKey(), c0));
  assert.equal(await at(), first, "a flag does not move the time of the answer");
  r = await svc.submit(userId, act(r.snapshot, "unflag", nextKey(), c0));
  assert.equal(await at(), first, "an unflag does not move it either");
  r = await svc.submit(userId, act(r.snapshot, "answer", nextKey(), c0, { optionId: "b" }));
  assert.ok((await at()) > first, "a changed selection is a new answer");
  await svc.submit(userId, act(r.snapshot, "clear", nextKey(), c0));
  assert.equal(await at(), null);
});

it("T5 receipts: an old key replays its recorded action with no write; a changed payload conflicts", async () => {
  const { svc, userId, snap: s0 } = await begin();
  const c0 = await card(svc, userId, s0, 0);
  const k = nextKey();
  const body = act(s0, "answer", k, c0, { optionId: "a" });
  const first = await svc.submit(userId, body);
  await svc.submit(userId, act(first.snapshot, "answer", nextKey(), c0, { optionId: "b" }));
  const before = await dumpAll(pool, userId);
  const replay = await svc.submit(userId, body);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.action, first.action);
  assert.equal(replay.snapshot.sessionVersion, 3);
  assert.equal(replay.snapshot.items[0].selectedOptionId, "b", "the replay reports the state as it is now");
  assert.deepEqual(await dumpAll(pool, userId), before);
  await refused(svc.submit(userId, { ...body, optionId: "c" }), "idempotency_conflict");
  await refused(svc.submit(userId, { ...body, action: "flag", optionId: undefined }), "idempotency_conflict");
  assert.deepEqual(await dumpAll(pool, userId), before);
});

it("T5 refusals: version, item, option, skip and unknown action; each writes nothing", async () => {
  const { svc, userId, snap: s0 } = await begin();
  const c0 = await card(svc, userId, s0, 0);
  const before = await dumpAll(pool, userId);
  await refused(
    svc.submit(userId, act({ ...s0, sessionVersion: 9 }, "answer", nextKey(), c0)),
    "version_conflict",
    true,
  );
  await refused(
    svc.submit(userId, act(s0, "answer", nextKey(), { ...c0, questionRevision: "0".repeat(64) })),
    "stale_item",
    true,
  );
  await refused(
    svc.submit(userId, act(s0, "answer", nextKey(), { ...c0, questionId: "q-not-in-this-mock" })),
    "stale_item",
    true,
  );
  await refused(svc.submit(userId, act(s0, "answer", nextKey(), c0, { optionId: "z" })), "unknown_option");
  await refused(svc.submit(userId, act(s0, "skip", nextKey(), c0)), "invalid_input");
  await refused(
    svc.submit(userId, act(s0, "answer", nextKey(), c0, { optionId: undefined })),
    "invalid_input",
  );
  await refused(svc.submit(userId, act(s0, "flag", nextKey(), c0, { optionId: "a" })), "invalid_input");
  await refused(svc.submit(userId, act(s0, "teleport", nextKey(), c0)), "invalid_input");
  assert.deepEqual(await dumpAll(pool, userId), before);
});

it("T5 get: `position` selects the card, without it the first unanswered; an unknown position is invalid_input", async () => {
  const { svc, userId, snap: s0 } = await begin();
  const c0 = await card(svc, userId, s0, 0);
  assert.equal(s0.currentItem.position, 0);
  assert.equal(c0.position, 0);
  const after = await svc.submit(userId, act(s0, "answer", nextKey(), c0, { optionId: "a" }));
  // The first unanswered is now item 1; an explicit position still shows an answered one with the learner's choice.
  assert.equal((await svc.get(userId, { sessionId: s0.sessionId })).snapshot.currentItem.position, 1);
  const shown = await card(svc, userId, after.snapshot, 0);
  assert.equal(shown.selectedOptionId, "a");
  assert.deepEqual(Object.keys(shown).sort(), [
    "domainTitle",
    "flagged",
    "options",
    "position",
    "questionId",
    "questionRevision",
    "selectedOptionId",
    "stem",
  ]);
  await refused(svc.get(userId, { sessionId: s0.sessionId, position: 7 }), "invalid_input");
  await refused(svc.get(userId, { sessionId: s0.sessionId, position: -1 }), "invalid_input");
  await refused(svc.get(userId, { sessionId: s0.sessionId, position: "1" }), "invalid_input");
  // By course and mode.
  const byCourse = await svc.get(userId, { courseId: "course-m", mode: "mock_exam" });
  assert.equal(byCourse.snapshot.sessionId, s0.sessionId);
});

it("T5 start refusals: a replace of the active mock finalizes it as replaced and starts another", async () => {
  const { svc, userId, snap: s0 } = await begin();
  await answerAt(svc, userId, s0, 0);
  const cur = (await svc.get(userId, { sessionId: s0.sessionId })).snapshot;
  await refused(
    svc.start(
      userId,
      startMock(nextKey(), "course-m", { replace: { sessionId: s0.sessionId, expectedSessionVersion: 99 } }),
    ),
    "version_conflict",
    true,
  );
  const next = await svc.start(
    userId,
    startMock(nextKey(), "course-m", {
      replace: { sessionId: s0.sessionId, expectedSessionVersion: cur.sessionVersion },
    }),
  );
  assert.notEqual(next.snapshot.sessionId, s0.sessionId);
  const sessions = await rowsOf.sessions(pool, userId);
  assert.deepEqual(
    sessions.map((s) => [s.status, s.finished_reason]),
    [
      ["finished", "replaced"],
      ["active", null],
    ],
  );
  // The answer of the replaced mock is recorded as an attempt, and so is the unanswered rest (A7-D2).
  assert.equal((await rowsOf.attempts(pool, userId)).length, 7);
});

// ------------------------------------------------------------------------ T8

it("T8 finish: answered items count with their stored correctness; unanswered eligible ones are incorrect (A7-D2); the score, denominator and domains are stored once", async () => {
  const { svc, userId, snap: s0 } = await begin();
  const items = await rowsOf.items(pool, s0.sessionId);
  const byPos = (p) => items[p].question_id;
  // Answer positions 0 and 3 correctly, position 1 wrongly; the other four stay unanswered.
  let snap = s0;
  for (const [pos, right] of [
    [0, true],
    [3, true],
    [1, false],
  ]) {
    const item = await card(svc, userId, snap, pos);
    const optionId = right ? keyOf(byPos(pos)) : keyOf(byPos(pos)) === "a" ? "b" : "a";
    ({ snapshot: snap } = await svc.submit(userId, act(snap, "answer", nextKey(), item, { optionId })));
  }
  const fin = await svc.finish(userId, {
    sessionId: snap.sessionId,
    expectedSessionVersion: snap.sessionVersion,
  });
  assert.equal(fin.snapshot.status, "finished");
  assert.equal(fin.snapshot.finishedReason, "ended_by_learner");
  assert.deepEqual(fin.snapshot.counts, { total: 7, answered: 3, correct: 2, withdrawn: 0, remaining: 4 });
  const [session] = await rowsOf.sessions(pool, userId);
  assert.deepEqual([session.score_correct, session.score_denominator, session.withdrawn_count], [2, 7, 0]);
  // 3 answered + 4 unanswered recorded as incorrect: 7 attempts, 2 correct.
  const attempts = await rowsOf.attempts(pool, userId);
  assert.equal(attempts.length, 7);
  assert.equal(attempts.filter((a) => a.correct).length, 2);
  const finalItems = await rowsOf.items(pool, session.id);
  assert.deepEqual(
    finalItems.map((i) => i.attempt_id !== null),
    [true, true, false, true, false, false, false],
  );
  assert.deepEqual(
    finalItems.map((i) => i.finalized_withdrawn),
    [null, null, false, null, false, false, false],
  );
  // The attempt of an answered item is its own: the stored domain and correctness.
  for (const i of finalItems.filter((x) => x.attempt_id)) {
    const a = attempts.find((x) => x.id === i.attempt_id);
    assert.equal(a.question_id, i.question_id);
    assert.equal(a.domain, i.domain_id);
    assert.equal(a.correct, i.correct);
  }
  // Results: the per-domain summary, stored once and equal to the sums.
  const res = await svc.results(userId, { sessionId: session.id });
  assert.deepEqual(res.summary.score, { correct: 2, denominator: 7 });
  assert.deepEqual(
    res.summary.domains.map((d) => [d.domainId, d.correct, d.incorrect, d.unanswered, d.total, d.withdrawn]),
    [
      ["domain-1", 1, 1, 1, 3, 0],
      ["domain-2", 1, 0, 1, 2, 0],
      ["domain-3", 0, 0, 2, 2, 0],
    ],
  );
  assert.equal(res.summary.domains[0].title, "Domain 1");
  assert.equal(res.items.length, 7);
  // A second finish writes nothing.
  const before = await dumpAll(pool, userId);
  await refused(
    svc.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: fin.snapshot.sessionVersion }),
    "session_finished",
    true,
  );
  assert.deepEqual(await dumpAll(pool, userId), before);
});

it("T8 finish: a finish at a stale session version is version_conflict with the snapshot; nothing is finalized or recorded", async () => {
  const { svc, userId, snap } = await begin();
  const { snapshot: s1 } = await answerAt(svc, userId, snap, 0);
  const before = await dumpAll(pool, userId);
  await refused(
    svc.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion }),
    "version_conflict",
    true,
  );
  await refused(
    svc.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: s1.sessionVersion + 1 }),
    "version_conflict",
    true,
  );
  assert.deepEqual(await dumpAll(pool, userId), before);
  assert.equal((await rowsOf.sessions(pool, userId))[0].status, "active");
  assert.equal((await rowsOf.attempts(pool, userId)).length, 0);
  // At the current version it finishes.
  const fin = await svc.finish(userId, {
    sessionId: snap.sessionId,
    expectedSessionVersion: s1.sessionVersion,
  });
  assert.equal(fin.snapshot.status, "finished");
});

it("T8 finish: a mock abandoned with no answer records no attempt, and its unanswered items are still the denominator", async () => {
  const { svc, userId, snap } = await begin();
  const fin = await svc.finish(userId, {
    sessionId: snap.sessionId,
    expectedSessionVersion: snap.sessionVersion,
  });
  assert.equal(fin.snapshot.status, "finished");
  assert.equal((await rowsOf.attempts(pool, userId)).length, 0);
  const [session] = await rowsOf.sessions(pool, userId);
  assert.deepEqual([session.score_correct, session.score_denominator, session.withdrawn_count], [0, 7, 0]);
  const res = await svc.results(userId, { sessionId: session.id });
  assert.deepEqual(res.summary.score, { correct: 0, denominator: 7 });
  assert.deepEqual(
    res.summary.domains.map((d) => d.unanswered),
    [3, 2, 2],
  );
});

it("T8 finish: a cleared item is unanswered again; with every answer cleared the mock records no attempt", async () => {
  const { svc, userId, snap: s0 } = await begin();
  const { item, snapshot } = await answerAt(svc, userId, s0, 4, "a");
  const cleared = await svc.submit(userId, act(snapshot, "clear", nextKey(), item));
  await svc.finish(userId, {
    sessionId: s0.sessionId,
    expectedSessionVersion: cleared.snapshot.sessionVersion,
  });
  assert.equal((await rowsOf.attempts(pool, userId)).length, 0);
});

it("T8 withdrawn: an unanswered item that changed or left the bank is out of the denominator, with no attempt; an answered one still counts", async () => {
  // The same course, three of its questions reworded or removed after the start.
  const base = courseM();
  const owner = await newUser(pool);
  const svc0 = mockService(pool, mockBankOf([base]));
  const { snapshot: s0 } = await svc0.start(owner, startMock(nextKey()));
  const items = await rowsOf.items(pool, s0.sessionId);
  const answered = items[0].question_id;
  const revised = items[1].question_id;
  const gone = items[5].question_id;
  // Answer item 0 and item 1 before the change.
  let snap = s0;
  for (const pos of [0, 1]) {
    const item = await card(svc0, owner, snap, pos);
    ({ snapshot: snap } = await svc0.submit(
      owner,
      act(snap, "answer", nextKey(), item, { optionId: keyOf(items[pos].question_id) }),
    ));
  }
  const edited = {
    ...base,
    questions: base.questions
      .filter((q) => q.id !== gone)
      .map((q) => (q.id === revised ? { ...q, stem: `${q.stem} (edited)` } : q)),
  };
  // `courseM` quotas still hold: the removed question's domain keeps enough eligible questions.
  const svc1 = mockService(pool, mockBankOf([edited]));
  const here = await svc1.get(owner, { sessionId: s0.sessionId });
  // Item 1 was answered and then changed: it still counts, and is not withdrawn; item 5 is unanswered and gone.
  assert.deepEqual(
    here.snapshot.items.map((i) => i.withdrawn),
    [false, false, false, false, false, true, false],
  );
  assert.equal(here.snapshot.currentItem.position, 2);
  // Acting on a changed item is question_unavailable, with the snapshot.
  const stale = { questionId: revised, questionRevision: items[1].question_revision };
  await refused(
    svc1.submit(owner, act(here.snapshot, "clear", nextKey(), stale)),
    "question_unavailable",
    true,
  );
  const fin = await svc1.finish(owner, {
    sessionId: s0.sessionId,
    expectedSessionVersion: here.snapshot.sessionVersion,
  });
  assert.deepEqual(fin.snapshot.counts, { total: 7, answered: 2, correct: 2, withdrawn: 1, remaining: 4 });
  const [session] = await rowsOf.sessions(pool, owner);
  // 2 answered + 4 unanswered eligible in the denominator; 1 withdrawn.
  assert.deepEqual([session.score_correct, session.score_denominator, session.withdrawn_count], [2, 6, 1]);
  const attempts = await rowsOf.attempts(pool, owner);
  assert.equal(attempts.length, 6);
  assert.equal(
    attempts.some((a) => a.question_id === gone),
    false,
  );
  assert.equal(
    attempts.some((a) => a.question_id === answered),
    true,
  );
  // After the finalization the result no longer follows the bundle: serve it from the first bank again.
  const res = await svc0.results(owner, { sessionId: s0.sessionId });
  assert.equal(res.summary.counts.withdrawn, 1);
  assert.deepEqual(res.summary.score, { correct: 2, denominator: 6 });
  assert.deepEqual(
    res.summary.domains.map((d) => d.withdrawn),
    [0, 0, 1],
  );
  const statuses = res.items.map((i) => i.status ?? "answered");
  assert.deepEqual(statuses, [
    "answered",
    "answered",
    "unanswered",
    "unanswered",
    "unanswered",
    "withdrawn",
    "unanswered",
  ]);
  const changed = (await svc1.results(owner, { sessionId: s0.sessionId })).items;
  assert.equal(changed[1].contentChanged, true);
  assert.deepEqual(Object.keys(changed[1]).sort(), [
    "attemptedAt",
    "contentChanged",
    "correct",
    "flagged",
    "position",
    "questionId",
    "selectedOptionId",
  ]);
});

// ------------------------------------------------------------------------ T7

it("T7 finalization instant: a practice answer given after the finish stays the latest attempt of its question", async () => {
  const { svc, userId, snap: s0 } = await begin();
  const items = await rowsOf.items(pool, s0.sessionId);
  const { snapshot } = await answerAt(svc, userId, s0, 0, "a");
  await svc.finish(userId, { sessionId: s0.sessionId, expectedSessionVersion: snapshot.sessionVersion });
  const [mockAttempt] = (await rowsOf.attempts(pool, userId)).filter(
    (a) => a.question_id === items[0].question_id,
  );
  assert.ok(mockAttempt);
  // A practice answer to the same question, later.
  const p = await svc.start(userId, {
    idempotencyKey: nextKey(),
    courseId: "course-m",
    filter: "all",
    size: 10,
  });
  const target = p.snapshot.currentItem;
  assert.ok(target);
  await svc.submit(userId, {
    sessionId: p.snapshot.sessionId,
    expectedSessionVersion: p.snapshot.sessionVersion,
    questionId: target.questionId,
    questionRevision: target.questionRevision,
    action: "answer",
    optionId: keyOf(target.questionId),
    idempotencyKey: nextKey(),
  });
  const latest = (
    await pool.query(
      `SELECT question_id, attempted_at FROM attempts WHERE user_id = $1 AND question_id = $2 ORDER BY attempted_at DESC, id DESC LIMIT 1`,
      [userId, target.questionId],
    )
  ).rows[0];
  const finishedAt = (await rowsOf.sessions(pool, userId)).find((s) => s.mode === "mock_exam").finished_at;
  assert.equal(new Date(latest.attempted_at) >= new Date(finishedAt), true);
  // Every attempt of the mock carries the finish instant exactly.
  const mockAttempts = (await rowsOf.attempts(pool, userId)).filter(
    (a) => a.attempted_at.getTime() === finishedAt.getTime(),
  );
  assert.equal(mockAttempts.length, 7);
});

// ------------------------------------------------------------------ flag off

it("flag off: a mock start and every route on a mock row answer `mode_not_available`, with nothing disclosed and nothing written", async () => {
  const { svc: on, userId, snap } = await begin();
  const off = mockService(pool, bank, { mockEnabled: false });
  const before = await dumpAll(pool, userId);
  await refused(off.start(userId, startMock(nextKey())), "mode_not_available");
  await refused(off.get(userId, { sessionId: snap.sessionId }), "mode_not_available");
  await refused(off.get(userId, { courseId: "course-m", mode: "mock_exam" }), "mode_not_available");
  await refused(off.results(userId, { sessionId: snap.sessionId }), "mode_not_available");
  await refused(
    off.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: 1 }),
    "mode_not_available",
  );
  const c0 = snap.currentItem;
  await refused(off.submit(userId, act(snap, "answer", nextKey(), c0)), "mode_not_available");
  // The mock-only actions are `invalid_input` for the practice path, as before.
  await refused(off.submit(userId, act(snap, "flag", nextKey(), c0)), "invalid_input");
  assert.deepEqual(await dumpAll(pool, userId), before);
  // With the policy on, a mock-only action on a practice session is also invalid_input.
  const p = await on.start(userId, { idempotencyKey: nextKey(), courseId: "course-m" });
  await refused(
    on.submit(userId, act(p.snapshot, "flag", nextKey(), p.snapshot.currentItem)),
    "invalid_input",
  );
});

// "Flag off is main, statement for statement" is tests/session-flag-off-identity.test.mjs, which compares the
// statements of a practice scenario with a recording of main's service.

// ------------------------------------------------------------ progress parity

it("a finalized mock is in the learner's progress through its attempts only, and a mock still active is not", async () => {
  const { svc, userId, snap: s0 } = await begin();
  await answerAt(svc, userId, s0, 0);
  const active = await dumpDb(pool, userId);
  assert.equal(active.attempts.length, 0);
  const cur = (await svc.get(userId, { sessionId: s0.sessionId })).snapshot;
  await svc.finish(userId, { sessionId: s0.sessionId, expectedSessionVersion: cur.sessionVersion });
  assert.equal((await dumpDb(pool, userId)).attempts.length, 7);
});

// deadline helper smoke: used by the expiry file, kept here so a broken helper fails first
it("setDeadline moves the deadline of a session relative to the database clock", async () => {
  const { userId, snap } = await begin();
  await setDeadline(pool, snap.sessionId, -5000);
  const [row] = await rowsOf.sessions(pool, userId);
  assert.equal(new Date(row.expires_at).getTime() < Date.now(), true);
});
