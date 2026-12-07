/**
 * T6 of the A7 proposal (issue #710): the expiry race of a mock, with held locks. The deadline of a mock is judged
 * on the DATABASE clock read AFTER the session lock; a late action is never applied; whoever meets an expired mock
 * (a submit, a finish, a get, a results, a start of the course, a replayed key) finalizes it, exactly once, in its
 * own transaction; a refusal that follows a finalization commits it; a fault in the middle of a finalization
 * leaves nothing behind.
 *
 * Every case runs on real, concurrent connections. Expected values are written out from the design. The database
 * is a throwaway one; the file skips without one, and throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SessionError } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import {
  clearFaults,
  cleanBanks,
  injectFault,
  installFaults,
  key,
  newUser,
} from "./helpers/session-fixture.mjs";
import { lockTools, settle, sleep } from "./helpers/session-locks.mjs";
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
/** @type {pg.Pool} */
let probe;
/** @type {ReturnType<typeof lockTools>} */
let tools;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 14, application_name: "mock-sut" });
  probe = new pg.Pool({ connectionString: db.url, max: 6, application_name: "mock-probe" });
  for (const p of [pool, probe]) p.on("error", () => {});
  tools = lockTools(probe);
  await installFaults(pool);
});
after(async () => {
  await pool?.end();
  await probe?.end();
  await db.drop();
  cleanBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP }, fn);

const bank = mockBankOf([courseM()]);
let keys = 9000;
const nextKey = () => key(keys++);
const service = (over = {}, b = bank) => mockService(pool, b, over);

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

/** A mock with two answers (items 0 and 3, both right), and the learner. */
async function twoAnswers(svc = service()) {
  const userId = await newUser(pool);
  const { snapshot: s0 } = await svc.start(userId, startMock(nextKey()));
  const items = await rowsOf.items(pool, s0.sessionId);
  let snap = s0;
  const answers = [];
  for (const pos of [0, 3]) {
    const item = (await svc.get(userId, { sessionId: s0.sessionId, position: pos })).snapshot.currentItem;
    const body = act(snap, "answer", nextKey(), item, { optionId: keyOf(items[pos].question_id) });
    ({ snapshot: snap } = await svc.submit(userId, body));
    answers.push(body);
  }
  return { svc, userId, snap, items, answers };
}
const sessionOf = async (/** @type {string} */ userId) => (await rowsOf.sessions(pool, userId))[0];

/** What a finalization of the two-answer mock left: 2 answered + 5 unanswered recorded as incorrect. */
async function assertFinalizedOnce(
  /** @type {string} */ userId,
  /** @type {any} */ before,
  reason = "expired",
) {
  const s = await sessionOf(userId);
  assert.equal(s.status, "finished");
  assert.equal(s.finished_reason, reason);
  assert.equal(s.version, before.version + 1, "one finalization is one version");
  const attempts = await rowsOf.attempts(pool, userId);
  assert.equal(attempts.length, 7, "one attempt per recorded item");
  assert.equal(new Set(attempts.map((a) => a.question_id)).size, 7, "no question twice");
  assert.deepEqual([s.score_correct, s.score_denominator, s.withdrawn_count], [2, 7, 0]);
  return { s, attempts };
}

// ------------------------------------------------------------- a late mutation

it("T6 submit: an answer that reaches an expired mock is never applied; it finalizes the mock and answers session_finished with the final snapshot", async () => {
  const { svc, userId, snap, items } = await twoAnswers();
  const before = await sessionOf(userId);
  await setDeadline(pool, snap.sessionId, -2000);
  const late = act(
    snap,
    "answer",
    nextKey(),
    { questionId: items[1].question_id, questionRevision: items[1].question_revision },
    { optionId: keyOf(items[1].question_id) },
  );
  const err = await refused(svc.submit(userId, late), "session_finished", true);
  assert.equal(err.snapshot.status, "finished");
  assert.equal(err.snapshot.finishedReason, "expired");
  const { attempts } = await assertFinalizedOnce(userId, before);
  // The late answer is not in the items, in a receipt, or in an attempt as a correct one.
  const rows = await rowsOf.items(pool, snap.sessionId);
  assert.equal(rows[1].selected_option_id, null);
  assert.equal((await rowsOf.actions(pool, snap.sessionId)).length, 2);
  assert.equal(attempts.filter((a) => a.correct).length, 2);
});

