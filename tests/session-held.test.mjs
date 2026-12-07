/**
 * Practice-session service, held locks and concurrency (issue #707, slice 1e): T5 for finish, the replacing
 * start and the purge, and of T9 the requests behind an account deletion and the account deletion against the
 * purge. Every case runs on real, concurrent connections and shows the ORDER and the BLOCKING, not only the
 * final state: a request is seen waiting for a lock (pg_stat_activity), the holder is released, and then the
 * request is seen to go on; or it is left until its lock timeout of 1 s ends it.
 *
 * How things are held: a statement hold (helpers/oauth-hold.mjs) pauses a request before a chosen statement
 * is sent, so that it holds the locks it took so far; a connection of the test's own holds a row lock; a
 * BEFORE DELETE trigger with a gate (helpers/session-locks.mjs) holds a deleting statement, and the row it
 * has locked, until the test opens the gate. The purge and the account deletion are the two sides of
 * T9: the deletion is plain SQL on a connection without the route's conflict retry, so that a deadlock is
 * seen as the error it is. The cascade from "user" is forced to run the receipts before the sessions (the
 * order is read back from pg_trigger), the order in which the control shows an error.
 *
 * Left for slice 1f on purpose: T9's clear against a purge, and every other T9 case (they need the new clear).
 * Left for slice 2a: nothing here.
 *
 * Classes swept: each lock of the order of finish and of a replacing start, held one at a time, released and
 * not released; both orders of finish against submit; each of the three row-lock cases of a start against a
 * purge; both interleavings of the account deletion against the purge and the quota variant, in two physical
 * orders of the rows; the mapped database errors on the new paths.
 *
 * The database is a throwaway one, migrated by the repository's migrations; the file skips without one, and
 * throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createSessionService, SessionError } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { createStatementHold } from "./helpers/oauth-hold.mjs";
import {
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
  seedSession,
  tbl,
  writesOf,
} from "./helpers/session-fixture.mjs";
import {
  cascadeOrder,
  closeGate,
  forceCascadeOrder,
  installBlockers,
  lockTools,
  settle,
  sleep,
} from "./helpers/session-locks.mjs";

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
  pool = new pg.Pool({ connectionString: db.url, max: 14, application_name: "held-sut" });
  probe = new pg.Pool({ connectionString: db.url, max: 8, application_name: "held-probe" });
  // DROP DATABASE ... WITH (FORCE) in after() ends idle clients of both pools: without a listener the
  // resulting 57P01 is an uncaught exception that can fail the run after the last test.
  for (const p of [pool, probe]) p.on("error", () => {});
  tools = lockTools(probe);
  await installBlockers(pool);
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
let keys = 20000;
const nextKey = () => key(keys++);
const purgeLog = () => {
  /** @type {any[]} */
  const errors = [];
  return { errors, onPurgeError: (/** @type {any} */ e) => errors.push(e) };
};
const service = (clock = clockAt(), over = {}, p = pool) =>
  createSessionService({ pool: p, bank: bank0, now: clock.now, random: lcg(7), ...over });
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
const fin = (/** @type {any} */ snap, version = snap.sessionVersion) => ({
  sessionId: snap.sessionId,
  expectedSessionVersion: version,
});
const ago = (/** @type {number} */ days) => new Date(NOW.getTime() - days * DAY);
const exists = async (/** @type {string} */ id) =>
  (await pool.query(`SELECT 1 FROM academy_session WHERE id = $1`, [id])).rowCount === 1;
const sessionRow = async (/** @type {string} */ id) =>
  (await pool.query(`SELECT * FROM academy_session WHERE id = $1`, [id])).rows[0];
const attemptCount = async (/** @type {string} */ user) =>
  (await pool.query(`SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`, [user])).rows[0].n;
const activeCount = async (/** @type {string} */ user) =>
  (
    await pool.query(
      `SELECT count(*)::int AS n FROM academy_session WHERE user_id = $1 AND status = 'active'`,
      [user],
    )
  ).rows[0].n;
const insertReceipt = (/** @type {string} */ user, /** @type {string} */ session, k = nextKey()) =>
  pool.query(
    `INSERT INTO academy_session_start (user_id, start_key, start_hash, session_id, resumed)
     VALUES ($1, $2, repeat('0', 64), $3, false)`,
    [user, k, session],
  );
const everythingOf = async (/** @type {string} */ user) => {
  const d = await dumpDb(pool, user);
  const u = (await pool.query(`SELECT 1 FROM "user" WHERE id = $1`, [user])).rowCount;
  return { user: u, ...Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.length])) };
};
const NOTHING = { user: 0, session: 0, item: 0, start: 0, quota: 0, attempts: 0 };

/** The first backend that waits for a lock on a statement matching `re` (and not `not`); throws after `ms`. */
async function waitForWait(/** @type {RegExp} */ re, ms = 5000, /** @type {RegExp | null} */ not = null) {
  for (let waited = 0; waited < ms; waited += 10) {
    const { rows } = await probe.query(
      `SELECT application_name, query, wait_event FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`,
    );
    const hit = rows.find((r) => re.test(r.query) && !(not && not.test(r.query)));
    if (hit) return hit;
    await sleep(10);
  }
  throw new Error(`no backend waits for a lock on ${re}`);
}

