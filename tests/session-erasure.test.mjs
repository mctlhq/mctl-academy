import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";

// T9 of the A4 proposal (issue #707), slice 1f: the clear-history transaction
// (`deleteUserAttempts`): the learner advisory lock, then the user row lock, then the
// sessions, then the attempts, in one transaction, each lock wait bounded by
// lock_timeout = 5 s, and what it answers on a lock timeout and when the account is gone
// ("Erasure"; "Implementation clarifications", items 11 and 14). Everything runs against a
// real database with real concurrent connections: the held interleavings are shown, not
// only the final state. Synthetic rows only.
//
// Not here, on purpose:
//   - slice 1e (the tasks file, "Delivery in slices", row 1e and the AM-8 note): the finish
//     behind an account deletion and the account deletion against the purge;
//   - whichever of 1e and 1f merges later: the clear against the purge itself (it needs the
//     purge of 1e and the clear of this slice);
//   - OWED TO 1f, and not built here only because they need the submit of slice 1d, which is not
//     in this branch (server/academy/session has no store.mjs and no service.mjs): "a delayed
//     retry creates no attempt" and "an account deletion cascades against a concurrent submit"
//     (T9, first line). Row 1f of the tasks file gives 1f "T9 apart from those two [of 1e]", so
//     these two are 1f's: they must be added to this file when 1d is merged, before 1f merges.
// The delete order is shown here against a purge that the test plays by hand, with plain SQL.

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;

// The numbers below are written out from the design, not read from the code under test.
const LEARNING_CLASS = 1755900000; // "Implementation clarifications", item 11
const TEST_CLASS = 777; // the test's own pause key, in no class in use

/** @type {any} */
let deleteUserAttempts;
/** @type {any} */
let ClearHistoryUnavailableError;
/** @type {any} */
let clearLearnerHistory;
/** @type {any} */
let clearLearnerHistoryOnPool;
/** @type {any} */
let recordUserAttempt;
/** @type {any} */
let app;
/** @type {any} */
let authedUser;
/** @type {pg.Client} */
let admin;
/** @type {pg.Client[]} */
const clients = [];

const connect = async (/** @type {string} */ name) => {
  const client = new pg.Client({
    connectionString: db.url,
    application_name: name,
    statement_timeout: 60_000,
  });
  await client.connect();
  clients.push(client);
  return client;
};

before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  {
    const setup = new pg.Client({ connectionString: db.url });
    await setup.connect();
    try {
      const name = (await setup.query(`select current_database() n`)).rows[0].n;
      await setup.query(`alter database "${name}" set statement_timeout = '60s'`);
    } finally {
      await setup.end();
    }
  }
  process.env.DATABASE_URL = db.url;
  await import("./helpers/client-dist-fixture.mjs");
  ({ app } = await import("../server/app.mjs"));
  ({ deleteUserAttempts, recordUserAttempt } = await import("../server/db.mjs"));
  ({ ClearHistoryUnavailableError, clearLearnerHistory, clearLearnerHistoryOnPool } =
    await import("../server/academy/session/erasure.mjs"));
  ({ authedUser } = await import("./helpers/auth-test-helper.mjs"));
  admin = await connect("erasure-admin");
  await installProbes(admin);
  await orderCascades(admin);
});

after(async () => {
  for (const client of clients) await client.end().catch(() => {});
  await db?.drop();
});

const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP, timeout: 120_000 }, fn);

// -- the test database -----------------------------------------------------------
/**
 * Objects that the shipping schema does not have, installed in this throwaway
 * database only:
 *   erasure_probe  one row per top-level DELETE statement on attempts or academy_session
 *                  (the statement that the clear sent, not the cascades and the trigger
 *                  under it), with its transaction id, its backend pid and the lock_timeout and
 *                  statement_timeout in force: the order of the two deletes, "one transaction",
 *                  "one connection", the 5 s, "no statement timeout of its own" and "no delete
 *                  statement at all" are read from it
 *   a pause        a row trigger on academy_session that waits for an advisory lock of the
 *                  test's own for the sessions of course 'pause-here': it holds the clear
 *                  between its two deletes, with no hook in the code under test
 *   a failure      a row trigger that raises the SQLSTATE that a session's course names
 *                  ('boom-57014'), for the errors that the clear must not map; its message
 *                  carries the backend pid that ran the clear
 *   a sleeper      a row trigger on attempts that sleeps 150 ms for an insert whose question id
 *                  starts with 'sleep-probe-': bystander inserts that keep the pool busy
 *   a settings log a row trigger on attempts that records the lock_timeout and the
 *                  statement_timeout in force for an insert whose question id starts with
 *                  'settings-probe-': what a query on a pooled connection sees outside a clear
 *                  and after one
 * And one setting of the database: statement_timeout = 60 s, which the shared database of the
 * platform has by default (requirements, evidence of "no statement timeout of its own"). A fresh
 * throwaway database has none, and then "the clear sets statement_timeout = 0" could not be told
 * from "the clear sets nothing".
 */
async function installProbes(client) {
  await client.query(`
    create table erasure_probe (
      seq bigserial primary key, tbl text not null, xid bigint not null,
      pid int not null, lock_timeout text not null, statement_timeout text not null);
    create sequence erasure_boom_calls;
    create function erasure_probe() returns trigger language plpgsql as $f$
    begin
      -- Only the statement that a client sent: not a cascade of an account deletion, whose
      -- top-level statement is another one, and not the trigger's own delete of the sessions.
      if pg_trigger_depth() = 1 and current_query() ~* '^\\s*delete\\s+from\\s+(attempts|academy_session)\\y' then
        insert into erasure_probe (tbl, xid, pid, lock_timeout, statement_timeout)
          values (tg_table_name, txid_current(), pg_backend_pid(), current_setting('lock_timeout'),
                  current_setting('statement_timeout'));
      end if;
      return null;
    end $f$;
    create trigger erasure_probe_sessions after delete on academy_session
      for each statement execute function erasure_probe();
    create trigger erasure_probe_attempts after delete on attempts
      for each statement execute function erasure_probe();
    create function erasure_pause() returns trigger language plpgsql as $f$
    begin
      perform pg_advisory_xact_lock(${TEST_CLASS}, 1);
      return null;
    end $f$;
    create trigger erasure_pause after delete on academy_session
      for each row when (old.course_id = 'pause-here') execute function erasure_pause();
    create function erasure_boom() returns trigger language plpgsql as $f$
    begin
      perform nextval('erasure_boom_calls');
      -- the message carries the backend pid, so that a test knows which connection failed
      raise exception 'boom %', pg_backend_pid() using errcode = substr(old.course_id, 6);
    end $f$;
    create trigger erasure_boom after delete on academy_session
      for each row when (old.course_id like 'boom-%') execute function erasure_boom();
    create function erasure_sleep() returns trigger language plpgsql as $f$
    begin
      perform pg_sleep(0.15);
      return new;
    end $f$;
    create trigger erasure_sleep before insert on attempts
      for each row when (new.question_id like 'sleep-probe-%') execute function erasure_sleep();
    create table erasure_settings_log (
      seq bigserial primary key, lock_timeout text not null, statement_timeout text not null);
    create function erasure_log_settings() returns trigger language plpgsql as $f$
    begin
      insert into erasure_settings_log (lock_timeout, statement_timeout)
        values (current_setting('lock_timeout'), current_setting('statement_timeout'));
      return new;
    end $f$;
    create trigger erasure_log_settings before insert on attempts
      for each row when (new.question_id like 'settings-probe-%') execute function erasure_log_settings();
  `);
}

/**
 * The cascades from "user" fire in the order of their trigger names, which carry object ids
 * and so are no invariant of a schema. The interleavings below need the cascade to attempts
 * ahead of those to the sessions and to the receipts ("Erasure", [AM-13]): the foreign keys of
 * the two are recreated, after the one of attempts, when the migrations left another order.
 */
