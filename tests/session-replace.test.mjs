/**
 * Practice-session service (issue #707, slice 1e): a start with `replace`, the replays that follow a finish and
 * a replace (T3 complete), the version after each stored change (T1), and a lost connection at every statement
 * of finish, results and a replacing start (T6 for the new paths). Over a real database.
 *
 * Expected values are written out from the design, not computed with the module: counts, caps, key sets, the
 * stored `start_hash` of a replacing start (typed-out canonical JSON, hashed with node:crypto). "No write" is
 * asserted two ways: the statements the service ran contain no INSERT, UPDATE or DELETE, and a dump of every
 * row of the learner, with xmin, is equal before and after. A start also purges, in a transaction of its own
 * after its own; the purge removes nothing here (no row is old enough), so it writes nothing.
 *
 * Classes swept on purpose: every refusal of `replace`, one by one, in the order of line 12; every refusal that
 * follows a passed `replace` (it replaces nothing); every cap at n-1, n and n+1 on both channels and both
 * counters; every expiry boundary (just before, at, just after `expires_at`); every statement of each new
 * transaction with a backend that the server ends.
 *
 * The database is a throwaway one, migrated by the repository's migrations; the file skips without one, and
 * throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import pg from "pg";
import { createSessionService, SessionError } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import {
  BUNDLE,
  DAY,
  FIXTURE_CATALOG,
  KEY_OF,
  NOW,
  bankOf,
  cleanBanks,
  clockAt,
  dumpDb,
  key,
  lcg,
  newUser,
  question,
  recordingPool,
  seedSession,
  sid,
  tbl,
  withoutPurge,
  writesOf,
} from "./helpers/session-fixture.mjs";
import { killingPool, settle } from "./helpers/session-locks.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
/** @type {pg.Pool} */
let probe;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 12, application_name: "rep-sut" });
  probe = new pg.Pool({ connectionString: db.url, max: 4, application_name: "rep-probe" });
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
let keys = 5000;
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
const replaceOf = (/** @type {any} */ snap, extra = {}) => ({
  replace: { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion },
  ...extra,
});
const sessionRows = async (/** @type {string} */ userId) =>
  (await pool.query(`SELECT * FROM academy_session WHERE user_id = $1 ORDER BY created_at, id`, [userId]))
    .rows;
const quotaRows = async (/** @type {string} */ userId) =>
  (
    await pool.query(
      `SELECT day::text, channel, sessions, items FROM academy_session_quota WHERE user_id = $1 ORDER BY day, channel`,
      [userId],
    )
  ).rows;
const receipts = async (/** @type {string} */ userId) =>
  (
    await pool.query(
      `SELECT * FROM academy_session_start WHERE user_id = $1 ORDER BY created_at, start_key`,
      [userId],
    )
  ).rows;
const sha = (/** @type {string} */ text) => createHash("sha256").update(text, "utf8").digest("hex");
const activeCount = async (/** @type {string} */ userId) =>
  (await sessionRows(userId)).filter((r) => r.status === "active").length;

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

/** A learner with an active session of three items, one answered (version 2). */
async function withSession(clock = clockAt(), bank = bank0) {
  const user = await newUser(pool);
  const svc = service(bank, clock);
  const started = await svc.start(user, startBody({ size: 3 }));
  const answered = await svc.submit(user, act(started.snapshot, "answer"));
  return { user, svc, clock, started, snapshot: answered.snapshot, answered };
}

// -------------------------------------------------------------------- replace

