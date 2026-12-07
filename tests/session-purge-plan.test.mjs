/**
 * Practice-session purge, the plan check of [AM-14] (issue #707, slice 1e), on the shipping migration: with
 * 100,000 sessions of which a few are purgeable and 100,000 current and 100 stale quota rows, after ANALYZE, the
 * statement by which the purge reads the owners of purgeable sessions uses `academy_session_expiry`, the one by
 * which it selects stale quota rows uses `academy_session_quota_day`, and one purge removes the stale rows under
 * its timeouts. The check is shown to fail with each index dropped (inside a transaction that is rolled back).
 *
 * Synthetic rows only, inserted in bulk by SQL. The database is a throwaway one, migrated by the repository's
 * migrations; the file skips without one, and throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createSessionService } from "../server/academy/session/service.mjs";
import * as store from "../server/academy/session/store.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { BUNDLE, NOW, bankOf, cleanBanks, clockAt, lcg } from "./helpers/session-fixture.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 4 });
  // DROP DATABASE ... WITH (FORCE) in after() ends idle clients: without a listener the 57P01 is an uncaught exception.
  for (const p of [pool]) p.on("error", () => {});
  const now = NOW.toISOString();
  await pool.query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     SELECT 'plan-u' || g, 'n', 'plan-u' || g || '@x.test', true, now(), now() FROM generate_series(1, 1000) g`,
  );
  // 100,000 sessions finished a day before NOW (thirty days of life left): none is purgeable.
  await pool.query(
    `INSERT INTO academy_session (user_id, mode, course_id, filter, status, finished_reason, version, bank_version,
        expires_at, finished_at, score_correct, score_denominator, withdrawn_count)
     SELECT 'plan-u' || u, 'practice', 'course-' || c, 'remaining', 'finished', 'completed', 3, repeat('0', 64),
            $1::timestamptz + interval '29 days', $1::timestamptz - interval '1 day', 0, 1, 0
       FROM generate_series(1, 1000) u, generate_series(1, 100) c`,
    [now],
  );
  // A few purgeable ones: finished 100 days before NOW, expired 90 days before it.
  await pool.query(
    `INSERT INTO academy_session (user_id, mode, course_id, filter, status, finished_reason, version, bank_version,
        expires_at, finished_at, score_correct, score_denominator, withdrawn_count)
     SELECT 'plan-u' || u, 'practice', 'old-' || u, 'remaining', 'finished', 'ended_by_learner', 3, repeat('0', 64),
            $1::timestamptz - interval '90 days', $1::timestamptz - interval '100 days', 0, 1, 0
       FROM generate_series(1, 5) u`,
    [now],
  );
  // 100,000 current quota rows (days from NOW's day on) and 100 stale ones (more than two UTC days old).
  await pool.query(
    `INSERT INTO academy_session_quota (user_id, day, channel, sessions, items)
     SELECT 'plan-u' || u, ($1::timestamptz)::date + d, c, 1, 1
       FROM generate_series(1, 1000) u, generate_series(0, 49) d, unnest(ARRAY['web', 'mcp']) c`,
    [now],
  );
  await pool.query(
    `INSERT INTO academy_session_quota (user_id, day, channel, sessions, items)
     SELECT 'plan-u' || u, ($1::timestamptz)::date - 40, 'web', 1, 1 FROM generate_series(1, 100) u`,
    [now],
  );
  await pool.query(`ANALYZE academy_session; ANALYZE academy_session_quota; ANALYZE "user"`);
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (name, fn) => test(name, { skip: SKIP }, fn);

/** The index names and node types of the plan of `sql`, as the planner shows them for the parameters. */
async function planOf(
  /** @type {pg.Pool | pg.PoolClient} */ db,
  /** @type {string} */ sql,
  /** @type {any[]} */ params,
) {
  const { rows } = await db.query(`EXPLAIN (FORMAT JSON) ${sql}`, params);
  /** @type {Set<string>} */
  const indexes = new Set();
  /** @type {Set<string>} */
  const nodes = new Set();
  const walk = (/** @type {any} */ n) => {
    nodes.add(n["Node Type"]);
    if (n["Index Name"]) indexes.add(n["Index Name"]);
    for (const child of n.Plans ?? []) walk(child);
  };
  walk(rows[0]["QUERY PLAN"][0].Plan);
  return { indexes, nodes };
}
/** The plan under `DROP INDEX`, which is rolled back. */
async function planWithout(
  /** @type {string} */ index,
  /** @type {string} */ sql,
  /** @type {any[]} */ params,
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`DROP INDEX ${index}`);
    return await planOf(client, sql, params);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}
