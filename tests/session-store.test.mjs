/**
 * Practice-session store (issue #707, slice 1d): the SQL of start, get and submit
 * and the locks around it, over a real database. What is proved here, apart from
 * the service tests of session-service.test.mjs: the transaction runner (its
 * timeouts, the one retry, what it releases), the mapping of database errors, each
 * lock taken in the order of the design and seen blocking (the probes read
 * pg_locks and NOWAIT lock attempts from other connections while a write waits),
 * the atomic claim of the daily quota at every boundary, the guards of the
 * writing statements, the stored-score binding, and concurrent writers of one
 * learner.
 *
 * The lock tests show the order and the blocking, not only the final state: a
 * write is held at one lock while a probe shows which of the locks before it are
 * held and which after it are not yet; releasing the holder lets the write go on.
 */
import { after, before, test } from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import pg from "pg";
import { createSessionService } from "../server/academy/session/service.mjs";
import { DAILY_CAPS, SessionPolicyError } from "../server/academy/session/policy.mjs";
import * as store from "../server/academy/session/store.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import {
  BUNDLE,
  KEY_OF,
  NOW,
  bankOf,
  cleanBanks,
  clockAt,
  key,
  lcg,
  newUser,
  recordingPool,
  seedSession,
  sid,
  tbl,
  dumpDb,
  withoutPurge,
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
  pool = new pg.Pool({ connectionString: db.url, max: 8, application_name: "sess-sut" });
  probe = new pg.Pool({ connectionString: db.url, max: 4, application_name: "sess-probe" });
});
after(async () => {
  await pool?.end();
  await probe?.end();
  await db.drop();
  cleanBanks();
});
const it = (name, fn) => test(name, { skip: SKIP }, fn);

const bank0 = bankOf(BUNDLE());
let keys = 50000;
const nextKey = () => key(keys++);
const service = (clock = clockAt()) =>
  createSessionService({ pool, bank: bank0, now: clock.now, random: lcg(5) });
const startBody = (over = {}, k = nextKey()) => ({ idempotencyKey: k, courseId: "course-one", ...over });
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

// ------------------------------------------------------- the transaction runner

/**
 * A pool of scripted clients: `behave(text, tx, n)` may throw for the nth statement of a transaction. A client
 * is an EventEmitter like a pg client; `log.listeners` holds, per transaction, the count of its 'error'
 * listeners at each statement and at the release.
 */
/** @param {(text: string, tx: number, n: number, client: EventEmitter) => any} [behave] */
function stub(behave = () => {}) {
  const log = { transactions: [], released: [], listeners: [] };
  return {
    log,
    connect: async () => {
      const statements = [];
      const listeners = { during: [], atRelease: null };
      log.transactions.push(statements);
      log.listeners.push(listeners);
      const client = Object.assign(new EventEmitter(), {
        query: async (text) => {
          statements.push(text);
          listeners.during.push(client.listenerCount("error"));
          await behave(text, log.transactions.length, statements.length, client);
          return { rows: [], rowCount: 0 };
        },
        release: (arg) => {
          listeners.atRelease = client.listenerCount("error");
          log.released.push(arg);
        },
      });
      return client;
    },
  };
}
const dbError = (code) => Object.assign(new Error(`injected ${code}`), { code });

it("a write transaction sets statement_timeout 2s and lock_timeout 1s, a read is REPEATABLE READ READ ONLY", async () => {
  const seen = await store.withWriteTransaction(pool, async (c) => ({
    statement: (await c.query("SHOW statement_timeout")).rows[0].statement_timeout,
    lock: (await c.query("SHOW lock_timeout")).rows[0].lock_timeout,
    isolation: (await c.query("SHOW transaction_isolation")).rows[0].transaction_isolation,
  }));
  assert.deepEqual(seen, { statement: "2s", lock: "1s", isolation: "read committed" });
  const read = await store.withReadTransaction(pool, async (c) => ({
    isolation: (await c.query("SHOW transaction_isolation")).rows[0].transaction_isolation,
    readOnly: (await c.query("SHOW transaction_read_only")).rows[0].transaction_read_only,
    statement: (await c.query("SHOW statement_timeout")).rows[0].statement_timeout,
  }));
  assert.deepEqual(read, { isolation: "repeatable read", readOnly: "on", statement: "2s" });
  await assert.rejects(
    store.withReadTransaction(pool, (c) => c.query("CREATE TEMP TABLE nope (x int)")),
    (/** @type {any} */ e) => e.code === "25006",
  );
  // The settings are local to the transaction: the pooled connection is back to its defaults.
  const after = await pool.query("SHOW statement_timeout");
  assert.notEqual(after.rows[0].statement_timeout, "2s");
});

it("the runner commits on return, rolls back on a throw and releases the connection both ways", async () => {
  const s = stub();
  assert.equal(await store.withWriteTransaction(s, async (c) => (await c.query("work"), "done")), "done");
  assert.deepEqual(s.log.transactions[0].slice(1), ["work", "COMMIT"]);
  assert.match(
    s.log.transactions[0][0],
    /^BEGIN; SET LOCAL statement_timeout = '2s'; SET LOCAL lock_timeout = '1s'/,
  );
  assert.deepEqual(s.log.released, [undefined]);

  const boom = new Error("boom");
  await assert.rejects(
    store.withWriteTransaction(s, async () => Promise.reject(boom)),
    (/** @type {any} */ e) => e === boom,
  );
  assert.deepEqual(s.log.transactions[1].slice(1), ["ROLLBACK"]);
  assert.deepEqual(s.log.released, [undefined, undefined]);

  // A rollback that fails destroys the connection (release with the error) and the original error is thrown.
  const failing = stub((text) => {
    if (text === "ROLLBACK") throw dbError("08006");
  });
  await assert.rejects(
    store.withWriteTransaction(failing, async () => Promise.reject(boom)),
    (/** @type {any} */ e) => e === boom,
  );
  assert.equal(failing.log.released.length, 1);
  assert.equal(failing.log.released[0].code, "08006");
});

it("the runner holds an 'error' listener on the client for the whole transaction and takes it off before the release", async () => {
  for (const [name, run] of tbl([
    ["write", (/** @type {any} */ s) => store.withWriteTransaction(s, async (c) => c.query("work"))],
    ["read", (/** @type {any} */ s) => store.withReadTransaction(s, async (c) => c.query("work"))],
    [
      "write that throws",
      (/** @type {any} */ s) =>
        store.withWriteTransaction(s, async () => Promise.reject(new Error("x"))).catch(() => {}),
    ],
  ])) {
    const s = stub();
    await run(s);
    const { during, atRelease } = s.log.listeners[0];
    assert.ok(during.length >= 2 && during.every((n) => n === 1), `${name}: one listener at every statement`);
    assert.equal(atRelease, 0, `${name}: none left at the release (pg-pool puts its own back)`);
  }
  // A client that cannot take listeners (a wrapper) is still run.
  const bare = {
    connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} }),
  };
  await store.withWriteTransaction(bare, async () => {});
});

it("an 'error' event of the client during a transaction is not an unhandled event and the transaction does not commit over it", async () => {
  for (const when of ["inside fn", "between fn and COMMIT"]) {
    const err = dbError("57P01");
    const s = stub((text, _tx, _n, client) => {
      if (when === "inside fn" && text === "work") client.emit("error", err);
    });
    const outcome = await settle(
      store.withWriteTransaction(s, async (c) => {
        await c.query("work");
        if (when === "between fn and COMMIT") c.emit("error", err);
      }),
    );
    assert.equal(outcome.error, err, `${when}: the connection error is the answer`);
    assert.ok(store.isUnavailableDbError(outcome.error));
    assert.ok(!s.log.transactions[0].includes("COMMIT"), `${when}: no COMMIT after a lost connection`);
    assert.deepEqual(s.log.transactions[0].slice(-1), ["ROLLBACK"]);
    assert.equal(s.log.listeners[0].atRelease, 0);
  }
  // The first error is kept; a later one does not replace it.
  const first = dbError("57P01");
  const s = stub();
  const outcome = await settle(
    store.withWriteTransaction(s, async (c) => {
      c.emit("error", first);
      c.emit("error", dbError("08006"));
    }),
  );
  assert.equal(outcome.error, first);
});

// Against a real connection that the server ends. pg emits 'error' on a client that is lent out and idle, and a
// client with no listener turns that into an uncaught exception: the pod would die on a database restart.
// `killBefore` ends the backend of the lent connection just before its nth statement.
function killingPool(/** @type {pg.Pool} */ real, killBefore) {
  const seen = { statements: /** @type {string[]} */ ([]), connections: 0 };
  return {
    seen,
    connect: async () => {
      const client = /** @type {any} */ (await real.connect());
      seen.connections += 1;
      const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const original = client.query;
      const release = client.release;
      let n = 0;
      // The lent client is the real one, so that its own 'error' events are the real ones. Its `query` and
      // `release` are put back when it goes back to the pool, so that a pooled client is never left wrapped.
      client.query = async (/** @type {any[]} */ ...args) => {
        n += 1;
        seen.statements.push(typeof args[0] === "string" ? args[0] : args[0].text);
        if (n === killBefore) {
          const ended = new Promise((resolve) => client.once("end", resolve));
          await probe.query("SELECT pg_terminate_backend($1)", [pid]);
          await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 3000))]);
        }
        return original.apply(client, args);
      };
      client.release = (/** @type {any} */ err) => {
        client.query = original;
        client.release = release;
        return release.call(client, err);
      };
      return client;
    },
  };
}