it("replace: the named session is marked replaced and the successor is created in one transaction, as a new session with new items", async () => {
  const clock = clockAt();
  const { user, svc, snapshot } = await withSession(clock);
  assert.equal(snapshot.sessionVersion, 2);
  const [oldBefore] = await sessionRows(user);
  // Two days on: the quota row of the first day is not yet stale, so it can be read next to the new one.
  clock.date = new Date(NOW.getTime() + 2 * DAY);
  const k = nextKey();
  const out = await svc.start(user, startBody({ size: 2, filter: "all", ...replaceOf(snapshot) }, k));
  assert.equal(out.resumed, false);
  assert.notEqual(out.snapshot.sessionId, snapshot.sessionId);
  assert.equal(out.snapshot.sessionVersion, 1);
  assert.equal(out.snapshot.status, "active");
  assert.equal(out.snapshot.filter, "all");
  assert.equal(out.snapshot.counts.total, 2);
  assert.equal(
    out.snapshot.expiresAt,
    "2027-01-11T12:00:00.000Z",
    "created at the clock of this start, plus 30 days",
  );
  const rows = await sessionRows(user);
  assert.equal(rows.length, 2);
  const old = rows.find((r) => r.id === snapshot.sessionId);
  const fresh = rows.find((r) => r.id === out.snapshot.sessionId);
  assert.deepEqual(
    [
      old.status,
      old.finished_reason,
      old.version,
      old.score_correct,
      old.score_denominator,
      old.withdrawn_count,
    ],
    ["finished", "replaced", 3, 1, 3, 0],
    "the replaced session: one version higher, its score stored",
  );
  assert.deepEqual(old.finished_at, clock.date);
  assert.deepEqual(old.expires_at, oldBefore.expires_at, "expires_at stays");
  assert.equal(fresh.status, "active");
  assert.equal(await activeCount(user), 1, "one active session of the learner, course and mode");
  // A replacing start creates a session: it counts as a new session and its items as new items.
  assert.deepEqual(await quotaRows(user), [
    { day: "2026-12-10", channel: "web", sessions: 1, items: 3 },
    { day: "2026-12-12", channel: "web", sessions: 1, items: 2 },
  ]);
  // Its receipt: the typed-out canonical JSON of the payload, `replace` included, key excluded.
  const rec = (await receipts(user)).find((r) => r.start_key === k);
  assert.equal(rec.session_id, fresh.id);
  assert.equal(rec.resumed, false);
  assert.equal(
    rec.start_hash,
    sha(
      `{"courseId":"course-one","domainId":null,"filter":"all","mode":"practice","replace":{"expectedSessionVersion":2,"sessionId":"${snapshot.sessionId}"},"size":2}`,
    ),
  );
  // The replaced session still answers as finished, with its reason.
  const got = await svc.get(user, { sessionId: snapshot.sessionId });
  assert.equal(got.snapshot.status, "finished");
  assert.equal(got.snapshot.finishedReason, "replaced");
  assert.equal(got.snapshot.sessionVersion, 3);
  assert.equal(got.snapshot.currentItem, null);
});

it("replace: the shape of `replace` is judged first, before any statement, and does not purge", async () => {
  const id = sid(7);
  for (const replace of [
    { sessionId: id },
    { expectedSessionVersion: 1 },
    { sessionId: "x", expectedSessionVersion: 1 },
    { sessionId: id, expectedSessionVersion: "1" },
    { sessionId: id, expectedSessionVersion: 1.5 },
    { sessionId: id, expectedSessionVersion: null },
    "str",
    [],
    7,
  ]) {
    const rec = recordingPool(pool);
    await refused(
      createSessionService({ pool: rec, bank: bank0 }).start("anyone", startBody({ replace })),
      "invalid_input",
    );
    assert.deepEqual(rec.statements, [], `${JSON.stringify(replace)}: nothing ran, no purge either`);
  }
  // `replace: null` is no replace at all: it returns the active session as any start does.
  const { user, snapshot } = await withSession();
  const same = await service().start(user, startBody({ replace: null }));
  assert.equal(same.resumed, true);
  assert.equal(same.snapshot.sessionId, snapshot.sessionId);
});