/** A session of one learner, stored active, 91 days past its expiry at NOW: purgeable. */
const purgeableSession = (/** @type {string} */ user) =>
  seedSession(pool, bank0, {
    userId: user,
    expiresAt: ago(91),
    items: [
      { questionId: "q-p-a1", state: "pending" },
      { questionId: "q-p-a2", state: "pending" },
    ],
  });

/** A learner with a session of three items, the first one answered (version 2). */
async function withSession(clock = clockAt()) {
  const user = await newUser(pool);
  const svc = service(clock);
  const started = await svc.start(user, startBody({ size: 3 }));
  const answered = await svc.submit(user, act(started.snapshot, "answer"));
  return { user, svc, snapshot: answered.snapshot };
}

// ----------------------------------------------- the lock order, held one lock at a time

/**
 * Holds `holdSql`, runs `operation`, waits until a backend waits for a lock, runs `probes` while it does, then
 * releases (the operation goes on) or leaves the holder until the lock timeout of 1 s ends the operation.
 */
async function blockedAt(
  /** @type {string} */ holdSql,
  /** @type {any[]} */ holdParams,
  /** @type {() => Promise<any>} */ operation,
  /** @type {() => Promise<void>} */ probes,
  { release = true } = {},
) {
  const holder = await tools.hold(holdSql, holdParams);
  let held = true;
  try {
    const outcome = settle(operation());
    await waitForWait(/./, 5000, /pg_backend_pid/);
    await probes();
    if (release) {
      held = false;
      await holder.release();
    }
    return await outcome;
  } finally {
    if (held) await holder.release();
  }
}
const sessionRowLock = `SELECT 1 FROM academy_session WHERE id = $1 FOR UPDATE NOWAIT`;
const userRowLock = (/** @type {string} */ strength) =>
  `SELECT 1 FROM "user" WHERE id = $1 FOR ${strength} NOWAIT`;

it("finish: learner lock, then user row, then session row; each seen held while the next one blocks, released and not released", async () => {
  for (const release of [true, false]) {
    // Held at the user row: the learner lock is taken, the session row is not.
    {
      const { user, snapshot } = await withSession();
      const before = await attemptCount(user);
      const out = await blockedAt(
        `SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE`,
        [user],
        () => service().finish(user, fin(snapshot)),
        async () => {
          assert.equal(await tools.advisoryHeld(user), true, "the learner lock is held first");
          assert.equal(
            await tools.lockable(sessionRowLock, [snapshot.sessionId]),
            true,
            "no session row yet",
          );
        },
        { release },
      );
      if (release) assert.equal(out.value.snapshot.status, "finished");
      else assert.equal(out.error?.code, "temporarily_unavailable");
      assert.equal((await sessionRow(snapshot.sessionId)).status, release ? "finished" : "active");
      assert.equal(await attemptCount(user), before, "finish writes no attempt");
    }
    // Held at the session row: the learner lock and the user row are held, nothing is written.
    {
      const { user, snapshot } = await withSession();
      const out = await blockedAt(
        sessionRowLock.replace(" NOWAIT", ""),
        [snapshot.sessionId],
        () => service().finish(user, fin(snapshot)),
        async () => {
          assert.equal(await tools.advisoryHeld(user), true, "the learner lock is held");
          assert.equal(
            await tools.lockable(userRowLock("UPDATE"), [user]),
            false,
            "the user row is held FOR KEY SHARE",
          );
        },
        { release },
      );
      if (release) assert.equal(out.value.snapshot.sessionVersion, 3);
      else assert.equal(out.error?.code, "temporarily_unavailable");
      const row = await sessionRow(snapshot.sessionId);
      assert.deepEqual([row.status, row.version], release ? ["finished", 3] : ["active", 2]);
    }
  }
});

it("a replacing start: learner lock, user row, the active session, then the session it replaces; each held in turn", async () => {
  for (const release of [true, false]) {
    // A finished session of the same course is the replace target; the active session is another one.
    const user = await newUser(pool);
    const finished = await seedSession(pool, bank0, {
      userId: user,
      status: "finished",
      finishedReason: "ended_by_learner",
      finishedAt: NOW,
      score: { correct: 0, denominator: 1, withdrawn: 0 },
      version: 3,
      items: [{ questionId: "q-p-b1", state: "skipped" }],
    });
    const active = await seedSession(pool, bank0, {
      userId: user,
      items: [{ questionId: "q-p-a1", state: "pending" }],
    });
    const replace = { sessionId: finished, expectedSessionVersion: 3 };
    // Held at the user row.
    {
      const out = await blockedAt(
        `SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE`,
        [user],
        () => service().start(user, startBody({ replace })),
        async () => {
          assert.equal(await tools.advisoryHeld(user), true);
          assert.equal(
            await tools.lockable(sessionRowLock, [active]),
            true,
            "the active session is not locked yet",
          );
          assert.equal(await tools.lockable(sessionRowLock, [finished]), true, "nor the target");
        },
        { release },
      );
      assert.equal(out.error?.code, release ? "session_finished" : "temporarily_unavailable");
    }
    // Held at the active session: the target is not locked yet.
    {
      const out = await blockedAt(
        sessionRowLock.replace(" NOWAIT", ""),
        [active],
        () => service().start(user, startBody({ replace })),
        async () => {
          assert.equal(await tools.lockable(userRowLock("UPDATE"), [user]), false, "the user row is held");
          assert.equal(
            await tools.lockable(sessionRowLock, [finished]),
            true,
            "the target is locked after the active session",
          );
        },
        { release },
      );
      assert.equal(out.error?.code, release ? "session_finished" : "temporarily_unavailable");
    }
    // Held at the target: the active session is already locked by the start.
    {
      const out = await blockedAt(
        sessionRowLock.replace(" NOWAIT", ""),
        [finished],
        () => service().start(user, startBody({ replace })),
        async () => {
          assert.equal(await tools.lockable(userRowLock("UPDATE"), [user]), false, "the user row is held");
          assert.equal(
            await tools.lockable(sessionRowLock, [active]),
            false,
            "the active session is held by the start",
          );
        },
        { release },
      );
      assert.equal(out.error?.code, release ? "session_finished" : "temporarily_unavailable");
    }
    // Nothing of the refused starts was written.
    assert.equal(await activeCount(user), 1);
    assert.equal((await sessionRow(active)).version, 1);
  }
});