async function cascadeOrder(client) {
  return (
    await client.query(
      `select c.conrelid::regclass::text as tbl
         from pg_trigger t join pg_constraint c on c.oid = t.tgconstraint
        where t.tgrelid = '"user"'::regclass and t.tgfoid = '"RI_FKey_cascade_del"'::regproc
        order by t.tgname`,
    )
  ).rows.map((r) => r.tbl);
}
async function orderCascades(client) {
  const ahead = (/** @type {string[]} */ o) =>
    o.indexOf("attempts") < o.indexOf("academy_session") &&
    o.indexOf("attempts") < o.indexOf("academy_session_start");
  if (!ahead(await cascadeOrder(client))) {
    for (const t of ["academy_session", "academy_session_start"]) {
      await client.query(`alter table ${t} drop constraint ${t}_user_id_fkey`);
      await client.query(
        `alter table ${t} add constraint ${t}_user_id_fkey foreign key (user_id) references "user"(id) on delete cascade`,
      );
    }
  }
  assert.ok(ahead(await cascadeOrder(client)), "the cascade to attempts fires first of the three");
}

// -- rows -------------------------------------------------------------------------
const uid = () => randomUUID();
const H = (/** @type {string} */ ch) => ch.repeat(64);
const DAY = 86_400_000;

async function insert(table, row, client = admin) {
  const cols = Object.keys(row);
  return (
    await client.query(
      `insert into ${table} (${cols.map((k) => `"${k}"`).join(", ")})
       values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning *`,
      cols.map((k) => row[k]),
    )
  ).rows[0];
}
async function mkUser(id = `u-${uid()}`) {
  await admin.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [id],
  );
  return id;
}
/**
 * An attempt of `userId`. The default is a correct answer in domain 'd', made now; the clear
 * deletes EVERY attempt of the learner, so the tests also use incorrect ones, other domains and old
 * ones: a delete that narrowed by any of them would leave rows behind.
 */
const mkAttempt = async (userId, over = {}) =>
  (
    await insert("attempts", {
      user_id: userId,
      question_id: `q-${uid()}`,
      domain: "d",
      correct: true,
      ...over,
    })
  ).id;
const OLD_INCORRECT = {
  domain: "other-domain",
  correct: false,
  attempted_at: new Date(Date.now() - 400 * DAY),
};
const mkSession = async (userId, over = {}) =>
  (
    await insert("academy_session", {
      user_id: userId,
      mode: "practice",
      course_id: `course-${uid().slice(0, 8)}`,
      filter: "remaining",
      status: "active",
      bank_version: H("b"),
      expires_at: new Date(Date.now() + 30 * DAY),
      ...over,
    })
  ).id;
const FINISHED = {
  status: "finished",
  finished_reason: "ended_by_learner",
  finished_at: new Date(),
  score_correct: 1,
  score_denominator: 2,
  withdrawn_count: 0,
};
let positions = 0;
const mkItem = (sessionId, over = {}) =>
  insert("academy_session_item", {
    session_id: sessionId,
    position: positions++ % 30000,
    question_id: `q-${uid()}`,
    question_revision: H("r"),
    content_mac: H("m"),
    option_order: ["a", "b", "c", "d"],
    ...over,
  });
const answered = (attemptId) => ({
  selected_option_id: "a",
  correct: true,
  attempt_id: attemptId,
  answered_at: new Date(),
  answered_via: "web",
  action_key: uid(),
  action_hash: H("h"),
});
const mkReceipt = (userId, sessionId, resumed = false) =>
  insert("academy_session_start", {
    user_id: userId,
    start_key: uid(),
    start_hash: H("s"),
    session_id: sessionId,
    resumed,
  });
const mkQuota = (userId, channel) =>
  insert("academy_session_quota", { user_id: userId, day: "2026-12-01", channel, sessions: 1, items: 10 });

async function counts(userId) {
  return (
    await admin.query(
      `select (select count(*) from attempts where user_id = $1)::int attempts,
              (select count(*) from academy_session where user_id = $1)::int sessions,
              (select count(*) from academy_session_item i join academy_session s on s.id = i.session_id
                where s.user_id = $1)::int items,
              (select count(*) from academy_session_start where user_id = $1)::int receipts,
              (select coalesce(json_agg(json_build_object('channel', channel, 'sessions', sessions, 'items', items)
                                        order by channel), '[]'::json)
                 from academy_session_quota where user_id = $1) quota,
              (select count(*) from "user" where id = $1)::int users`,
      [userId],
    )
  ).rows[0];
}
// The quota rows are compared by value, not counted: a clear that zeroed the counters would
// reset the caps of the day (line 7). mkQuota writes sessions 1 and items 10 for a channel.
const QUOTA = (/** @type {string[]} */ ...channels) =>
  channels.map((channel) => ({ channel, sessions: 1, items: 10 }));
const FULL = { attempts: 2, sessions: 4, items: 5, receipts: 2, quota: QUOTA("mcp", "web"), users: 1 };
const NOTHING_BUT_QUOTA = {
  attempts: 0,
  sessions: 0,
  items: 0,
  receipts: 0,
  quota: QUOTA("mcp", "web"),
  users: 1,
};

/**
 * A learner with two attempts (a recent correct one in domain 'd', an old incorrect one in another
 * domain) and four sessions: an active one with an answered and an
 * unanswered item and two receipts, a finished one with an answered item, an active skip-only
 * one and a finished skip-only one; and a quota row for each channel.
 */
async function fullLearner(over = {}) {
  const u = await mkUser(over.id);
  // one of each kind: a recent correct answer in 'd', and an old incorrect one in another domain
  const [a1, a2] = [await mkAttempt(u), await mkAttempt(u, OLD_INCORRECT)];
  const S1 = await mkSession(u, { course_id: over.course1 ?? "course-1" });
  await mkItem(S1, answered(a1));
  await mkItem(S1);
  await mkReceipt(u, S1, false);
  await mkReceipt(u, S1, true);
  const S2 = await mkSession(u, { course_id: "course-2", ...FINISHED, finished_reason: "completed" });
  await mkItem(S2, answered(a2));
  const S3 = await mkSession(u, { course_id: "course-3" });
  await mkItem(S3, { skipped_at: new Date() });
  const S4 = await mkSession(u, { course_id: "course-4", ...FINISHED });
  await mkItem(S4, { skipped_at: new Date() });
  await mkQuota(u, "web");
  await mkQuota(u, "mcp");
  return { u, a1, a2, sessions: [S1, S2, S3, S4] };
}

// -- concurrency helpers ---------------------------------------------------------------------
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** @template T @param {Promise<T>} p */
const settle = (p) =>
  p.then(
    (value) => ({ value, error: /** @type {any} */ (undefined) }),
    (error) => ({ value: /** @type {any} */ (undefined), error }),
  );
/** True when `p` has not settled within `ms`. */
async function stillRunning(/** @type {Promise<unknown>} */ p, ms = 400) {
  return (await Promise.race([settle(p).then(() => false), sleep(ms).then(() => true)])) === true;
}

/**
 * An open transaction on a connection of its own, holding what `take` took. `release()` ends
 * it (rollback by default); the connection is closed with the file.
 */
async function hold(/** @type {(c: pg.Client) => Promise<unknown>} */ take) {
  const client = await connect("erasure-holder");
  const pid = (await client.query(`select pg_backend_pid() pid`)).rows[0].pid;
  await client.query("BEGIN");
  await take(client);
  let ended = false;
  return {
    client,
    pid,
    release: async (commit = false) => {
      if (ended) return;
      ended = true;
      await client.query(commit ? "COMMIT" : "ROLLBACK");
    },
  };
}
const learnerLock = (/** @type {string} */ userId) => (/** @type {pg.Client} */ c) =>
  c.query(`select pg_advisory_xact_lock($1::int, hashtext($2))`, [LEARNING_CLASS, userId]);
const rowLock =
  (/** @type {string} */ sql, /** @type {unknown[]} */ params) => (/** @type {pg.Client} */ c) =>
    c.query(sql, params);

/**
 * The backends that wait for `pid`, with the statement each is running, once there is one.
 * pg_stat_activity is read as a snapshot taken a moment before pg_blocking_pids is evaluated, so
 * a backend that has just moved from one statement to the next can be listed with the old
 * statement: the answer is returned only when two reads, a moment apart, agree.
 */