it("replace: the named session is checked as any named session, in this order, and a refused replace creates and marks nothing", async () => {
  const noWrite = (user, fn) => writesNothing(user, fn);
  // 1. unknown, or not the learner's: not_found
  {
    const { user, snapshot } = await withSession();
    const other = await newUser(pool);
    const theirs = await withSession();
    await noWrite(user, (s) =>
      refused(
        s.start(user, startBody({ replace: { sessionId: sid(404), expectedSessionVersion: 2 } })),
        "not_found",
      ),
    );
    await noWrite(user, (s) =>
      refused(
        s.start(
          user,
          startBody({ replace: { sessionId: theirs.snapshot.sessionId, expectedSessionVersion: 2 } }),
        ),
        "not_found",
      ),
    );
    // Another learner's id answers like an unknown one and touches nothing of theirs.
    const theirsBefore = await dumpDb(pool, theirs.user);
    await refused(service().start(other, startBody(replaceOf(theirs.snapshot))), "not_found");
    assert.deepEqual(await dumpDb(pool, theirs.user), theirsBefore);
    assert.equal(snapshot.status, "active");
  }
  // 2. a stored mode this release does not implement: mode_not_available, before the course
  for (const courseId of ["course-one", "course-two"]) {
    const { user } = await withSession();
    const mock = await seedSession(pool, bank0, {
      userId: user,
      mode: "mock_exam",
      courseId,
      version: 4,
      items: [{ questionId: "q-p-a1", state: "pending" }],
    });
    await noWrite(user, (s) =>
      refused(
        s.start(user, startBody({ replace: { sessionId: mock, expectedSessionVersion: 4 } })),
        "mode_not_available",
      ),
    );
    const [row] = (await sessionRows(user)).filter((r) => r.id === mock);
    assert.deepEqual(
      [row.status, row.version, row.mode],
      ["active", 4, "mock_exam"],
      "the mock row is unchanged",
    );
    assert.equal(await activeCount(user), 2, "no practice session was replaced");
  }
  // 3. another course than the start names: invalid_input, before finished and before the version
  {
    const { user } = await withSession();
    const elsewhere = await seedSession(pool, bank0, {
      userId: user,
      courseId: "course-two",
      version: 5,
      items: [{ questionId: "q-p-b1", state: "pending" }],
    });
    for (const version of [5, 1]) {
      await noWrite(user, (s) =>
        refused(
          s.start(user, startBody({ replace: { sessionId: elsewhere, expectedSessionVersion: version } })),
          "invalid_input",
        ),
      );
    }
    const finishedElsewhere = await seedSession(pool, bank0, {
      userId: user,
      courseId: "course-two",
      status: "finished",
      finishedReason: "ended_by_learner",
      finishedAt: NOW,
      score: { correct: 0, denominator: 1, withdrawn: 0 },
      version: 3,
      items: [{ questionId: "q-p-b2", state: "skipped" }],
    });
    await noWrite(user, (s) =>
      refused(
        s.start(user, startBody({ replace: { sessionId: finishedElsewhere, expectedSessionVersion: 3 } })),
        "invalid_input",
      ),
    );
  }
  // 4. finished: session_finished with its snapshot, at its version and at a stale one, before the version check
  {
    const { user, svc, snapshot } = await withSession();
    const done = await svc.finish(user, { sessionId: snapshot.sessionId, expectedSessionVersion: 2 });
    for (const version of [3, 2, 99]) {
      const err = await noWrite(user, (s) =>
        refused(
          s.start(
            user,
            startBody({ replace: { sessionId: snapshot.sessionId, expectedSessionVersion: version } }),
          ),
          "session_finished",
          true,
        ),
      );
      assert.deepEqual(err.snapshot, done.snapshot, `at version ${version}`);
    }
  }
  // 5. another version of an active session: version_conflict with its snapshot
  {
    const { user, snapshot } = await withSession();
    for (const version of [1, 3, 0, -2]) {
      const err = await noWrite(user, (s) =>
        refused(
          s.start(
            user,
            startBody({ replace: { sessionId: snapshot.sessionId, expectedSessionVersion: version } }),
          ),
          "version_conflict",
          true,
        ),
      );
      assert.deepEqual(err.snapshot, (await service().get(user, { sessionId: snapshot.sessionId })).snapshot);
    }
    assert.equal(await activeCount(user), 1);
  }
});