it("a replacing start whose target is the active session blocks on that one row, and goes on to replace it when released", async () => {
  const { user, snapshot } = await withSession();
  const out = await blockedAt(
    sessionRowLock.replace(" NOWAIT", ""),
    [snapshot.sessionId],
    () => service().start(user, startBody({ replace: fin(snapshot) })),
    async () => {
      assert.equal(await tools.advisoryHeld(user), true);
      assert.equal(await tools.lockable(userRowLock("UPDATE"), [user]), false);
    },
  );
  assert.equal(out.value.resumed, false);
  assert.equal((await sessionRow(snapshot.sessionId)).finished_reason, "replaced");
  assert.equal(await activeCount(user), 1);
});

// --------------------------------------------------------------- finish against submit

it("finish against submit, held in both orders: the second finds the learner lock held, never waits, and then judges the new state", async () => {
  const hold = createStatementHold();
  try {
    // 1. A submit holds the learner's locks before it writes its attempt; a finish arrives.
    {
      const { user, snapshot } = await withSession();
      const attempts0 = await attemptCount(user);
      /** @type {any} */
      let finishOutcome;
      const submitted = await hold.held(
        /INSERT INTO attempts/,
        () => service().submit(user, act(snapshot, "answer")),
        async () => {
          const t0 = Date.now();
          finishOutcome = await settle(service().finish(user, fin(snapshot)));
          assert.ok(Date.now() - t0 < 900, "the finish did not wait for the lock");
        },
      );
      assert.equal(finishOutcome.error?.code, "session_busy");
      assert.equal(submitted.replayed, false);
      assert.equal(await attemptCount(user), attempts0 + 1);
      // The stale finish now sees the version the submit made.
      const stale = await settle(service().finish(user, fin(snapshot)));
      assert.equal(stale.error?.code, "version_conflict");
      assert.equal(stale.error.snapshot.sessionVersion, 3);
      assert.equal((await service().finish(user, fin(snapshot, 3))).snapshot.status, "finished");
    }
    // 2. A finish holds the locks before it writes; a submit arrives.
    {
      const { user, snapshot } = await withSession();
      const attempts0 = await attemptCount(user);
      /** @type {any} */
      let submitOutcome;
      const finished = await hold.held(
        /UPDATE academy_session\s/,
        () => service().finish(user, fin(snapshot)),
        async () => {
          const t0 = Date.now();
          submitOutcome = await settle(service().submit(user, act(snapshot, "answer")));
          assert.ok(Date.now() - t0 < 900, "the submit did not wait for the lock");
        },
      );
      assert.equal(submitOutcome.error?.code, "session_busy");
      assert.equal(finished.snapshot.status, "finished");
      // The submit that comes after the finish: session_finished with the snapshot, and no attempt.
      const late = await settle(service().submit(user, act(snapshot, "answer")));
      assert.equal(late.error?.code, "session_finished");
      assert.equal(late.error.snapshot.status, "finished");
      assert.equal(await attemptCount(user), attempts0, "no attempt was written by the submits that lost");
      assert.equal((await sessionRow(snapshot.sessionId)).version, 3);
    }
  } finally {
    hold.restore();
  }
});