it("a connection that the server ends under a lent client is temporarily_unavailable on start, get and submit at every statement, nothing written, no crash", async () => {
  const victims = new pg.Pool({ connectionString: db.url, max: 2, application_name: "sess-victim" });
  const uncaught = [];
  const onUncaught = (/** @type {unknown} */ e) => uncaught.push(e);
  process.on("uncaughtException", onUncaught);
  const svcOn = (/** @type {any} */ p) =>
    createSessionService({
      pool: p,
      bank: bank0,
      now: clockAt().now,
      random: lcg(5),
      onPurgeError: () => {},
    });
  // Each operation on a learner of its own, so that every kill point starts from the same stored state.
  const operations = tbl([
    [
      "start",
      async () => {
        const user = await newUser(pool);
        return { user, run: (/** @type {any} */ svc) => svc.start(user, startBody({ size: 2 })) };
      },
    ],
    [
      "get",
      async () => {
        const user = await newUser(pool);
        const { snapshot } = await service().start(user, startBody({ size: 2 }));
        return { user, run: (/** @type {any} */ svc) => svc.get(user, { sessionId: snapshot.sessionId }) };
      },
    ],
    [
      "submit",
      async () => {
        const user = await newUser(pool);
        const { snapshot } = await service().start(user, startBody({ size: 2 }));
        return { user, run: (/** @type {any} */ svc) => svc.submit(user, act(snapshot, "answer")) };
      },
    ],
  ]);
  try {
    for (const [name, setup] of operations) {
      // One run that kills nothing counts the statements of the operation, BEGIN to COMMIT: each is a kill point.
      const dry = killingPool(pool, 0);
      await (await setup()).run(svcOn(dry));
      // A start ends with its purge, a transaction of its own whose failure is swallowed (slice 1e): the kill
      // points of a start are those of its own transaction. The purge's are in session-purge.test.mjs.
      const statements = (name === "start" ? withoutPurge(dry.seen.statements) : dry.seen.statements).length;
      assert.ok(statements >= 4, `${name}: ${statements} statements`);
      for (let at = 1; at <= statements; at += 1) {
        const { user, run } = await setup();
        const before = await dumpDb(pool, user);
        const outcome = await settle(run(svcOn(killingPool(victims, at))));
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
    const { run } = await operations[1][1]();
    assert.equal((await run(svcOn(victims))).snapshot.status, "active");
  } finally {
    process.off("uncaughtException", onUncaught);
    await victims.end();
  }
});

it("the runner repeats a whole transaction once on 40P01 or 40001, and on nothing else", async () => {
  for (const code of ["40P01", "40001"]) {
    let runs = 0;
    const s = stub();
    await store.withWriteTransaction(s, async () => {
      runs += 1;
      if (runs === 1) throw dbError(code);
    });
    assert.equal(runs, 2, code);
    assert.equal(s.log.transactions.length, 2);
    assert.deepEqual(s.log.transactions[0].slice(-1), ["ROLLBACK"]);
    assert.deepEqual(s.log.transactions[1].slice(-1), ["COMMIT"]);

    let again = 0;
    const s2 = stub();
    await assert.rejects(
      store.withWriteTransaction(s2, async () => {
        again += 1;
        throw dbError(code);
      }),
      (/** @type {any} */ e) => e.code === code,
    );
    assert.equal(again, 2, `${code}: not a third time`);
    // A failing COMMIT is retried as well.
    const s3 = stub((text, tx) => {
      if (text === "COMMIT" && tx === 1) throw dbError(code);
    });
    await store.withReadTransaction(s3, async () => {});
    assert.equal(s3.log.transactions.length, 2);
  }
  for (const code of ["23505", "55P03", "57014", "XX000"]) {
    let runs = 0;
    await assert.rejects(
      store.withWriteTransaction(stub(), async () => {
        runs += 1;
        throw dbError(code);
      }),
    );
    assert.equal(runs, 1, `${code} is not retried`);
  }
});

it("isUnavailableDbError: the failures the design maps, and only those", () => {
  const unavailable = [
    dbError("55P03"),
    dbError("57014"),
    dbError("40P01"),
    dbError("40001"),
    dbError("57P01"),
    dbError("57P02"),
    dbError("57P03"),
    dbError("53300"),
    dbError("08000"),
    dbError("08001"),
    dbError("08003"),
    dbError("08004"),
    dbError("08007"),
    dbError("08006"),
    dbError("08P01"),
    dbError("ECONNREFUSED"),
    dbError("ECONNRESET"),
    dbError("ECONNABORTED"),
    dbError("ETIMEDOUT"),
    dbError("EPIPE"),
    dbError("EHOSTUNREACH"),
    dbError("ENETUNREACH"),
    dbError("ENOTFOUND"),
    new Error("timeout exceeded when trying to connect"),
    new Error("Client was closed and is not queryable"),
    new Error("connection refused"),
    new Error("Connection reset by peer"),
    new Error("Connection terminated unexpectedly"),
    new Error("Connection terminated due to connection timeout"),
    new Error("Client has encountered a connection error and is not queryable"),
  ];
  for (const err of unavailable)
    assert.equal(
      store.isUnavailableDbError(err),
      true,
      /** @type {any} */ (err).message + /** @type {any} */ (err).code,
    );
  const other = [
    dbError("23505"),
    dbError("23503"),
    dbError("42601"),
    dbError("XX000"),
    dbError("22P02"),
    dbError("P0001"),
    dbError("55P02"),
    dbError("57P04"),
    dbError("09000"),
    // Codes with an 8 elsewhere than at the start of the class: a prefix test that is too wide would map them.
    dbError("28P01"),
    dbError("42883"),
    dbError("22008"),
    dbError("25008"),
    dbError("58000"),
    dbError("80000"),
    dbError("0A000"),
    dbError("0B000"),
    dbError("07001"),
    dbError("18000"),
    dbError("53100"),
    dbError("53200"),
    dbError("53400"),
    dbError("40002"),
    dbError("40003"),
    dbError("55000"),
    dbError("55006"),
    dbError("57000"),
    dbError("ENOENT"),
    dbError("EACCES"),
    new Error("the client was not closed"),
    new TypeError("x"),
    new Error("duplicate key"),
    null,
    undefined,
    "55P03",
    55,
  ];
  for (const err of other) assert.equal(store.isUnavailableDbError(err), false, String(err));

  // The message is read only for an error with no string code. A database error with a SQLSTATE that the design
  // does not map is not unavailable whatever its message says, for every message the pool and the socket use.
  const poolMessages = [
    "timeout exceeded when trying to connect",
    "Connection terminated unexpectedly",
    "Client has encountered a connection error and is not queryable",
    "Client was closed and is not queryable",
    "connection refused",
    "connection reset by peer",
  ];
  for (const code of [
    "23505",
    "42601",
    "XX000",
    "22P02",
    "P0001",
    "ENOENT",
    "28P01",
    "42883",
    "22008",
    "0A000",
  ]) {
    for (const message of poolMessages) {
      assert.equal(
        store.isUnavailableDbError(Object.assign(new Error(message), { code })),
        false,
        `${code} with "${message}"`,
      );
    }
  }
  // The same messages with no code or a non-string code are the pool's own: unavailable.
  for (const message of poolMessages) {
    for (const code of [undefined, null, 0, 55]) {
      assert.equal(
        store.isUnavailableDbError(Object.assign(new Error(message), { code })),
        true,
        `code ${String(code)} with "${message}"`,
      );
    }
  }
  // And a mapped code is unavailable whatever its message says.
  for (const code of ["55P03", "57014", "40P01", "08006", "ECONNRESET"]) {
    assert.equal(
      store.isUnavailableDbError(Object.assign(new Error("unrelated text"), { code })),
      true,
      code,
    );
  }
});

// ----------------------------------------------------------------------- locks

it("the learner lock is class 1755900000 with key hashtext(user), tried, held to the end of the transaction", async () => {
  assert.equal(store.LEARNING_LOCK_CLASS, 1755900000);
  const user = await newUser(pool);
  const other = await newUser(pool);
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await a.query("BEGIN");
    assert.equal(await store.tryLearnerLock(a, user), true);
    assert.equal(await store.tryLearnerLock(a, user), true, "re-entrant in the same transaction");
    const held = await a.query(
      `SELECT classid, objid, mode, granted FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()`,
    );
    assert.deepEqual(
      held.rows.map((r) => [r.classid, r.mode, r.granted]),
      [[1755900000, "ExclusiveLock", true]],
    );
    const keyed = await a.query(
      `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          AND classid = 1755900000 AND objid = hashtext($1)::oid`,
      [user],
    );
    assert.equal(keyed.rows[0].n, 1, "the key is hashtext of the user id");
    await b.query("BEGIN");
    assert.equal(await store.tryLearnerLock(b, user), false, "tried, never waited for");
    assert.equal(await store.tryLearnerLock(b, other), true, "another learner is free");
    await b.query("ROLLBACK");
    await a.query("COMMIT");
    await b.query("BEGIN");
    assert.equal(await store.tryLearnerLock(b, user), true, "released at the end of the transaction");
    await b.query("ROLLBACK");
  } finally {
    a.release();
    b.release();
  }
});

/** Runs `fn` with a client in an open transaction, rolled back after. */
async function inTransaction(fn) {
  const c = await probe.connect();
  try {
    await c.query("BEGIN");
    return await fn(c);
  } finally {
    await c.query("ROLLBACK").catch(() => {});
    c.release();
  }
}
/** True if `sql` (a NOWAIT row lock) is granted, false if it fails with 55P03. */
async function lockable(sql, params) {
  return inTransaction(async (c) => {
    try {
      await c.query(sql, params);
      return true;
    } catch (err) {
      if (err.code === "55P03") return false;
      throw err;
    }
  });
}
const userRowLock = (mode) => `SELECT 1 FROM "user" WHERE id = $1 FOR ${mode} NOWAIT`;
const sessionRowLock = `SELECT 1 FROM academy_session WHERE id = $1 FOR UPDATE NOWAIT`;
/** Every row-lock mode, strongest first: a FOR UPDATE holder blocks all four, a weaker holder lets the weaker ones through. */
const ROW_LOCK_MODES = ["UPDATE", "NO KEY UPDATE", "SHARE", "KEY SHARE"];
/** The modes of NOWAIT probes on one row of `table` that fail with 55P03, while some other transaction holds it. */
async function blockedModes(table, column, id) {
  const blocked = [];
  for (const mode of ROW_LOCK_MODES) {
    if (!(await lockable(`SELECT 1 FROM ${table} WHERE ${column} = $1 FOR ${mode} NOWAIT`, [id]))) {
      blocked.push(mode);
    }
  }
  return blocked;
}
const itemRowLock = `SELECT 1 FROM academy_session_item WHERE session_id = $1 FOR UPDATE NOWAIT`;
async function advisoryHeld(userId) {
  return inTransaction(async (c) => !(await store.tryLearnerLock(c, userId)));
}

it("the user row is locked FOR KEY SHARE: no row is false, an exclusive claim waits, a non-key update does not", async () => {
  const user = await newUser(pool);
  assert.equal(await store.lockUserRow(pool, randomId()), false);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    assert.equal(await store.lockUserRow(c, user), true);
    assert.equal(await lockable(userRowLock("UPDATE"), [user]), false, "FOR UPDATE conflicts");
    assert.equal(await lockable(userRowLock("NO KEY UPDATE"), [user]), true, "FOR NO KEY UPDATE does not");
    assert.equal(await lockable(userRowLock("KEY SHARE"), [user]), true);
    await c.query("COMMIT");
  } finally {
    c.release();
  }
  assert.equal(await lockable(userRowLock("UPDATE"), [user]), true);
});
const randomId = () => `ghost-${Math.random().toString(16).slice(2)}`;