async function waiters(/** @type {number} */ pid, { timeout = 10_000 } = {}) {
  const until = Date.now() + timeout;
  const read = async () =>
    (
      await admin.query(
        `select pid, query from pg_stat_activity where $1 = any(pg_blocking_pids(pid)) order by pid`,
        [pid],
      )
    ).rows;
  let previous = "";
  for (;;) {
    const rows = await read();
    const seen = JSON.stringify(rows);
    if (rows.length && seen === previous) return rows;
    previous = seen;
    if (Date.now() > until) throw new Error(`nothing stable waited for backend ${pid} within ${timeout} ms`);
    await sleep(40);
  }
}
/** Whether the learner lock of `userId` can be taken right now (and is not left taken). */
async function learnerLockFree(userId) {
  const c = await connect("erasure-trylock");
  try {
    await c.query("BEGIN");
    return (
      await c.query(`select pg_try_advisory_xact_lock($1::int, hashtext($2)) ok`, [LEARNING_CLASS, userId])
    ).rows[0].ok;
  } finally {
    await c.query("ROLLBACK").catch(() => {});
  }
}
/** The SQLSTATE of `FOR UPDATE NOWAIT` on rows matched by `where` of `table`, null when they were free. */
async function nowait(table, where, params) {
  const c = await connect("erasure-nowait");
  try {
    await c.query("BEGIN");
    await c.query(`select 1 from ${table} where ${where} for update nowait`, params);
    return null;
  } catch (err) {
    return /** @type {any} */ (err).code;
  } finally {
    await c.query("ROLLBACK").catch(() => {});
  }
}
const probe = async () =>
  (await admin.query(`select tbl, xid::text xid from erasure_probe order by seq`)).rows;
const probeDetail = async () =>
  (
    await admin.query(
      `select tbl, xid::text xid, pid, lock_timeout, statement_timeout from erasure_probe order by seq`,
    )
  ).rows;
const resetProbe = () => admin.query(`truncate erasure_probe`);