it("50 parallel calls on two services over pools of 6 and 4: only the mapped answers, one state per learner, nothing leaked", async () => {
  const poolA = new pg.Pool({
    connectionString: db.url,
    max: 6,
    connectionTimeoutMillis: 4000,
    application_name: "held-sut",
  });
  const poolB = new pg.Pool({
    connectionString: db.url,
    max: 4,
    connectionTimeoutMillis: 4000,
    application_name: "held-sut",
  });
  // An idle client that the server ends (the database is dropped right after the test) emits 'error' on its
  // pool; without a listener that is an uncaught exception that fails an unrelated later test.
  for (const p of [poolA, poolB]) p.on("error", () => {});
  const uncaught = [];
  const onUncaught = (/** @type {unknown} */ e) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  try {
    const log = purgeLog();
    const a = service(clockAt(), log, poolA);
    const b = service(clockAt(), log, poolB);
    const learners = [];
    for (let i = 0; i < 5; i += 1) {
      const user = await newUser(pool);
      learners.push({ user, started: await a.start(user, startBody({ size: 4 })) });
    }
    const calls = [];
    for (const { user, started } of learners) {
      const s = started.snapshot;
      const svc = (/** @type {number} */ n) => (n % 2 === 0 ? a : b);
      calls.push(
        () => svc(0).submit(user, act(s, "answer")),
        () => svc(1).submit(user, act(s, "answer")),
        () => svc(0).submit(user, act(s, "skip")),
        () => svc(1).finish(user, fin(s)),
        () => svc(0).start(user, startBody()),
        () => svc(1).start(user, startBody({ replace: fin(s) })),
        () => svc(0).get(user, { sessionId: s.sessionId }),
        () => svc(1).results(user, { sessionId: s.sessionId }),
        () => svc(0).finish(user, fin(s, s.sessionVersion + 1)),
        () => svc(1).submit(user, act(s, "answer", nextKey(), { expectedSessionVersion: 2 })),
      );
    }
    assert.equal(calls.length, 50);
    const outcomes = await Promise.all(calls.map((c) => settle(c())));
    // Every typed answer of the design that a call of this list can legitimately get, whichever commits first:
    // the last call of a learner answers the item that the first answer has answered, if that one committed
    // first (item_already_answered). Anything else, a plain Error included, fails the test.
    const allowed = new Set([
      "session_busy",
      "version_conflict",
      "session_finished",
      "stale_item",
      "item_already_answered",
      "temporarily_unavailable",
    ]);
    for (const o of outcomes) {
      if (o.error) {
        assert.ok(o.error instanceof SessionError, `an unmapped error: ${o.error.stack ?? o.error}`);
        assert.ok(allowed.has(o.error.code), `unexpected ${o.error.code}`);
      }
    }
    assert.ok(
      outcomes.some((o) => o.value),
      "some calls were accepted",
    );
    assert.deepEqual(log.errors, [], "no purge failed");
    // One consistent state per learner: at most one active session, a version for every stored change, one
    // attempt for each answered item and none for a skipped one, a quota claim for each session created.
    for (const { user } of learners) {
      const rows = (
        await pool.query(`SELECT * FROM academy_session WHERE user_id = $1 ORDER BY created_at, id`, [user])
      ).rows;
      assert.ok((await activeCount(user)) <= 1, "one active session at most");
      let answered = 0;
      for (const row of rows) {
        const items = (
          await pool.query(`SELECT * FROM academy_session_item WHERE session_id = $1 ORDER BY position`, [
            row.id,
          ])
        ).rows;
        const done = items.filter((i) => i.selected_option_id !== null || i.skipped_at !== null).length;
        const ended = ["ended_by_learner", "replaced"].includes(row.finished_reason) ? 1 : 0;
        assert.equal(row.version, 1 + done + ended, `session ${row.id}: one version per stored change`);
        answered += items.filter((i) => i.selected_option_id !== null).length;
        if (row.status === "finished") assert.notEqual(row.finished_at, null);
      }
      assert.equal(await attemptCount(user), answered, "an attempt for each answered item, no other");
      const quota = (
        await pool.query(`SELECT sum(sessions)::int AS n FROM academy_session_quota WHERE user_id = $1`, [
          user,
        ])
      ).rows[0].n;
      assert.equal(quota, rows.length, "a quota claim for each session created");
    }
    // Nothing leaked: every connection is back, none waits.
    for (const p of [poolA, poolB]) {
      assert.equal(p.waitingCount, 0);
      assert.equal(p.idleCount, p.totalCount);
    }
    assert.deepEqual(uncaught, []);
    // And every learner can go on.
    for (const { user, started } of learners) {
      const got = await a.get(user, { sessionId: started.snapshot.sessionId });
      assert.ok(["active", "finished"].includes(got.snapshot.status));
    }
  } finally {
    process.off("uncaughtException", onUncaught);
    // A pool that leaked a client would wait for it forever: do not let that hide the assertion that says so.
    await Promise.all(
      [poolA, poolB].map((p) => {
        let timer;
        const giveUp = new Promise((r) => (timer = setTimeout(r, 10_000)));
        return Promise.race([p.end(), giveUp]).finally(() => clearTimeout(timer));
      }),
    );
  }
});

// ------------------------------------------- mapped database errors on the new paths