it("T6 submit: the deadline passes while the request waits for the session lock; the clock is read after the lock, so the answer is not applied", async () => {
  const { svc, userId, snap, items } = await twoAnswers();
  const before = await sessionOf(userId);
  const item = (await svc.get(userId, { sessionId: snap.sessionId, position: 1 })).snapshot.currentItem;
  await setDeadline(pool, snap.sessionId, 500);
  const held = await tools.hold(`SELECT 1 FROM academy_session WHERE id = $1 FOR UPDATE`, [snap.sessionId]);
  const pending = settle(
    svc.submit(userId, act(snap, "answer", nextKey(), item, { optionId: keyOf(items[1].question_id) })),
  );
  await tools.waitForLockWait("mock-sut");
  await sleep(650);
  await held.release();
  const outcome = await pending;
  assert.ok(
    outcome.error instanceof SessionError,
    `got ${outcome.error?.stack ?? JSON.stringify(outcome.value)}`,
  );
  assert.equal(outcome.error.code, "session_finished");
  await assertFinalizedOnce(userId, before);
  assert.equal((await rowsOf.items(pool, snap.sessionId))[1].selected_option_id, null);
});

it("T6 submit: the same request that waited, with time left on the clock after the lock, is applied", async () => {
  const { svc, userId, snap, items } = await twoAnswers();
  const item = (await svc.get(userId, { sessionId: snap.sessionId, position: 1 })).snapshot.currentItem;
  await setDeadline(pool, snap.sessionId, 30_000);
  const held = await tools.hold(`SELECT 1 FROM academy_session WHERE id = $1 FOR UPDATE`, [snap.sessionId]);
  const pending = settle(
    svc.submit(userId, act(snap, "answer", nextKey(), item, { optionId: keyOf(items[1].question_id) })),
  );
  await tools.waitForLockWait("mock-sut");
  await sleep(100);
  await held.release();
  const outcome = await pending;
  assert.equal(outcome.error, undefined, String(outcome.error?.stack));
  assert.equal(outcome.value.snapshot.status, "active");
  assert.equal(outcome.value.snapshot.sessionVersion, 4);
});

it("T6 boundary: at the deadline is expired, one millisecond before is not (a clock the test controls)", async () => {
  const at = new Date(Date.now() + 3_600_000);
  for (const [offset, expired] of /** @type {Array<[number, boolean]>} */ ([
    [-1, false],
    [0, true],
    [1, true],
  ])) {
    const userId = await newUser(pool);
    const clock = { value: new Date(at.getTime() - 3_000_000) };
    const svc = service({ mockClock: async () => clock.value });
    const { snapshot: s0 } = await svc.start(userId, startMock(nextKey()));
    await pool.query(`UPDATE academy_session SET expires_at = $2 WHERE id = $1`, [s0.sessionId, at]);
    clock.value = new Date(at.getTime() + offset);
    const got = (await svc.get(userId, { sessionId: s0.sessionId })).snapshot;
    assert.equal(got.status, expired ? "finished" : "active", `offset ${offset}`);
    assert.equal(got.serverNow, new Date(at.getTime() + offset).toISOString());
  }
});

it("T6 submit: a mutation is applied at the last millisecond and never extends the deadline", async () => {
  const userId = await newUser(pool);
  const at = new Date(Date.now() + 3_600_000);
  const clock = { value: new Date(at.getTime() - 3_000_000) };
  const svc = service({ mockClock: async () => clock.value });
  const { snapshot: s0 } = await svc.start(userId, startMock(nextKey()));
  await pool.query(`UPDATE academy_session SET expires_at = $2 WHERE id = $1`, [s0.sessionId, at]);
  clock.value = new Date(at.getTime() - 1);
  const item = (await svc.get(userId, { sessionId: s0.sessionId, position: 0 })).snapshot.currentItem;
  const r = await svc.submit(userId, act(s0, "answer", nextKey(), item, { optionId: "a" }));
  assert.equal(r.snapshot.status, "active");
  assert.equal(r.snapshot.expiresAt, at.toISOString());
  assert.equal(new Date((await sessionOf(userId)).expires_at).getTime(), at.getTime());
});

// ------------------------------------------------------ who finalizes, once