// ==================================================================================
describe("what the clear deletes, and what it leaves", () => {
  it("deletes the sessions of the learner with their items and receipts, and then every attempt, in one transaction, sessions first", async () => {
    const A = await fullLearner();
    const B = await fullLearner();
    const C = await mkUser();
    const cBefore = await counts(C);
    await resetProbe();
    assert.deepEqual(await counts(A.u), FULL);
    const deleted = await deleteUserAttempts(A.u);
    assert.equal(deleted, 2, "it answers with the number of attempts it deleted");
    assert.deepEqual(
      await counts(A.u),
      NOTHING_BUT_QUOTA,
      "the quota rows stay (line 7), and so does the user",
    );
    assert.deepEqual(await counts(B.u), FULL, "another learner's rows are all still there");
    assert.deepEqual(await counts(C), cBefore);
    const sent = await probe();
    assert.deepEqual(
      sent.map((r) => r.tbl),
      ["academy_session", "attempts"],
      "the sessions are deleted before the attempts, and nothing else is deleted from them",
    );
    assert.equal(sent[0].xid, sent[1].xid, "both deletes run in one transaction");
    // The value is pinned where it is deterministic, not by a wall-clock window: every delete of
    // the clear runs under exactly lock_timeout = 5 s (PostgreSQL reports 5000 ms as '5s').
    assert.deepEqual(
      (await probeDetail()).map((r) => r.lock_timeout),
      ["5s", "5s"],
      "each delete runs under the clear's own lock_timeout of 5 s",
    );
    // And under no statement timeout of its own ("so a large history is deleted as today"): the
    // database's 60 s, which PostgreSQL reports as '1min'. The next case compares it with a
    // pooled connection outside a clear.
    assert.deepEqual(
      (await probeDetail()).map((r) => r.statement_timeout),
      ["1min", "1min"],
      "each delete runs under the database's statement_timeout of 60 s, none of the clear's own",
    );
  });

  it("the clear sets no statement timeout of its own: its deletes run under what a pooled connection has outside a clear, the database's 60 s", async () => {
    const u = await mkUser();
    await mkAttempt(u);
    await admin.query(`truncate erasure_settings_log`);
    await recordUserAttempt({ userId: u, questionId: "settings-probe-outside", domain: "d", correct: true });
    assert.deepEqual(
      (await admin.query(`select statement_timeout from erasure_settings_log`)).rows,
      [{ statement_timeout: "1min" }],
      "the pool's connection, outside a clear, has the database's 60 s: the control reads a real setting",
    );
    await resetProbe();
    assert.equal(await deleteUserAttempts(u), 2);
    const inside = await probeDetail();
    assert.equal(inside.length, 2, "both deletes of the clear were seen");
    for (const r of inside) {
      assert.equal(r.statement_timeout, "1min", `the delete of ${r.tbl} has no statement timeout of its own`);
    }
  });

  it("a learner who has sessions with and without answers and a mock_exam row, and no attempt at all, loses every session", async () => {
    const u = await mkUser();
    const mock = await mkSession(u, { mode: "mock_exam", course_id: "course-m" });
    await mkItem(mock, {
      selected_option_id: "b",
      correct: false,
      answered_at: new Date(),
      answered_via: "web",
    });
    const skipOnly = await mkSession(u, { course_id: "course-3" });
    await mkItem(skipOnly, { skipped_at: new Date() });
    await mkReceipt(u, skipOnly);
    await mkQuota(u, "web");
    assert.deepEqual(await counts(u), {
      attempts: 0,
      sessions: 2,
      items: 2,
      receipts: 1,
      quota: QUOTA("web"),
      users: 1,
    });
    assert.equal(await deleteUserAttempts(u), 0, "no attempt was deleted");
    assert.deepEqual(await counts(u), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: QUOTA("web"),
      users: 1,
    });
  });

  it("a learner with no sessions loses the attempts; one with nothing at all gets 0 and an unchanged quota", async () => {
    const withAttempts = await mkUser();
    await mkAttempt(withAttempts);
    await mkAttempt(withAttempts, OLD_INCORRECT);
    await mkAttempt(withAttempts, { domain: "third", correct: false });
    assert.equal(await deleteUserAttempts(withAttempts), 3);
    assert.deepEqual((await counts(withAttempts)).attempts, 0);
    const empty = await mkUser();
    await mkQuota(empty, "mcp");
    assert.equal(await deleteUserAttempts(empty), 0);
    assert.deepEqual(await counts(empty), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: QUOTA("mcp"),
      users: 1,
    });
  });

  it("leaves anonymous attempts and every other learner's sessions untouched", async () => {
    const A = await fullLearner();
    const B = await fullLearner();
    await admin.query(
      `insert into attempts (user_id, question_id, domain, correct) values (null, 'q-anon', 'd', true)`,
    );
    const anon = async () =>
      (
        await admin.query(
          `select count(*)::int n from attempts where user_id is null and question_id = 'q-anon'`,
        )
      ).rows[0].n;
    assert.equal(await anon(), 1);
    await deleteUserAttempts(A.u);
    assert.equal(await anon(), 1, "the anonymous attempt is still there");
    assert.deepEqual(await counts(B.u), FULL);
  });

  it("a learner with no attempt loses every session, whatever its state: finished, expired, active, skip-only or answered", async () => {
    const u = await mkUser();
    const past = new Date(Date.now() - DAY);
    const kinds = [
      { course_id: "k-finished-skip", ...FINISHED },
      { course_id: "k-expired-active", expires_at: past },
      { course_id: "k-expired-finished", ...FINISHED, finished_reason: "expired", expires_at: past },
      { course_id: "k-active-skip" },
      { course_id: "k-active-answered", mode: "mock_exam" },
    ];
    for (const kind of kinds) {
      const id = await mkSession(u, kind);
      await mkItem(
        id,
        kind.mode === "mock_exam"
          ? { selected_option_id: "c", correct: false, answered_at: new Date(), answered_via: "web" }
          : { skipped_at: new Date() },
      );
      await mkReceipt(u, id);
    }
    await mkQuota(u, "web");
    assert.deepEqual(await counts(u), {
      attempts: 0,
      sessions: 5,
      items: 5,
      receipts: 5,
      quota: QUOTA("web"),
      users: 1,
    });
    assert.equal(await deleteUserAttempts(u), 0);
    assert.deepEqual(await counts(u), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: QUOTA("web"),
      users: 1,
    });
  });

  it("leaves a learner whose id starts or ends with the cleared id, or differs from it in case only, untouched", async () => {
    const base = `pfx-${uid()}`;
    const mine = await fullLearner({ id: base });
    const others = [
      await fullLearner({ id: `${base}-b` }),
      await fullLearner({ id: `x-${base}` }),
      await fullLearner({ id: base.toUpperCase() }),
    ];
    assert.equal(await deleteUserAttempts(mine.u), 2);
    assert.deepEqual(await counts(mine.u), NOTHING_BUT_QUOTA);
    for (const o of others) assert.deepEqual(await counts(o.u), FULL, `${o.u} is untouched`);
    // And the longest id: the others, the shorter ones included, stay.
    assert.equal(await deleteUserAttempts(others[0].u), 2);
    assert.deepEqual(await counts(others[0].u), NOTHING_BUT_QUOTA);
    assert.deepEqual(await counts(others[1].u), FULL);
    assert.deepEqual(await counts(others[2].u), FULL);
  });

  /** Bulk rows for one learner: `attempts` attempts, and `sessions` sessions with an item and a receipt each. */
  async function bulk(
    /** @type {string} */ u,
    /** @type {number} */ attempts,
    /** @type {number} */ sessions,
  ) {
    await admin.query(
      `insert into attempts (user_id, question_id, domain, correct, attempted_at)
       select $1, 'big-' || g, 'dom-' || (g % 3), g % 2 = 0, now() - (g % 5) * interval '100 days'
         from generate_series(1, $2::int) g`,
      [u, attempts],
    );
    await admin.query(
      `insert into academy_session (user_id, mode, course_id, filter, status, bank_version, expires_at)
       select $1, 'practice', 'big-' || g, 'remaining', 'active', repeat('b', 64), now() + interval '30 days'
         from generate_series(1, $2::int) g`,
      [u, sessions],
    );
    await admin.query(
      `insert into academy_session_item (session_id, position, question_id, question_revision, content_mac, option_order, skipped_at)
       select id, 0, 'q-' || course_id, repeat('r', 64), repeat('m', 64), '{a,b,c,d}', now()
         from academy_session where user_id = $1`,
      [u],
    );
    await admin.query(
      `insert into academy_session_start (user_id, start_key, start_hash, session_id, resumed)
       select $1, gen_random_uuid(), repeat('s', 64), id, false from academy_session where user_id = $1`,
      [u],
    );
    await mkQuota(u, "web");
  }

  it("a large history is deleted whole, with no cap: 10 050 attempts, and 1 050 sessions with their items and receipts", async () => {
    // The clear sets no statement timeout and no row limit "so a large history is deleted as
    // today". A delete that stopped after the first 1000, or 10 000, rows would leave rows behind.
    // Two learners, because the backstop trigger of the migration deletes every session of a
    // learner whose attempts a statement deleted: a cap on the sessions is visible only for a
    // learner who has no attempt.
    const B = await fullLearner();
    const heavy = await mkUser();
    await bulk(heavy, 10050, 3);
    assert.deepEqual(await counts(heavy), {
      attempts: 10050,
      sessions: 3,
      items: 3,
      receipts: 3,
      quota: QUOTA("web"),
      users: 1,
    });
    assert.equal(await deleteUserAttempts(heavy), 10050, "it answers with the whole number");
    assert.deepEqual(await counts(heavy), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: QUOTA("web"),
      users: 1,
    });

    const sessionsOnly = await mkUser();
    await bulk(sessionsOnly, 0, 1050);
    assert.deepEqual(await counts(sessionsOnly), {
      attempts: 0,
      sessions: 1050,
      items: 1050,
      receipts: 1050,
      quota: QUOTA("web"),
      users: 1,
    });
    assert.equal(await deleteUserAttempts(sessionsOnly), 0);
    assert.deepEqual(await counts(sessionsOnly), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: QUOTA("web"),
      users: 1,
    });
    assert.deepEqual(await counts(B.u), FULL);
  });

  it("the lock key is the id as it is: a mixed-case id waits for the lock of that exact id and not for its lower-case form", async () => {
    // Production ids of better-auth are mixed case; the session write path takes the same key,
    // hashtext(user_id), so a key derived from lower(user_id) would stop the two excluding each other.
    const A = await fullLearner({ id: `Mixed-${uid()}-CaSe` });
    assert.notEqual(A.u, A.u.toLowerCase());
    const lowerForm = await hold(learnerLock(A.u.toLowerCase()));
    const free = settle(deleteUserAttempts(A.u));
    try {
      assert.equal(
        await stillRunning(free, 1500),
        false,
        "the lock of the lower-case form is another key: the clear does not wait for it",
      );
    } finally {
      await lowerForm.release();
    }
    assert.equal((await free).error, undefined);
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);

    const B = await fullLearner({ id: `Mixed-${uid()}-CaSe` });
    const exact = await hold(learnerLock(B.u));
    const run = settle(deleteUserAttempts(B.u));
    try {
      const [w] = await waiters(exact.pid);
      assert.match(w.query, /pg_advisory_xact_lock/, "it waits for the lock of the exact id");
    } finally {
      await exact.release();
    }
    assert.equal((await run).error, undefined);
    assert.deepEqual(await counts(B.u), NOTHING_BUT_QUOTA);
  });

  it("the account is looked up by the exact id: the clear of a mixed-case id does not find the user of its lower-case form", async () => {
    const twin = `Twin-${uid()}`;
    const lowerOnly = await fullLearner({ id: twin.toLowerCase() });
    await resetProbe();
    assert.equal(await deleteUserAttempts(twin), 0, "no account of that id: nothing is deleted");
    assert.deepEqual(await probe(), [], "no delete statement was sent for an id that has no account");
    assert.deepEqual(await counts(lowerOnly.u), FULL, "the lower-case user is untouched");
  });

  it("the user row lock is on the exact id: with a mixed-case and a lower-case user, the clear of one does not lock the other's row", async () => {
    const twin = `Twin-${uid()}`;
    const A = await fullLearner({ id: twin });
    const lowerTwin = await fullLearner({ id: twin.toLowerCase() });
    // Held in the delete of the sessions, where the clear holds the user row it locked.
    const holder = await hold(
      rowLock(`select 1 from academy_session where id = $1 for update`, [A.sessions[2]]),
    );
    const run = settle(deleteUserAttempts(A.u));
    try {
      const [w] = await waiters(holder.pid);
      assert.match(w.query, /DELETE FROM academy_session/);
      assert.equal(await nowait('"user"', "id = $1", [A.u]), "55P03", "its own user row is held");
      assert.equal(await nowait('"user"', "id = $1", [lowerTwin.u]), null, "the other user's row is not");
    } finally {
      await holder.release();
    }
    assert.equal((await run).error, undefined);
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
    assert.deepEqual(await counts(lowerTwin.u), FULL);
  });

  it("an account that is gone: nothing is deleted, no delete statement is sent, and it answers 0", async () => {
    await resetProbe();
    assert.equal(await deleteUserAttempts(`gone-${uid()}`), 0);
    assert.deepEqual(await probe(), [], "no DELETE reached attempts or academy_session");
  });
});

