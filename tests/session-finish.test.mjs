/**
 * Practice-session service (issue #707, slice 1e): `finish` and `results` over a real database. Covers T1
 * (finish on every state: the reason the server picks, the order of its checks, an expired session, the
 * version after a finish; results on an expired session, a mock row, an unreadable one), T7 complete
 * (results of answered, pending and skipped items, revised, key-only changed and removed, in active, finished
 * and expired sessions; the stored score unchanged; two bundles alternating; content restored) and the
 * paging of results (line 15).
 *
 * Expected values are written out from the design, not computed with the module. "No write" is asserted two
 * ways: the statements the service ran contain no INSERT, UPDATE or DELETE, and a dump of every row of the
 * learner, with xmin, is equal before and after.
 *
 * Classes swept on purpose: every refusal of finish, one by one, in the order of line 5; every item state
 * against every kind of content change against every session state; every cursor and limit around the bounds
 * and around the number of items; every expiry boundary (just before, at and just after `expires_at`).
 *
 * The database is a throwaway one, migrated by the repository's migrations; the file skips without one, and
 * throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createSessionService, SessionError } from "../server/academy/session/service.mjs";
import * as store from "../server/academy/session/store.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import {
  BIG_BUNDLE,
  BUNDLE,
  DAY,
  KEY_OF,
  NOW,
  bankOf,
  cleanBanks,
  clockAt,
  dumpDb,
  key,
  lcg,
  newUser,
  recordingPool,
  rekeyed,
  revised,
  seedSession,
  sid,
  tbl,
  without,
  writesOf,
} from "./helpers/session-fixture.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
/** @type {pg.Pool} */
let probe;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 12, application_name: "fin-sut" });
  probe = new pg.Pool({ connectionString: db.url, max: 4, application_name: "fin-probe" });
  // DROP DATABASE ... WITH (FORCE) in after() ends idle clients: without a listener the 57P01 is an uncaught exception.
  for (const p of [pool, probe]) p.on("error", () => {});
});
after(async () => {
  await pool?.end();
  await probe?.end();
  await db.drop();
  cleanBanks();
});
const it = (name, fn) => test(name, { skip: SKIP }, fn);

const bank0 = bankOf(BUNDLE());
let keys = 3000;
const nextKey = () => key(keys++);
const service = (bank = bank0, clock = clockAt(), over = {}) =>
  createSessionService({ pool, bank, now: clock.now, random: lcg(7), ...over });

async function refused(/** @type {Promise<any>} */ p, /** @type {string} */ code, withSnapshot = false) {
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
const act = (/** @type {any} */ snap, /** @type {string} */ action, k = nextKey(), over = {}) => ({
  sessionId: snap.sessionId,
  expectedSessionVersion: snap.sessionVersion,
  questionId: snap.currentItem.questionId,
  questionRevision: snap.currentItem.questionRevision,
  action,
  ...(action === "answer" ? { optionId: KEY_OF[snap.currentItem.questionId] } : {}),
  idempotencyKey: k,
  ...over,
});
const sessionRows = async (/** @type {string} */ userId) =>
  (await pool.query(`SELECT * FROM academy_session WHERE user_id = $1 ORDER BY created_at`, [userId])).rows;
const sorted = (/** @type {object} */ o) => Object.keys(o).sort();
const iso = (/** @type {Date} */ d) => d.toISOString();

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

/** A session of three seeded items: one answered correctly, one skipped, one pending, at version 3. */
async function mixedSession(user, over = {}) {
  return seedSession(pool, bank0, {
    userId: user,
    version: 3,
    items: [
      { questionId: "q-p-a1", state: "answered", selected: "a", correct: true },
      { questionId: "q-p-a2", state: "skipped" },
      { questionId: "q-p-a3", state: "pending" },
    ],
    ...over,
  });
}
const fin = (/** @type {string} */ sessionId, /** @type {number} */ version) => ({
  sessionId,
  expectedSessionVersion: version,
});

// ---------------------------------------------------------------------- finish

it("finish: an ordinary session ends as ended_by_learner at the next version, with its score and time stored", async () => {
  const user = await newUser(pool);
  const clock = clockAt();
  const svc = service(bank0, clock);
  const started = await svc.start(user, startBody({ size: 3 }));
  const a = await svc.submit(user, act(started.snapshot, "answer"));
  const b = await svc.submit(user, act(a.snapshot, "skip"));
  assert.equal(b.snapshot.sessionVersion, 3);
  const before = (await sessionRows(user))[0];
  clock.date = new Date(NOW.getTime() + 2 * DAY);
  const { snapshot } = await svc.finish(user, fin(b.snapshot.sessionId, 3));
  assert.deepEqual(sorted(snapshot), [
    "counts",
    "courseId",
    "currentItem",
    "domainId",
    "expiresAt",
    "filter",
    "finishedReason",
    "mode",
    "sessionId",
    "sessionVersion",
    "status",
  ]);
  assert.equal(snapshot.status, "finished");
  assert.equal(snapshot.finishedReason, "ended_by_learner");
  assert.equal(snapshot.sessionVersion, 4);
  assert.equal(snapshot.currentItem, null);
  assert.deepEqual(snapshot.counts, {
    total: 3,
    answered: 1,
    correct: 1,
    skipped: 1,
    withdrawn: 0,
    remaining: 1,
  });
  assert.equal(snapshot.expiresAt, iso(before.expires_at), "the finish does not move expires_at");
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
    ["finished", "ended_by_learner", 4, 1, 3, 0],
  );
  assert.deepEqual(row.finished_at, clock.date);
  assert.deepEqual(row.expires_at, before.expires_at);
  // A finish writes no attempt, no receipt and no quota.
  assert.equal(
    (await pool.query(`SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`, [user])).rows[0].n,
    1,
  );
  assert.equal(
    (await pool.query(`SELECT count(*)::int AS n FROM academy_session_start WHERE user_id = $1`, [user]))
      .rows[0].n,
    1,
  );
  assert.deepEqual(
    (await pool.query(`SELECT sessions, items FROM academy_session_quota WHERE user_id = $1`, [user])).rows,
    [{ sessions: 1, items: 3 }],
  );
  // The first answer's attempt is untouched, and a second finish is session_finished with the snapshot.
  const again = await refused(svc.finish(user, fin(snapshot.sessionId, 4)), "session_finished", true);
  assert.deepEqual(again.snapshot, snapshot);
});