it("the session lookups lock FOR UPDATE with the user predicate: a foreign learner and an unknown id are null", async () => {
  const user = await newUser(pool);
  const other = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const id = snapshot.sessionId;
  const receiptKey = (
    await pool.query(`SELECT start_key FROM academy_session_start WHERE session_id = $1`, [id])
  ).rows[0].start_key;
  const lookups = {
    byId: (c, u) => store.lockSessionById(c, u, id),
    active: (c, u) => store.lockActiveSession(c, u, "course-one", "practice"),
    receipt: async (c, u) => (await store.lockStartReceipt(c, u, receiptKey))?.session ?? null,
  };
  for (const [name, lookup] of Object.entries(lookups)) {
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      assert.equal((await lookup(c, user))?.id, id, name);
      // FOR UPDATE, not a weaker mode: it conflicts with all four row-lock modes, KEY SHARE and SHARE included
      // (FOR NO KEY UPDATE and FOR SHARE let KEY SHARE through; FOR SHARE lets SHARE through).
      assert.deepEqual(
        await blockedModes("academy_session", "id", id),
        ROW_LOCK_MODES,
        `${name}: the row is locked FOR UPDATE`,
      );
      // Only the session row: the receipt row that a start reads is not locked, nor are the session's items.
      assert.deepEqual(
        await blockedModes("academy_session_start", "session_id", id),
        [],
        `${name}: no receipt row is locked`,
      );
      assert.deepEqual(
        await blockedModes("academy_session_item", "session_id", id),
        [],
        `${name}: no item row is locked`,
      );
      await c.query("COMMIT");
      await c.query("BEGIN");
      assert.equal(await lookup(c, other), null, `${name}: another learner's lookup finds nothing`);
      assert.deepEqual(await blockedModes("academy_session", "id", id), [], `${name}: and locks nothing`);
      await c.query("COMMIT");
    } finally {
      c.release();
    }
  }
  assert.equal(await store.lockSessionById(pool, user, sid(77)), null);
  assert.equal(await store.lockStartReceipt(pool, user, key(777)), null);
  assert.equal(await store.lockActiveSession(pool, user, "course-two", "practice"), null);
});

it("a lookup by a text with U+0000 answers null without a statement: no row can carry it, and the database would raise 22021", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const id = snapshot.sessionId;
  const nul = ["a\u0000b", "\u0000", "course-one\u0000", "\u0000course-one"];
  const calls = {
    lockActiveSession: (c, v) => store.lockActiveSession(c, user, v, "practice"),
    readActiveSession: (c, v) => store.readActiveSession(c, user, v, "practice"),
    lockActiveSessionMode: (c, v) => store.lockActiveSession(c, user, "course-one", v),
    readActiveSessionMode: (c, v) => store.readActiveSession(c, user, "course-one", v),
    lockSessionById: (c, v) => store.lockSessionById(c, user, v),
    readSessionById: (c, v) => store.readSessionById(c, user, v),
    lockStartReceipt: (c, v) => store.lockStartReceipt(c, user, v),
  };
  for (const [name, call] of Object.entries(calls)) {
    for (const value of nul) {
      /** @type {string[]} */
      const statements = [];
      const rec = {
        query: (/** @type {string} */ text, /** @type {any[]} */ params) => {
          statements.push(text);
          return pool.query(text, params);
        },
      };
      assert.equal(await call(rec, value), null, `${name} ${JSON.stringify(value)}`);
      assert.deepEqual(statements, [], `${name}: no statement was sent`);
    }
  }
  // The same lookups with a value that can be stored still reach the database and find the row.
  assert.equal((await store.readActiveSession(pool, user, "course-one", "practice"))?.id, id);
  assert.equal((await store.readSessionById(pool, user, id))?.id, id);
  assert.deepEqual(store.cannotBeStored("a\u0000b"), true);
  assert.deepEqual(
    ["", "course-one", "\ud800", "x".repeat(200), null, undefined, 5].map(store.cannotBeStored),
    [false, false, false, false, false, false, false],
  );
});

it("a session that a purge removes between the read and the lock takes its receipt with it: the lookup answers null", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const startKey = (
    await pool.query(`SELECT start_key FROM academy_session_start WHERE session_id = $1`, [
      snapshot.sessionId,
    ])
  ).rows[0].start_key;
  const remover = await pool.connect();
  const reader = await pool.connect();
  try {
    await remover.query("BEGIN");
    await remover.query(`DELETE FROM academy_session WHERE id = $1`, [snapshot.sessionId]);
    await reader.query("BEGIN");
    let settled = false;
    const lookups = [store.lockStartReceipt(reader, user, startKey)].map((p) =>
      p.finally(() => (settled = true)),
    );
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(settled, false, "the lookup waits for the row lock of the deleting transaction");
    await remover.query("COMMIT");
    assert.deepEqual(
      await Promise.all(lookups),
      [null],
      "after the commit there is no receipt and no session",
    );
    await reader.query("ROLLBACK");
    await reader.query("BEGIN");
    // The active-session lookup behaves alike for a row removed meanwhile.
    assert.equal(await store.lockActiveSession(reader, user, "course-one", "practice"), null);
    await reader.query("ROLLBACK");
  } finally {
    remover.release();
    reader.release();
  }
});