it("replace: refused after the checks pass (unlisted domain or course, nothing to select, a cap), it creates no session and marks none replaced", async () => {
  const noCourse = bankOf([question("q-z-1", "domain-1", "course-two")], [FIXTURE_CATALOG[1]]);
  const table = tbl([
    ["a domain the course does not list", {}, { domainId: "domain-9" }, bank0, "invalid_input"],
    ["a course the catalogue no longer lists", {}, {}, noCourse, "invalid_input"],
    [
      "nothing to select (mistakes, no incorrect latest attempt)",
      {},
      { filter: "mistakes" },
      bank0,
      "no_eligible_questions",
    ],
    ["the daily session cap", { web: [40, 0] }, {}, bank0, "daily_limit_reached"],
    ["the daily item cap", { web: [0, 999] }, { size: 2 }, bank0, "daily_limit_reached"],
  ]);
  for (const [name, seed, body, bank, code] of table) {
    const { user, snapshot } = await withSession();
    if (seed.web) {
      await pool.query(`UPDATE academy_session_quota SET sessions = $2, items = $3 WHERE user_id = $1`, [
        user,
        ...seed.web.map((n, i) => (i === 0 ? Math.max(n, 1) : Math.max(n, 3))),
      ]);
    }
    const before = await dumpDb(pool, user);
    await refused(service(bank).start(user, startBody({ ...replaceOf(snapshot), ...body })), code);
    assert.deepEqual(await dumpDb(pool, user), before, `${name}: nothing is written`);
    const [row] = await sessionRows(user);
    assert.deepEqual(
      [row.status, row.version, row.finished_reason],
      ["active", 2, null],
      `${name}: still active at its version`,
    );
    assert.equal(await activeCount(user), 1);
  }
});

it("replace: the daily caps bind a replacing start on each channel, at n-1, n and n+1, sessions and items", async () => {
  const CAPS = /** @type {[string, { sessions: number, items: number }][]} */ ([
    ["web", { sessions: 40, items: 1000 }],
    ["mcp", { sessions: 20, items: 200 }],
  ]);
  for (const [channel, cap] of CAPS) {
    // Sessions: with `cap - 1` claimed one more is accepted, with `cap` or more it is refused.
    // Items: the new session has 3 items; `cap - 3` claimed is accepted, one more is refused.
    for (const [counter, claimed, ok] of tbl([
      ["sessions", cap.sessions - 1, true],
      ["sessions", cap.sessions, false],
      ["sessions", cap.sessions + 1, false],
      ["items", cap.items - 3 - 1, true],
      ["items", cap.items - 3, true],
      ["items", cap.items - 3 + 1, false],
      ["items", cap.items - 3 + 2, false],
    ])) {
      const user = await newUser(pool);
      const started = await service().start(user, startBody({ size: 3 }), { channel });
      await pool.query(
        counter === "sessions"
          ? `UPDATE academy_session_quota SET sessions = $2 WHERE user_id = $1 AND channel = $3`
          : `UPDATE academy_session_quota SET items = $2 WHERE user_id = $1 AND channel = $3`,
        [user, claimed, channel],
      );
      const label = `${channel} ${counter} claimed ${claimed}`;
      const before = await dumpDb(pool, user);
      const attempt = service().start(user, startBody({ size: 3, ...replaceOf(started.snapshot) }), {
        channel,
      });
      if (ok) {
        const out = await attempt;
        assert.equal(out.resumed, false, label);
        assert.equal(
          (await quotaRows(user))[0][counter],
          counter === "sessions" ? claimed + 1 : claimed + 3,
          label,
        );
        assert.equal(
          (await sessionRows(user)).find((r) => r.id === started.snapshot.sessionId).finished_reason,
          "replaced",
          label,
        );
      } else {
        await refused(attempt, "daily_limit_reached");
        assert.deepEqual(
          await dumpDb(pool, user),
          before,
          `${label}: nothing written, the named session stays active`,
        );
      }
      assert.equal(await activeCount(user), 1, label);
    }
  }
});

