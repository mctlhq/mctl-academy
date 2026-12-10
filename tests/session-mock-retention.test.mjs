/**
 * T9 of the A7 proposal (issue #710): retention and erasure of a mock. An unfinished mock is purged 90 days after
 * its `expires_at` without being finalized and with no attempt written, only where the mock policy is on (the A4
 * image never purges an unfinished mock); a locked row is skipped; clear-history and account deletion remove a mock
 * and its receipts, and race a finalization to the same clean end state whichever wins. Real concurrent
 * connections, synthetic rows only.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { clearLearnerHistoryOnPool } from "../server/academy/session/erasure.mjs";
import { SessionError } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { DAY, NOW, cleanBanks, key, newUser } from "./helpers/session-fixture.mjs";
import { lockTools, settle, sleep } from "./helpers/session-locks.mjs";
import {
  act,
  courseM,
  dumpAll,
  keyOf,
  mockBankOf,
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
  pool = new pg.Pool({ connectionString: db.url, max: 12, application_name: "mock-sut" });
  probe = new pg.Pool({ connectionString: db.url, max: 4, application_name: "mock-probe" });
  for (const p of [pool, probe]) p.on("error", () => {});
  tools = lockTools(probe);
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
let keys = 40000;
const nextKey = () => key(keys++);
/** The purge's clock is the service's `now`, fixed; the mock's own deadline is judged on the database clock. */
const service = (over = {}) => mockService(pool, bank, { now: () => NOW, ...over });
const COUNT = (/** @type {string} */ sql, /** @type {any[]} */ args = []) =>
  pool.query(sql, args).then((r) => Number(r.rows[0].n));

/** An unfinished mock whose `expires_at` is `ageMs` before the service clock; one answer recorded first. */
async function agedMock(svc = service(), ageMs = 0) {
  const userId = await newUser(pool);
  const { snapshot } = await svc.start(userId, startMock(nextKey()));
  const items = await rowsOf.items(pool, snapshot.sessionId);
  const item = (await svc.get(userId, { sessionId: snapshot.sessionId, position: 0 })).snapshot.currentItem;
  await svc.submit(
    userId,
    act(snapshot, "answer", nextKey(), item, { optionId: keyOf(items[0].question_id) }),
  );
  await pool.query(`UPDATE academy_session SET expires_at = $2 WHERE id = $1`, [
    snapshot.sessionId,
    new Date(NOW.getTime() - ageMs),
  ]);
  return { userId, sessionId: snapshot.sessionId };
}
const exists = (/** @type {string} */ id) =>
  COUNT(`SELECT count(*) n FROM academy_session WHERE id = $1`, [id]);

it("T9 purge: an unfinished mock is purged more than 90 days after expires_at, not at exactly 90; no attempt is written; items and receipts go with it", async () => {
  const svc = service();
  const young = await agedMock(svc, 90 * DAY);
  const old = await agedMock(svc, 90 * DAY + 1000);
  const attemptsBefore = await COUNT(`SELECT count(*) n FROM attempts`);
  await svc.purge();
  assert.equal(await exists(young.sessionId), 1, "exactly 90 days is not more than 90");
  assert.equal(await exists(old.sessionId), 0);
  assert.equal(
    await COUNT(`SELECT count(*) n FROM academy_session_item WHERE session_id = $1`, [old.sessionId]),
    0,
  );
  assert.equal(
    await COUNT(`SELECT count(*) n FROM academy_session_action WHERE session_id = $1`, [old.sessionId]),
    0,
  );
  assert.equal(
    await COUNT(`SELECT count(*) n FROM academy_session_start WHERE session_id = $1`, [old.sessionId]),
    0,
  );
  assert.equal(await COUNT(`SELECT count(*) n FROM attempts`), attemptsBefore, "a purge writes no attempt");
  assert.equal(await COUNT(`SELECT count(*) n FROM attempts WHERE user_id = $1`, [old.userId]), 0);
});

it("T9 purge: the policy off (the A4 image) never purges an unfinished mock, however old", async () => {
  const on = service();
  const m = await agedMock(on, 400 * DAY);
  const off = service({ mockEnabled: false });
  await off.purge();
  assert.equal(await exists(m.sessionId), 1);
  await on.purge();
  assert.equal(await exists(m.sessionId), 0);
});