it("a deadlock, a serialization failure, a pool that cannot lend and a lost connection are temporarily_unavailable on finish, results and a replacing start", async () => {
  const { user, snapshot } = await withSession();
  /** A pool whose first `n` transactions fail at their first statement that matches `re`. */
  const flaky = (/** @type {number} */ n, /** @type {string} */ code, /** @type {RegExp} */ re) => {
    let begun = 0;
    let failures = 0;
    return {
      connections: () => begun,
      connect: async () => {
        const client = await pool.connect();
        begun += 1;
        const failing = failures < n;
        if (failing) failures += 1;
        let hit = false;
        return {
          query: (/** @type {any} */ text, /** @type {any} */ params) => {
            if (failing && !hit && typeof text === "string" && re.test(text)) {
              hit = true;
              return Promise.reject(Object.assign(new Error(`injected ${code}`), { code }));
            }
            return client.query(text, params);
          },
          release: (/** @type {any} */ e) => client.release(e),
        };
      },
    };
  };
  const operations = tbl([
    ["finish", /pg_try_advisory_xact_lock/, (/** @type {any} */ svc) => svc.finish(user, fin(snapshot))],
    [
      "results",
      /FROM academy_session\s/,
      (/** @type {any} */ svc) => svc.results(user, { sessionId: snapshot.sessionId }),
    ],
    [
      "a replacing start",
      /pg_try_advisory_xact_lock/,
      (/** @type {any} */ svc) => svc.start(user, startBody({ replace: fin(snapshot) })),
    ],
  ]);
  const quiet = { onPurgeError: () => {} };
  for (const [name, re, run] of operations) {
    for (const code of ["40P01", "40001"]) {
      // Once: retried, and the call answers. (A write that finished the session is undone in the next step.)
      const once = flaky(1, code, re);
      const out = await settle(run(service(clockAt(), quiet, /** @type {any} */ (once))));
      assert.ok(
        out.value || out.error?.code !== "temporarily_unavailable",
        `${name} ${code}: retried once and answered`,
      );
      assert.ok(once.connections() >= 2, `${name} ${code}: the transaction ran twice`);
      // Twice: the retry fails too.
      const twice = flaky(2, code, re);
      const failing = await settle(run(service(clockAt(), quiet, /** @type {any} */ (twice))));
      assert.equal(
        failing.error?.code,
        "temporarily_unavailable",
        `${name} ${code}: not retried a second time`,
      );
      assert.equal(
        twice.connections(),
        name === "a replacing start" ? 3 : 2,
        `${name} ${code}: two transactions, and the purge of a start`,
      );
    }
    // A pool that cannot lend, refuses or loses a connection.
    for (const err of [
      Object.assign(new Error("timeout exceeded when trying to connect"), {}),
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" }),
      Object.assign(new Error("Connection terminated unexpectedly"), {}),
      Object.assign(new Error("terminating connection due to administrator command"), { code: "57P01" }),
    ]) {
      const out = await settle(
        run(service(clockAt(), quiet, /** @type {any} */ ({ connect: () => Promise.reject(err) }))),
      );
      assert.equal(out.error?.code, "temporarily_unavailable", `${name}: ${err.message}`);
    }
  }
  // A real wait for a pool connection that times out: a pool of one whose connection is out.
  const tiny = new pg.Pool({ connectionString: db.url, max: 1, connectionTimeoutMillis: 150 });
  tiny.on("error", () => {});
  const taken = await tiny.connect();
  try {
    for (const [name, , run] of operations) {
      const out = await settle(run(service(clockAt(), quiet, tiny)));
      assert.equal(
        out.error?.code,
        "temporarily_unavailable",
        `${name}: no connection within the pool's timeout`,
      );
    }
  } finally {
    taken.release();
    await tiny.end();
  }
});

// ------------------------------------------------------ T5, AM-9: one state, a replay against a purge

it("a replayed start of a purgeable session, held before it reads the items while another start purges, answers in full", async () => {
  const hold = createStatementHold();
  try {
    const user = await newUser(pool);
    const other = await newUser(pool);
    const k = nextKey();
    const body = startBody({ size: 2 }, k);
    const created = await service().start(user, body);
    const later = clockAt(new Date(NOW.getTime() + 131 * DAY));
    // The session is stored active, 101 days past its expiry: purgeable. The replay as it answers unheld:
    const expected = await service(later).start(user, body);
    assert.equal(expected.snapshot.status, "finished");
    assert.equal(expected.snapshot.finishedReason, "expired");
    const log = purgeLog();
    const seen = await hold.held(
      /FROM academy_session_item i/,
      () => service(later, log).start(user, body),
      async () => {
        // The replay holds the session row FOR UPDATE and waits before the items; another start purges.
        const t0 = Date.now();
        await service(later, log).start(other, startBody());
        assert.ok(Date.now() - t0 < 900, "the purge skipped the held row instead of waiting for it");
        assert.equal(await exists(created.snapshot.sessionId), true, "the session is still there");
        assert.deepEqual(log.errors, [], "the purge did not fail");
      },
    );
    assert.deepEqual(seen, expected, "in full: the snapshot of the session, its items and all");
    assert.equal(seen.snapshot.counts.total, 2);
    // The next start that does not replay it removes it.
    await service(later, log).start(other, startBody());
    assert.equal(await exists(created.snapshot.sessionId), false);
    assert.deepEqual(log.errors, []);
  } finally {
    hold.restore();
  }
});

// -------------------------------------------- T5, AM-13: the row locks of a start against a purge

it("a start held between reading its stored-active row, 101 days past expires_at, and storing its expiry: another start's purge leaves the row until the held start commits", async () => {
  const hold = createStatementHold();
  try {
    const user = await newUser(pool);
    const other = await newUser(pool);
    const first = await service().start(user, startBody({ size: 2 }));
    const sessionId = first.snapshot.sessionId;
    const later = clockAt(new Date(NOW.getTime() + 131 * DAY));
    const log = purgeLog();
    const rec = recordingPool(pool);
    const out = await hold.held(
      /FROM academy_session_quota WHERE user_id/,
      () => service(later, log, /** @type {any} */ (rec)).start(user, startBody({ size: 2 })),
      async () => {
        // The held start has read the row (a lock FOR UPDATE) and not written yet: the row is stored active.
        assert.equal((await sessionRow(sessionId)).status, "active");
        const t0 = Date.now();
        await service(later, log).start(other, startBody());
        assert.ok(Date.now() - t0 < 900);
        assert.deepEqual(log.errors, [], "the purge of the other start did not fail");
        const row = await sessionRow(sessionId);
        assert.ok(row, "the row is still there until the held start commits");
        assert.deepEqual([row.status, row.version], ["active", 1]);
      },
    );
    assert.equal(out.resumed, false);
    assert.notEqual(out.snapshot.sessionId, sessionId);
    assert.ok(
      writesOf(rec.statements).some((s) => /UPDATE academy_session\s/.test(s)),
      "the held start stored the expiry of the row it had read",
    );
    assert.deepEqual(log.errors, []);
  } finally {
    hold.restore();
  }
});