it("replace: a replace that names the expired session answers session_finished and stores the expiry; no session is created", async () => {
  // Every boundary of the expiry.
  for (const [offsetMs, expired] of tbl([
    [-1, false],
    [0, false],
    [1, true],
  ])) {
    const clock0 = clockAt();
    const { user, snapshot } = await withSession(clock0);
    const [row0] = await sessionRows(user);
    const clock = clockAt(new Date(row0.expires_at.getTime() + offsetMs));
    const attempt = service(bank0, clock).start(user, startBody(replaceOf(snapshot)));
    if (!expired) {
      assert.equal((await attempt).resumed, false, `${offsetMs} ms`);
      assert.equal(await activeCount(user), 1);
      continue;
    }
    const err = await refused(attempt, "session_finished", true);
    assert.equal(err.snapshot.status, "finished");
    assert.equal(err.snapshot.finishedReason, "expired");
    assert.equal(err.snapshot.sessionVersion, 3, "the stored expiry raised the version");
    const rows = await sessionRows(user);
    assert.equal(rows.length, 1, "no session was created");
    assert.deepEqual(
      [
        rows[0].status,
        rows[0].finished_reason,
        rows[0].version,
        rows[0].score_correct,
        rows[0].score_denominator,
        rows[0].withdrawn_count,
      ],
      ["finished", "expired", 3, 1, 3, 0],
    );
    assert.deepEqual(rows[0].finished_at, clock.date);
    assert.deepEqual(rows[0].expires_at, row0.expires_at);
    // 40 days on, the quota row of the first day is stale: the purge of the refused start removed it, and
    // nothing was claimed for the new day.
    assert.deepEqual(await quotaRows(user), [], "no quota claimed");
    // The next start without `replace` creates the new session.
    const next = await service(bank0, clock).start(user, startBody());
    assert.notEqual(next.snapshot.sessionId, snapshot.sessionId);
    assert.equal(await activeCount(user), 1);
  }
});

it("replace: whatever else it names, the expired session is stored first and the refusal is that of the named one", async () => {
  const later = () => clockAt(new Date(NOW.getTime() + 40 * DAY));
  // named: the mock row. The expired practice session of the same course is stored; the mock row is unchanged.
  {
    const { user } = await withSession();
    const mock = await seedSession(pool, bank0, {
      userId: user,
      mode: "mock_exam",
      version: 6,
      expiresAt: new Date(NOW.getTime() - DAY),
      items: [{ questionId: "q-p-b1", state: "pending" }],
    });
    await refused(
      service(bank0, later()).start(
        user,
        startBody({ replace: { sessionId: mock, expectedSessionVersion: 6 } }),
      ),
      "mode_not_available",
    );
    const rows = await sessionRows(user);
    const practice = rows.find((r) => r.mode === "practice");
    assert.deepEqual(
      [
        practice.status,
        practice.finished_reason,
        practice.version,
        practice.score_correct,
        practice.score_denominator,
      ],
      ["finished", "expired", 3, 1, 3],
    );
    const mockRow = rows.find((r) => r.mode === "mock_exam");
    assert.deepEqual([mockRow.status, mockRow.version, mockRow.finished_reason], ["active", 6, null]);
    assert.equal(rows.length, 2, "no session is created");
  }
  // named: unknown; another session of the learner, finished; another course; a stale version of ... (all of line 12)
  const finishedOther = async (user) =>
    seedSession(pool, bank0, {
      userId: user,
      status: "finished",
      finishedReason: "ended_by_learner",
      finishedAt: NOW,
      score: { correct: 0, denominator: 1, withdrawn: 0 },
      version: 2,
      items: [{ questionId: "q-p-b3", state: "skipped" }],
    });
  const cases = tbl([
    ["an unknown id", async () => ({ sessionId: sid(404), expectedSessionVersion: 1 }), "not_found", false],
    [
      "a finished session",
      async (user) => ({ sessionId: await finishedOther(user), expectedSessionVersion: 2 }),
      "session_finished",
      true,
    ],
    [
      "a session of another course",
      async (user) => ({
        sessionId: await seedSession(pool, bank0, {
          userId: user,
          courseId: "course-two",
          items: [{ questionId: "q-p-b1", state: "pending" }],
        }),
        expectedSessionVersion: 1,
      }),
      "invalid_input",
      false,
    ],
  ]);
  for (const [name, named, code, withSnapshot] of cases) {
    const { user } = await withSession();
    const replace = await named(user);
    const err = await refused(
      service(bank0, later()).start(user, startBody({ replace })),
      code,
      withSnapshot,
    );
    if (withSnapshot) assert.equal(err.snapshot.status, "finished", name);
    const [expired] = (await sessionRows(user)).filter(
      (r) => r.course_id === "course-one" && r.finished_reason === "expired",
    );
    assert.ok(expired, `${name}: the expired session is stored`);
    assert.equal(expired.version, 3);
    assert.equal(await activeCount(user), name === "a session of another course" ? 1 : 0, name);
  }
});