it("finish: a blocked session ends as content_unavailable; a session with only some items withdrawn ends as ended_by_learner", async () => {
  // Three items seeded: a1 answered, a2 pending, a3 pending. Blocked: both pending items are gone.
  const blockedBank = without("q-p-a2", "q-p-a3");
  const user = await newUser(pool);
  const id = await seedSession(pool, bank0, {
    userId: user,
    version: 2,
    items: [
      { questionId: "q-p-a1", state: "answered", selected: "a", correct: true },
      { questionId: "q-p-a2", state: "pending" },
      { questionId: "q-p-a3", state: "pending" },
    ],
  });
  const { snapshot } = await service(blockedBank).finish(user, fin(id, 2));
  assert.equal(snapshot.finishedReason, "content_unavailable");
  assert.equal(snapshot.sessionVersion, 3);
  assert.deepEqual(snapshot.counts, {
    total: 3,
    answered: 1,
    correct: 1,
    skipped: 0,
    withdrawn: 2,
    remaining: 0,
  });
  const [row] = await sessionRows(user);
  assert.deepEqual(
    [row.finished_reason, row.score_correct, row.score_denominator, row.withdrawn_count],
    ["content_unavailable", 1, 1, 2],
  );

  // One of the two pending items is still served: not blocked, so the learner ended it; the other counts as withdrawn.
  const partial = without("q-p-a3");
  const user2 = await newUser(pool);
  const id2 = await seedSession(pool, bank0, {
    userId: user2,
    version: 2,
    items: [
      { questionId: "q-p-a1", state: "answered", selected: "a", correct: true },
      { questionId: "q-p-a2", state: "pending" },
      { questionId: "q-p-a3", state: "pending" },
    ],
  });
  const done = await service(partial).finish(user2, fin(id2, 2));
  assert.equal(done.snapshot.finishedReason, "ended_by_learner");
  assert.deepEqual(done.snapshot.counts, {
    total: 3,
    answered: 1,
    correct: 1,
    skipped: 0,
    withdrawn: 1,
    remaining: 1,
  });
  const [row2] = await sessionRows(user2);
  assert.deepEqual([row2.score_correct, row2.score_denominator, row2.withdrawn_count], [1, 2, 1]);
});

it("finish: a reason in the body is not read, and no input produces completed, replaced or expired", async () => {
  for (const reason of ["completed", "replaced", "expired", "content_unavailable", "bogus"]) {
    const user = await newUser(pool);
    const id = await mixedSession(user);
    const { snapshot } = await service().finish(user, { ...fin(id, 3), reason, finishedReason: reason });
    assert.equal(snapshot.finishedReason, "ended_by_learner", `reason ${reason} sent`);
  }
});