// ==================================================================================
describe("the order of the locks, with the clear held at each", () => {
  it("waits for the learner lock first, and holds neither the user row nor anything else while it waits", async () => {
    const A = await fullLearner();
    const holder = await hold(learnerLock(A.u));
    const run = settle(deleteUserAttempts(A.u));
    try {
      const [w] = await waiters(holder.pid);
      assert.match(w.query, /pg_advisory_xact_lock/, "it waits at the learner lock");
      assert.equal(
        await nowait('"user"', "id = $1", [A.u]),
        null,
        "it holds no lock on the user row yet: an account deletion would not wait for it",
      );
      assert.equal(await nowait("academy_session", "user_id = $1", [A.u]), null);
      assert.deepEqual(await counts(A.u), FULL);
    } finally {
      await holder.release();
    }
    assert.equal((await run).error, undefined);
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  });

  it("holding the learner lock, it waits for the user row next, and holds neither session nor attempt rows", async () => {
    const A = await fullLearner();
    const holder = await hold(rowLock(`select 1 from "user" where id = $1 for update`, [A.u]));
    const run = settle(deleteUserAttempts(A.u));
    try {
      const [w] = await waiters(holder.pid);
      assert.match(w.query, /"user"/);
      assert.match(w.query, /FOR KEY SHARE/, "it waits at the user row lock");
      assert.equal(await learnerLockFree(A.u), false, "it holds the learner lock while it waits for the row");
      assert.equal(await nowait("academy_session", "user_id = $1", [A.u]), null, "no session row is locked");
      assert.equal(await nowait("attempts", "user_id = $1", [A.u]), null, "no attempt row is locked");
    } finally {
      await holder.release();
    }
    assert.equal((await run).error, undefined);
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  });

  it("holding both locks, it deletes the sessions first: it waits for a held session row before it touches an attempt", async () => {
    const A = await fullLearner();
    const holder = await hold(
      rowLock(`select 1 from academy_session where id = $1 for update`, [A.sessions[2]]),
    );
    const run = settle(deleteUserAttempts(A.u));
    try {
      const [w] = await waiters(holder.pid);
      assert.match(w.query, /DELETE FROM academy_session/, "it waits in the delete of the sessions");
      assert.equal(await learnerLockFree(A.u), false);
      assert.equal(
        await nowait('"user"', "id = $1", [A.u]),
        "55P03",
        "it holds the user row (an account deletion would wait for it)",
      );
      assert.equal(await nowait("attempts", "user_id = $1", [A.u]), null, "the attempts are not reached yet");
    } finally {
      await holder.release();
    }
    assert.equal((await run).error, undefined);
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  });

  it("deletes the attempts second: held at an attempt row, it already holds the sessions it deleted", async () => {
    const A = await fullLearner();
    const holder = await hold(rowLock(`select 1 from attempts where id = $1 for update`, [A.a1]));
    const run = settle(deleteUserAttempts(A.u));
    try {
      const [w] = await waiters(holder.pid);
      assert.match(w.query, /DELETE FROM attempts/, "it waits in the delete of the attempts");
      assert.equal(
        await nowait("academy_session", "user_id = $1", [A.u]),
        "55P03",
        "the sessions were deleted first and are still held",
      );
      assert.deepEqual(await counts(A.u), FULL, "nothing of it is visible before it commits");
    } finally {
      await holder.release();
    }
    assert.equal((await run).error, undefined);
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  });
});

// ==================================================================================
describe("each lock wait is bounded by lock_timeout of 5 s, and a timeout deletes nothing", () => {
  /** How long a lock is held from the moment its waiter is seen: more than the 5 s bound, less than a bound of 6 s. */
  const HELD_MS = 5300;
  /**
   * `held` takes what the clear has to wait for. The clear must fail with the domain error
   * after about 5 s while that is still held, roll back whole and leave the learner lock free.
   */
  async function timesOut(
    /** @type {string} */ label,
    /** @type {(A: any) => (c: pg.Client) => Promise<unknown>} */ take,
    /** @type {RegExp} */ waitingIn,
  ) {
    const A = await fullLearner();
    const holder = await hold(take(A));
    // Measured from the call, on a monotonic clock, not from the moment the waiter was seen: the
    // wait starts after the call, so a slow observation cannot eat the lower bound.
    const started = performance.now();
    const run = settle(deleteUserAttempts(A.u));
    const settledAt = run.then(() => performance.now());
    try {
      const [w] = await waiters(holder.pid);
      assert.match(w.query, waitingIn, `${label}: it waits where the case says`);
      // The lock is held for 5.3 s counted from the moment the waiter was seen, and then released.
      // The wait began before it was seen, so a wait bounded by 5 s has failed on the server
      // before the release, whatever the clients' event loops were doing; a wait bounded by more
      // than about 5.3 s (6 s, 10 s, none) is let through by the release and completes. The
      // outcome is read after the release, from the server's side, and not from a race on a timer.
      await sleep(HELD_MS);
    } finally {
      await holder.release();
    }
    const result = await run;
    const elapsed = (await settledAt) - started;
    assert.ok(
      result.error instanceof ClearHistoryUnavailableError,
      `${label}: the wait was not bounded by 5 s, it ended with ${result.error?.message ?? `the answer ${result.value}`}`,
    );
    assert.equal(result.error.code, "temporarily_unavailable");
    assert.equal(result.error.cause?.code, "55P03");
    // The lower bound is a fact: PostgreSQL raises 55P03 only after the whole 5 s of a wait, and the
    // wait began after the call (100 ms of slack for the timer). The exact value of the setting
    // for the deletes is also pinned by what the delete probe reads (first case of the file).
    assert.ok(elapsed >= 4900, `${label}: gave up after ${Math.round(elapsed)} ms, not after about 5 s`);
    assert.deepEqual(await counts(A.u), FULL, `${label}: nothing is deleted, not even the sessions`);
    assert.equal(await learnerLockFree(A.u), true, `${label}: the transaction ended, its lock is gone`);
    // And it is not poisoned: the same clear goes through once nothing is held.
    assert.equal(await deleteUserAttempts(A.u), 2);
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  }

  it("for the learner lock", () =>
    timesOut("learner lock", (A) => learnerLock(A.u), /pg_advisory_xact_lock/));
  it("for the user row", () =>
    timesOut(
      "user row",
      (A) => rowLock(`select 1 from "user" where id = $1 for update`, [A.u]),
      /FOR KEY SHARE/,
    ));
  it("for a session row, in the delete of the sessions", () =>
    timesOut(
      "session delete",
      (A) => rowLock(`select 1 from academy_session where id = $1 for update`, [A.sessions[0]]),
      /DELETE FROM academy_session/,
    ));
  it("for an item row, which the delete of the sessions reaches by cascade", () =>
    timesOut(
      "item row",
      (A) => rowLock(`select 1 from academy_session_item where session_id = $1 for update`, [A.sessions[0]]),
      /DELETE FROM academy_session/,
    ));
  it("for a receipt row, which the delete of the sessions reaches by cascade", () =>
    timesOut(
      "receipt row",
      (A) => rowLock(`select 1 from academy_session_start where user_id = $1 for update`, [A.u]),
      /DELETE FROM academy_session/,
    ));
  it("for an attempt row, in the delete of the attempts, after the sessions were deleted", () =>
    timesOut(
      "attempt delete",
      (A) => rowLock(`select 1 from attempts where id = $1 for update`, [A.a2]),
      /DELETE FROM attempts/,
    ));

  it("bounds each wait separately: two waits of 3.5 s each, 7 s in all, succeed, and no statement timeout stops them", async () => {
    const A = await fullLearner();
    const first = await hold(learnerLock(A.u));
    const second = await hold(rowLock(`select 1 from "user" where id = $1 for update`, [A.u]));
    const started = Date.now();
    const run = settle(deleteUserAttempts(A.u));
    try {
      const [w1] = await waiters(first.pid);
      assert.match(w1.query, /pg_advisory_xact_lock/);
      await sleep(3500);
      await first.release();
      const [w2] = await waiters(second.pid);
      assert.match(w2.query, /FOR KEY SHARE/, "the second wait starts when the first one ends");
      await sleep(3500);
    } finally {
      await first.release();
      await second.release();
    }
    const result = await run;
    assert.equal(result.error, undefined, result.error?.message);
    assert.equal(result.value, 2);
    assert.ok(Date.now() - started >= 6500, "it really waited about 7 s");
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  });
});

// ==================================================================================
describe("errors the design does not map stay what they are", () => {
  for (const code of ["57014", "40P01", "XX000"]) {
    it(`${code} from a delete fails the clear with that error, not with a domain answer, rolls back whole, and is not retried`, async () => {
      const u = await mkUser();
      const a = await mkAttempt(u);
      await mkItem(await mkSession(u, { course_id: `boom-${code}` }), answered(a));
      const calls = async () =>
        Number(
          (await admin.query(`select last_value, is_called from erasure_boom_calls`)).rows[0].last_value,
        );
      const before = await admin.query(`select last_value, is_called from erasure_boom_calls`);
      const was = before.rows[0].is_called ? Number(before.rows[0].last_value) : 0;
      const { error } = await settle(deleteUserAttempts(u));
      assert.ok(error, "it fails");
      assert.ok(!(error instanceof ClearHistoryUnavailableError), "it is no domain answer");
      assert.equal(error.code, code);
      assert.equal((await calls()) - was, 1, "the clear ran once: no silent retry");
      assert.deepEqual(await counts(u), {
        attempts: 1,
        sessions: 1,
        items: 1,
        receipts: 0,
        quota: [],
        users: 1,
      });
      assert.equal(await learnerLockFree(u), true);
    });
  }
});