const cut = store.purgeCutoffs(NOW);

it("the owners of purgeable sessions are read through academy_session_expiry on 100,000 sessions, and not without it", async () => {
  const params = [cut.retention, cut.redundant];
  const plan = await planOf(pool, store.purgeOwnersSql(false), params);
  assert.ok(
    plan.indexes.has("academy_session_expiry"),
    `plan uses ${[...plan.indexes]} (${[...plan.nodes]})`,
  );
  assert.ok(!plan.nodes.has("Seq Scan"), `no sequential scan: ${[...plan.nodes]}`);
  // With the replayed session excluded as well.
  const excluding = await planOf(pool, store.purgeOwnersSql(true), [
    ...params,
    "cccccccc-0000-4000-8000-000000000001",
  ]);
  assert.ok(excluding.indexes.has("academy_session_expiry"), `${[...excluding.indexes]}`);
  // The control: without the index the planner reads the table.
  const without = await planWithout("academy_session_expiry", store.purgeOwnersSql(false), params);
  assert.ok(!without.indexes.has("academy_session_expiry"), "dropped, so it is not in the plan");
  assert.ok(without.nodes.has("Seq Scan"), `the planner reads the table: ${[...without.nodes]}`);
});

it("the stale quota rows are selected through academy_session_quota_day on 200,000 rows, and not without it", async () => {
  const plan = await planOf(pool, store.PURGE_QUOTA_SELECT_SQL, [cut.quotaDay]);
  assert.ok(
    plan.indexes.has("academy_session_quota_day"),
    `plan uses ${[...plan.indexes]} (${[...plan.nodes]})`,
  );
  assert.ok(!plan.nodes.has("Seq Scan"), `no sequential scan: ${[...plan.nodes]}`);
  const without = await planWithout("academy_session_quota_day", store.PURGE_QUOTA_SELECT_SQL, [
    cut.quotaDay,
  ]);
  // The control: without the index the planner reads the whole table (a plan cannot name a dropped index, so
  // that alone shows nothing; the sequential scan is what the index prevents).
  assert.ok(without.nodes.has("Seq Scan"), `the planner reads the table: ${[...without.nodes]}`);
});

it("the sessions of the owners it holds are selected without a sequential scan", async () => {
  const owners = ["plan-u1", "plan-u2", "plan-u3", "plan-u4", "plan-u5"];
  const plan = await planOf(pool, store.purgeSelectSql(false), [cut.retention, cut.redundant, owners]);
  assert.ok(!plan.nodes.has("Seq Scan"), `${[...plan.nodes]}`);
});

it("one purge removes the five purgeable sessions and the 100 stale quota rows, under its timeouts", async () => {
  const svc = createSessionService({ pool, bank: bankOf(BUNDLE()), now: clockAt().now, random: lcg(1) });
  const t0 = Date.now();
  const out = await svc.purge();
  assert.deepEqual(out, { sessions: 5, quotaRows: 100 });
  assert.ok(Date.now() - t0 < 2000, "within the statement timeout of the purge");
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM academy_session`)).rows[0].n, 100000);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM academy_session_quota`)).rows[0].n, 100000);
  assert.deepEqual(await svc.purge(), { sessions: 0, quotaRows: 0 });
});
