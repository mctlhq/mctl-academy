/**
 * Practice-session purge (issue #707, slice 1e): which starts purge, what is purgeable and at which boundary,
 * the bounds of one purge, the rows it skips, its lock order, and what a failed purge does to the start that
 * ran it. T8 complete apart from the plan check (session-purge-plan.test.mjs). Over a real database.
 *
 * Every test begins by emptying the session and quota tables: the purge works on the rows of any learner, so a
 * row left by an earlier test would be removed by the next one. Expected values are written out from the
 * design ("Implementation clarifications", line 6): 90 days after a finish for a reason other than expiry,
 * 90 days after `expires_at` for an expired or still-active session, never an unfinished mock row, 20 sessions
 * and 500 quota rows at most, quota rows more than two UTC days old.
 *
 * Classes swept on purpose: every kind of purgeable session at just before, at and just after the 90 days;
 * every kind of start (resumed, replayed, refused, rolled back) alone; each shape violation (no purge); the UTC
 * day boundary of the quota rows; each held row (an item, a session, a user row, a quota row) of the purge's
 * locks; every statement of the purge with a backend that the server ends.
 *
 * The database is a throwaway one, migrated by the repository's migrations; the file skips without one, and
 * throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, mock, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createSessionService, SessionError } from "../server/academy/session/service.mjs";
import * as store from "../server/academy/session/store.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { createStatementHold } from "./helpers/oauth-hold.mjs";
import {
  BUNDLE,
  DAY,
  NOW,
  bankOf,
  cleanBanks,
  clockAt,
  dumpDb,
  key,
  lcg,
  newUser,
  recordingPool,
  seedSession,
  sid,
  tbl,
} from "./helpers/session-fixture.mjs";
import { killingPool, lockTools, settle, sleep } from "./helpers/session-locks.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
/** @type {pg.Pool} */
let probe;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 12, application_name: "pur-sut" });
  probe = new pg.Pool({ connectionString: db.url, max: 6, application_name: "pur-probe" });
  // DROP DATABASE ... WITH (FORCE) in after() ends idle clients: without a listener the 57P01 is an uncaught exception.
  for (const p of [pool, probe]) p.on("error", () => {});
});
after(async () => {
  await pool?.end();
  await probe?.end();
  await db.drop();
  cleanBanks();
});
const it = (name, fn) =>
  test(name, { skip: SKIP }, async () => {
    // The purge reaches every learner's rows: each test starts from empty tables.
    await pool.query(`TRUNCATE academy_session, academy_session_quota CASCADE`);
    await fn();
  });

const bank0 = bankOf(BUNDLE());
let keys = 9000;
const nextKey = () => key(keys++);
/** The errors of purges that a start swallowed, per service. */
function purgeLog() {
  /** @type {any[]} */
  const errors = [];
  return { errors, onPurgeError: (/** @type {any} */ e) => errors.push(e) };
}
const service = (clock = clockAt(), over = {}, p = pool) =>
  createSessionService({ pool: p, bank: bank0, now: clock.now, random: lcg(7), ...over });
const startBody = (over = {}, k = nextKey()) => ({ idempotencyKey: k, courseId: "course-one", ...over });
const tools = lockTools(
  /** @type {any} */ ({
    query: (/** @type {any} */ t, /** @type {any} */ params) => probe.query(t, params),
    connect: () => probe.connect(),
  }),
);
const exists = async (/** @type {string} */ id) =>
  (await pool.query(`SELECT 1 FROM academy_session WHERE id = $1`, [id])).rowCount === 1;