it("finish and submit on a stored-active row 101 days past expires_at, held between reading it and storing its expiry: another start's purge leaves the row until they commit", async () => {
  // The row lock is taken at the READ: a hold between the read and the UPDATE shows whether the purge, which
  // takes no learner lock, can delete the row in between. (A lock that is only taken by the UPDATE, or a read
  // with no lock, lets the purge remove the row and fails the write with a plain error.)
  const hold = createStatementHold();
  try {
    const operations = tbl([
      [
        "finish",
        (/** @type {any} */ svc, /** @type {string} */ user, /** @type {any} */ s) =>
          svc.finish(user, fin(s)),
      ],
      [
        "submit",
        (/** @type {any} */ svc, /** @type {string} */ user, /** @type {any} */ s) =>
          svc.submit(user, act(s, "answer")),
      ],
    ]);
    for (const [name, operate] of operations) {
      const user = await newUser(pool);
      const other = await newUser(pool);
      const first = await service().start(user, startBody({ size: 2 }));
      const sessionId = first.snapshot.sessionId;
      const later = clockAt(new Date(NOW.getTime() + 131 * DAY));
      const log = purgeLog();
      const rec = recordingPool(pool);
      const out = await settle(
        hold.held(
          /UPDATE academy_session\s/,
          () => operate(service(later, log, /** @type {any} */ (rec)), user, first.snapshot),
          async () => {
            // The held request has read the row and not written yet: the row is stored active.
            assert.equal((await sessionRow(sessionId)).status, "active", name);
            const t0 = Date.now();
            await service(later, log).start(other, startBody());
            assert.ok(Date.now() - t0 < 900, `${name}: the purge skipped the held row instead of waiting`);
            assert.deepEqual(log.errors, [], `${name}: the purge did not fail`);
            const row = await sessionRow(sessionId);
            assert.ok(row, `${name}: the row is still there until the held request commits`);
            assert.deepEqual([row.status, row.version], ["active", 1]);
          },
        ),
      );
      // The expiry came first: the answer is the typed one of a session that is past its expiry, never a
      // plain error from a row that vanished.
      assert.ok(
        out.error instanceof SessionError,
        `${name}: ${out.error?.stack ?? JSON.stringify(out.value)}`,
      );
      assert.equal(out.error.code, "session_finished", name);
      assert.equal(out.error.snapshot.finishedReason, "expired", name);
      assert.ok(
        writesOf(rec.statements).some((s) => /UPDATE academy_session\s/.test(s)),
        `${name}: the held request stored the expiry of the row it had read`,
      );
      assert.equal((await sessionRow(sessionId)).status, "finished", name);
    }
  } finally {
    hold.restore();
  }
});

it("a purge that holds the row first, released within the start's lock timeout: the start waits, goes on as with no active session; `replace` and a replayed key find the row gone", async () => {
  const seedWithKey = async () => {
    const user = await newUser(pool);
    const k = nextKey();
    const created = await service().start(user, startBody({ size: 2 }, k));
    return { user, k, created };
  };
  const later = () => clockAt(new Date(NOW.getTime() + 131 * DAY));
  const variants = tbl([
    [
      "a fresh key, no replace: as with no active session",
      async (/** @type {any} */ svc, /** @type {any} */ s) => svc.start(s.user, startBody({ size: 2 })),
      async (/** @type {any} */ out, /** @type {any} */ s) => {
        assert.equal(out.value.resumed, false);
        assert.notEqual(out.value.snapshot.sessionId, s.created.snapshot.sessionId);
        assert.equal(out.value.snapshot.counts.total, 2);
      },
    ],
    [
      "a replace that names the row: not_found",
      async (/** @type {any} */ svc, /** @type {any} */ s) =>
        svc.start(
          s.user,
          startBody({ replace: { sessionId: s.created.snapshot.sessionId, expectedSessionVersion: 1 } }),
        ),
      async (/** @type {any} */ out) => {
        assert.equal(out.error?.code, "not_found");
        assert.equal(Object.hasOwn(out.error, "snapshot"), false);
      },
    ],
    [
      "the key of the row's creating start: answered as a new start, a receipt of the key recorded for the new session",
      async (/** @type {any} */ svc, /** @type {any} */ s) => svc.start(s.user, startBody({ size: 2 }, s.k)),
      async (/** @type {any} */ out, /** @type {any} */ s) => {
        assert.equal(out.value.resumed, false);
        assert.notEqual(out.value.snapshot.sessionId, s.created.snapshot.sessionId);
        const r = (
          await pool.query(
            `SELECT session_id, resumed FROM academy_session_start WHERE user_id = $1 AND start_key = $2`,
            [s.user, s.k],
          )
        ).rows;
        assert.deepEqual(r, [{ session_id: out.value.snapshot.sessionId, resumed: false }]);
      },
    ],
  ]);
  for (const [name, request, check] of variants) {
    const s = await seedWithKey();
    const other = await newUser(pool);
    const log = purgeLog();
    const gate = await closeGate(probe, "academy_session", "held-sut");
    let open = false;
    try {
      // The purge of another start holds the row first: it has locked it and waits in its delete.
      const purging = settle(service(later(), log).start(other, startBody()));
      const blockedPurge = await waitForWait(/DELETE FROM academy_session WHERE id = ANY/);
      assert.match(blockedPurge.query, /DELETE FROM academy_session/, name);
      // The start of the learner comes second and waits for the same row (a different statement).
      const started = settle(request(service(later(), purgeLog()), s));
      const blockedStart = await waitForWait(/FOR UPDATE/, 5000, /DELETE FROM/);
      assert.match(blockedStart.query, /academy_session/, `${name}: the start waits for a session row`);
      assert.equal(
        await exists(s.created.snapshot.sessionId),
        true,
        `${name}: the row is held, not yet gone`,
      );
      // Released within the lock timeout of 1 s.
      await gate.open();
      open = true;
      const outcome = await started;
      const purged = await purging;
      assert.deepEqual(log.errors, [], `${name}: the purge did not fail`);
      assert.ok(purged.value, `${name}: the other start answered`);
      await check(outcome, s);
    } finally {
      if (!open) await gate.open();
    }
    assert.equal(await exists(s.created.snapshot.sessionId), false, `${name}: the purge removed it`);
  }
});