// ==================================================================================
describe("the connection that ran the clear", () => {
  const settings = async (/** @type {pg.Client} */ c) =>
    (
      await c.query(
        `select current_setting('lock_timeout') lock_timeout, current_setting('statement_timeout') statement_timeout`,
      )
    ).rows[0];
  const alive = async (/** @type {number} */ pid) =>
    (await admin.query(`select 1 from pg_stat_activity where pid = $1`, [pid])).rowCount === 1;
  async function gone(/** @type {number} */ pid) {
    const until = Date.now() + 3000;
    while (await alive(pid)) {
      if (Date.now() > until) return false;
      await sleep(50);
    }
    return true;
  }

  it("lock_timeout is local to the transaction: unchanged on the same client after a clear that deleted, deleted nothing, or found the account gone", async () => {
    const c = await connect("erasure-settings");
    const before = await settings(c);
    assert.equal(before.lock_timeout, "0");
    const A = await fullLearner();
    const empty = await mkUser();
    for (const id of [A.u, empty, `gone-${uid()}`]) {
      await clearLearnerHistory(c, id);
      assert.deepEqual(await settings(c), before, `after the clear of ${id}`);
    }
  });

  it("through the pool: a later query on a pooled connection sees no lock_timeout and no statement_timeout of the clear", async () => {
    const u = await mkUser();
    await mkAttempt(u);
    await admin.query(`truncate erasure_settings_log`);
    assert.equal(await deleteUserAttempts(u), 1);
    // More concurrent inserts than the pool has connections: the clear's connection is among them.
    await Promise.all(
      Array.from({ length: 14 }, (_, i) =>
        recordUserAttempt({ userId: u, questionId: `settings-probe-${i}`, domain: "d", correct: true }),
      ),
    );
    const rows = (await admin.query(`select lock_timeout, statement_timeout from erasure_settings_log`)).rows;
    assert.equal(rows.length, 14);
    assert.deepEqual([...new Set(rows.map((r) => r.lock_timeout))], ["0"]);
    assert.deepEqual(
      [...new Set(rows.map((r) => r.statement_timeout))],
      ["1min"],
      "nor a statement_timeout of the clear: the database's 60 s is all a pooled connection has",
    );
  });

  it("after a failure the client is not left in an aborted transaction: it was rolled back", async () => {
    const u = await mkUser();
    await mkItem(await mkSession(u, { course_id: "boom-XX000" }));
    const c = await connect("erasure-rollback");
    const { error } = await settle(clearLearnerHistory(c, u));
    assert.equal(error?.code, "XX000");
    // Without the rollback this fails with 25P02: current transaction is aborted.
    assert.deepEqual((await c.query(`select 1 as one`)).rows, [{ one: 1 }]);
    assert.equal(await learnerLockFree(u), true);
  });

  it("through the pool: the connection of a failed clear is destroyed, and that of a completed one is kept", async () => {
    const u = await mkUser();
    await mkItem(await mkSession(u, { course_id: "boom-XX000" }));
    const { error } = await settle(deleteUserAttempts(u));
    const failedPid = Number(/boom (\d+)/.exec(error?.message ?? "")?.[1]);
    assert.ok(failedPid > 0, `the failure names its backend: ${error?.message}`);
    assert.equal(await gone(failedPid), true, "the connection that failed is closed, not put back");

    // The control: a clear that completed leaves its connection in the pool.
    const A = await fullLearner();
    const holder = await hold(learnerLock(A.u));
    const run = settle(deleteUserAttempts(A.u));
    let keptPid;
    try {
      keptPid = (await waiters(holder.pid))[0].pid;
    } finally {
      await holder.release();
    }
    assert.equal((await run).error, undefined);
    await sleep(300);
    assert.equal(await alive(keptPid), true, "the connection of a completed clear is kept");
  });
});

// ==================================================================================
describe("one dedicated connection for the whole clear, also while the pool is busy", () => {
  it("under pool load every clear runs its BEGIN, locks, both deletes and COMMIT on one backend, in one transaction, under its own lock_timeout", async () => {
    // The pool of the app has 6 connections. With the pool idle, every statement of a clear that
    // was handed the pool instead of one client would get the same idle connection (the pool
    // reuses the last one released), and the test would stay green. Under sustained traffic the
    // statements queue behind other work and spread over other connections. 12 workers insert,
    // one after the other, rows of a bystander whose trigger sleeps 150 ms: the pool's queue is
    // never empty while 8 clears run.
    const learners = [];
    for (let i = 0; i < 8; i++) learners.push(await fullLearner());
    const bystander = await mkUser();
    await resetProbe();
    let stop = false;
    let inserted = 0;
    const workers = Array.from({ length: 12 }, (_, w) =>
      settle(
        (async () => {
          for (let i = 0; !stop; i++) {
            await recordUserAttempt({
              userId: bystander,
              questionId: `sleep-probe-${w}-${i}`,
              domain: "d",
              correct: true,
            });
            inserted++;
          }
        })(),
      ),
    );
    await sleep(100); // the workers are in flight, the queue is not empty
    const results = await Promise.all(learners.map((l) => settle(deleteUserAttempts(l.u))));
    stop = true;
    const loaded = await Promise.all(workers);
    assert.deepEqual(
      loaded.filter((r) => r.error).map((r) => r.error.message),
      [],
      "the load itself ran",
    );
    assert.ok(inserted > 12, "and kept the pool busy while the clears ran");
    for (const [i, r] of results.entries()) {
      assert.equal(r.error, undefined, `clear ${i}: ${r.error?.code} ${r.error?.message}`);
      assert.equal(r.value, 2, `clear ${i}`);
      assert.deepEqual(await counts(learners[i].u), NOTHING_BUT_QUOTA, `clear ${i}`);
    }
    const sent = await probeDetail();
    assert.equal(sent.length, 16, "two delete statements per clear");
    /** @type {Map<string, typeof sent>} */
    const byXid = new Map();
    for (const row of sent) byXid.set(row.xid, [...(byXid.get(row.xid) ?? []), row]);
    assert.equal(byXid.size, 8, "each clear is one transaction: both of its deletes share a transaction id");
    for (const rows of byXid.values()) {
      assert.deepEqual(
        rows.map((r) => r.tbl),
        ["academy_session", "attempts"],
      );
      assert.equal(rows[0].pid, rows[1].pid, "and one backend");
      assert.deepEqual(
        rows.map((r) => r.lock_timeout),
        ["5s", "5s"],
        "under the clear's own lock_timeout: SET LOCAL ran on the connection of the transaction",
      );
    }
    assert.equal(
      (await admin.query(`select count(*)::int n from attempts where user_id = $1`, [bystander])).rows[0].n,
      inserted,
      "the clears did not touch the bystander",
    );
  });
});