it("finish: the checks, in the order of line 5, each refusal alone, writing nothing", async () => {
  // input: judged by shape before any statement runs
  for (const body of [
    null,
    "x",
    [],
    {},
    { sessionId: "not-a-uuid", expectedSessionVersion: 1 },
    { sessionId: sid(1) },
    { sessionId: sid(1), expectedSessionVersion: "1" },
    { sessionId: sid(1), expectedSessionVersion: 1.5 },
    { sessionId: sid(1), expectedSessionVersion: null },
  ]) {
    const rec = recordingPool(pool);
    await refused(createSessionService({ pool: rec, bank: bank0 }).finish("someone", body), "invalid_input");
    assert.deepEqual(rec.statements, [], `input first, before any statement: ${JSON.stringify(body)}`);
  }

  // learner lock: tried, session_busy, with a session that would otherwise be finished
  {
    const user = await newUser(pool);
    const id = await mixedSession(user);
    const c = await probe.connect();
    try {
      await c.query("BEGIN");
      assert.equal(await store.tryLearnerLock(c, user), true);
      await writesNothing(user, (svc) => refused(svc.finish(user, fin(id, 3)), "session_busy"));
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  }

  // ownership: unknown, another learner's, and an account that is gone are one answer
  {
    const owner = await newUser(pool);
    const other = await newUser(pool);
    const id = await mixedSession(owner);
    await writesNothing(owner, (svc) => refused(svc.finish(other, fin(id, 3)), "not_found"));
    await writesNothing(owner, (svc) => refused(svc.finish(owner, fin(sid(404), 3)), "not_found"));
    await refused(service().finish(randomGone(), fin(id, 3)), "not_found");
  }

  // stored mode: a mock row is refused with nothing disclosed, at any version, finished or not
  for (const [status, reason] of [
    ["active", null],
    ["finished", "ended_by_learner"],
  ]) {
    const user = await newUser(pool);
    const finished =
      status === "finished"
        ? {
            status,
            finishedReason: reason,
            finishedAt: NOW,
            score: { correct: 1, denominator: 1, withdrawn: 0 },
          }
        : {};
    const id = await seedSession(pool, bank0, {
      userId: user,
      mode: "mock_exam",
      version: 3,
      items: [
        {
          questionId: "q-p-a1",
          state: status === "finished" ? "answered" : "pending",
          selected: "a",
          correct: true,
        },
      ],
      ...finished,
    });
    for (const version of [3, 2, 9]) {
      await writesNothing(user, (svc) => refused(svc.finish(user, fin(id, version)), "mode_not_available"));
    }
  }

  // finished or expired, before the version: a stale version of a finished session is session_finished
  {
    const user = await newUser(pool);
    const id = await mixedSession(user, {
      status: "finished",
      finishedReason: "ended_by_learner",
      finishedAt: NOW,
      score: { correct: 1, denominator: 3, withdrawn: 0 },
      version: 4,
    });
    for (const version of [4, 3, 99]) {
      const err = await writesNothing(user, (svc) =>
        refused(svc.finish(user, fin(id, version)), "session_finished", true),
      );
      assert.equal(err.snapshot.status, "finished");
      assert.equal(err.snapshot.sessionVersion, 4);
      assert.equal(err.snapshot.finishedReason, "ended_by_learner");
    }
  }

  // version: an active session at another version
  {
    const user = await newUser(pool);
    const id = await mixedSession(user);
    for (const version of [2, 4, 0, -1]) {
      const err = await writesNothing(user, (svc) =>
        refused(svc.finish(user, fin(id, version)), "version_conflict", true),
      );
      assert.equal(err.snapshot.status, "active");
      assert.equal(err.snapshot.sessionVersion, 3);
    }
  }
});

/** A learner id that has no "user" row. */
const randomGone = () => `gone-${keys++}`;

it("finish: a session past expires_at answers session_finished at the stored and at a stale version, and stores finished(expired) with its score", async () => {
  // Every boundary of the expiry: just before, at, just after `expires_at`.
  const expires = new Date(NOW.getTime() + 5 * DAY);
  for (const [offsetMs, expired] of tbl([
    [-1, false],
    [0, false],
    [1, true],
  ])) {
    for (const stale of [false, true]) {
      const user = await newUser(pool);
      const id = await mixedSession(user, { expiresAt: expires });
      const clock = clockAt(new Date(expires.getTime() + offsetMs));
      const out = service(bank0, clock).finish(user, fin(id, stale ? 1 : 3));
      const label = `${offsetMs} ms from expires_at, ${stale ? "stale" : "stored"} version`;
      if (!expired) {
        if (stale) {
          await refused(out, "version_conflict", true);
          assert.equal((await sessionRows(user))[0].status, "active", `${label}: nothing stored`);
        } else {
          assert.equal((await out).snapshot.finishedReason, "ended_by_learner", label);
        }
        continue;
      }
      const err = await refused(out, "session_finished", true);
      assert.equal(err.snapshot.status, "finished", label);
      assert.equal(err.snapshot.finishedReason, "expired", label);
      assert.equal(err.snapshot.currentItem, null);
      assert.equal(err.snapshot.sessionVersion, 4, `${label}: the stored expiry raised the version`);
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
        ["finished", "expired", 4, 1, 3, 0],
        label,
      );
      assert.deepEqual(row.finished_at, clock.date, `${label}: finished_at is the time of the write`);
      assert.deepEqual(row.expires_at, expires, `${label}: expires_at stays`);
    }
  }
});