const countOf = async (/** @type {string} */ table) =>
  (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
const ago = (/** @type {number} */ days, /** @type {number} */ offsetMs = 0) =>
  new Date(NOW.getTime() - days * DAY + offsetMs);

const FINISH_REASONS = ["completed", "ended_by_learner", "content_unavailable", "replaced"];
/**
 * A session of one purgeable kind whose deciding time is `at`: `finished_at` for a session finished for a reason
 * other than expiry (its `expires_at` ten days later, within the 30 days that line 8 gives), `expires_at` for a
 * session finished as expired (stored late, finished today) and for one still stored active.
 */
async function seedKind(
  /** @type {string} */ userId,
  /** @type {string} */ kind,
  /** @type {Date} */ at,
  /** @type {object} */ over = {},
) {
  const finished = {
    status: "finished",
    score: { correct: 0, denominator: 1, withdrawn: 0 },
    items: [{ questionId: "q-p-a1", state: "skipped" }],
  };
  if (FINISH_REASONS.includes(kind)) {
    return seedSession(pool, bank0, {
      userId,
      ...finished,
      finishedReason: kind,
      finishedAt: at,
      expiresAt: new Date(at.getTime() + 10 * DAY),
      version: 3,
      ...over,
    });
  }
  if (kind === "expired") {
    return seedSession(pool, bank0, {
      userId,
      ...finished,
      finishedReason: "expired",
      finishedAt: NOW,
      expiresAt: at,
      version: 3,
      ...over,
    });
  }
  assert.equal(kind, "active");
  return seedSession(pool, bank0, {
    userId,
    expiresAt: at,
    items: [{ questionId: "q-p-a1", state: "pending" }],
    ...over,
  });
}
const KINDS = [...FINISH_REASONS, "expired", "active"];
const seedQuotaRow = (/** @type {string} */ user, /** @type {string} */ day, channel = "web") =>
  pool.query(
    `INSERT INTO academy_session_quota (user_id, day, channel, sessions, items) VALUES ($1, $2, $3, 1, 1)`,
    [user, day, channel],
  );

// ------------------------------------------------------------ which starts purge

it("a start purges whatever it answers: created, resumed, replayed, refused, or rolled back; a shape violation is no start", async () => {
  const actor = await newUser(pool);
  const victimUser = await newUser(pool);
  const plant = () => seedKind(victimUser, "active", ago(91));
  const log = purgeLog();
  const svc = () => service(clockAt(), log);
  const k0 = nextKey();
  const first = await svc().start(actor, startBody({ size: 2 }, k0));
  assert.equal(log.errors.length, 0);

  const flakyFirstConnection = () => {
    let n = 0;
    return {
      connect: async () => {
        const client = await pool.connect();
        n += 1;
        const mine = n;
        return {
          query: (/** @type {any} */ text, /** @type {any} */ params) =>
            mine === 1 && typeof text === "string" && text.includes("pg_try_advisory_xact_lock")
              ? Promise.reject(Object.assign(new Error("injected"), { code: "55P03" }))
              : client.query(text, params),
          release: (/** @type {any} */ e) => client.release(e),
          on: (/** @type {any} */ ev, /** @type {any} */ fn) => client.on(ev, fn),
          removeListener: (/** @type {any} */ ev, /** @type {any} */ fn) => client.removeListener(ev, fn),
        };
      },
    };
  };
  const cases = tbl([
    [
      "a creating start",
      async () =>
        svc()
          .start(actor, startBody({ courseId: "course-two" }))
          .catch(() => {}),
    ],
    ["a resumed start", async () => assert.equal((await svc().start(actor, startBody())).resumed, true)],
    [
      "a replayed start",
      async () =>
        assert.equal(
          (await svc().start(actor, startBody({ size: 2 }, k0))).snapshot.sessionId,
          first.snapshot.sessionId,
        ),
    ],
    [
      "a start refused at the daily session cap",
      async () => {
        const capped = await newUser(pool);
        await seedQuotaRow(capped, "2026-12-10");
        await pool.query(`UPDATE academy_session_quota SET sessions = 40 WHERE user_id = $1`, [capped]);
        await assert.rejects(
          svc().start(capped, startBody()),
          (/** @type {any} */ e) => e.code === "daily_limit_reached",
        );
      },
    ],
    [
      "a start with no eligible question",
      async () => {
        const fresh = await newUser(pool);
        await assert.rejects(
          svc().start(fresh, startBody({ filter: "mistakes" })),
          (/** @type {any} */ e) => e.code === "no_eligible_questions",
        );
      },
    ],
    [
      "a start with a refused replace",
      async () => {
        const fresh = await newUser(pool);
        await assert.rejects(
          svc().start(
            fresh,
            startBody({
              replace: { sessionId: "cccccccc-0000-4000-8000-000000000001", expectedSessionVersion: 1 },
            }),
          ),
          (/** @type {any} */ e) => e.code === "not_found",
        );
      },
    ],
    [
      "a start with idempotency_conflict",
      async () =>
        assert.rejects(
          svc().start(actor, startBody({ size: 5 }, k0)),
          (/** @type {any} */ e) => e.code === "idempotency_conflict",
        ),
    ],
    [
      "a start of its own mode mock_exam",
      async () =>
        assert.rejects(
          svc().start(actor, startBody({ mode: "mock_exam" })),
          (/** @type {any} */ e) => e.code === "mode_not_available",
        ),
    ],
    [
      "a start that finds the learner lock held",
      async () => {
        const c = await probe.connect();
        try {
          await c.query("BEGIN");
          assert.equal(await store.tryLearnerLock(c, actor), true);
          await assert.rejects(
            svc().start(actor, startBody()),
            (/** @type {any} */ e) => e.code === "session_busy",
          );
        } finally {
          await c.query("ROLLBACK");
          c.release();
        }
      },
    ],
    [
      "a start of an account that is gone",
      async () =>
        assert.rejects(
          svc().start("gone-account", startBody()),
          (/** @type {any} */ e) => e.code === "not_found",
        ),
    ],
    [
      "a start that answers temporarily_unavailable after its own transaction rolled back",
      async () =>
        assert.rejects(
          service(clockAt(), log, /** @type {any} */ (flakyFirstConnection())).start(actor, startBody()),
          (/** @type {any} */ e) => e.code === "temporarily_unavailable",
        ),
    ],
  ]);
  for (const [name, run] of cases) {
    const planted = await plant();
    await run();
    assert.equal(await exists(planted), false, `${name}: the other learner's session of 91 days ago is gone`);
    await pool.query(`DELETE FROM academy_session WHERE id = $1`, [planted]);
  }
  assert.deepEqual(log.errors, [], "no purge failed");

  // A request refused for its shape is not a start and does not purge.
  for (const body of [
    startBody({ size: "x" }),
    startBody({ size: 1.5 }),
    { ...startBody(), idempotencyKey: "nope" },
    startBody({ courseId: "" }),
    startBody({ mode: "bogus" }),
    startBody({ filter: "bogus" }),
    startBody({ domainId: 5 }),
    startBody({ replace: { sessionId: "x", expectedSessionVersion: 1 } }),
    null,
  ]) {
    const planted = await plant();
    await assert.rejects(
      svc().start(actor, body),
      (/** @type {any} */ e) => e instanceof SessionError && e.code === "invalid_input",
    );
    assert.equal(await exists(planted), true, `${JSON.stringify(body)}: not a start, no purge`);
    await pool.query(`DELETE FROM academy_session WHERE id = $1`, [planted]);
  }
});

// ------------------------------------------------------------ what is purgeable

it("every kind of session is purged more than 90 days after its deciding time, and not at 90 days or before", async () => {
  // delta +1: 90 days minus a millisecond old (kept); 0: exactly 90 days (kept: "more than"); -1: just over (purged).
  const expected = new Map();
  for (const kind of KINDS) {
    for (const [delta, purged] of tbl([
      [1, false],
      [0, false],
      [-1, true],
      [DAY, false],
    ])) {
      const user = await newUser(pool);
      const id = await seedKind(user, kind, ago(90, delta));
      expected.set(id, { kind, delta, purged });
    }
  }
  const out = await service().purge();
  assert.equal(out.sessions, 6, "one purged session of each of the six kinds");
  for (const [id, { kind, delta, purged }] of expected) {
    assert.equal(await exists(id), !purged, `${kind}, ${delta} ms from 90 days`);
  }
  // Items and receipts of a purged session go with it; those of a kept one stay.
  assert.equal(await countOf("academy_session_item"), 18);
});

it("the two kinds of line 6 do not overlap, and an unfinished mock row is never purged", async () => {
  const [a, b, c, d, e] = await Promise.all([1, 2, 3, 4, 5].map(() => newUser(pool)));
  // finished(replaced) 89 days ago whose expires_at is 91 days old: kept (expires_at alone never makes it purgeable).
  const replaced89 = await seedKind(a, "replaced", ago(89), { expiresAt: ago(91) });
  // finished(replaced) 91 days ago, expires_at older than 60 days (here 100 days old, which line 8 does not allow
  // but the purge need not read): purged by its finish time.
  const replaced91 = await seedKind(b, "replaced", ago(91), { expiresAt: ago(100) });
  // stored finished(expired) today whose expires_at is more than 90 days old: purged.
  const expiredToday = await seedKind(c, "expired", ago(91));
  // an unfinished mock row of any age: kept. A finished mock row follows the rules of the others.
  const mockActive = await seedSession(pool, bank0, {
    userId: d,
    mode: "mock_exam",
    expiresAt: ago(400),
    items: [{ questionId: "q-p-a1", state: "pending" }],
  });
  const mockDone = await seedSession(pool, bank0, {
    userId: e,
    mode: "mock_exam",
    status: "finished",
    finishedReason: "completed",
    finishedAt: ago(91),
    expiresAt: ago(85),
    score: { correct: 0, denominator: 1, withdrawn: 0 },
    items: [{ questionId: "q-p-a1", state: "skipped" }],
  });
  const out = await service().purge();
  assert.equal(out.sessions, 3);
  assert.deepEqual(
    [
      await exists(replaced89),
      await exists(replaced91),
      await exists(expiredToday),
      await exists(mockActive),
      await exists(mockDone),
    ],
    [true, false, false, true, false],
  );
});

it("a session that is not old enough by `expires_at` is not purged however old its finish: the redundant bound of 60 days", async () => {
  // finished_at 91 days ago but expires_at only 10 days old: line 8 forbids this row, and the purge leaves it (the
  // redundant condition of line 6 holds back a row that breaks the bound).
  const user = await newUser(pool);
  const id = await seedKind(user, "completed", ago(91), { expiresAt: ago(10) });
  assert.equal((await service().purge()).sessions, 0);
  assert.equal(await exists(id), true);
  // At 60 days exactly it is kept, just over 60 days it goes.
  const kept = await seedKind(await newUser(pool), "completed", ago(91), { expiresAt: ago(60) });
  const gone = await seedKind(await newUser(pool), "completed", ago(91), { expiresAt: ago(60, -1) });
  await service().purge();
  assert.deepEqual([await exists(kept), await exists(gone)], [true, false]);
});

it("quota rows more than two UTC days old are purged, the UTC day decides, and two days ago is kept", async () => {
  const user = await newUser(pool);
  for (const day of [
    "2026-12-05",
    "2026-12-06",
    "2026-12-07",
    "2026-12-08",
    "2026-12-09",
    "2026-12-10",
    "2026-12-11",
  ]) {
    await seedQuotaRow(user, day);
  }
  const days = async () =>
    (await pool.query(`SELECT day::text FROM academy_session_quota ORDER BY day`)).rows.map(
      (/** @type {any} */ r) => r.day,
    );
  // 2026-12-10 12:00 UTC: today is the 10th; the 8th is two days ago (kept), the 7th is three (purged).
  await service(clockAt(NOW)).purge();
  assert.deepEqual(await days(), ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]);
  // The last millisecond of the 10th: still the 10th. The first of the 11th: the 9th is two days ago, the 8th is three.
  await service(clockAt(new Date("2026-12-10T23:59:59.999Z"))).purge();
  assert.deepEqual(await days(), ["2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]);
  await service(clockAt(new Date("2026-12-11T00:00:00.000Z"))).purge();
  assert.deepEqual(await days(), ["2026-12-09", "2026-12-10", "2026-12-11"]);
  // Both channels go alike.
  await seedQuotaRow(user, "2026-12-01", "mcp");
  await seedQuotaRow(user, "2026-12-09", "mcp");
  await service(clockAt(new Date("2026-12-11T00:00:00.000Z"))).purge();
  assert.deepEqual(await days(), ["2026-12-09", "2026-12-09", "2026-12-10", "2026-12-11"]);
});

it("the bounds of one purge: of 21 purgeable sessions it removes 20 and the next the last; of 501 stale quota rows 500 and then the last", async () => {
  for (let n = 0; n < 21; n += 1) await seedKind(await newUser(pool), "ended_by_learner", ago(91 + n));
  const before = await countOf("academy_session");
  assert.equal(before, 21);
  assert.equal((await service().purge()).sessions, 20);
  assert.equal(await countOf("academy_session"), 1);
  assert.equal((await service().purge()).sessions, 1);
  assert.equal(await countOf("academy_session"), 0);

  // 20 purgeable sessions plus one more of another kind: the bound is 20 whatever the kind.
  for (let n = 0; n < 11; n += 1) await seedKind(await newUser(pool), "expired", ago(91));
  for (let n = 0; n < 10; n += 1) await seedKind(await newUser(pool), "active", ago(91));
  assert.equal((await service().purge()).sessions, 20);
  assert.equal(await countOf("academy_session"), 1);

  const user = await newUser(pool);
  // 251 days of 2026 (1 Jan to 8 Sep) on two channels, less one row: 501 stale rows.
  await pool.query(
    `INSERT INTO academy_session_quota (user_id, day, channel, sessions, items)
     SELECT $1, d::date, c, 1, 1 FROM generate_series('2026-01-01'::date, '2026-09-08'::date, '1 day') d,
            unnest(ARRAY['web', 'mcp']) c
      LIMIT 501`,
    [user],
  );
  await seedQuotaRow(user, "2026-12-10");
  assert.equal(await countOf("academy_session_quota"), 502);
  assert.equal((await service().purge()).quotaRows, 500);
  assert.equal(await countOf("academy_session_quota"), 2);
  assert.equal((await service().purge()).quotaRows, 1);
  assert.equal(await countOf("academy_session_quota"), 1, "the row of today stays");
});

it("the bound of 20 holds for one learner with 25 purgeable sessions, oldest first by expires_at then id, whatever their ids", async () => {
  // The realistic backlog is one learner with many sessions, not many learners with one: the session select has
  // a bound of its own. Session n finished (91 + n) days ago; its id sorts the other way round from its age, so
  // that a purge that took the first 20 by id would keep the wrong five.
  const user = await newUser(pool);
  const ids = [];
  for (let n = 0; n < 25; n += 1) {
    ids.push(await seedKind(user, "ended_by_learner", ago(91 + n), { id: sid(n) }));
  }
  assert.equal((await service().purge()).sessions, 20);
  const left = (await pool.query(`SELECT id FROM academy_session ORDER BY id`)).rows.map((r) => r.id);
  assert.deepEqual(left, ids.slice(0, 5), "the five youngest are left");
  assert.equal((await service().purge()).sessions, 5);
  assert.equal(await countOf("academy_session"), 0);
  // The same bound at n-1, n, n+1 for one learner: 19, 20 and 21 purgeable sessions.
  for (const [count, first, second] of [
    [19, 19, 0],
    [20, 20, 0],
    [21, 20, 1],
  ]) {
    const one = await newUser(pool);
    for (let n = 0; n < count; n += 1) await seedKind(one, "completed", ago(91 + n));
    assert.equal((await service().purge()).sessions, first, `${count} sessions: first purge`);
    assert.equal((await service().purge()).sessions, second, `${count} sessions: second purge`);
    assert.equal(await countOf("academy_session"), 0);
  }
});

it("the owners read is bound too: a purge holds the user rows of the owners of the 20 oldest purgeable sessions only", async () => {
  // 25 learners with one purgeable session each, session n finished (91 + n) days ago. The purge is held before
  // its DELETE, so that the locks it took are the ones to look at: the user rows (FOR KEY SHARE) of the owners
  // of the 20 oldest sessions, not of all 25, which is what bounds how many user rows one purge locks.
  const hold = createStatementHold();
  try {
    const owners = [];
    for (let n = 0; n < 25; n += 1) {
      const user = await newUser(pool);
      owners.push(user);
      await seedKind(user, "ended_by_learner", ago(91 + n));
    }
    const heldBy = async () => {
      const held = [];
      for (const user of owners) {
        if (!(await tools.lockable(`SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE NOWAIT`, [user]))) {
          held.push(user);
        }
      }
      return held;
    };
    assert.deepEqual(await heldBy(), [], "nothing is held before the purge");
    const out = await hold.held(
      /^DELETE FROM academy_session WHERE id = ANY/,
      () => service().purge(),
      async () => {
        const held = await heldBy();
        assert.equal(held.length, 20, "the user rows of 20 owners, not 25");
        assert.deepEqual(
          held.sort(),
          owners.slice(5).sort(),
          "the owners of the 20 oldest sessions (the first five owners are the youngest)",
        );
      },
    );
    assert.equal(out.sessions, 20);
    assert.equal(await countOf("academy_session"), 5);
  } finally {
    hold.restore();
  }
  // A learner with 25 purgeable sessions fills the whole bound: the owner of a younger session is not locked.
  await pool.query(`TRUNCATE academy_session, academy_session_quota CASCADE`);
  const hold2 = createStatementHold();
  try {
    const heavy = await newUser(pool);
    const light = await newUser(pool);
    for (let n = 0; n < 25; n += 1) await seedKind(heavy, "completed", ago(100 + n));
    await seedKind(light, "completed", ago(91));
    await hold2.held(
      /^DELETE FROM academy_session WHERE id = ANY/,
      () => service().purge(),
      async () => {
        assert.equal(
          await tools.lockable(`SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE NOWAIT`, [heavy]),
          false,
        );
        assert.equal(
          await tools.lockable(`SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE NOWAIT`, [light]),
          true,
          "the owner of the younger session is not among the owners of the 20 oldest",
        );
      },
    );
  } finally {
    hold2.restore();
  }
});

it("a start purges after each refusal that its own transaction decides, replace included, and creates nothing", async () => {
  // The refusals that pass the shape check and are decided inside the transaction: a size out of 1..50, a course
  // the catalogue does not list, a domain the course does not list, and every refusal of a replace. (The ones of
  // the first test, and the shape violations that purge nothing, are not repeated.)
  const log = purgeLog();
  const sessionsOf = async (/** @type {string} */ user) =>
    (await pool.query(`SELECT count(*)::int AS n FROM academy_session WHERE user_id = $1`, [user])).rows[0].n;
  /** @returns {Promise<{ user: string, snapshot: any }>} */
  const withActive = async () => {
    const user = await newUser(pool);
    return { user, snapshot: (await service(clockAt(), log).start(user, startBody({ size: 2 }))).snapshot };
  };
  const cases = tbl([
    ["size 0", "invalid_input", async () => ({ user: await newUser(pool), body: startBody({ size: 0 }) })],
    ["size 51", "invalid_input", async () => ({ user: await newUser(pool), body: startBody({ size: 51 }) })],
    [
      "an unknown courseId",
      "invalid_input",
      async () => ({ user: await newUser(pool), body: startBody({ courseId: "no-such-course" }) }),
    ],
    [
      "a domain the course does not list",
      "invalid_input",
      async () => ({ user: await newUser(pool), body: startBody({ domainId: "domain-9" }) }),
    ],
    [
      "a replace at another version of the active session",
      "version_conflict",
      async () => {
        const { user, snapshot } = await withActive();
        return {
          user,
          body: startBody({ replace: { sessionId: snapshot.sessionId, expectedSessionVersion: 99 } }),
        };
      },
    ],
    [
      "a replace of a session of another course",
      "invalid_input",
      async () => {
        const { user } = await withActive();
        const elsewhere = await seedSession(pool, bank0, {
          userId: user,
          courseId: "course-two",
          items: [{ questionId: "q-p-b1", state: "pending" }],
        });
        return { user, body: startBody({ replace: { sessionId: elsewhere, expectedSessionVersion: 1 } }) };
      },
    ],
    [
      "a replace that names the mock_exam row",
      "mode_not_available",
      async () => {
        const { user } = await withActive();
        const mock = await seedSession(pool, bank0, {
          userId: user,
          mode: "mock_exam",
          version: 4,
          items: [{ questionId: "q-p-a1", state: "pending" }],
        });
        return { user, body: startBody({ replace: { sessionId: mock, expectedSessionVersion: 4 } }) };
      },
    ],
    [
      "a replace of a session that is finished",
      "session_finished",
      async () => {
        const { user, snapshot } = await withActive();
        await service(clockAt(), log).finish(user, {
          sessionId: snapshot.sessionId,
          expectedSessionVersion: snapshot.sessionVersion,
        });
        return {
          user,
          body: startBody({ replace: { sessionId: snapshot.sessionId, expectedSessionVersion: 3 } }),
        };
      },
    ],
  ]);
  for (const [name, code, setup] of cases) {
    const { user, body } = await setup();
    const planted = await seedKind(await newUser(pool), "active", ago(91));
    const before = await sessionsOf(user);
    await assert.rejects(
      service(clockAt(), log).start(user, body),
      (/** @type {any} */ e) => e instanceof SessionError && e.code === code,
      name,
    );
    assert.equal(await sessionsOf(user), before, `${name}: the refused start created nothing`);
    assert.equal(await exists(planted), false, `${name}: the other learner's session of 91 days ago is gone`);
  }
  assert.deepEqual(log.errors, [], "no purge failed");
});

it("a purge runs once: a deadlock or a serialization failure of its own ends it, with no second attempt", async () => {
  // The purge is maintenance, not the start: it is run through the transaction without the retry. A retry would
  // let a purge that meets 40P01 or 40001 run again at once instead of leaving its rows to a later start.
  for (const code of ["40P01", "40001"]) {
    const victimUser = await newUser(pool);
    const planted = await seedKind(victimUser, "active", ago(91));
    let connections = 0;
    let injected = 0;
    const flaky = {
      connect: async () => {
        const client = await pool.connect();
        connections += 1;
        return {
          query: (/** @type {any} */ text, /** @type {any} */ params) => {
            if (typeof text === "string" && /FOR KEY SHARE SKIP LOCKED/.test(text) && injected === 0) {
              injected += 1;
              return Promise.reject(Object.assign(new Error("injected"), { code }));
            }
            return client.query(text, params);
          },
          release: (/** @type {any} */ e) => client.release(e),
          on: (/** @type {any} */ ev, /** @type {any} */ fn) => client.on(ev, fn),
          removeListener: (/** @type {any} */ ev, /** @type {any} */ fn) => client.removeListener(ev, fn),
        };
      },
    };
    await assert.rejects(
      service(clockAt(), {}, /** @type {any} */ (flaky)).purge(),
      (/** @type {any} */ e) => e.code === code,
      code,
    );
    assert.equal(connections, 1, `${code}: one connection, no second attempt`);
    assert.equal(await exists(planted), true, `${code}: nothing removed`);
    // A purge with no fault, on the same row, removes it.
    assert.equal((await service().purge()).sessions, 1);
  }
});

it("the default log line of a failed purge carries the SQLSTATE or the error name, never the message, the detail or the SQL", async () => {
  const logged = mock.method(console, "error", () => {});
  try {
    const secret = "SELECT secret FROM \"user\" WHERE id = 'u-123'";
    const withCode = Object.assign(new Error(secret), { code: "57014", detail: secret, where: secret });
    const withoutCode = new TypeError(secret);
    /** A pool whose second connection (the purge of a start, after the start's own) fails with `err`. */
    const failingSecond = (/** @type {Error} */ err) => {
      let n = 0;
      return {
        connect: async () => {
          n += 1;
          if (n === 2) throw err;
          return pool.connect();
        },
      };
    };
    // service.purge() throws what fails and logs nothing: only a start logs, through the default.
    await assert.rejects(
      createSessionService({
        pool: /** @type {any} */ ({
          connect: async () => {
            throw withCode;
          },
        }),
        bank: bank0,
        now: clockAt().now,
      }).purge(),
      (/** @type {any} */ e) => e === withCode,
    );
    assert.deepEqual(logged.mock.calls, []);
    for (const [err, expected] of /** @type {[Error, string][]} */ ([
      [withCode, "57014"],
      [withoutCode, "TypeError"],
    ])) {
      const user = await newUser(pool);
      const started = await createSessionService({
        pool: /** @type {any} */ (failingSecond(err)),
        bank: bank0,
        now: clockAt().now,
      }).start(user, startBody({ size: 2 }));
      assert.equal(started.resumed, false, "the start answered");
      assert.deepEqual(logged.mock.calls.at(-1)?.arguments, ["[academy-sessions] purge failed:", expected]);
    }
    assert.equal(logged.mock.calls.length, 2);
  } finally {
    logged.mock.restore();
  }
});

it("a session finished or expired 89 days ago and a quota row of two UTC days ago are kept by a start", async () => {
  const actor = await newUser(pool);
  const rows = [];
  for (const kind of KINDS) rows.push(await seedKind(await newUser(pool), kind, ago(89)));
  const owner = await newUser(pool);
  await seedQuotaRow(owner, "2026-12-08");
  await service().start(actor, startBody());
  for (const id of rows) assert.equal(await exists(id), true);
  assert.equal(
    (await pool.query(`SELECT 1 FROM academy_session_quota WHERE user_id = $1`, [owner])).rowCount,
    1,
  );
});

it("a replayed start leaves its own purgeable session alone; the next start that does not replay it removes it", async () => {
  const actor = await newUser(pool);
  const clock = clockAt();
  const k = nextKey();
  const created = await service(clock).start(actor, startBody({ size: 2 }, k));
  // 100 days on, the session is stored active, 70 days past expires_at...
  const later = clockAt(new Date(NOW.getTime() + 131 * DAY));
  const before = await dumpDb(pool, actor);
  const replay = await service(later).start(actor, startBody({ size: 2 }, k));
  assert.equal(replay.resumed, false);
  assert.equal(replay.snapshot.sessionId, created.snapshot.sessionId);
  assert.equal(replay.snapshot.status, "finished");
  assert.equal(replay.snapshot.finishedReason, "expired");
  // ...and not touched by the purge of the very start that replayed it: every row but the stale quota row stays.
  const after = await dumpDb(pool, actor);
  assert.deepEqual(
    { ...after, quota: [] },
    { ...before, quota: [] },
    "nothing of the session was written or removed",
  );
  assert.equal(await exists(created.snapshot.sessionId), true);
  // A start of another learner removes it (the stored expiry is 101 days old).
  const other = await newUser(pool);
  await service(later).start(other, startBody());
  assert.equal(await exists(created.snapshot.sessionId), false);
});

// ------------------------------------------------------------ locks and bounds

/** Resolves with the settled outcome of `p`, or throws when it takes longer than `ms`. */
async function within(/** @type {Promise<any>} */ p, /** @type {number} */ ms, /** @type {string} */ what) {
  const timer = sleep(ms).then(() => "slow");
  const first = await Promise.race([settle(p), timer]);
  if (first === "slow") throw new Error(`${what}: not done within ${ms} ms`);
  return /** @type {any} */ (first);
}

it("a purge that meets an item row held by another transaction answers the start within 5 s as without the hold and removes nothing; the next start removes the session", async () => {
  const actor = await newUser(pool);
  const victimUser = await newUser(pool);
  const planted = await seedKind(victimUser, "active", ago(91));
  const log = purgeLog();
  const holder = await tools.hold(`SELECT 1 FROM academy_session_item WHERE session_id = $1 FOR UPDATE`, [
    planted,
  ]);
  let released = false;
  try {
    const t0 = Date.now();
    const started = await within(
      service(clockAt(), log).start(actor, startBody({ size: 2 })),
      4000,
      "the start under a held item row",
    ).catch(async (err) => {
      await holder.release();
      released = true;
      throw err;
    });
    assert.ok(started.value, `the start answered: ${started.error}`);
    assert.equal(started.value.resumed, false);
    assert.ok(Date.now() - t0 < 4000);
    assert.equal(await exists(planted), true, "the purge removed nothing");
    assert.equal(log.errors.length, 1, "the purge failed once, and the start did not see it");
    assert.equal(log.errors[0].code, "55P03", "under its own lock timeout of 1 s");
    // The session that the purge could not reach is intact, wholly.
    assert.equal(await countOf("academy_session_item"), 1 + 2);
  } finally {
    if (!released) await holder.release();
  }
  await service(clockAt(), log).start(await newUser(pool), startBody());
  assert.equal(await exists(planted), false, "after the release the next start removes it");
  assert.equal(log.errors.length, 1);
});

/** Holds `sql` on a connection of its own while `fn` runs, and releases it whatever `fn` does. */
async function whileHeld(
  /** @type {string} */ sql,
  /** @type {any[]} */ params,
  /** @type {() => Promise<any>} */ fn,
) {
  const holder = await tools.hold(sql, params);
  try {
    return await fn();
  } finally {
    await holder.release();
  }
}
/** Runs `fn` and asserts that it came back well within the purge's lock timeout of 1 s. */
async function promptly(/** @type {() => Promise<any>} */ fn, what = "the purge") {
  const t0 = Date.now();
  const out = await fn();
  assert.ok(
    Date.now() - t0 < 900,
    `${what} skipped what was held instead of waiting for it (lock timeout 1 s)`,
  );
  return out;
}

it("the purge skips a session row that another transaction holds, without waiting, and removes it after the release", async () => {
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => newUser(pool)));
  const sa = await seedKind(a, "ended_by_learner", ago(91));
  const sb = await seedKind(b, "expired", ago(91));
  const sc = await seedKind(c, "replaced", ago(91));
  const svc = service();
  await whileHeld(`SELECT 1 FROM academy_session WHERE id = $1 FOR UPDATE`, [sa], async () => {
    const out = await promptly(() => svc.purge());
    assert.equal(out.sessions, 2);
    assert.deepEqual([await exists(sa), await exists(sb), await exists(sc)], [true, false, false]);
  });
  assert.equal((await svc.purge()).sessions, 1);
  assert.equal(await exists(sa), false);
});