// ------------------------------------------------------------------ T3: replays

it("T3: the replacing start replays with the recorded result and zero writes, after the successor advanced and after it finished", async () => {
  const { user, svc, snapshot } = await withSession();
  const k = nextKey();
  const body = startBody({ size: 3, ...replaceOf(snapshot) }, k);
  const first = await svc.start(user, body);
  assert.equal(first.resumed, false);
  // Right away.
  const replay1 = await writesNothing(user, (s) => s.start(user, body));
  assert.deepEqual(replay1, first);
  // After an answer to the successor: the recorded `resumed`, the current snapshot.
  const next = await svc.submit(user, act(first.snapshot, "answer"));
  const replay2 = await writesNothing(user, (s) => s.start(user, body));
  assert.equal(replay2.resumed, false);
  assert.deepEqual(replay2.snapshot, (await svc.get(user, { sessionId: first.snapshot.sessionId })).snapshot);
  assert.equal(replay2.snapshot.sessionVersion, 2);
  // After the successor ended.
  await svc.finish(user, {
    sessionId: first.snapshot.sessionId,
    expectedSessionVersion: next.snapshot.sessionVersion,
  });
  const replay3 = await writesNothing(user, (s) => s.start(user, body));
  assert.equal(replay3.resumed, false);
  assert.equal(replay3.snapshot.status, "finished");
  assert.equal(replay3.snapshot.finishedReason, "ended_by_learner");
  // The payload changed: idempotency_conflict, nothing written (a different version in `replace`, or none).
  for (const changed of [
    startBody({ size: 3, replace: { sessionId: snapshot.sessionId, expectedSessionVersion: 99 } }, k),
    startBody({ size: 3 }, k),
    startBody({ size: 4, ...replaceOf(snapshot) }, k),
  ]) {
    await writesNothing(user, (s) => refused(s.start(user, changed), "idempotency_conflict"));
  }
  // The creating key of the replaced session replays too: the recorded result, the session as it is now.
  assert.equal((await receipts(user)).length, 2);
});

it("T3: a start and a submit replay after an explicit finish with the recorded result and zero writes", async () => {
  const user = await newUser(pool);
  const svc = service();
  const k = nextKey();
  const start = startBody({ size: 3 }, k);
  const first = await svc.start(user, start);
  const resumedKey = nextKey();
  const resumedBody = startBody({ size: 3 }, resumedKey);
  const resumed = await svc.start(user, resumedBody);
  assert.equal(resumed.resumed, true);
  const answerKey = nextKey();
  const answer = await svc.submit(user, act(first.snapshot, "answer", answerKey));
  const done = await svc.finish(user, {
    sessionId: first.snapshot.sessionId,
    expectedSessionVersion: answer.snapshot.sessionVersion,
  });
  // The creating start, the resumed start and the answer all replay as they were recorded, the snapshot as it is now.
  const r1 = await writesNothing(user, (s) => s.start(user, start));
  assert.equal(r1.resumed, false);
  assert.deepEqual(r1.snapshot, done.snapshot);
  const r2 = await writesNothing(user, (s) => s.start(user, resumedBody));
  assert.equal(r2.resumed, true, "the recorded resumed");
  assert.deepEqual(r2.snapshot, done.snapshot);
  const r3 = await writesNothing(user, (s) => s.submit(user, act(first.snapshot, "answer", answerKey)));
  assert.equal(r3.replayed, true);
  assert.deepEqual(r3.feedback, answer.feedback);
  assert.deepEqual(r3.snapshot, done.snapshot);
  assert.equal(r3.snapshot.sessionVersion, 3);
  // A changed payload under the same key still conflicts, and a skip replays as a skip.
  await writesNothing(user, (s) =>
    refused(s.submit(user, act(first.snapshot, "skip", answerKey)), "idempotency_conflict"),
  );
});