it("finish: an expiry stored late scores with the serving bundle", async () => {
  const user = await newUser(pool);
  const id = await mixedSession(user, { expiresAt: new Date(NOW.getTime() - 10 * DAY) });
  // q-p-a3 (pending) has been withdrawn since: it counts as withdrawn although it was served at expires_at.
  await refused(service(without("q-p-a3")).finish(user, fin(id, 3)), "session_finished", true);
  const [row] = await sessionRows(user);
  assert.deepEqual(
    [row.finished_reason, row.score_correct, row.score_denominator, row.withdrawn_count],
    ["expired", 1, 2, 1],
  );
});

// ---------------------------------------------------------------------- results

it("results: pages of items in position order, an inclusive cursor, nextCursor at the first item after the page", async () => {
  const user = await newUser(pool);
  const id = await seedSession(pool, bank0, {
    userId: user,
    items: [
      { questionId: "q-p-a1", state: "answered", selected: "a", correct: true },
      { questionId: "q-p-a2", state: "answered", selected: "a", correct: false },
      { questionId: "q-p-a3", state: "skipped" },
      { questionId: "q-p-b1", state: "pending" },
      { questionId: "q-p-b2", state: "pending" },
      { questionId: "q-p-b3", state: "pending" },
    ],
  });
  const ids = ["q-p-a1", "q-p-a2", "q-p-a3", "q-p-b1", "q-p-b2", "q-p-b3"];
  const page = async (body) => service().results(user, { sessionId: id, ...body });
  const positions = (r) => r.items.map((i) => i.position);
  const cases = tbl([
    [{}, [0, 1, 2, 3, 4, 5], null],
    [{ limit: 10 }, [0, 1, 2, 3, 4, 5], null],
    [{ limit: 2 }, [0, 1], 2],
    [{ cursor: 2, limit: 2 }, [2, 3], 4],
    [{ cursor: 4, limit: 2 }, [4, 5], null],
    [{ cursor: 5, limit: 2 }, [5], null],
    [{ cursor: 6, limit: 2 }, [], null],
    [{ cursor: 100 }, [], null],
    [{ cursor: 0, limit: 1 }, [0], 1],
    [{ cursor: 5, limit: 1 }, [5], null],
    [{ cursor: 4, limit: 3 }, [4, 5], null],
    [{ cursor: 3, limit: 3 }, [3, 4, 5], null],
    [{ cursor: 2, limit: 3 }, [2, 3, 4], 5],
    [{ cursor: 1, limit: 5 }, [1, 2, 3, 4, 5], null],
    [{ cursor: 0, limit: 5 }, [0, 1, 2, 3, 4], 5],
    [{ cursor: 0, limit: 6 }, [0, 1, 2, 3, 4, 5], null],
    [{ cursor: 0, limit: 7 }, [0, 1, 2, 3, 4, 5], null],
  ]);
  for (const [body, want, next] of cases) {
    const r = await page(body);
    assert.deepEqual(positions(r), want, JSON.stringify(body));
    assert.equal(r.nextCursor, next, `nextCursor of ${JSON.stringify(body)}`);
    assert.deepEqual(
      r.items.map((i) => i.questionId),
      want.map((p) => ids[p]),
    );
    assert.deepEqual(sorted(r), ["items", "nextCursor", "summary"]);
    // The summary counts the whole session whatever the page holds: the page is not cut in SQL.
    assert.equal(r.summary.counts.total, 6, `summary of ${JSON.stringify(body)}`);
    assert.equal(r.summary.counts.answered, 2);
    assert.equal(r.summary.counts.correct, 1);
    assert.equal(r.summary.counts.skipped, 1);
    assert.equal(r.summary.counts.remaining, 3);
  }
  // Bounds: each value outside them is invalid_input, null is not "omitted", nothing is read first.
  for (const bad of [
    { cursor: -1 },
    { cursor: 1.5 },
    { cursor: "0" },
    { cursor: null },
    { limit: 0 },
    { limit: 11 },
    { limit: 1.5 },
    { limit: "5" },
    { limit: null },
    { limit: -3 },
  ]) {
    const rec = recordingPool(pool);
    await refused(
      createSessionService({ pool: rec, bank: bank0 }).results(user, { sessionId: id, ...bad }),
      "invalid_input",
    );
    assert.deepEqual(rec.statements, [], `${JSON.stringify(bad)}: judged before any statement`);
  }
  await refused(service().results(user, { sessionId: "nope" }), "invalid_input");
  await refused(service().results(user, null), "invalid_input");
});