// ------------------------------------------------- T9: requests behind an account deletion

it("T9: a start, a submit and a finish held behind an account deletion find no user row, answer not_found and write nothing of the request", async () => {
  const requests = tbl([
    [
      "start",
      (/** @type {any} */ svc, /** @type {string} */ user) => svc.start(user, startBody({ size: 2 })),
    ],
    [
      "submit",
      (/** @type {any} */ svc, /** @type {string} */ user, /** @type {any} */ snap) =>
        svc.submit(user, act(snap, "answer")),
    ],
    ["finish", (svc, user, snap) => svc.finish(user, fin(snap))],
  ]);
  for (const [name, request] of requests) {
    for (const commit of [true, false]) {
      // A learner with no attempt at all: a practice session, and a seeded mock_exam row that holds a selected
      // option and no attempt.
      const user = await newUser(pool);
      const started = await service().start(user, startBody({ size: 3 }));
      const mock = await seedSession(pool, bank0, {
        userId: user,
        mode: "mock_exam",
        items: [
          { questionId: "q-p-b1", state: "answered", selected: "d", correct: true, withAttempt: false },
        ],
      });
      assert.equal(await attemptCount(user), 0);
      const rec = recordingPool(pool);
      const holder = await tools.hold(`DELETE FROM "user" WHERE id = $1`, [user]);
      let held = true;
      try {
        const running = settle(
          request(
            service(clockAt(), { onPurgeError: () => {} }, /** @type {any} */ (rec)),
            user,
            started.snapshot,
          ),
        );
        const waiting = await waitForWait(/FOR KEY SHARE/);
        assert.match(
          waiting.query,
          /FROM "user" WHERE id = \$1 FOR KEY SHARE/,
          `${name}: waits at the user row`,
        );
        assert.equal(
          await tools.advisoryHeld(user),
          true,
          `${name}: the learner lock is held while it waits`,
        );
        held = false;
        await holder.release(commit ? "COMMIT" : "ROLLBACK");
        const out = await running;
        if (commit) {
          assert.equal(out.error?.code, `not_found`, `${name}: the account is gone`);
          assert.equal(Object.hasOwn(out.error, "snapshot"), false);
          assert.deepEqual(writesOf(rec.statements), [], `${name}: nothing of the request is written`);
          assert.deepEqual(
            await everythingOf(user),
            NOTHING,
            `${name}: nothing of the learner is left, the mock row included`,
          );
          assert.equal(await exists(mock), false);
        } else {
          // The deletion rolled back: the request goes on as if nothing had been held.
          assert.ok(out.value, `${name}: ${out.error}`);
          assert.equal(await exists(mock), true, "the mock row stays");
        }
      } finally {
        if (held) await holder.release("ROLLBACK");
      }
    }
  }
});

it("T9: an account deletion removes a seeded mock_exam row with a selected option and no attempt, of a learner with no attempt at all", async () => {
  const user = await newUser(pool);
  const mock = await seedSession(pool, bank0, {
    userId: user,
    mode: "mock_exam",
    items: [{ questionId: "q-p-a1", state: "answered", selected: "a", correct: true, withAttempt: false }],
  });
  assert.equal(await attemptCount(user), 0);
  assert.equal(await exists(mock), true);
  await probe.query(`DELETE FROM "user" WHERE id = $1`, [user]);
  assert.deepEqual(await everythingOf(user), NOTHING);
  assert.equal(
    (await pool.query(`SELECT 1 FROM academy_session_item WHERE session_id = $1`, [mock])).rowCount,
    0,
  );
});

// ------------------------------------------------ T9: an account deletion against the purge

/**
 * Runs `p` (a purge) and the deletion's statement on a connection of the test's own, without the route's conflict
 * retry, and returns what each answered. The deletion's connection prefers sequential scans, so that the order
 * of its cascades over the rows of one table is their physical order.
 */