// ==================================================================================
describe("the lock modes of the clear", () => {
  /** @type {[string, (u: string) => (c: pg.Client) => Promise<unknown>][]} */
  const holders = [
    [
      "an insert of a row that references the user (an attempt of an old pod, a start)",
      (/** @type {string} */ u) => (/** @type {pg.Client} */ c) =>
        insert("attempts", { user_id: u, question_id: `q-${uid()}`, domain: "d", correct: true }, c),
    ],
    [
      "FOR KEY SHARE on the user row",
      (u) => rowLock(`select 1 from "user" where id = $1 for key share`, [u]),
    ],
    [
      "FOR NO KEY UPDATE on the user row (an update of a column that is no key)",
      (u) => rowLock(`select 1 from "user" where id = $1 for no key update`, [u]),
    ],
  ];
  for (const [label, take] of holders) {
    it(`the user row lock does not wait for ${label}`, async () => {
      const A = await fullLearner();
      const holder = await hold(take(A.u));
      const run = settle(deleteUserAttempts(A.u));
      try {
        assert.equal(
          await stillRunning(run, 2000),
          false,
          "the clear completes while the holder still holds",
        );
      } finally {
        await holder.release();
      }
      const result = await run;
      assert.equal(result.error, undefined, `${result.error?.code} ${result.error?.message}`);
      assert.equal(result.value, 2);
      assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
    });
  }

  it("two clears of one learner run one after the other: the second waits at the learner lock behind the first", async () => {
    const A = await fullLearner();
    const holder = await hold(rowLock(`select 1 from attempts where id = $1 for update`, [A.a1]));
    const first = settle(deleteUserAttempts(A.u));
    let second;
    try {
      const [w1] = await waiters(holder.pid);
      assert.match(w1.query, /DELETE FROM attempts/, "the first clear is held in the delete of the attempts");
      second = settle(deleteUserAttempts(A.u));
      const [w2] = await waiters(w1.pid);
      assert.match(w2.query, /pg_advisory_xact_lock/, "the second clear waits at the learner lock");
    } finally {
      await holder.release();
    }
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r1.error, undefined, `${r1.error?.code} ${r1.error?.message}`);
    assert.equal(r2.error, undefined, `${r2.error?.code} ${r2.error?.message}`);
    assert.deepEqual([r1.value, r2.value], [2, 0], "the first deleted the attempts, the second found none");
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  });
});

// ==================================================================================
describe("against an account deletion, held at its worst moments", () => {
  it("an account deletion that starts between the two deletes of the clear: neither fails and nothing of the learner is left", async () => {
    const order = await cascadeOrder(admin);
    assert.ok(
      order.indexOf("attempts") < order.indexOf("academy_session") &&
        order.indexOf("attempts") < order.indexOf("academy_session_start"),
      `the cascade to attempts fires first of the three: ${order}`,
    );
    const A = await fullLearner({ course1: "pause-here" });
    // The clear is held in the trigger of its session delete: after the sessions, before the attempts.
    const pause = await hold((c) => c.query(`select pg_advisory_xact_lock($1, 1)`, [TEST_CLASS]));
    const clear = settle(deleteUserAttempts(A.u));
    const del = await connect("erasure-account-deletion");
    let deletion;
    try {
      const [w] = await waiters(pause.pid);
      assert.match(w.query, /DELETE FROM academy_session/, "held after the sessions are deleted");
      const clearPid = w.pid;
      // The account deletion as the route issues it, without the route's conflict retry.
      deletion = settle(del.query(`DELETE FROM "user" WHERE id = $1`, [A.u]));
      const [dw] = await waiters(clearPid);
      assert.match(dw.query, /DELETE FROM "user"/, "the deletion waits for the clear");
    } finally {
      await pause.release();
    }
    const [c, d] = await Promise.all([clear, deletion]);
    assert.equal(c.error, undefined, `the clear: ${c.error?.code} ${c.error?.message}`);
    assert.equal(d.error, undefined, `the account deletion: ${d.error?.code} ${d.error?.message}`);
    assert.deepEqual(await counts(A.u), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: [],
      users: 0,
    });
  });

  it("an account deletion that runs first: the clear waits for it, finds no user row, deletes nothing and completes", async () => {
    const A = await fullLearner();
    const del = await connect("erasure-account-deletion-first");
    await del.query("BEGIN");
    await del.query(`DELETE FROM "user" WHERE id = $1`, [A.u]);
    const deletionPid = (await del.query(`select pg_backend_pid() pid`)).rows[0].pid;
    await resetProbe();
    const clear = settle(deleteUserAttempts(A.u));
    try {
      const [w] = await waiters(deletionPid);
      assert.match(w.query, /FOR KEY SHARE/, "the clear waits at the user row");
      assert.equal(await learnerLockFree(A.u), false, "holding the learner lock");
    } finally {
      await del.query("COMMIT");
    }
    const result = await clear;
    assert.equal(result.error, undefined, `${result.error?.code} ${result.error?.message}`);
    assert.equal(result.value, 0, "deleted nothing and completed");
    assert.deepEqual(await probe(), [], "it sent no delete: the account is gone");
    assert.deepEqual(await counts(A.u), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: [],
      users: 0,
    });
  });
});

// ==================================================================================
describe("against a creating start and a purge, held", () => {
  it("a creating start held before its commit while the clear runs: once both have ended no session of the learner is left", async () => {
    const A = await fullLearner();
    // What a start does in its transaction: the learner lock (tried), the user row, then the insert.
    const start = await hold(async (c) => {
      const got = await c.query(`select pg_try_advisory_xact_lock($1::int, hashtext($2)) ok`, [
        LEARNING_CLASS,
        A.u,
      ]);
      assert.equal(got.rows[0].ok, true);
      await c.query(`select 1 from "user" where id = $1 for key share`, [A.u]);
      await mkSessionOn(c, A.u);
    });
    const clear = settle(deleteUserAttempts(A.u));
    try {
      const [w] = await waiters(start.pid);
      assert.match(w.query, /pg_advisory_xact_lock/, "the clear waits for the start at the learner lock");
      assert.equal(await stillRunning(clear), true, "and does not complete before the start has");
    } finally {
      await start.release(true);
    }
    const result = await clear;
    assert.equal(result.error, undefined, `${result.error?.code} ${result.error?.message}`);
    assert.equal((await counts(A.u)).sessions, 0, "the session that the start committed is gone too");
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  });

  it("a purge that holds a session of the learner with an answered item, played by hand: the sessions-first order leaves no deadlock, and the purge's own delete succeeds", async () => {
    // The purge holds sessions without the learner lock (AM-13). Its delete of a session reaches
    // the items; a clear that deleted the attempts first would reach the same items through
    // attempt_id and then wait in its trigger for that session: a cycle.
    const A = await fullLearner();
    const purge = await hold(
      rowLock(`select 1 from academy_session where id = $1 for update`, [A.sessions[0]]),
    );
    const clear = settle(deleteUserAttempts(A.u));
    let purged;
    try {
      const [w] = await waiters(purge.pid);
      assert.match(
        w.query,
        /DELETE FROM academy_session/,
        `the clear waits for the session, its first delete (waiting in: ${w.query})`,
      );
      // The purge goes on while the clear waits: its delete of the session cascades to the items.
      purged = await settle(purge.client.query(`delete from academy_session where id = $1`, [A.sessions[0]]));
    } finally {
      await purge.release(true);
    }
    assert.equal(purged.error, undefined, `the purge: ${purged.error?.code} ${purged.error?.message}`);
    const result = await clear;
    assert.equal(result.error, undefined, `the clear: ${result.error?.code} ${result.error?.message}`);
    assert.deepEqual(await counts(A.u), NOTHING_BUT_QUOTA);
  });
});