// ---------------------------------------------------- lock order, and blocking

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Waits until a backend of the service under test is waiting for a lock. */
async function waitForLockWait() {
  for (let i = 0; i < 300; i += 1) {
    const { rowCount } = await probe.query(
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'sess-sut' AND wait_event_type = 'Lock'`,
    );
    if (rowCount) return;
    await sleep(10);
  }
  throw new Error("no write is waiting for a lock");
}
/** Holds a row lock on its own connection until released. */
async function hold(sql, params) {
  const c = await probe.connect();
  await c.query("BEGIN");
  await c.query(sql, params);
  return {
    release: async () => {
      await c.query("ROLLBACK");
      c.release();
    },
  };
}
const settle = (p) =>
  p.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );
const attemptCount = async (user) =>
  (await pool.query(`SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`, [user])).rows[0].n;

/**
 * Holds `holdSql`, runs `operation`, waits until it waits for a lock and runs `probes` while it does. Then
 * either releases the holder (the operation goes on) or lets the lock timeout of 1 s end it.
 */
async function blockedAt(holdSql, holdParams, operation, probes, { release }) {
  const holder = await hold(holdSql, holdParams);
  let held = true;
  try {
    const outcome = settle(operation());
    await waitForLockWait();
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

it("submit: learner lock, then user row, then session row; each seen held while the next one blocks", async () => {
  for (const release of [true, false]) {
    // Held at the user row: the learner lock is already taken, the session row is not.
    {
      const user = await newUser(pool);
      const { snapshot } = await service().start(user, startBody({ size: 2 }));
      const out = await blockedAt(
        `SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE`,
        [user],
        () => service().submit(user, act(snapshot, "answer")),
        async () => {
          assert.equal(await advisoryHeld(user), true, "the learner lock is held first");
          assert.equal(
            await lockable(sessionRowLock, [snapshot.sessionId]),
            true,
            "the session row is not yet locked",
          );
          assert.equal(await attemptCount(user), 0);
        },
        { release },
      );
      if (release) assert.equal(out.value.replayed, false, "released: the write goes on");
      else
        assert.equal(
          out.error?.code,
          "temporarily_unavailable",
          "not released: the lock timeout of 1 s ends it",
        );
      assert.equal(await attemptCount(user), release ? 1 : 0);
    }
    // Held at the session row: the learner lock and the user row are held, the item row is not.
    {
      const user = await newUser(pool);
      const { snapshot } = await service().start(user, startBody({ size: 2 }));
      const out = await blockedAt(
        sessionRowLock.replace(" NOWAIT", ""),
        [snapshot.sessionId],
        () => service().submit(user, act(snapshot, "answer")),
        async () => {
          assert.equal(await advisoryHeld(user), true, "the learner lock is held");
          assert.equal(
            await lockable(userRowLock("UPDATE"), [user]),
            false,
            "the user row is held FOR KEY SHARE",
          );
          assert.equal(await lockable(itemRowLock, [snapshot.sessionId]), true, "no item row is locked yet");
          assert.equal(await attemptCount(user), 0, "no attempt is written yet");
        },
        { release },
      );
      if (release) assert.equal(out.value.replayed, false);
      else assert.equal(out.error?.code, "temporarily_unavailable");
      assert.equal(await attemptCount(user), release ? 1 : 0);
      assert.equal((await dumpDb(pool, user)).session[0].version, release ? 2 : 1);
    }
  }
});

it("start: learner lock, user row, the receipt's session, then the active session; a replay locks its session too", async () => {
  for (const release of [true, false]) {
    // Held at the user row.
    {
      const user = await newUser(pool);
      const { snapshot } = await service().start(user, startBody({ size: 2 }));
      const out = await blockedAt(
        `SELECT 1 FROM "user" WHERE id = $1 FOR UPDATE`,
        [user],
        () => service().start(user, startBody()),
        async () => {
          assert.equal(await advisoryHeld(user), true);
          assert.equal(
            await lockable(sessionRowLock, [snapshot.sessionId]),
            true,
            "no session row is locked yet",
          );
        },
        { release },
      );
      if (release) assert.equal(out.value.resumed, true);
      else assert.equal(out.error?.code, "temporarily_unavailable");
    }
    // Held at the active session (a fresh key has no receipt): the user row is already held.
    {
      const user = await newUser(pool);
      const { snapshot } = await service().start(user, startBody({ size: 2 }));
      const out = await blockedAt(
        sessionRowLock.replace(" NOWAIT", ""),
        [snapshot.sessionId],
        () => service().start(user, startBody()),
        async () => {
          assert.equal(await advisoryHeld(user), true);
          assert.equal(await lockable(userRowLock("UPDATE"), [user]), false);
        },
        { release },
      );
      if (release) assert.equal(out.value.resumed, true);
      else assert.equal(out.error?.code, "temporarily_unavailable");
    }
    // A replay of the creating key blocks on the session of its receipt, which it locks.
    {
      const user = await newUser(pool);
      const k = nextKey();
      const { snapshot } = await service().start(user, startBody({ size: 2 }, k));
      const out = await blockedAt(
        sessionRowLock.replace(" NOWAIT", ""),
        [snapshot.sessionId],
        () => service().start(user, startBody({ size: 2 }, k)),
        async () => {
          assert.equal(await advisoryHeld(user), true);
          assert.equal(await lockable(userRowLock("UPDATE"), [user]), false);
        },
        { release },
      );
      if (release) assert.deepEqual(out.value.snapshot, snapshot);
      else assert.equal(out.error?.code, "temporarily_unavailable");
    }
  }
});

it("start: a replay locks the session of its receipt and not the learner's active session of the course, which it neither judges nor returns", async () => {
  const user = await newUser(pool);
  const clock = clockAt();
  const svc = service(clock);
  const kA = nextKey();
  const a = await svc.start(user, startBody({ size: 1 }, kA));
  const done = await svc.submit(user, act(a.snapshot, "answer"));
  assert.equal(done.snapshot.status, "finished");
  const kR = nextKey();
  const b = await svc.start(user, startBody({ size: 2 }, kR));
  assert.notEqual(b.snapshot.sessionId, a.snapshot.sessionId);
  // The active session B is held by another connection for the whole replay of A's key. A replay that
  // locked it would wait for it and be refused as temporarily_unavailable after lock_timeout.
  const holder = await hold(sessionRowLock.replace(" NOWAIT", ""), [b.snapshot.sessionId]);
  try {
    const t0 = Date.now();
    const replay = await service(clock).start(user, startBody({ size: 1 }, kA));
    assert.ok(Date.now() - t0 < 700, "the replay did not wait for a lock");
    assert.equal(replay.resumed, false);
    assert.equal(replay.snapshot.sessionId, a.snapshot.sessionId);
    assert.equal(replay.snapshot.status, "finished");
    // Control: the replay of B's own key does lock B, so it waits for the holder and is refused.
    const rr = await service(clock)
      .start(user, startBody({ size: 2 }, kR))
      .then(
        (v) => ({ v }),
        (e) => ({ e }),
      );
    assert.equal(
      /** @type {any} */ (rr).e?.code,
      "temporarily_unavailable",
      "the replay of a key of B waits for B, which is held",
    );
  } finally {
    await holder.release();
  }
  const replayB = await service(clock).start(user, startBody({ size: 2 }, kR));
  assert.deepEqual(replayB.snapshot, b.snapshot);
});

it("a read never waits for a row lock", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const holder = await hold(sessionRowLock.replace(" NOWAIT", ""), [snapshot.sessionId]);
  try {
    const t0 = Date.now();
    assert.deepEqual((await service().get(user, { sessionId: snapshot.sessionId })).snapshot, snapshot);
    assert.ok(Date.now() - t0 < 500);
  } finally {
    await holder.release();
  }
});

it("a service never needs a second connection while it holds one: every operation completes on a pool of one", async () => {
  const one = new pg.Pool({ connectionString: db.url, max: 1, connectionTimeoutMillis: 1500 });
  try {
    const svc = createSessionService({ pool: one, bank: bank0, now: clockAt().now, random: lcg(2) });
    const user = await newUser(pool);
    const started = await svc.start(user, startBody({ size: 2 }));
    await svc.start(user, startBody());
    const done = await svc.submit(user, act(started.snapshot, "answer"));
    assert.equal(
      (await svc.get(user, { courseId: "course-one" })).snapshot.sessionVersion,
      done.snapshot.sessionVersion,
    );
    await assert.rejects(
      svc.submit(user, act(started.snapshot, "answer", nextKey())),
      (/** @type {any} */ e) => e.code === "version_conflict",
    );
    // Every refusal path gives its connection back.
    assert.equal(one.idleCount, 1);
    assert.equal(one.waitingCount, 0);
  } finally {
    await one.end();
  }
});

// --------------------------------------------------------- concurrent writers

it("concurrent submits of one learner: one is accepted, the rest see the lock or the new version; nothing is written twice", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 6 }));
  const bodies = Array.from({ length: 8 }, () => act(snapshot, "answer"));
  const outcomes = await Promise.all(bodies.map((b) => settle(service().submit(user, b))));
  const accepted = outcomes.filter((o) => o.value);
  assert.equal(accepted.length, 1);
  for (const o of outcomes.filter((x) => x.error))
    assert.ok(["session_busy", "version_conflict"].includes(o.error.code), o.error.code);
  assert.equal(await attemptCount(user), 1);
  assert.equal((await dumpDb(pool, user)).session[0].version, 2);
});

it("concurrent submits with one key record one attempt; the others replay it or find the lock held", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 6 }));
  const body = act(snapshot, "answer");
  const outcomes = await Promise.all(Array.from({ length: 8 }, () => settle(service().submit(user, body))));
  const accepted = outcomes.filter((o) => o.value && !o.value.replayed);
  assert.equal(accepted.length, 1);
  for (const o of outcomes) {
    if (o.error) assert.equal(o.error.code, "session_busy");
    else assert.deepEqual(o.value.feedback, accepted[0].value.feedback);
  }
  assert.equal(await attemptCount(user), 1);
});

it("concurrent starts of one learner create one session and one quota claim", async () => {
  const user = await newUser(pool);
  const outcomes = await Promise.all(
    Array.from({ length: 6 }, () => settle(service().start(user, startBody({ size: 3 })))),
  );
  const created = outcomes.filter((o) => o.value && o.value.resumed === false);
  assert.equal(created.length, 1);
  for (const o of outcomes.filter((x) => x.error)) assert.equal(o.error.code, "session_busy");
  const dump = await dumpDb(pool, user);
  assert.equal(dump.session.length, 1);
  assert.deepEqual(
    dump.quota.map((q) => [q.sessions, q.items]),
    [[1, 3]],
  );
});

// ----------------------------------------------------------------- quota claim

it("a real deadlock with a writer outside the lock order is retried once as a whole and then succeeds, when the database detects it before lock_timeout", async () => {
  // The design fixes lock_timeout at 1 s. PostgreSQL's own deadlock_timeout defaults to 1 s as well, and then
  // the lock timeout wins and a real deadlock ends as 55P03 (temporarily_unavailable, nothing written) without
  // the retry ever running. So the retry is shown here with deadlock_timeout at 100 ms on the service's own
  // connections, and with a deadlock that is real: an outside transaction holds the item row and then asks for
  // the session row that the submit holds, while the submit asks for the item row last.
  //
  // No step depends on a sleep. A gate (a session-level advisory lock that the test holds) stops the submit inside
  // its attempt insert, with the session row locked, for as long as the test wants; the test goes on only when
  // pg_stat_activity shows the submit at the gate and then the outside transaction waiting for the session row.
  // The outside connection runs with deadlock_timeout 30 s, so that only the submit's wait can ever detect the
  // cycle: the victim is the submit whatever the load.
  const GATE = 1755900777;
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 3 }));
  const id = snapshot.sessionId;
  const dl = new pg.Pool({
    connectionString: db.url,
    max: 2,
    application_name: "sess-dl",
    options: "-c deadlock_timeout=100ms",
  });
  const statements = [];
  const recording = {
    connect: async () => {
      const client = await dl.connect();
      return {
        query: (text, params) => {
          statements.push(text);
          return client.query(text, params);
        },
        release: (err) => client.release(err),
      };
    },
  };
  await pool.query(`CREATE FUNCTION test_gated_attempt() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN PERFORM pg_advisory_lock(${GATE}); PERFORM pg_advisory_unlock(${GATE}); RETURN NEW; END $f$`);
  await pool.query(
    `CREATE TRIGGER test_gated_attempt BEFORE INSERT ON attempts FOR EACH ROW EXECUTE FUNCTION test_gated_attempt()`,
  );
  const outside = new pg.Client({
    connectionString: db.url,
    application_name: "sess-outside",
    options: "-c deadlock_timeout=30s",
  });
  await outside.connect();
  const gate = await probe.connect();
  const waitFor = async (what, sql) => {
    for (let i = 0; ; i += 1) {
      if (i > 1000) throw new Error(`never seen: ${what}`);
      if ((await probe.query(sql)).rowCount) return;
      await sleep(10);
    }
  };
  try {
    const first = snapshot.currentItem.questionId;
    await gate.query(`SELECT pg_advisory_lock(${GATE})`);
    await outside.query("BEGIN");
    await outside.query(
      `SELECT 1 FROM academy_session_item WHERE session_id = $1 AND question_id = $2 FOR UPDATE`,
      [id, first],
    );
    const svc = createSessionService({ pool: recording, bank: bank0, now: clockAt().now, random: lcg(5) });
    const submit = settle(svc.submit(user, act(snapshot, "answer")));
    // The submit stops at the gate inside its attempt insert: it holds the session row by now.
    await waitFor(
      "the submit at the gate",
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'sess-dl' AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
    );
    // The outside transaction asks for the session row: it waits for the submit.
    const outsideLock = settle(outside.query(`SELECT 1 FROM academy_session WHERE id = $1 FOR UPDATE`, [id]));
    await waitFor(
      "the outside transaction waiting for the session row",
      `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'sess-outside' AND wait_event_type = 'Lock'`,
    );
    // Open the gate: the submit inserts its attempt, asks for the item row, and waits for the outside
    // transaction that waits for it. Its own wait detects the cycle after 100 ms and it is aborted.
    await gate.query(`SELECT pg_advisory_unlock(${GATE})`);
    // The outside lock is granted only once the submit's first attempt was aborted and released the row.
    const granted = await outsideLock;
    assert.equal(granted.error, undefined, `the outside transaction was not the victim: ${granted.error}`);
    await outside.query("ROLLBACK");
    const out = await submit;
    assert.equal(out.error, undefined, `the retry succeeded: ${out.error}`);
    assert.equal(out.value.replayed, false);
    assert.equal(
      statements.filter((t) => t.startsWith("BEGIN")).length,
      2,
      "the whole transaction ran twice: one real 40P01, one retry",
    );
    assert.equal(await attemptCount(user), 1, "one attempt, not two");
    assert.equal((await dumpDb(pool, user)).session[0].version, 2);
  } finally {
    await outside.query("ROLLBACK").catch(() => {});
    await outside.end();
    await gate.query(`SELECT pg_advisory_unlock_all()`).catch(() => {});
    gate.release();
    await pool.query(`DROP TRIGGER test_gated_attempt ON attempts`);
    await pool.query(`DROP FUNCTION test_gated_attempt()`);
    await dl.end();
  }
});

it("claimQuota: every cap of each channel at n-1, n and n+1, on rows that exist and on fresh ones", async () => {
  const day = "2026-12-10";
  for (const [channel, caps] of Object.entries(DAILY_CAPS)) {
    for (const [claimed, ok] of tbl([
      [caps.sessions - 1, true],
      [caps.sessions, false],
      [caps.sessions + 1, false],
    ])) {
      const user = await newUser(pool);
      await pool.query(`INSERT INTO academy_session_quota VALUES ($1, $2, $3, $4, 0)`, [
        user,
        day,
        channel,
        claimed,
      ]);
      assert.equal(
        await store.claimQuota(pool, { userId: user, day, channel, sessions: 1, items: 1, caps }),
        ok,
        `${channel} sessions ${claimed}`,
      );
      const row = (
        await pool.query(`SELECT sessions, items FROM academy_session_quota WHERE user_id = $1`, [user])
      ).rows[0];
      assert.deepEqual(row, ok ? { sessions: claimed + 1, items: 1 } : { sessions: claimed, items: 0 });
    }
    for (const [claimed, ok] of tbl([
      [caps.items - 11, true],
      [caps.items - 10, true],
      [caps.items - 9, false],
    ])) {
      const user = await newUser(pool);
      await pool.query(`INSERT INTO academy_session_quota VALUES ($1, $2, $3, 0, $4)`, [
        user,
        day,
        channel,
        claimed,
      ]);
      assert.equal(
        await store.claimQuota(pool, { userId: user, day, channel, sessions: 1, items: 10, caps }),
        ok,
        `${channel} items ${claimed}`,
      );
      const row = (
        await pool.query(`SELECT sessions, items FROM academy_session_quota WHERE user_id = $1`, [user])
      ).rows[0];
      assert.deepEqual(row, ok ? { sessions: 1, items: claimed + 10 } : { sessions: 0, items: claimed });
    }
    // A fresh row: a claim within both caps creates it, one above either cap creates nothing.
    for (const [sessions, items, ok] of tbl([
      [1, caps.items, true],
      [1, caps.items + 1, false],
      [caps.sessions, 1, true],
      [caps.sessions + 1, 1, false],
      [caps.sessions, caps.items, true],
      [caps.sessions + 1, caps.items, false],
      [caps.sessions, caps.items + 1, false],
    ])) {
      const user = await newUser(pool);
      assert.equal(
        await store.claimQuota(pool, { userId: user, day, channel, sessions, items, caps }),
        ok,
        `${channel} fresh ${sessions}/${items}`,
      );
      assert.equal(
        (await pool.query(`SELECT 1 FROM academy_session_quota WHERE user_id = $1`, [user])).rowCount,
        ok ? 1 : 0,
      );
    }
  }
});

it("claimQuota: two claims that each fit alone cannot both pass the cap, however they interleave", async () => {
  const user = await newUser(pool);
  const day = "2026-12-10";
  const caps = DAILY_CAPS.mcp;
  await pool.query(`INSERT INTO academy_session_quota VALUES ($1, $2, 'mcp', $3, 0)`, [
    user,
    day,
    caps.sessions - 1,
  ]);
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      store.claimQuota(pool, { userId: user, day, channel: "mcp", sessions: 1, items: 1, caps }),
    ),
  );
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(
    (await pool.query(`SELECT sessions FROM academy_session_quota WHERE user_id = $1`, [user])).rows[0]
      .sessions,
    caps.sessions,
  );
});

// ------------------------------------------------------------ writing statements

const afterOf = (over = {}) => ({
  status: "active",
  finishedReason: null,
  version: 2,
  expiresAt: new Date(NOW.getTime() + 1000),
  finishedAt: null,
  score: null,
  ...over,
});
const finishedAfter = (over = {}) =>
  afterOf({
    status: "finished",
    finishedReason: "completed",
    finishedAt: NOW,
    score: { correct: 1, denominator: 2, withdrawn: 0 },
    ...over,
  });

it("updateSession refuses a combination that cannot be stored, before it reaches the database", async () => {
  const bad = tbl([
    ["finished without a score", finishedAfter({ score: null })],
    ["finished without a time", finishedAfter({ finishedAt: null })],
    ["finished without a reason", finishedAfter({ finishedReason: null })],
    ["active with a finish time", afterOf({ finishedAt: NOW })],
    ["active with a reason", afterOf({ finishedReason: "expired" })],
    ["active with a score", afterOf({ score: { correct: 0, denominator: 1, withdrawn: 0 } })],
    ["a negative score", finishedAfter({ score: { correct: -1, denominator: 2, withdrawn: 0 } })],
    [
      "more correct than the denominator",
      finishedAfter({ score: { correct: 3, denominator: 2, withdrawn: 0 } }),
    ],
    ["a fractional count", finishedAfter({ score: { correct: 1, denominator: 2.5, withdrawn: 0 } })],
    ["an unknown status", afterOf({ status: "paused" })],
    ["a version that is not one higher", afterOf({ version: 3 })],
  ]);
  const rec = recordingPool(pool);
  const c = await rec.connect();
  try {
    for (const [name, after] of bad) {
      await assert.rejects(
        store.updateSession(c, { userId: "u", sessionId: sid(1), expectedVersion: 1, after }),
        TypeError,
        name,
      );
    }
  } finally {
    c.release();
  }
  assert.deepEqual(rec.statements, [], "nothing reached the database");
});

it("updateSession touches one row, at the version read, only while stored active; the item writes only while pending", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const id = snapshot.sessionId;
  const write = (expectedVersion, after) =>
    store.updateSession(pool, { userId: user, sessionId: id, expectedVersion, after });
  await assert.rejects(write(5, afterOf({ version: 6 })), /update session: expected one row, changed 0/);
  const intruder = await newUser(pool);
  await assert.rejects(
    store.updateSession(pool, { userId: intruder, sessionId: id, expectedVersion: 1, after: afterOf() }),
    /changed 0/,
  );
  await write(1, finishedAfter({ version: 2 }));
  await assert.rejects(write(2, afterOf({ version: 3 })), /changed 0/, "a finished row is not touched again");

  const user2 = await newUser(pool);
  const second = await service().start(user2, startBody({ size: 2 }));
  const items = (
    await pool.query(`SELECT position FROM academy_session_item WHERE session_id = $1`, [
      second.snapshot.sessionId,
    ])
  ).rows;
  const skip = {
    sessionId: second.snapshot.sessionId,
    position: items[0].position,
    skippedAt: NOW,
    actionKey: nextKey(),
    actionHash: "1".repeat(64),
  };
  await store.skipItem(pool, skip);
  await assert.rejects(
    store.skipItem(pool, { ...skip, actionKey: nextKey() }),
    /skip item: expected one row/,
  );
  await assert.rejects(
    store.answerItem(pool, {
      sessionId: skip.sessionId,
      position: skip.position,
      selectedOptionId: "a",
      correct: true,
      attemptId: sid(1),
      answeredVia: "web",
      actionKey: nextKey(),
      actionHash: "2".repeat(64),
    }),
    /answer item: expected one row/,
  );

  // An answered item is touched by neither a second answer nor a skip.
  const answer = {
    sessionId: skip.sessionId,
    position: items[1].position,
    selectedOptionId: "a",
    correct: false,
    answeredVia: "web",
    actionKey: nextKey(),
    actionHash: "3".repeat(64),
  };
  const attemptId = await store.insertAttempt(pool, {
    userId: user2,
    questionId: "q-p-a1",
    domain: "domain-1",
    correct: false,
  });
  await store.answerItem(pool, { ...answer, attemptId });
  const again = await store.insertAttempt(pool, {
    userId: user2,
    questionId: "q-p-a1",
    domain: "domain-1",
    correct: true,
  });
  await assert.rejects(
    store.answerItem(pool, { ...answer, attemptId: again, actionKey: nextKey() }),
    /answer item: expected one row/,
  );
  await assert.rejects(
    store.skipItem(pool, { ...skip, position: items[1].position, actionKey: nextKey() }),
    /skip item: expected one row/,
  );
  const row = (
    await pool.query(
      `SELECT selected_option_id, correct, attempt_id, skipped_at, answered_at IS NOT NULL AS stamped
         FROM academy_session_item WHERE session_id = $1 AND position = $2`,
      [skip.sessionId, items[1].position],
    )
  ).rows[0];
  assert.deepEqual(row, {
    selected_option_id: "a",
    correct: false,
    attempt_id: attemptId,
    skipped_at: null,
    stamped: true,
  });
});

it("updateSession stamps updated_at with the time of the write, for a stored advance and for a stored end", async () => {
  for (const [name, after] of tbl([
    ["an advance", afterOf({ version: 2 })],
    ["an end", finishedAfter({ version: 2 })],
  ])) {
    const user = await newUser(pool);
    const { snapshot } = await service().start(user, startBody({ size: 2 }));
    const id = snapshot.sessionId;
    await pool.query(`UPDATE academy_session SET updated_at = '2020-01-01T00:00:00Z' WHERE id = $1`, [id]);
    const t0 = (await pool.query(`SELECT clock_timestamp() AS t`)).rows[0].t;
    await store.updateSession(pool, { userId: user, sessionId: id, expectedVersion: 1, after });
    const t1 = (await pool.query(`SELECT clock_timestamp() AS t`)).rows[0].t;
    const { updated_at: stamped } = (
      await pool.query(`SELECT updated_at FROM academy_session WHERE id = $1`, [id])
    ).rows[0];
    assert.ok(stamped >= t0 && stamped <= t1, `${name}: updated_at is the time of the write, not 2020`);
  }
});

it("the other writing helpers refuse an empty or short write", async () => {
  await assert.rejects(store.insertItems(pool, sid(1), []), TypeError);
  await assert.rejects(store.readLatestAttempts(pool, "u", /** @type {any} */ ("q")), TypeError);
  await assert.rejects(store.readLatestAttempts(pool, "u", /** @type {any} */ ([1])), TypeError);
  const rec = recordingPool(pool);
  const recorded = await rec.connect();
  try {
    assert.deepEqual(await store.readLatestAttempts(recorded, "u", []), []);
  } finally {
    recorded.release();
  }
  assert.deepEqual(rec.statements, [], "an empty scope is not queried");
  const user = await newUser(pool);
  assert.deepEqual(await store.readQuota(pool, user, "2026-12-10", "web"), { sessions: 0, items: 0 });
  const failing = { query: () => Promise.reject(Object.assign(new Error("down"), { code: "08006" })) };
  await assert.rejects(
    store.readQuota(failing, user, "2026-12-10", "web"),
    (/** @type {any} */ e) => e.code === "08006",
  );
  await assert.rejects(store.readItems(failing, sid(1)));
});

// ------------------------------------------- malformed answers of the database

/** A client that answers every statement with one fixed result. */
const answering = (rows, rowCount = rows.length) => ({ query: async () => ({ rows, rowCount }) });
const sessionRow = (over = {}) => ({
  id: sid(1),
  mode: "practice",
  course_id: "course-one",
  domain_id: null,
  filter: "remaining",
  status: "active",
  finished_reason: null,
  version: 1,
  expires_at: NOW,
  finished_at: null,
  score_correct: null,
  score_denominator: null,
  withdrawn_count: null,
  ...over,
});

it("a malformed or surprising answer to a statement is a thrown error, never read as a lock held, a lock granted or a row found", async () => {
  // The learner lock answers one boolean row; anything else is not an answer.
  assert.equal(await store.tryLearnerLock(answering([{ taken: true }]), "u"), true);
  assert.equal(await store.tryLearnerLock(answering([{ taken: false }]), "u"), false);
  for (const [what, rows] of tbl([
    ["no row", []],
    ["two rows", [{ taken: true }, { taken: true }]],
    ["a string", [{ taken: "t" }]],
    ["a number", [{ taken: 1 }]],
    ["null", [{ taken: null }]],
    ["no column", [{}]],
  ])) {
    await assert.rejects(store.tryLearnerLock(answering(rows), "u"), /advisory lock: no answer/, what);
  }

  // An insert that must return the new id returns exactly one text id.
  const sessionPlan = {
    mode: "practice",
    courseId: "course-one",
    domainId: null,
    filter: "remaining",
    status: "active",
    version: 1,
    expiresAt: NOW,
  };
  const attempt = { userId: "u", questionId: "q", domain: "d", correct: true };
  const inserts = {
    insertSession: (c) => store.insertSession(c, "u", sessionPlan, "bank"),
    insertAttempt: (c) => store.insertAttempt(c, attempt),
  };
  for (const [name, insert] of Object.entries(inserts)) {
    assert.equal(await insert(answering([{ id: sid(9) }])), sid(9), `${name}: one id`);
    for (const [what, rows] of tbl([
      ["no row", []],
      ["two rows", [{ id: sid(9) }, { id: sid(8) }]],
      ["a null id", [{ id: null }]],
      ["a number", [{ id: 7 }]],
      ["no column", [{}]],
    ])) {
      await assert.rejects(insert(answering(rows)), /no id returned/, `${name}: ${what}`);
    }
  }

  // Each statement that must change exactly the rows it was given says so: none, one too many, or an unknown count.
  const items = [0, 1, 2].map((position) => ({
    position,
    questionId: `q-${position}`,
    questionRevision: "r",
    contentMac: "m",
    optionOrder: ["a", "b", "c", "d"],
  }));
  await store.insertItems(answering([], 3), sid(1), items);
  for (const count of [0, 2, 4, null]) {
    await assert.rejects(
      store.insertItems(answering([], count), sid(1), items),
      /insert items/,
      `items ${count}`,
    );
  }
  const receipt = { userId: "u", startKey: key(1), startHash: "h", sessionId: sid(1), resumed: false };
  const answer = {
    sessionId: sid(1),
    position: 0,
    selectedOptionId: "a",
    correct: true,
    attemptId: sid(2),
    answeredVia: "web",
    actionKey: key(2),
    actionHash: "h",
  };
  const skip = { sessionId: sid(1), position: 0, skippedAt: NOW, actionKey: key(2), actionHash: "h" };
  const advance = {
    userId: "u",
    sessionId: sid(1),
    expectedVersion: 1,
    after: {
      status: "active",
      finishedReason: null,
      version: 2,
      expiresAt: NOW,
      finishedAt: null,
      score: null,
    },
  };
  const exact = {
    insertStartReceipt: (c) => store.insertStartReceipt(c, receipt),
    answerItem: (c) => store.answerItem(c, answer),
    skipItem: (c) => store.skipItem(c, skip),
    updateSession: (c) => store.updateSession(c, advance),
  };
  for (const [name, write] of Object.entries(exact)) {
    await write(answering([], 1));
    for (const count of [0, 2, null]) {
      await assert.rejects(write(answering([], count)), /expected one row/, `${name}: ${count} rows`);
    }
  }

  // A lookup that is unique by an index finds at most one row; several are an impossible state, never "the first".
  const row = sessionRow();
  const receiptRow = { ...row, receipt_hash: "h", receipt_resumed: false };
  assert.equal((await store.lockStartReceipt(answering([receiptRow]), "u", key(1))).session.id, sid(1));
  await assert.rejects(
    store.lockStartReceipt(answering([receiptRow, receiptRow]), "u", key(1)),
    /several receipts/,
  );
  for (const lookup of [
    (c) => store.lockActiveSession(c, "u", "course-one", "practice"),
    (c) => store.readActiveSession(c, "u", "course-one", "practice"),
  ]) {
    assert.equal((await lookup(answering([row]))).id, sid(1));
    assert.equal(await lookup(answering([])), null);
    await assert.rejects(lookup(answering([row, row])), /several active sessions/);
  }
});

it("readItems: every item in position order whatever the order of the rows on disk, with the time of its attempt", async () => {
  const user = await newUser(pool);
  const id = await seedSession(pool, bank0, {
    userId: user,
    items: [
      { questionId: "q-p-a1", state: "answered", selected: "a", correct: true },
      { questionId: "q-p-a2", state: "skipped" },
      { questionId: "q-p-a3", state: "pending" },
      { questionId: "q-p-b1", state: "pending" },
    ],
  });
  // Move every tuple: updated in this order the rows end up on disk as 2, 0, 3, 1.
  for (const position of [2, 0, 3, 1]) {
    await pool.query(
      `UPDATE academy_session_item SET content_mac = content_mac WHERE session_id = $1 AND position = $2`,
      [id, position],
    );
  }
  const physical = (
    await pool.query(`SELECT position FROM academy_session_item WHERE session_id = $1 ORDER BY ctid`, [id])
  ).rows.map((r) => r.position);
  assert.notDeepEqual(
    physical,
    [0, 1, 2, 3],
    "the rows are stored out of order, so only ORDER BY sorts them",
  );
  // The planner may serve the rows from the primary-key index, which is already sorted and would hide a missing
  // ORDER BY. With index access off the statement reads the table in the order of the disk and joins from there.
  const seq = await pool.connect();
  /** @type {any[]} */
  let items;
  try {
    await seq.query("BEGIN");
    await seq.query(
      "SET LOCAL enable_indexscan = off; SET LOCAL enable_bitmapscan = off; SET LOCAL enable_indexonlyscan = off; SET LOCAL enable_mergejoin = off",
    );
    items = await store.readItems(seq, id);
    await seq.query("ROLLBACK");
  } finally {
    seq.release();
  }
  assert.deepEqual(
    items.map((i) => i.position),
    [0, 1, 2, 3],
  );
  assert.deepEqual(
    (await store.readItems(pool, id)).map((i) => i.position),
    [0, 1, 2, 3],
  );
  // `attemptedAt` is the time of the attempt row, not of the item: two instants that differ show which one is read.
  const attemptAt = (
    await pool.query(
      `SELECT a.attempted_at FROM academy_session_item i JOIN attempts a ON a.id = i.attempt_id
        WHERE i.session_id = $1 AND i.position = 0`,
      [id],
    )
  ).rows[0].attempted_at;
  const other = new Date(attemptAt.getTime() + 3600_000);
  await pool.query(
    `UPDATE academy_session_item SET answered_at = $2 WHERE session_id = $1 AND position = 0`,
    [id, other],
  );
  const [first, skipped, pending] = await store.readItems(pool, id);
  assert.equal(first.attemptedAt.getTime(), attemptAt.getTime());
  assert.notEqual(first.attemptedAt.getTime(), other.getTime());
  assert.equal(skipped.attemptedAt, null, "a skip has no attempt");
  assert.equal(pending.attemptedAt, null);
});

// ----------------------------------------------------- mapping and the stored score

it("a column that a statement did not return maps to undefined, never to null; a null stays null", () => {
  for (const value of Object.values(store.sessionFromRow({}))) assert.equal(value, undefined);
  for (const value of Object.values(store.itemFromRow({}))) assert.equal(value, undefined);
  const nulls = store.sessionFromRow({ domain_id: null, finished_reason: null, finished_at: null });
  assert.equal(nulls.domainId, null);
  assert.equal(nulls.finishedReason, null);
  assert.equal(nulls.finishedAt, null);
  assert.equal(nulls.scoreCorrect, undefined);
});

const item = (state, correct = null) => ({
  position: 0,
  questionId: "q",
  questionRevision: "r",
  contentMac: "m",
  optionOrder: ["a"],
  selectedOptionId: state === "answered" ? "a" : null,
  correct: state === "answered" ? correct : null,
  attemptedAt: null,
  skippedAt: state === "skipped" ? NOW : null,
  actionKey: null,
  actionHash: null,
});
const stored = (reason, correct, denominator, withdrawn) => ({
  status: "finished",
  finishedReason: reason,
  scoreCorrect: correct,
  scoreDenominator: denominator,
  withdrawnCount: withdrawn,
});

it("checkStoredScore: the stored score of a finished session fits its items, each part judged alone", () => {
  const items = [
    item("answered", true),
    item("answered", false),
    item("skipped"),
    item("pending"),
    item("pending"),
  ];
  // Valid: 1 correct; 2 pending of which 1 was withdrawn: denominator 4, withdrawn 1.
  assert.doesNotThrow(() => store.checkStoredScore(stored("expired", 1, 4, 1), items));
  assert.doesNotThrow(() => store.checkStoredScore(stored("ended_by_learner", 1, 5, 0), items));
  assert.doesNotThrow(() => store.checkStoredScore(stored("content_unavailable", 1, 3, 2), items));
  const done = [item("answered", true), item("skipped")];
  assert.doesNotThrow(() => store.checkStoredScore(stored("completed", 1, 2, 0), done));
  // One pending item that was withdrawn is fine for every reason but completed (checked in the bad table).
  assert.doesNotThrow(() =>
    store.checkStoredScore(stored("expired", 1, 1, 1), [item("answered", true), item("pending")]),
  );
  assert.doesNotThrow(() =>
    store.checkStoredScore(stored("expired", 0, 1, 1), [item("skipped"), item("pending")]),
  );
  // A false verdict is a verdict: counted as answered, not as correct.
  assert.doesNotThrow(() =>
    store.checkStoredScore(stored("ended_by_learner", 0, 1, 0), [item("answered", false)]),
  );
  // An active row carries no score and is not judged here.
  assert.doesNotThrow(() => store.checkStoredScore({ status: "active", scoreCorrect: null }, items));
  const bad = tbl([
    ["correct one too low", stored("expired", 0, 4, 1), items],
    ["correct one too high", stored("expired", 2, 4, 1), items],
    ["denominator one too low", stored("expired", 1, 3, 1), items],
    ["denominator one too high", stored("expired", 1, 5, 1), items],
    ["withdrawn one too low", stored("expired", 1, 4, 0), items],
    // A count that is not a non-negative integer is refused even when the sum and the bounds would hold if it were
    // coerced (null + 5 = 5) or absorbed (6 + -1 = 5).
    ["withdrawn count null with the denominator at all items", stored("expired", 1, 5, null), items],
    ["denominator null with the withdrawn count at all items", stored("expired", 1, null, 5), items],
    ["negative withdrawn count absorbed by a larger denominator", stored("expired", 1, 6, -1), items],
    ["denominator not a number", stored("expired", 1, "4", 1), items],
    ["withdrawn count not an integer", stored("expired", 1, 4.5, 0.5), items],
    ["withdrawn one too high", stored("expired", 1, 4, 2), items],
    // Both say the same thing once the sum holds: 3 items are answered or skipped, so a denominator of 2 leaves
    // 3 withdrawn of only 2 pending.
    [
      "denominator below answered and skipped, withdrawn above the pending items",
      stored("expired", 1, 2, 3),
      items,
    ],
    ["completed with a pending item", stored("completed", 1, 5, 0), items],
    // The boundary of "none pending": one pending item (consistent numbers otherwise), two, three.
    [
      "completed with exactly one pending item after an answer",
      stored("completed", 1, 1, 1),
      [item("answered", true), item("pending")],
    ],
    [
      "completed with exactly one pending item after a skip",
      stored("completed", 0, 1, 1),
      [item("skipped"), item("pending")],
    ],
    [
      "completed with two pending items",
      stored("completed", 1, 1, 2),
      [item("answered", true), item("pending"), item("pending")],
    ],
    [
      "completed with three pending items",
      stored("completed", 0, 1, 3),
      [item("skipped"), item("pending"), item("pending"), item("pending")],
    ],
    // A value that cannot be read is not "not correct" and not "unanswered": it is refused, whichever score is
    // stored (the same row is refused with the score that counts it and the score that does not).
    ...[0, 1].flatMap((storedCorrect) =>
      tbl([
        ["a verdict of the text 'yes'", "yes"],
        ["a verdict of the number 1", 1],
        ["a verdict of the number 0", 0],
        ["a verdict of null", null],
        ["a verdict that was not read", undefined],
      ]).map(([what, verdict]) => [
        `answered item, ${what}, stored correct ${storedCorrect}`,
        stored("ended_by_learner", storedCorrect, 1, 0),
        [{ ...item("answered", verdict), correct: verdict }],
      ]),
    ),
    ...[0, 1].flatMap((storedCorrect) =>
      tbl([
        ["an empty option id", ""],
        ["a number as the option id", 7],
        ["an option id that was not read", undefined],
      ]).map(([what, id]) => [
        `${what}, stored correct ${storedCorrect}`,
        stored("ended_by_learner", storedCorrect, 1, 0),
        [{ ...item("answered", true), selectedOptionId: id }],
      ]),
    ),
    [
      "a skip time that was not read",
      stored("ended_by_learner", 0, 1, 0),
      [{ ...item("pending"), skippedAt: undefined }],
    ],
    ["completed with a withdrawn count", stored("completed", 1, 1, 1), done],
  ]);
  for (const [name, session, rows] of bad) {
    assert.throws(
      () => store.checkStoredScore(session, rows),
      (/** @type {any} */ e) => e instanceof SessionPolicyError && e.code === "temporarily_unavailable",
      name,
    );
  }
});

// ------------------------------------------------------------- resumed receipts

/** Inserts `n` resumed receipts of a session, created at `base` plus one second each (or all at `base`). */
async function seedResumed(
  userId,
  sessionId,
  n,
  { base = "2026-12-01T00:00:00Z", tie = false, tag = 0, scatter = false } = {},
) {
  const keys = [];
  // `scatter` inserts the rows in a fixed order that is neither by key nor by time, so that no physical
  // order of the table can stand in for the order the statement asks for.
  const order = Array.from({ length: n }, (_, i) => (scatter ? (i * 7 + 3) % n : i));
  if (scatter && new Set(order).size !== n) throw new Error("scatter needs n coprime to 7");
  for (const i of order) {
    const startKey = `cccccccc-${String(tag).padStart(4, "0")}-4000-8000-${String(i).padStart(12, "0")}`;
    await pool.query(
      `INSERT INTO academy_session_start (user_id, start_key, start_hash, session_id, resumed, created_at)
       VALUES ($1, $2, $3, $4, true, $5::timestamptz + make_interval(secs => $6))`,
      [userId, startKey, "d".repeat(64), sessionId, base, tie ? 0 : i],
    );
    keys.push(startKey);
  }
  return keys.sort();
}
const receiptKeys = async (sessionId, resumed) =>
  (
    await pool.query(
      `SELECT start_key FROM academy_session_start WHERE session_id = $1 AND resumed = $2 ORDER BY created_at, start_key`,
      [sessionId, resumed],
    )
  ).rows.map((r) => r.start_key);

it("trimResumedReceipts keeps the newest 19 resumed receipts: n-1, n and n+1 around the cap of 20 with the new one", async () => {
  assert.equal(store.MAX_RESUMED_RECEIPTS, 20);
  for (const [present, kept] of tbl([
    [1, 1],
    [18, 18],
    [19, 19],
    [20, 19],
    [21, 19],
    [30, 19],
  ])) {
    const user = await newUser(pool);
    const { snapshot } = await service().start(user, startBody({ size: 2 }));
    const creating = await receiptKeys(snapshot.sessionId, false);
    assert.equal(creating.length, 1);
    const keys = await seedResumed(user, snapshot.sessionId, present);
    await store.trimResumedReceipts(pool, user, snapshot.sessionId);
    const left = await receiptKeys(snapshot.sessionId, true);
    assert.equal(left.length, kept, `${present} present`);
    assert.deepEqual(
      left,
      keys.slice(present - kept),
      `${present} present: the newest ones stay, the oldest go`,
    );
    assert.deepEqual(
      await receiptKeys(snapshot.sessionId, false),
      creating,
      "the creating receipt is never trimmed",
    );
  }
});

it("trimResumedReceipts orders by (created_at, start_key): receipts created at one instant go by key, smallest first, whatever the plan", async () => {
  // The table is filled in an order that is neither by key nor by time, and the statement is run on the
  // plans the planner can choose: the index of the session (which can hand the rows over in key order by
  // luck, scanned backwards) and, with that index dropped inside a transaction that is rolled back, a
  // sort. The tie-break of the statement is what is observed, not the plan.
  for (const plan of ["with the index", "without the index"]) {
    const user = await newUser(pool);
    const { snapshot } = await service().start(user, startBody({ size: 2 }));
    const keys = await seedResumed(user, snapshot.sessionId, 22, { tie: true, scatter: true });
    const c = await pool.connect();
    try {
      await c.query("BEGIN");
      if (plan === "without the index") await c.query(`DROP INDEX academy_session_start_session`);
      await store.trimResumedReceipts(c, user, snapshot.sessionId);
      const left = (
        await c.query(
          `SELECT start_key FROM academy_session_start WHERE session_id = $1 AND resumed ORDER BY start_key`,
          [snapshot.sessionId],
        )
      ).rows.map((r) => r.start_key);
      await c.query("ROLLBACK");
      assert.deepEqual(left, keys.slice(3), `${plan}: the 19 greatest keys stay`);
    } finally {
      c.release();
    }
  }
  // The rolled-back drop left the index where it was.
  assert.equal(
    (await pool.query(`SELECT 1 FROM pg_indexes WHERE indexname = 'academy_session_start_session'`)).rowCount,
    1,
  );
  // Distinct instants: the newest stay, in the scattered table too.
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const keys = await seedResumed(user, snapshot.sessionId, 22, { scatter: true });
  await store.trimResumedReceipts(pool, user, snapshot.sessionId);
  assert.deepEqual(await receiptKeys(snapshot.sessionId, true), keys.slice(3));
});

it("trimResumedReceipts touches only its session: the same learner's other sessions, active and finished, and another learner keep every receipt", async () => {
  const user = await newUser(pool);
  const other = await newUser(pool);
  const first = (await service().start(user, startBody({ size: 2 }))).snapshot;
  const theirs = (await service().start(other, startBody({ size: 2 }))).snapshot;
  const item = first.currentItem.questionId;
  // Two more sessions of the same learner: one finished, one active of another course.
  const finished = await seedSession(pool, bank0, {
    userId: user,
    status: "finished",
    finishedReason: "expired",
    finishedAt: NOW,
    score: { correct: 0, denominator: 1, withdrawn: 0 },
    version: 2,
    items: [{ questionId: item, state: "pending" }],
  });
  const active = await seedSession(pool, bank0, {
    userId: user,
    courseId: "course-two",
    items: [{ questionId: item, state: "pending" }],
  });
  await seedResumed(user, first.sessionId, 25, { tag: 1 });
  const ofFinished = await seedResumed(user, finished, 25, { tag: 3 });
  const ofActive = await seedResumed(user, active, 25, { tag: 4 });
  const foreign = await seedResumed(other, theirs.sessionId, 25, { tag: 2 });
  await store.trimResumedReceipts(pool, user, first.sessionId);
  assert.equal((await receiptKeys(first.sessionId, true)).length, 19);
  assert.deepEqual(
    await receiptKeys(finished, true),
    ofFinished,
    "the learner's finished session keeps every receipt",
  );
  assert.deepEqual(await receiptKeys(active, true), ofActive, "the learner's other active session too");
  assert.deepEqual(
    await receiptKeys(theirs.sessionId, true),
    foreign,
    "another learner's receipts are untouched",
  );
  // A call with the wrong learner for the session trims nothing.
  await store.trimResumedReceipts(pool, other, first.sessionId);
  assert.equal((await receiptKeys(first.sessionId, true)).length, 19);
  // Each of the others is trimmed on its own call, to the same 19.
  await store.trimResumedReceipts(pool, user, finished);
  assert.equal((await receiptKeys(finished, true)).length, 19);
  assert.deepEqual(await receiptKeys(active, true), ofActive);
});

it("insertStartReceipt: one receipt per key, a second with the same key is the database's unique violation", async () => {
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 2 }));
  const k = nextKey();
  const write = () =>
    store.insertStartReceipt(pool, {
      userId: user,
      startKey: k,
      startHash: "e".repeat(64),
      sessionId: snapshot.sessionId,
      resumed: true,
    });
  await write();
  await assert.rejects(write(), (/** @type {any} */ e) => e.code === "23505");
  assert.equal((await store.lockStartReceipt(pool, user, k))?.receipt.resumed, true);
  assert.equal((await store.lockStartReceipt(pool, user, k))?.receipt.hash, "e".repeat(64));
});

it("insertAttempt stamps the time of the insert, not of the transaction, and records exactly the columns recordUserAttempt does", async () => {
  const user = await newUser(pool);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_sleep(0.3)");
    const id = await store.insertAttempt(c, {
      userId: user,
      questionId: "q-p-a1",
      domain: "domain-1",
      correct: true,
    });
    const row = (
      await c.query(
        `SELECT user_id, question_id, domain, correct,
                extract(epoch FROM attempted_at - now()) AS after_begin,
                attempted_at <= clock_timestamp() AS not_future
           FROM attempts WHERE id = $1`,
        [id],
      )
    ).rows[0];
    assert.equal(row.user_id, user);
    assert.deepEqual(
      [row.question_id, row.domain, row.correct, row.not_future],
      ["q-p-a1", "domain-1", true, true],
    );
    assert.ok(
      Number(row.after_begin) >= 0.25,
      `the insert time is after the sleep, got ${row.after_begin}s after the begin`,
    );
    await c.query("ROLLBACK");
    assert.equal(
      (await pool.query(`SELECT 1 FROM attempts WHERE id = $1`, [id])).rowCount,
      0,
      "it joins the transaction",
    );
  } finally {
    c.release();
  }
});

it("the copy of the latest-attempts statement is the one server/db.mjs runs, byte for byte", async () => {
  const { LATEST_ATTEMPTS_IN_SQL } = await import("../server/db.mjs");
  assert.equal(store.LATEST_ATTEMPTS_SQL, LATEST_ATTEMPTS_IN_SQL);
});