it("T3: a submit replays after a replace, and the same key on the successor is a new submit", async () => {
  const user = await newUser(pool);
  const svc = service();
  const first = await svc.start(user, startBody({ size: 3 }));
  const answerKey = nextKey();
  const answered = await svc.submit(user, act(first.snapshot, "answer", answerKey));
  const successor = await svc.start(user, startBody({ size: 3, ...replaceOf(answered.snapshot) }));
  // The replaced session is finished: the recorded result and the snapshot as it is.
  const replay = await writesNothing(user, (s) => s.submit(user, act(first.snapshot, "answer", answerKey)));
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.feedback, answered.feedback);
  assert.equal(replay.snapshot.status, "finished");
  assert.equal(replay.snapshot.finishedReason, "replaced");
  assert.equal(replay.snapshot.sessionVersion, 3);
  // The key counts within its session: the same key, another session, is a new submit.
  const attemptsBefore = (
    await pool.query(`SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`, [user])
  ).rows[0].n;
  const fresh = await svc.submit(user, act(successor.snapshot, "answer", answerKey));
  assert.equal(fresh.replayed, false);
  const attemptsAfter = (
    await pool.query(`SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`, [user])
  ).rows[0].n;
  assert.equal(attemptsAfter, attemptsBefore + 1);
  // ...and it replays on that session in turn.
  const again = await writesNothing(user, (s) =>
    s.submit(user, act(successor.snapshot, "answer", answerKey)),
  );
  assert.equal(again.replayed, true);
});

// ------------------------------------------------------------------ versions

it("T1: the version is one higher after a finish, on the replaced session after a replace and after a stored expiry", async () => {
  // finish
  {
    const { user, svc, snapshot } = await withSession();
    const done = await svc.finish(user, { sessionId: snapshot.sessionId, expectedSessionVersion: 2 });
    assert.equal(done.snapshot.sessionVersion, snapshot.sessionVersion + 1);
    // After the finish the old version is a finished session, never a version conflict.
    await refused(svc.submit(user, act(snapshot, "skip")), "session_finished", true);
    await refused(
      svc.finish(user, { sessionId: snapshot.sessionId, expectedSessionVersion: 2 }),
      "session_finished",
      true,
    );
    const err = await refused(
      svc.start(user, startBody({ replace: { sessionId: snapshot.sessionId, expectedSessionVersion: 2 } })),
      "session_finished",
      true,
    );
    assert.equal(err.snapshot.sessionVersion, 3);
  }
  // replace
  {
    const { user, svc, snapshot } = await withSession();
    await svc.start(user, startBody(replaceOf(snapshot)));
    assert.equal((await svc.get(user, { sessionId: snapshot.sessionId })).snapshot.sessionVersion, 3);
    for (const version of [2, 3]) {
      const err = await refused(
        svc.start(
          user,
          startBody({ replace: { sessionId: snapshot.sessionId, expectedSessionVersion: version } }),
        ),
        "session_finished",
        true,
      );
      assert.equal(err.snapshot.sessionVersion, 3, `replace again at ${version}`);
    }
  }
  // stored expiry, by each of the writes that can store it
  for (const store of ["start", "submit", "finish"]) {
    const { user, snapshot } = await withSession();
    const later = clockAt(new Date(NOW.getTime() + 40 * DAY));
    const svc = service(bank0, later);
    if (store === "start") await svc.start(user, startBody());
    if (store === "submit") await refused(svc.submit(user, act(snapshot, "skip")), "session_finished", true);
    if (store === "finish")
      await refused(
        svc.finish(user, { sessionId: snapshot.sessionId, expectedSessionVersion: 2 }),
        "session_finished",
        true,
      );
    const old = (await sessionRows(user)).find((r) => r.id === snapshot.sessionId);
    assert.deepEqual([old.finished_reason, old.version], ["expired", 3], `expiry stored by ${store}`);
  }
});