it("the purge leaves the sessions of a learner whose user row is held (an account being deleted) to a later purge, and takes the others'", async () => {
  const [a, b] = await Promise.all([1, 2].map(() => newUser(pool)));
  const sa = await seedKind(a, "ended_by_learner", ago(91));
  const sb = await seedKind(b, "completed", ago(95));
  const svc = service();
  await whileHeld(`SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE`, [a], async () => {
    const out = await promptly(() => svc.purge());
    assert.equal(out.sessions, 1, "only the other learner's session");
    assert.deepEqual([await exists(sa), await exists(sb)], [true, false]);
  });
  assert.equal((await svc.purge()).sessions, 1);
  assert.equal(await exists(sa), false);
});

it("the purge deletes the stale quota rows that are not held without waiting for the one that is, and that one at the next purge", async () => {
  const a = await newUser(pool);
  for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) await seedQuotaRow(a, day);
  const svc = service();
  await whileHeld(
    `SELECT 1 FROM academy_session_quota WHERE user_id = $1 AND day = '2026-12-02' FOR UPDATE`,
    [a],
    async () => {
      const out = await promptly(() => svc.purge());
      assert.equal(out.quotaRows, 2);
      assert.equal(await countOf("academy_session_quota"), 1);
    },
  );
  assert.equal((await svc.purge()).quotaRows, 1);
  assert.equal(await countOf("academy_session_quota"), 0);
});