it("T9 purge: with the policy off, an owner who also has an old purgeable practice session keeps the unfinished mock (the select, not only the owners query, excludes it)", async () => {
  const on = service();
  const userId = await newUser(pool);
  // A finished practice session of the owner, far past the retention age, so the owner IS a purge candidate.
  const practice = (await on.start(userId, { idempotencyKey: nextKey(), courseId: "course-m" })).snapshot;
  await on.finish(userId, { sessionId: practice.sessionId, expectedSessionVersion: practice.sessionVersion });
  const { snapshot } = await on.start(userId, startMock(nextKey()));
  // Aged only after both starts: a start purges on its way out and would take the old practice session itself.
  await pool.query(`UPDATE academy_session SET finished_at = $2, expires_at = $2 WHERE id = $1`, [
    practice.sessionId,
    new Date(NOW.getTime() - 200 * DAY),
  ]);
  await pool.query(`UPDATE academy_session SET expires_at = $2 WHERE id = $1`, [
    snapshot.sessionId,
    new Date(NOW.getTime() - 400 * DAY),
  ]);
  const off = service({ mockEnabled: false });
  await off.purge();
  assert.equal(await exists(practice.sessionId), 0, "the practice session goes");
  assert.equal(
    await COUNT(`SELECT count(*) n FROM academy_session WHERE user_id = $1`, [userId]),
    1,
    "only the unfinished mock of the owner is left",
  );
  assert.equal(await exists(snapshot.sessionId), 1, "the unfinished mock of the same owner survives");
  assert.ok(
    (await COUNT(`SELECT count(*) n FROM academy_session_item WHERE session_id = $1`, [snapshot.sessionId])) >
      0,
  );
  await on.purge();
  assert.equal(await exists(snapshot.sessionId), 0, "the policy on removes it");
});

/**
 * The replayed-start path: a start whose key is replayed purges with the replayed session excluded, which runs
 * the "excluding" variant of the owners query and of the select. An owner holds two old finished practice
 * sessions (the replayed one and another) and an old unfinished mock.
 */
async function replayedStartWorld() {
  const on = service();
  const userId = await newUser(pool);
  const replayKey = nextKey();
  const first = (await on.start(userId, { idempotencyKey: replayKey, courseId: "course-m" })).snapshot;
  await on.finish(userId, { sessionId: first.sessionId, expectedSessionVersion: first.sessionVersion });
  const other = (await on.start(userId, { idempotencyKey: nextKey(), courseId: "course-m" })).snapshot;
  await on.finish(userId, { sessionId: other.sessionId, expectedSessionVersion: other.sessionVersion });
  const { snapshot: mock } = await on.start(userId, startMock(nextKey()));
  // Aged only after every start: a start purges on its way out and would take the old rows itself.
  await pool.query(
    `UPDATE academy_session SET finished_at = $2, expires_at = $2 WHERE id = ANY($1::uuid[])`,
    [[first.sessionId, other.sessionId], new Date(NOW.getTime() - 200 * DAY)],
  );
  await pool.query(`UPDATE academy_session SET expires_at = $2 WHERE id = $1`, [
    mock.sessionId,
    new Date(NOW.getTime() - 400 * DAY),
  ]);
  return { userId, replayKey, first, other, mock };
}

for (const mockEnabled of [false, true]) {
  it(`T9 purge on a replayed start, policy ${mockEnabled ? "on" : "off"}: the replayed session stays, the other old practice session goes, the unfinished mock ${mockEnabled ? "goes" : "survives"} (the excluding variants of both statements)`, async () => {
    const w = await replayedStartWorld();
    const svc = service({ mockEnabled });
    const replay = await svc.start(w.userId, { idempotencyKey: w.replayKey, courseId: "course-m" });
    assert.equal(replay.snapshot.sessionId, w.first.sessionId, "the key is a replay of the first start");
    assert.equal(await exists(w.first.sessionId), 1, "the replayed session is excluded from the purge");
    assert.equal(await exists(w.other.sessionId), 0, "the other old purgeable session goes");
    assert.equal(await exists(w.mock.sessionId), mockEnabled ? 0 : 1);
    if (!mockEnabled) {
      assert.ok(
        (await COUNT(`SELECT count(*) n FROM academy_session_item WHERE session_id = $1`, [
          w.mock.sessionId,
        ])) > 0,
        "the unfinished mock keeps its items",
      );
    }
  });
}

it("T9 purge: a mock finalized as expired or ended follows the A4 ages; a young unfinished mock is never touched", async () => {
  const svc = service();
  const fresh = await agedMock(svc, 10 * DAY);
  await svc.purge();
  assert.equal(await exists(fresh.sessionId), 1);
  // Finished by the learner: 90 days after finished_at, whatever its deadline.
  const ended = await agedMock(svc, 200 * DAY);
  await pool.query(
    `UPDATE academy_session SET status='finished', finished_reason='ended_by_learner', finished_at = $2,
            score_correct = 0, score_denominator = 7, withdrawn_count = 0 WHERE id = $1`,
    [ended.sessionId, new Date(NOW.getTime() - 10 * DAY)],
  );
  await pool.query(`UPDATE academy_session_item SET finalized_withdrawn = false WHERE session_id = $1`, [
    ended.sessionId,
  ]);
  await svc.purge();
  assert.equal(await exists(ended.sessionId), 1, "finished 10 days ago is kept");
});