// ==================================================================================
// The reverted controls, played by hand with plain SQL on real connections: the same
// interleavings as above, with the clear written the way the design says it must NOT be. They
// show that this schema, these cascades and these interleavings do fail when the fix is absent,
// so that the green cases above are no vacuous pass ("Erasure", [AM-4], [AM-13]).
describe("reverted controls: the interleavings fail without the user row lock and without the delete order", () => {
  it("[AM-4] a clear without the user row lock, held between its two deletes, deadlocks with an account deletion that starts then: 40P01 on one of the two", async () => {
    const A = await fullLearner();
    const clear = await connect("erasure-control-clear");
    const clearPid = (await clear.query(`select pg_backend_pid() pid`)).rows[0].pid;
    await clear.query("BEGIN");
    await clear.query(`SET LOCAL lock_timeout = '5s'`);
    await learnerLock(A.u)(clear);
    await clear.query(`DELETE FROM academy_session WHERE user_id = $1`, [A.u]);
    // The account deletion, without the route's conflict retry, goes on at once: nothing of the
    // clear stands in its way before the cascades, and its cascade to the sessions waits for the clear.
    const del = await connect("erasure-control-deletion");
    const deletion = settle(del.query(`DELETE FROM "user" WHERE id = $1`, [A.u]));
    await waiters(clearPid);
    const rest = settle(clear.query(`DELETE FROM attempts WHERE user_id = $1`, [A.u]));
    const [c, d] = await Promise.all([rest, deletion]);
    await clear.query("ROLLBACK").catch(() => {});
    const codes = [c.error?.code, d.error?.code];
    assert.equal(codes.filter((code) => code === "40P01").length, 1, `exactly one deadlock: ${codes}`);
    assert.equal(codes.filter((code) => code === undefined).length, 1, `the other one succeeded: ${codes}`);
  });

  it("[AM-13] a clear that deletes the attempts first, against a purge that holds a session of the learner: 40P01 or 55P03 on one of the two", async () => {
    const A = await fullLearner();
    const purge = await connect("erasure-control-purge");
    await purge.query("BEGIN");
    await purge.query(`SET LOCAL lock_timeout = '1s'`); // the purge's own, as designed
    await purge.query(`select 1 from academy_session where id = $1 for update`, [A.sessions[0]]);
    const purgePid = (await purge.query(`select pg_backend_pid() pid`)).rows[0].pid;
    const clear = await connect("erasure-control-clear-attempts-first");
    await clear.query("BEGIN");
    await clear.query(`SET LOCAL lock_timeout = '5s'`);
    await learnerLock(A.u)(clear);
    await clear.query(`select 1 from "user" where id = $1 for key share`, [A.u]);
    const attempts = settle(clear.query(`DELETE FROM attempts WHERE user_id = $1`, [A.u]));
    await waiters(purgePid); // the clear's trigger waits for the session that the purge holds
    const purged = settle(purge.query(`delete from academy_session where id = $1`, [A.sessions[0]]));
    const [c, p] = await Promise.all([attempts, purged]);
    await purge.query("ROLLBACK").catch(() => {});
    await clear.query("ROLLBACK").catch(() => {});
    const failed = [c.error?.code, p.error?.code].filter(Boolean);
    assert.equal(failed.length, 1, `an error on exactly one of the two: ${failed}`);
    assert.ok(["40P01", "55P03"].includes(failed[0]), `40P01 or 55P03: ${failed}`);
  });
});

async function mkSessionOn(/** @type {pg.Client} */ c, /** @type {string} */ userId) {
  await insert(
    "academy_session",
    {
      user_id: userId,
      mode: "practice",
      course_id: `course-${uid().slice(0, 8)}`,
      filter: "remaining",
      status: "active",
      bank_version: H("b"),
      expires_at: new Date(Date.now() + 30 * DAY),
    },
    c,
  );
}

// ==================================================================================
describe("the route: Clear history over HTTP", () => {
  const ask = (/** @type {string} */ cookie) =>
    app.request("/api/attempts", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "http://localhost" },
    });

  it("answers 200 {success:true} when it completes, and the sessions are gone with the attempts", async () => {
    const { cookie, userId } = await authedUser({ githubLogin: `erasure-route-${uid()}` });
    const A = await fullLearner();
    // The learner of the cookie: the same shape of rows.
    const a = await mkAttempt(userId);
    const s = await mkSession(userId);
    await mkItem(s, answered(a));
    await mkReceipt(userId, s);
    const res = await ask(cookie);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true });
    assert.deepEqual(await counts(userId), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: [],
      users: 1,
    });
    assert.deepEqual(await counts(A.u), FULL);
  });

  it("answers 503 temporarily_unavailable when a lock wait times out, deletes nothing, and then 200 once nothing is held", async () => {
    const { cookie, userId } = await authedUser({ githubLogin: `erasure-route-503-${uid()}` });
    const a = await mkAttempt(userId);
    const s = await mkSession(userId);
    await mkItem(s, answered(a));
    const holder = await hold(learnerLock(userId));
    let res;
    try {
      res = await ask(cookie);
    } finally {
      await holder.release();
    }
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "temporarily_unavailable" });
    assert.deepEqual(await counts(userId), {
      attempts: 1,
      sessions: 1,
      items: 1,
      receipts: 0,
      quota: [],
      users: 1,
    });
    const again = await ask(cookie);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), { success: true });
    assert.deepEqual((await counts(userId)).attempts, 0);
  });

  it("answers the 500 of today's error handler for a database error the design does not map", async () => {
    const { cookie, userId } = await authedUser({ githubLogin: `erasure-route-500-${uid()}` });
    const a = await mkAttempt(userId);
    await mkItem(await mkSession(userId, { course_id: "boom-XX000" }), answered(a));
    const res = await ask(cookie);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "Internal server error" });
    assert.deepEqual((await counts(userId)).attempts, 1, "nothing was deleted");
  });

  it("is still refused without a session (401) and across origins (403), and deletes nothing", async () => {
    const { cookie, userId } = await authedUser({ githubLogin: `erasure-route-auth-${uid()}` });
    await mkAttempt(userId);
    assert.equal((await app.request("/api/attempts", { method: "DELETE" })).status, 401);
    const cross = await app.request("/api/attempts", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "https://attacker.example" },
    });
    assert.equal(cross.status, 403);
    assert.deepEqual((await counts(userId)).attempts, 1);
  });
});

// ==================================================================================
describe("a connection that the server ends under the lent client of a clear", () => {
  // pg emits 'error' on a lent client whose socket ends while no query is in flight, and a client with no
  // listener turns that into an uncaught exception: the pod would die on a database restart. `killBefore`
  // ends the backend of the lent connection just before its nth statement (BEGIN is 1).
  function killingPool(/** @type {pg.Pool} */ real, /** @type {number} */ killBefore) {
    const seen = { statements: 0, destroyed: /** @type {unknown[]} */ ([]) };
    return {
      seen,
      connect: async () => {
        const client = /** @type {any} */ (await real.connect());
        const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const original = client.query;
        const release = client.release;
        let n = 0;
        // The lent client is the real one, so that its 'error' events are the real ones; its `query` and
        // `release` are put back when it goes back to the pool.
        client.query = async (/** @type {any[]} */ ...args) => {
          n += 1;
          seen.statements = n;
          if (n === killBefore) {
            const ended = new Promise((resolve) => client.once("end", resolve));
            await admin.query("SELECT pg_terminate_backend($1)", [pid]);
            await Promise.race([ended, sleep(3000)]);
          }
          return original.apply(client, args);
        };
        client.release = (/** @type {any} */ err) => {
          client.query = original;
          client.release = release;
          seen.destroyed.push(err);
          return release.call(client, err);
        };
        return client;
      },
    };
  }

  it("rejects at every statement, deletes nothing, raises no unhandled error event, and destroys the connection", async () => {
    const victims = new pg.Pool({ connectionString: db.url, max: 2, application_name: "erasure-victim" });
    victims.on("error", () => {});
    const uncaught = /** @type {unknown[]} */ ([]);
    const onUncaught = (/** @type {unknown} */ e) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      // A clear of a learner with an account: BEGIN, SET LOCAL, the learner lock, the user row, two deletes,
      // COMMIT, that is 7 statements, each a kill point.
      const dry = killingPool(victims, 0);
      const probe = await fullLearner();
      assert.equal(await clearLearnerHistoryOnPool(dry, probe.u), 2);
      assert.equal(dry.seen.statements, 7);
      for (let at = 1; at <= 7; at += 1) {
        const A = await fullLearner();
        const before = await counts(A.u);
        const pool = killingPool(victims, at);
        const outcome = await settle(clearLearnerHistoryOnPool(pool, A.u));
        assert.ok(outcome.error, `backend ended before statement ${at}: the clear rejected`);
        assert.deepEqual(await counts(A.u), before, `before statement ${at}: nothing deleted`);
        assert.equal(pool.seen.destroyed.length, 1);
        assert.ok(pool.seen.destroyed[0], `before statement ${at}: the connection is destroyed, not reused`);
        assert.deepEqual(uncaught, [], `before statement ${at}: no unhandled 'error' event`);
      }
      // The pool is usable after all of it: the destroyed connections were not handed out again.
      const B = await fullLearner();
      assert.equal(await clearLearnerHistoryOnPool(victims, B.u), 2);
    } finally {
      process.off("uncaughtException", onUncaught);
      await victims.end();
    }
  });

  it("the advisory lock class of the clear is the one of the session store", async () => {
    const store = await import("../server/academy/session/store.mjs");
    assert.equal(store.LEARNING_LOCK_CLASS, LEARNING_CLASS);
    assert.equal((await import("../server/academy/session/erasure.mjs")).LEARNING_LOCK_CLASS, LEARNING_CLASS);
  });
});