it("T6 replay: a replayed key on an expired mock finalizes first and returns its recorded action with the final snapshot", async () => {
  const { svc, userId, snap, answers } = await twoAnswers();
  const before = await sessionOf(userId);
  await setDeadline(pool, snap.sessionId, -1000);
  const replay = await svc.submit(userId, answers[1]);
  assert.equal(replay.replayed, true);
  assert.equal(replay.action.position, 3);
  assert.equal(replay.snapshot.status, "finished");
  assert.equal(replay.snapshot.finishedReason, "expired");
  assert.equal(Object.hasOwn(replay, "feedback"), false);
  await assertFinalizedOnce(userId, before);
  // And a replay on the finished mock changes nothing more.
  const dump = await dumpAll(pool, userId);
  const again = await svc.submit(userId, answers[1]);
  assert.equal(again.replayed, true);
  assert.deepEqual(await dumpAll(pool, userId), dump);
});

it("T6 finish: a finish that reaches an expired mock finalizes it as expired and answers session_finished", async () => {
  const { svc, userId, snap } = await twoAnswers();
  const before = await sessionOf(userId);
  await setDeadline(pool, snap.sessionId, -1000);
  const err = await refused(
    svc.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion }),
    "session_finished",
    true,
  );
  assert.equal(err.snapshot.finishedReason, "expired");
  await assertFinalizedOnce(userId, before);
});

it("T6 get and results: they finalize an expired mock exactly once, by id and by course; a second read writes nothing", async () => {
  for (const read of [
    (svc, userId, snap) => svc.get(userId, { sessionId: snap.sessionId }),
    (svc, userId) => svc.get(userId, { courseId: "course-m", mode: "mock_exam" }),
    (svc, userId, snap) => svc.results(userId, { sessionId: snap.sessionId }),
  ]) {
    const { svc, userId, snap } = await twoAnswers();
    const before = await sessionOf(userId);
    await setDeadline(pool, snap.sessionId, -1000);
    const first = await read(svc, userId, snap);
    assert.equal((first.snapshot ?? first.summary).status, "finished");
    assert.equal((first.snapshot ?? first.summary).finishedReason, "expired");
    await assertFinalizedOnce(userId, before);
    const dump = await dumpAll(pool, userId);
    // The mock is finished now, so a lookup by course no longer finds an active one: the second read is by id.
    await svc.get(userId, { sessionId: snap.sessionId });
    assert.deepEqual(await dumpAll(pool, userId), dump);
  }
});

it("T6 finalization instant: an expired mock's attempts and finish carry its deadline, not the late moment", async () => {
  const { svc, userId, snap } = await twoAnswers();
  await setDeadline(pool, snap.sessionId, -60_000);
  const deadline = new Date((await sessionOf(userId)).expires_at);
  await svc.get(userId, { sessionId: snap.sessionId });
  const s = await sessionOf(userId);
  assert.equal(new Date(s.finished_at).getTime(), deadline.getTime());
  for (const a of await rowsOf.attempts(pool, userId))
    assert.equal(a.attempted_at.getTime(), deadline.getTime());
  assert.equal(new Date(s.expires_at).getTime(), deadline.getTime(), "the deadline is never moved");
});

it("T6 start: a new start for the course finalizes an expired mock, then creates the next one", async () => {
  const { svc, userId, snap } = await twoAnswers();
  const before = await sessionOf(userId);
  await setDeadline(pool, snap.sessionId, -1000);
  const next = await svc.start(userId, startMock(nextKey()));
  assert.equal(next.resumed, false);
  assert.notEqual(next.snapshot.sessionId, snap.sessionId);
  const [old] = await rowsOf.sessions(pool, userId);
  assert.equal(old.id, snap.sessionId);
  assert.equal(old.finished_reason, "expired");
  assert.equal(old.version, before.version + 1);
  assert.equal((await rowsOf.attempts(pool, userId)).length, 7);
});

it("T6 start: a replayed start key on an expired mock finalizes it and returns the final snapshot", async () => {
  const userId = await newUser(pool);
  const svc = service();
  const k = nextKey();
  const { snapshot } = await svc.start(userId, startMock(k));
  await setDeadline(pool, snapshot.sessionId, -1000);
  const replay = await svc.start(userId, startMock(k));
  assert.equal(replay.snapshot.sessionId, snapshot.sessionId);
  assert.equal(replay.snapshot.status, "finished");
  assert.equal((await sessionOf(userId)).finished_reason, "expired");
});