it("results: a session of 50 items pages by 10, five pages, and the pages concatenate to the whole", async () => {
  const big = bankOf(BIG_BUNDLE());
  const user = await newUser(pool);
  const { snapshot } = await service(big).start(user, startBody({ size: 50 }));
  assert.equal(snapshot.counts.total, 50);
  const seen = [];
  const cursors = [];
  let cursor = 0;
  for (let n = 0; n < 8 && cursor !== null; n += 1) {
    const r = await service(big).results(user, { sessionId: snapshot.sessionId, cursor, limit: 10 });
    cursors.push(r.nextCursor);
    seen.push(...r.items.map((i) => i.position));
    cursor = r.nextCursor;
  }
  assert.deepEqual(cursors, [10, 20, 30, 40, null]);
  assert.deepEqual(
    seen,
    Array.from({ length: 50 }, (_, n) => n),
  );
  // limit 1 walks one by one
  const one = await service(big).results(user, { sessionId: snapshot.sessionId, cursor: 49, limit: 1 });
  assert.deepEqual([one.items.map((i) => i.position), one.nextCursor], [[49], null]);
  const two = await service(big).results(user, { sessionId: snapshot.sessionId, cursor: 48, limit: 1 });
  assert.deepEqual([two.items.map((i) => i.position), two.nextCursor], [[48], 49]);
});

it("results: nothing of an unanswered item before an answer, whatever the session state", async () => {
  const user = await newUser(pool);
  const svc = service();
  const { snapshot } = await svc.start(user, startBody({ size: 6 }));
  const r = await svc.results(user, { sessionId: snapshot.sessionId });
  assert.equal(r.items.length, 6);
  for (const item of r.items) {
    assert.deepEqual(item, { position: item.position, questionId: item.questionId, status: "unanswered" });
  }
  const wire = JSON.stringify(r);
  for (const leak of [
    "EXPLAIN",
    "SRC-TITLE",
    "EXCERPT",
    "STEM",
    "TEXT ",
    '"correct":true',
    '"correct":false',
    "correctOptionId",
    "contentMac",
    "content_mac",
  ]) {
    assert.ok(!wire.includes(leak), `results of a fresh session leak ${leak}`);
  }
  assert.equal(r.summary.finishedAt, null);
  assert.equal(r.summary.score, null);
  assert.equal(r.summary.status, "active");
  assert.equal(Object.hasOwn(r.summary, "currentItem"), false, "the summary carries no current item");
});