it("T9 purge: a mock row that is locked is skipped, and removed by the next purge", async () => {
  const svc = service();
  const m = await agedMock(svc, 120 * DAY);
  const held = await tools.hold(`SELECT 1 FROM academy_session WHERE id = $1 FOR UPDATE`, [m.sessionId]);
  try {
    await svc.purge();
    assert.equal(await exists(m.sessionId), 1);
  } finally {
    await held.release();
  }
  await svc.purge();
  assert.equal(await exists(m.sessionId), 0);
});

it("T9 clear history: a mock, its items and receipts are deleted; a later action on it is not_found and writes nothing", async () => {
  const svc = service();
  const m = await agedMock(svc, 0);
  const snap = (await svc.get(m.userId, { sessionId: m.sessionId })).snapshot;
  await clearLearnerHistoryOnPool(pool, m.userId);
  assert.equal(await exists(m.sessionId), 0);
  assert.equal(
    await COUNT(`SELECT count(*) n FROM academy_session_action WHERE session_id = $1`, [m.sessionId]),
    0,
  );
  const items = [];
  const dump = await dumpAll(pool, m.userId);
  const late = act(snap, "answer", nextKey(), { questionId: "x", questionRevision: "y" }, { optionId: "a" });
  for (const call of [
    () => svc.submit(m.userId, late),
    () => svc.finish(m.userId, { sessionId: m.sessionId, expectedSessionVersion: snap.sessionVersion }),
    () => svc.get(m.userId, { sessionId: m.sessionId }),
    () => svc.results(m.userId, { sessionId: m.sessionId }),
  ]) {
    const err = await call().then(
      () => assert.fail("accepted"),
      (e) => e,
    );
    assert.ok(err instanceof SessionError);
    assert.equal(err.code, "not_found");
  }
  void items;
  assert.deepEqual(await dumpAll(pool, m.userId), dump);
});

it("T9 account deletion: the cascade removes a mock with its items and receipts; a held action then answers not_found", async () => {
  const svc = service();
  const m = await agedMock(svc, 0);
  await setDeadline(pool, m.sessionId, 60_000);
  const snap = (await svc.get(m.userId, { sessionId: m.sessionId })).snapshot;
  const item = snap.currentItem;
  await pool.query(`DELETE FROM "user" WHERE id = $1`, [m.userId]);
  assert.equal(await exists(m.sessionId), 0);
  assert.equal(
    await COUNT(`SELECT count(*) n FROM academy_session_item WHERE session_id = $1`, [m.sessionId]),
    0,
  );
  assert.equal(
    await COUNT(`SELECT count(*) n FROM academy_session_action WHERE session_id = $1`, [m.sessionId]),
    0,
  );
  const err = await svc.submit(m.userId, act(snap, "answer", nextKey(), item, { optionId: "a" })).then(
    () => assert.fail("accepted"),
    (e) => e,
  );
  assert.equal(err.code, "not_found");
  assert.equal(await COUNT(`SELECT count(*) n FROM attempts WHERE user_id = $1`, [m.userId]), 0);
});

it("T9 clear history races a finalization: either order ends with no session and no attempt of the learner", async () => {
  for (let round = 0; round < 6; round += 1) {
    const svc = service();
    const m = await agedMock(svc, 0);
    await setDeadline(pool, m.sessionId, -1000);
    const [a, b] = await Promise.all([
      settle(svc.get(m.userId, { sessionId: m.sessionId })),
      settle(
        round % 2
          ? clearLearnerHistoryOnPool(pool, m.userId)
          : sleep(round).then(() => clearLearnerHistoryOnPool(pool, m.userId)),
      ),
    ]);
    if (a.error)
      assert.ok(
        a.error instanceof SessionError &&
          ["not_found", "session_busy", "temporarily_unavailable"].includes(a.error.code),
        String(a.error.stack),
      );
    assert.equal(b.error, undefined, String(b.error?.stack));
    if (a.error?.code === "session_busy") await clearLearnerHistoryOnPool(pool, m.userId);
    assert.equal(await COUNT(`SELECT count(*) n FROM academy_session WHERE user_id = $1`, [m.userId]), 0);
    assert.equal(await COUNT(`SELECT count(*) n FROM attempts WHERE user_id = $1`, [m.userId]), 0);
  }
});

it("T9 an expired mock whose learner lock is held answers session_busy and finalizes nothing; once released it finalizes", async () => {
  const svc = service();
  const m = await agedMock(svc, 0);
  await setDeadline(pool, m.sessionId, -1000);
  const dump = await dumpAll(pool, m.userId);
  const held = await tools.hold(`SELECT pg_advisory_xact_lock(1755900000, hashtext($1))`, [m.userId]);
  try {
    const err = await svc.get(m.userId, { sessionId: m.sessionId }).then(
      () => assert.fail("served"),
      (e) => e,
    );
    assert.ok(err instanceof SessionError);
    assert.equal(err.code, "session_busy");
    assert.deepEqual(await dumpAll(pool, m.userId), dump);
  } finally {
    await held.release();
  }
  assert.equal((await svc.get(m.userId, { sessionId: m.sessionId })).snapshot.status, "finished");
});