it("T6 start: a refusal that follows the finalization commits it (replace of an expired mock, an unavailable mock)", async () => {
  // replace names the expired mock: session_finished with its snapshot, the finalization committed, nothing created.
  {
    const { svc, userId, snap } = await twoAnswers();
    const before = await sessionOf(userId);
    await setDeadline(pool, snap.sessionId, -1000);
    const err = await refused(
      svc.start(
        userId,
        startMock(nextKey(), "course-m", {
          replace: { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion },
        }),
      ),
      "session_finished",
      true,
    );
    assert.equal(err.snapshot.finishedReason, "expired");
    await assertFinalizedOnce(userId, before);
    assert.equal((await rowsOf.sessions(pool, userId)).length, 1);
  }
  // The course has lost questions since: the start is mock_unavailable, and the expired mock is still finalized.
  {
    const { userId, snap } = await twoAnswers();
    const before = await sessionOf(userId);
    await setDeadline(pool, snap.sessionId, -1000);
    const thin = mockBankOf([
      mockCourse(
        "course-m",
        [
          { need: 3, bank: 2 },
          { need: 2, bank: 5 },
          { need: 2, bank: 4 },
        ],
        { timeLimitMinutes: 10 },
      ),
    ]);
    const err = await refused(
      mockService(pool, thin).start(userId, startMock(nextKey())),
      "mock_unavailable",
    );
    assert.deepEqual(err.deficits, [{ domainId: "domain-1", need: 3, eligible: 2 }]);
    const s = await sessionOf(userId);
    assert.equal(s.status, "finished");
    assert.equal(s.version, before.version + 1);
    assert.equal((await rowsOf.sessions(pool, userId)).length, 1);
  }
});

it("T6 concurrency: every request that meets an expired mock at once leaves exactly one finalization and one attempt per recorded item", async () => {
  for (let round = 0; round < 4; round += 1) {
    const { svc, userId, snap, answers, items } = await twoAnswers();
    const before = await sessionOf(userId);
    await setDeadline(pool, snap.sessionId, -1000);
    const body = act(
      snap,
      "answer",
      nextKey(),
      { questionId: items[1].question_id, questionRevision: items[1].question_revision },
      { optionId: "a" },
    );
    const settled = await Promise.all(
      [
        svc.get(userId, { sessionId: snap.sessionId }),
        svc.get(userId, { courseId: "course-m", mode: "mock_exam" }),
        svc.results(userId, { sessionId: snap.sessionId }),
        svc.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion }),
        svc.submit(userId, body),
        svc.submit(userId, answers[0]),
        svc.start(userId, startMock(nextKey())),
        svc.start(userId, startMock(nextKey())),
      ].map(settle),
    );
    // Whatever each one answered, it is a typed answer, never a crash.
    for (const { error } of settled) {
      if (error) assert.ok(error instanceof SessionError, String(error.stack));
    }
    const sessions = await rowsOf.sessions(pool, userId);
    const old = sessions.find((s) => s.id === snap.sessionId);
    assert.equal(old.status, "finished");
    assert.equal(old.version, before.version + 1);
    const attempts = (await rowsOf.attempts(pool, userId)).filter((a) =>
      items.some((i) => i.question_id === a.question_id),
    );
    // A second mock that a start may have created and the first one's attempts do not mix: 7 of the first.
    assert.equal(
      attempts.filter((a) => a.attempted_at.getTime() === new Date(old.finished_at).getTime()).length,
      7,
    );
    assert.equal(
      new Set(
        attempts
          .filter((a) => a.attempted_at.getTime() === new Date(old.finished_at).getTime())
          .map((a) => a.question_id),
      ).size,
      7,
    );
    assert.equal(
      (await rowsOf.items(pool, snap.sessionId))[1].selected_option_id,
      null,
      "the late answer was applied",
    );
    assert.equal(sessions.filter((s) => s.status === "active").length <= 1, true);
  }
});

// ------------------------------------------------------------- faults mid-way

for (const [table, op] of [
  ["academy_session", "UPDATE"],
  ["attempts", "INSERT"],
  ["academy_session_item", "UPDATE"],
]) {
  it(`T6 fault: a failure of the ${op} on ${table} in the middle of a finalization leaves nothing behind, and a retry finalizes`, async () => {
    const { svc, userId, snap } = await twoAnswers();
    const before = await sessionOf(userId);
    await setDeadline(pool, snap.sessionId, -1000);
    const dump = await dumpAll(pool, userId);
    await injectFault(pool, table, op, "57014");
    try {
      await refused(svc.get(userId, { sessionId: snap.sessionId }), "temporarily_unavailable");
    } finally {
      await clearFaults(pool);
    }
    assert.deepEqual(await dumpAll(pool, userId), dump);
    assert.equal((await sessionOf(userId)).status, "active");
    await svc.get(userId, { sessionId: snap.sessionId });
    await assertFinalizedOnce(userId, before);
  });
}