it("results: an answered item after its answer, a skipped and a pending one, by their key sets; the summary of a finished and of an active session", async () => {
  const user = await newUser(pool);
  const id = await mixedSession(user);
  const r = await service().results(user, { sessionId: id });
  const [a, s, p] = r.items;
  assert.deepEqual(sorted(a), [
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
  assert.equal(a.correct, true);
  assert.equal(a.correctOptionId, "a");
  assert.equal(a.selectedOptionId, "a");
  assert.deepEqual(
    a.options.map((o) => o.id),
    ["c", "a", "d", "b"],
    "options in the order stored for this session",
  );
  for (const o of a.options) assert.deepEqual(sorted(o), ["explanation", "id", "text"]);
  assert.deepEqual(s, { position: 1, questionId: "q-p-a2", status: "skipped" });
  assert.deepEqual(p, { position: 2, questionId: "q-p-a3", status: "unanswered" });
  const attempt = (await pool.query(`SELECT attempted_at FROM attempts WHERE user_id = $1`, [user])).rows[0];
  assert.equal(
    JSON.parse(JSON.stringify(a)).attemptedAt,
    iso(attempt.attempted_at),
    "attemptedAt as the attempts route serializes it",
  );
  // An active session: no finish time, no score.
  assert.deepEqual(sorted(r.summary), [
    "counts",
    "courseId",
    "domainId",
    "expiresAt",
    "filter",
    "finishedAt",
    "mode",
    "score",
    "sessionId",
    "sessionVersion",
    "status",
  ]);
  assert.equal(r.summary.finishedAt, null);
  assert.equal(r.summary.score, null);
  assert.equal(r.summary.sessionVersion, 3);

  // The same session after the learner ended it: the stored finish time and score.
  const clock = clockAt(new Date(NOW.getTime() + DAY));
  await service(bank0, clock).finish(user, fin(id, 3));
  const done = await service(bank0, clock).results(user, { sessionId: id });
  assert.deepEqual(sorted(done.summary), [
    "counts",
    "courseId",
    "domainId",
    "expiresAt",
    "filter",
    "finishedAt",
    "finishedReason",
    "mode",
    "score",
    "sessionId",
    "sessionVersion",
    "status",
  ]);
  assert.equal(done.summary.status, "finished");
  assert.equal(done.summary.finishedReason, "ended_by_learner");
  assert.equal(done.summary.finishedAt, iso(clock.date));
  assert.deepEqual(done.summary.score, { correct: 1, denominator: 3 });
  assert.equal(done.summary.sessionVersion, 4);
  assert.deepEqual(done.items, r.items, "the items of a session that ended are as they were");
});

it("results: an expired, still stored active session is reported finished/expired with no score and no write", async () => {
  // The boundary: at expires_at the session is still active; one millisecond later it is reported expired.
  const expires = new Date(NOW.getTime() + 3 * DAY);
  for (const [offsetMs, expired] of tbl([
    [-1, false],
    [0, false],
    [1, true],
  ])) {
    const user = await newUser(pool);
    const id = await mixedSession(user, { expiresAt: expires });
    const clock = clockAt(new Date(expires.getTime() + offsetMs));
    const r = await writesNothing(user, (svc) => svc.results(user, { sessionId: id }), bank0, clock);
    assert.equal(r.summary.status, expired ? "finished" : "active", `${offsetMs} ms`);
    if (expired) {
      assert.equal(r.summary.finishedReason, "expired");
      assert.equal(r.summary.finishedAt, null);
      assert.equal(r.summary.score, null);
      assert.equal(r.summary.sessionVersion, 3, "the stored version");
      assert.equal(Object.hasOwn(r.summary, "blocked"), false);
      assert.deepEqual(r.summary.counts, {
        total: 3,
        answered: 1,
        correct: 1,
        skipped: 1,
        withdrawn: 0,
        remaining: 1,
      });
    } else {
      assert.equal(Object.hasOwn(r.summary, "finishedReason"), false);
    }
    assert.equal((await sessionRows(user))[0].status, "active", "stored active, never written by a read");
  }
  // Counts as the serving bundle gives them.
  const user = await newUser(pool);
  const id = await mixedSession(user, { expiresAt: new Date(NOW.getTime() - DAY) });
  const r = await writesNothing(user, (svc) => svc.results(user, { sessionId: id }), without("q-p-a3"));
  assert.deepEqual(r.summary.counts, {
    total: 3,
    answered: 1,
    correct: 1,
    skipped: 1,
    withdrawn: 1,
    remaining: 0,
  });
  assert.deepEqual(r.items[2], {
    position: 2,
    questionId: "q-p-a3",
    status: "withdrawn",
    contentChanged: true,
  });
});

it("results: not_found for an unknown and a foreign session, mode_not_available for a mock row, nothing written", async () => {
  const owner = await newUser(pool);
  const other = await newUser(pool);
  const id = await mixedSession(owner);
  await writesNothing(owner, (svc) => refused(svc.results(other, { sessionId: id }), "not_found"));
  await writesNothing(owner, (svc) => refused(svc.results(owner, { sessionId: sid(404) }), "not_found"));
  const mock = await seedSession(pool, bank0, {
    userId: owner,
    mode: "mock_exam",
    items: [{ questionId: "q-p-a1", state: "answered", selected: "a", correct: true }],
  });
  await writesNothing(owner, (svc) => refused(svc.results(owner, { sessionId: mock }), "mode_not_available"));
  // A cursor past the end of a mock row is still mode_not_available: nothing of the row is looked into.
  await writesNothing(owner, (svc) =>
    refused(svc.results(owner, { sessionId: mock, cursor: 50 }), "mode_not_available"),
  );
});

it("results: a stored state that cannot be trusted is temporarily_unavailable, never an empty page, never a score", async () => {
  const user = await newUser(pool);
  const finishedAt = NOW;
  const fresh = (/** @type {object} */ over = {}) =>
    mixedSession(user, {
      status: "finished",
      finishedReason: "ended_by_learner",
      finishedAt,
      score: { correct: 1, denominator: 3, withdrawn: 0 },
      version: 4,
      ...over,
    });
  // sanity: the untampered one reads
  const good = await fresh();
  assert.equal((await service().results(user, { sessionId: good })).summary.score.correct, 1);
  const tampers = tbl([
    [
      "a stored score_correct that is not the correct answers",
      `UPDATE academy_session SET score_correct = 0 WHERE id = $1`,
    ],
    [
      "a stored denominator that misses the answered items",
      `UPDATE academy_session SET score_denominator = 1, withdrawn_count = 2 WHERE id = $1`,
    ],
    [
      "a denominator and a withdrawn count that do not add up",
      `UPDATE academy_session SET withdrawn_count = 1 WHERE id = $1`,
    ],
    ["no item at all", `DELETE FROM academy_session_item WHERE session_id = $1`],
  ]);
  for (const [name, sql] of tampers) {
    const id = await fresh();
    await pool.query(sql, [id]);
    await refused(service().results(user, { sessionId: id }), "temporarily_unavailable");
    await refused(service().results(user, { sessionId: id, cursor: 7 }), "temporarily_unavailable");
    assert.ok(name);
  }
});

it("finish: a finished session whose stored state cannot be trusted is temporarily_unavailable, never session_finished with a score, and writes nothing", async () => {
  const user = await newUser(pool);
  const fresh = () =>
    mixedSession(user, {
      status: "finished",
      finishedReason: "ended_by_learner",
      finishedAt: NOW,
      score: { correct: 1, denominator: 3, withdrawn: 0 },
      version: 4,
    });
  // sanity: the untampered one answers session_finished with its snapshot, at its version and at a stale one
  const good = await fresh();
  for (const version of [4, 2]) {
    const err = await refused(
      writesNothing(user, (svc) => svc.finish(user, fin(good, version))),
      "session_finished",
      true,
    );
    assert.equal(err.snapshot.status, "finished");
  }
  const tampers = tbl([
    [
      "a stored score_correct that is not the correct answers",
      `UPDATE academy_session SET score_correct = 0 WHERE id = $1`,
    ],
    [
      "a stored denominator that misses the answered items",
      `UPDATE academy_session SET score_denominator = 1, withdrawn_count = 2 WHERE id = $1`,
    ],
    [
      "a denominator and a withdrawn count that do not add up",
      `UPDATE academy_session SET withdrawn_count = 1 WHERE id = $1`,
    ],
    ["no item at all", `DELETE FROM academy_session_item WHERE session_id = $1`],
  ]);
  for (const [name, sql] of tampers) {
    const id = await fresh();
    await pool.query(sql, [id]);
    for (const version of [4, 2]) {
      await refused(
        writesNothing(user, (svc) => svc.finish(user, fin(id, version))),
        "temporarily_unavailable",
      );
    }
    assert.ok(name);
  }
});

it("results: a write that commits between the reads shows wholly or not at all, for the summary and the page alike", async () => {
  const { createStatementHold } = await import("./helpers/oauth-hold.mjs");
  const hold = createStatementHold();
  try {
    const user = await newUser(pool);
    const svc = service();
    const started = await svc.start(user, startBody({ size: 2 }));
    const { snapshot: s2 } = await svc.submit(user, act(started.snapshot, "answer"));
    // Paused after its session statement and before its items statement; the last answer commits meanwhile.
    const seen = await hold.held(
      /FROM academy_session_item i/,
      () => svc.results(user, { sessionId: s2.sessionId }),
      async () => {
        const done = await svc.submit(user, act(s2, "answer"));
        assert.equal(done.snapshot.status, "finished");
      },
    );
    assert.equal(seen.summary.status, "active", "wholly the old state: the summary and the items agree");
    assert.equal(seen.summary.counts.answered, 1);
    assert.deepEqual(
      seen.items.map((i) => i.status ?? "answered"),
      ["answered", "unanswered"],
    );
    const after = await svc.results(user, { sessionId: s2.sessionId });
    assert.equal(after.summary.status, "finished");
    assert.deepEqual(
      after.items.map((i) => i.status ?? "answered"),
      ["answered", "answered"],
    );
  } finally {
    hold.restore();
  }
});

// ------------------------------------------------------ T7: content change

/** The session states a content change is read in. */
const STATES = tbl([
  ["active", {}],
  [
    "finished by the learner",
    {
      status: "finished",
      finishedReason: "ended_by_learner",
      finishedAt: NOW,
      score: { correct: 1, denominator: 3, withdrawn: 0 },
      version: 4,
    },
  ],
  ["expired", { expiresAt: new Date(NOW.getTime() - DAY) }],
]);
const CHANGES = tbl([
  ["revised", (id) => revised(id)],
  ["key-only changed", (id) => rekeyed(id)],
  ["removed", (id) => without(id)],
]);

it("T7: results of answered, pending and skipped items that changed carry exactly the fields of the table, in every session state", async () => {
  for (const [stateName, over] of STATES) {
    for (const [changeName, makeBank] of CHANGES) {
      for (const target of ["q-p-a1", "q-p-a2", "q-p-a3"]) {
        const user = await newUser(pool);
        const id = await mixedSession(user, over);
        const label = `${stateName}, ${target} ${changeName}`;
        const r = await service(makeBank(target), clockAt()).results(user, { sessionId: id });
        const unchanged = await service(bank0, clockAt()).results(user, { sessionId: id });
        assert.equal(r.items.length, 3);
        for (const [n, item] of r.items.entries()) {
          if (item.questionId !== target) {
            assert.deepEqual(item, unchanged.items[n], `${label}: the other items are as they were`);
            continue;
          }
          if (target === "q-p-a1") {
            assert.deepEqual(
              sorted(item),
              ["attemptedAt", "contentChanged", "correct", "position", "questionId", "selectedOptionId"],
              label,
            );
            assert.equal(item.contentChanged, true);
            assert.equal(item.selectedOptionId, "a");
            assert.equal(item.correct, true);
            assert.deepEqual(
              item.attemptedAt,
              unchanged.items[0].attemptedAt,
              `${label}: past attempts stay`,
            );
          } else if (target === "q-p-a2") {
            assert.deepEqual(
              item,
              { position: 1, questionId: "q-p-a2", status: "skipped", contentChanged: true },
              label,
            );
          } else {
            assert.deepEqual(
              item,
              { position: 2, questionId: "q-p-a3", status: "withdrawn", contentChanged: true },
              label,
            );
          }
        }
        // A changed item never discloses text: no stem or option of it is in the page.
        const changedWire = JSON.stringify(r.items.find((i) => i.questionId === target));
        for (const leak of [
          "STEM",
          "TEXT ",
          "EXPLAIN",
          "SRC-TITLE",
          "EXCERPT",
          "correctOptionId",
          "options",
        ]) {
          assert.ok(!changedWire.includes(leak), `${label}: a changed item leaks ${leak}`);
        }
      }
    }
  }
});

it("T7: the stored score, finish time and counts of a finished session do not move when the serving bundle changes", async () => {
  const user = await newUser(pool);
  const [, over] = STATES[1];
  const id = await mixedSession(user, over);
  const base = await service(bank0).results(user, { sessionId: id });
  for (const [name, makeBank] of CHANGES) {
    const changed = await service(makeBank("q-p-a3")).results(user, { sessionId: id });
    assert.deepEqual(
      changed.summary,
      base.summary,
      `${name}: the summary of a finished session is as stored`,
    );
    assert.deepEqual(changed.summary.counts, {
      total: 3,
      answered: 1,
      correct: 1,
      skipped: 1,
      withdrawn: 0,
      remaining: 1,
    });
    assert.deepEqual(changed.summary.score, { correct: 1, denominator: 3 });
    assert.equal(changed.items[2].status, "withdrawn", `${name}: the item itself follows the serving bundle`);
  }
});

it("T7: two bundles alternating give each their own reading of the same rows, and restored content reads as before", async () => {
  const user = await newUser(pool);
  const id = await mixedSession(user);
  const original = await service(bank0).results(user, { sessionId: id });
  const edited = revised("q-p-a1");
  const reads = [];
  for (const b of [edited, bank0, edited, bank0, rekeyed("q-p-a1"), bank0]) {
    reads.push((await service(b).results(user, { sessionId: id })).items[0]);
  }
  assert.deepEqual(reads[1], original.items[0]);
  assert.deepEqual(reads[3], original.items[0]);
  assert.deepEqual(reads[5], original.items[0], "content restored: the answered item reads as before");
  assert.equal(reads[0].contentChanged, true);
  assert.deepEqual(reads[0], reads[2]);
  assert.equal(reads[4].contentChanged, true, "a key-only change reads as any other change, never which way");
  assert.deepEqual(sorted(reads[4]), sorted(reads[0]));
  // The rows were not written by any of the reads.
  assert.equal((await sessionRows(user))[0].version, 3);
});

it("T7: the current item of an active session is the only place an unanswered item carries text, and finish exposes none", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 3 }));
  assert.ok(snapshot.currentItem.stem.startsWith("STEM "));
  const done = await service().finish(user, fin(snapshot.sessionId, 1));
  assert.equal(done.snapshot.currentItem, null);
  const wire = JSON.stringify(done);
  for (const leak of ["STEM", "TEXT ", "EXPLAIN", "SRC-TITLE", "correctOptionId"]) {
    assert.ok(!wire.includes(leak), `the answer of a finish leaks ${leak}`);
  }
  const results = JSON.stringify(await service().results(user, { sessionId: snapshot.sessionId }));
  for (const leak of [
    "STEM",
    "TEXT ",
    "EXPLAIN",
    "SRC-TITLE",
    "correctOptionId",
    '"correct":true',
    '"correct":false',
  ]) {
    assert.ok(!results.includes(leak), `the results of a finished session with no answer leak ${leak}`);
  }
});