async function deleteAccount(/** @type {string} */ user) {
  const c = await probe.connect();
  const result = settle(
    (async () => {
      try {
        await c.query(`SET enable_indexscan = off; SET enable_bitmapscan = off`);
        return await c.query(`DELETE FROM "user" WHERE id = $1`, [user]);
      } finally {
        c.release();
      }
    })(),
  );
  return result;
}
/** Waits until the account deletion waits for a lock, or `ms` pass (it may not wait at all). */
const deletionWaits = (ms = 800) => waitForWait(/DELETE FROM "user"/, ms).catch(() => null);
/** Waits until `settled()` is true or a backend waits at `re`, at most `ms`. */
async function settledOrWaiting(/** @type {() => boolean} */ settled, /** @type {RegExp} */ re, ms = 800) {
  for (let waited = 0; waited < ms; waited += 10) {
    if (settled()) return "settled";
    const { rowCount } = await probe.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ~ $1`,
      [re.source],
    );
    if (rowCount) return "waiting";
    await sleep(10);
  }
  return "timeout";
}

it("T9: the cascades from user run the receipts before the sessions; the order is read back from pg_trigger", async () => {
  const order = await forceCascadeOrder(pool, ["academy_session_start", "academy_session"]);
  assert.equal(order[0], "academy_session_start");
  assert.equal(order[1], "academy_session");
  assert.deepEqual((await cascadeOrder(pool)).slice(0, 2), ["academy_session_start", "academy_session"]);
});

it("T9: a purge that holds a purgeable session and its receipt when the deletion starts, and the deletion waits for the user row: neither fails, nothing is left", async () => {
  await forceCascadeOrder(pool, ["academy_session_start", "academy_session"]);
  const user = await newUser(pool);
  const planted = await purgeableSession(user);
  await insertReceipt(user, planted);
  const svc = service();
  const gate = await closeGate(probe, "academy_session", "held-sut");
  let open = false;
  try {
    // The purge has locked the session and holds its delete in the trigger.
    const purging = settle(svc.purge());
    await waitForWait(/DELETE FROM academy_session WHERE id = ANY/);
    // The account deletion starts now.
    const deleting = deleteAccount(user);
    const waiting = await deletionWaits();
    assert.ok(waiting, "the deletion waits for something the purge holds");
    await gate.open();
    open = true;
    const [p, d] = await Promise.all([purging, deleting]);
    assert.deepEqual([p.error?.code, d.error?.code], [undefined, undefined], "neither fails");
    assert.deepEqual(p.value, { sessions: 1, quotaRows: 0 }, "the purge removed the session");
    assert.deepEqual(await everythingOf(user), NOTHING, "nothing of the learner is left");
  } finally {
    if (!open) await gate.open();
  }
});

it("T9: a deletion held before its cascade to the sessions when a purge starts: neither fails, nothing is left, and the purge leaves the learner's sessions alone", async () => {
  await forceCascadeOrder(pool, ["academy_session_start", "academy_session"]);
  const user = await newUser(pool);
  const planted = await purgeableSession(user);
  await insertReceipt(user, planted);
  const svc = service();
  const gate = await closeGate(probe, "academy_session_start", "held-probe");
  let open = false;
  try {
    // The deletion has deleted the user row and holds in its cascade to the receipts, before the sessions.
    const deleting = deleteAccount(user);
    await waitForWait(/DELETE FROM "user"/);
    let done = false;
    const purging = settle(svc.purge()).then((o) => ((done = true), o));
    const where = await settledOrWaiting(() => done, /DELETE FROM academy_session WHERE id = ANY/);
    assert.ok(["settled", "waiting"].includes(where), `the purge ${where}`);
    await gate.open();
    open = true;
    const [p, d] = await Promise.all([purging, deleting]);
    assert.deepEqual([p.error?.code, d.error?.code], [undefined, undefined], "neither fails");
    assert.deepEqual(await everythingOf(user), NOTHING, "nothing of the learner is left");
  } finally {
    if (!open) await gate.open();
  }
});

it("T9: a purge that finds two stale quota rows of a learner while a deletion of that learner is held in its cascade to the quota rows: neither fails, nothing is left", async () => {
  const user = await newUser(pool);
  // Physical order: the later day first. The deletion (sequential scans) meets it first and holds it; a purge
  // that orders by day meets the earlier one first.
  await pool.query(
    `INSERT INTO academy_session_quota (user_id, day, channel, sessions, items)
     VALUES ($1, '2026-12-02', 'web', 1, 1), ($1, '2026-12-01', 'web', 1, 1)`,
    [user],
  );
  const svc = service();
  const gate = await closeGate(probe, "academy_session_quota", "held-probe");
  let open = false;
  try {
    const deleting = deleteAccount(user);
    await waitForWait(/DELETE FROM "user"/);
    let done = false;
    const purging = settle(svc.purge()).then((o) => ((done = true), o));
    const where = await settledOrWaiting(() => done, /FOR UPDATE/);
    assert.ok(["settled", "waiting"].includes(where), `the purge ${where}`);
    await gate.open();
    open = true;
    const [p, d] = await Promise.all([purging, deleting]);
    assert.deepEqual([p.error?.code, d.error?.code], [undefined, undefined], "neither fails");
    assert.deepEqual(await everythingOf(user), NOTHING, "nothing of the learner is left");
    if (where === "settled")
      assert.equal(p.value.quotaRows, 1, "the purge took the row the deletion did not hold");
  } finally {
    if (!open) await gate.open();
  }
});