// ------------------------------------------------------- lost connections (T6)

it("a connection that the server ends under a lent client is temporarily_unavailable on finish, results and a replacing start at every statement, nothing written, no crash", async () => {
  const victims = new pg.Pool({ connectionString: db.url, max: 2, application_name: "rep-victim" });
  const uncaught = [];
  const onUncaught = (/** @type {unknown} */ e) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  const svcOn = (/** @type {any} */ p, clock = clockAt()) =>
    createSessionService({ pool: p, bank: bank0, now: clock.now, random: lcg(5), onPurgeError: () => {} });
  const operations = tbl([
    [
      "finish",
      false,
      async () => {
        const { user, snapshot } = await withSession();
        return {
          user,
          run: (/** @type {any} */ p) =>
            svcOn(p).finish(user, { sessionId: snapshot.sessionId, expectedSessionVersion: 2 }),
        };
      },
    ],
    [
      "results",
      false,
      async () => {
        const { user, snapshot } = await withSession();
        return {
          user,
          run: (/** @type {any} */ p) => svcOn(p).results(user, { sessionId: snapshot.sessionId }),
        };
      },
    ],
    [
      "a replacing start",
      true,
      async () => {
        const { user, snapshot } = await withSession();
        return {
          user,
          run: (/** @type {any} */ p) => svcOn(p).start(user, startBody({ size: 2, ...replaceOf(snapshot) })),
        };
      },
    ],
    [
      "a start that stores an expiry",
      true,
      async () => {
        const { user } = await withSession();
        // 40 days on, the quota row of the first day is stale and the purge of the start would remove it: the
        // learner begins without it, so that "nothing written" is about the start's own transaction.
        await pool.query(`DELETE FROM academy_session_quota WHERE user_id = $1`, [user]);
        const later = clockAt(new Date(NOW.getTime() + 40 * DAY));
        return { user, run: (/** @type {any} */ p) => svcOn(p, later).start(user, startBody()) };
      },
    ],
  ]);
  try {
    for (const [name, purges, setup] of operations) {
      // A dry run counts the statements: each is a kill point. The purge of a start is a transaction of its own.
      const dry = killingPool(pool, probe, 0);
      const first = await setup();
      await first.run(dry);
      const statements = (purges ? withoutPurge(dry.seen.statements) : dry.seen.statements).length;
      assert.ok(statements >= 4, `${name}: ${statements} statements`);
      for (let at = 1; at <= statements; at += 1) {
        const { user, run } = await setup();
        const before = await dumpDb(pool, user);
        const kill = killingPool(victims, probe, at);
        const outcome = await settle(run(kill));
        const label = `${name}, backend ended before statement ${at} of ${statements}`;
        assert.ok(
          outcome.error?.code === "temporarily_unavailable",
          `${label}: ${outcome.error ?? "no error"}`,
        );
        assert.deepEqual(await dumpDb(pool, user), before, `${label}: nothing written`);
        assert.deepEqual(uncaught, [], `${label}: no unhandled 'error' event`);
      }
    }
    // The pool is usable after all of it: the destroyed connections were not handed out again.
    const { user, snapshot } = await withSession();
    assert.equal(
      (await svcOn(victims).get(user, { sessionId: snapshot.sessionId })).snapshot.status,
      "active",
    );
  } finally {
    process.off("uncaughtException", onUncaught);
    await victims.end();
  }
});