it("the purge takes the owners' user rows before it locks their sessions, takes no learner lock, and waits and retries on nothing", async () => {
  const user = await newUser(pool);
  await seedKind(user, "expired", ago(91));
  await seedQuotaRow(user, "2026-12-01");
  const rec = recordingPool(pool);
  const out = await createSessionService({ pool: rec, bank: bank0, now: clockAt().now }).purge();
  assert.deepEqual(out, { sessions: 1, quotaRows: 1 });
  const at = (/** @type {RegExp} */ re) => rec.statements.findIndex((s) => re.test(s));
  const begin = at(/^BEGIN; SET LOCAL statement_timeout = '2s'; SET LOCAL lock_timeout = '1s'/);
  const owners = at(/SELECT DISTINCT user_id FROM \(\s*SELECT user_id FROM academy_session/);
  const lockUsers = at(/FROM "user" WHERE id = ANY\(\$1::text\[\]\) ORDER BY id FOR KEY SHARE SKIP LOCKED/);
  const select = at(/SELECT id FROM academy_session\s+WHERE user_id = ANY[^]*FOR UPDATE\s+SKIP LOCKED/);
  const del = at(/^DELETE FROM academy_session WHERE id = ANY/);
  const quotaSelect = at(/FROM academy_session_quota\s+WHERE day < \$1::date[^]*FOR UPDATE\s+SKIP LOCKED/);
  const quotaDelete = at(/^DELETE FROM academy_session_quota/);
  assert.equal(begin, 0, "the purge begins with the 2 s and 1 s bounds of a write");
  assert.ok(
    owners > begin &&
      lockUsers > owners &&
      select > lockUsers &&
      del > select &&
      quotaSelect > del &&
      quotaDelete > quotaSelect,
    JSON.stringify([begin, owners, lockUsers, select, del, quotaSelect, quotaDelete]),
  );
  assert.ok(
    !/FOR\s+(UPDATE|SHARE|KEY SHARE|NO KEY UPDATE)/i.test(rec.statements[owners]),
    "the owners are read without a lock",
  );
  assert.ok(
    rec.statements.every((s) => !s.includes("pg_try_advisory_xact_lock") && !s.includes("pg_advisory")),
    "no learner lock",
  );
  assert.equal(rec.statements.at(-1), "COMMIT");
});

it("a purge that fails does not change the start's answer or fail it, and the error goes to onPurgeError", async () => {
  const actor = await newUser(pool);
  const victimUser = await newUser(pool);
  const planted = await seedKind(victimUser, "active", ago(91));
  const log = purgeLog();
  let n = 0;
  const failingPurge = {
    connect: async () => {
      const client = await pool.connect();
      n += 1;
      const mine = n;
      return {
        query: (/** @type {any} */ text, /** @type {any} */ params) =>
          mine === 2 && typeof text === "string" && /FOR KEY SHARE SKIP LOCKED/.test(text)
            ? Promise.reject(Object.assign(new Error("injected"), { code: "57014" }))
            : client.query(text, params),
        release: (/** @type {any} */ e) => client.release(e),
        on: (/** @type {any} */ ev, /** @type {any} */ fn) => client.on(ev, fn),
        removeListener: (/** @type {any} */ ev, /** @type {any} */ fn) => client.removeListener(ev, fn),
      };
    },
  };
  const out = await service(clockAt(), log, /** @type {any} */ (failingPurge)).start(
    actor,
    startBody({ size: 2 }),
  );
  assert.equal(out.resumed, false);
  assert.equal(out.snapshot.counts.total, 2);
  assert.equal(log.errors.length, 1);
  assert.equal(log.errors[0].code, "57014");
  assert.equal(await exists(planted), true, "a purge that fails rolls back whole");
  // A logger that throws fails nothing either.
  const noisy = service(
    clockAt(),
    {
      onPurgeError: () => {
        throw new Error("logger");
      },
    },
    /** @type {any} */ ({
      connect: async () => {
        throw Object.assign(new Error("no connection"), { code: "ECONNREFUSED" });
      },
    }),
  );
  await assert.rejects(
    noisy.start(actor, startBody()),
    (/** @type {any} */ e) => e.code === "temporarily_unavailable",
  );
  // service.purge() itself throws what fails: only a start swallows it.
  await assert.rejects(
    service(
      clockAt(),
      log,
      /** @type {any} */ ({
        connect: async () => {
          throw Object.assign(new Error("x"), { code: "ECONNREFUSED" });
        },
      }),
    ).purge(),
    (/** @type {any} */ e) => e.code === "ECONNREFUSED",
  );
});

it("a backend that the server ends at any statement of the purge fails only the purge: the start answers, nothing is removed, no crash", async () => {
  const victims = new pg.Pool({ connectionString: db.url, max: 2, application_name: "pur-victim" });
  const uncaught = [];
  const onUncaught = (/** @type {unknown} */ e) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  try {
    const actor = await newUser(pool);
    const victimUser = await newUser(pool);
    // A purgeable session and a stale quota row, so that every statement of a full purge runs.
    await seedKind(victimUser, "active", ago(91));
    await seedQuotaRow(victimUser, "2026-12-01");
    const ownStatements = (/** @type {string[]} */ all) => {
      const begins = all.flatMap((s, i) => (/^BEGIN/.test(s) ? [i] : []));
      return all.slice(begins[begins.length - 1]).length;
    };
    const dry = killingPool(pool, probe, 0);
    const first = await service(clockAt(), {}, /** @type {any} */ (dry)).start(
      actor,
      startBody({ size: 2 }, nextKey()),
    );
    assert.equal(first.resumed, false);
    const purgeLen = ownStatements(dry.seen.statements);
    assert.equal(purgeLen, 8, "begin, owners, user rows, select, delete, quota select, quota delete, COMMIT");
    // The dry run purged what was planted: every killed run plants its own.
    for (let at = 1; at <= purgeLen; at += 1) {
      const user = await newUser(pool);
      const planted2 = await seedKind(await newUser(pool), "active", ago(91));
      await seedQuotaRow(await newUser(pool), "2026-12-01");
      const log = purgeLog();
      // The kill point counts the statements of each connection: the start's own transaction has its statements first
      // on its own connection, so the kill is aimed at the purge's connection by counting only that one.
      const aimed = killingPoolAtSecondConnection(victims, at);
      const out = await service(clockAt(), log, /** @type {any} */ (aimed)).start(
        user,
        startBody({ size: 2 }),
      );
      assert.equal(out.resumed, false, `kill before statement ${at} of the purge`);
      assert.equal(log.errors.length, 1, `kill before statement ${at}: the purge failed and was swallowed`);
      assert.ok(store.isUnavailableDbError(log.errors[0]), `kill ${at}: ${log.errors[0]?.message}`);
      assert.equal(await exists(planted2), true, `kill ${at}: a purge that fails removes nothing`);
      assert.deepEqual(uncaught, []);
    }
  } finally {
    process.off("uncaughtException", onUncaught);
    await victims.end();
  }
});

/** A pool whose second lent connection (the purge's, after a start's own) is ended before its nth statement. */
function killingPoolAtSecondConnection(/** @type {pg.Pool} */ real, /** @type {number} */ nth) {
  let lent = 0;
  return {
    connect: async () => {
      lent += 1;
      return lent === 2 ? killingPool(real, probe, nth).connect() : real.connect();
    },
  };
}
