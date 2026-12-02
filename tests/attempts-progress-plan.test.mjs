import { test, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// #667 (G1b-B2): the progress read is bounded by the scope, not by the learner's
// history, and it is served by attempts_user_question_latest_idx. The plans are
// those of the statement the application runs, on synthetic data, after ANALYZE,
// with the planner's settings untouched.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = () => {};

const { initDb, getUserLatestAttemptsIn, LATEST_ATTEMPTS_IN_SQL } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const admin = db.skip ? null : new pg.Client({ connectionString: db.url, statement_timeout: 120_000 });
await admin?.connect();

after(async () => {
  await admin?.end();
  // initDb's pool is closed with the process; the database is dropped here.
  await db.drop();
});

const INDEX = "attempts_user_question_latest_idx";
const opt = { skip: db.skip ?? false, timeout: 180_000 };

/** Every plan node, depth first. */
function nodes(plan, out = []) {
  out.push(plan);
  for (const child of plan.Plans ?? []) nodes(child, out);
  return out;
}
const onAttempts = (plan) => nodes(plan).filter((n) => n["Relation Name"] === "attempts");
const rowsRead = (plan) => onAttempts(plan).reduce((sum, n) => sum + n["Actual Rows"] * n["Actual Loops"], 0);

const explain = async (userId, ids, analyze) =>
  (
    await admin.query(
      `EXPLAIN (${analyze ? "ANALYZE, " : ""}FORMAT JSON) ${LATEST_ATTEMPTS_IN_SQL}`
        .replace(/\$1/g, `'${userId}'`)
        .replace(/\$2/g, `ARRAY[${ids.map((i) => `'${i}'`).join(",")}]::text[]`),
    )
  ).rows[0]["QUERY PLAN"][0].Plan;

let seeded;
async function seed() {
  if (seeded) return seeded;
  // 300 learners of 200 attempts, and one learner of 10,000 attempts over five questions.
  await admin.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     select 'plan-' || g, 'n', 'plan-' || g || '@x.test', true, now(), now() from generate_series(0, 300) g`,
  );
  await admin.query(
    `insert into attempts (user_id, question_id, domain, correct, attempted_at)
     select 'plan-' || (g % 300), 'q-' || (g % 200), 'd' || (g % 4), g % 3 = 0,
            timestamptz '2026-01-01' + make_interval(secs => g)
       from generate_series(1, 60000) g`,
  );
  await admin.query(
    `insert into attempts (user_id, question_id, domain, correct, attempted_at)
     select 'plan-300', 'heavy-' || (g % 5), 'd0', g % 2 = 0, timestamptz '2026-02-01' + make_interval(secs => g)
       from generate_series(1, 10000) g`,
  );
  await admin.query("ANALYZE attempts");
  seeded = { scope: Array.from({ length: 40 }, (_, i) => (i < 5 ? `heavy-${i}` : `unanswered-${i}`)) };
  return seeded;
}

test("T5 the scoped read uses the covering index and never scans attempts", opt, async () => {
  const { scope } = await seed();
  const total = (await admin.query("select count(*)::int n from attempts")).rows[0].n;
  assert.ok(total >= 50_000, `enough rows to make a sequential scan unattractive: ${total}`);
  const plan = await explain("plan-300", scope, false);
  const scans = onAttempts(plan);
  assert.ok(scans.length > 0);
  assert.deepEqual(
    scans.map((n) => n["Node Type"]).filter((t) => t === "Seq Scan"),
    [],
    "no Seq Scan on attempts",
  );
  for (const n of scans) assert.equal(n["Index Name"], INDEX, n["Node Type"]);
  // The index order is the order of the rule: nothing is sorted under the Limit
  // that picks the latest row, and the index is walked forwards.
  const sortedUnderLimit = nodes(plan)
    .filter((n) => n["Node Type"] === "Limit")
    .flatMap((n) => nodes(n).slice(1))
    .filter((n) => n["Node Type"] === "Sort");
  assert.deepEqual(sortedUnderLimit, [], "no Sort under the Limit");
  for (const n of scans) assert.equal(n["Scan Direction"], "Forward");
  assert.ok(!JSON.stringify(plan).includes("Seq Scan"));
});

test("T6 the read returns at most one row per scope question and reads at most that many", opt, async () => {
  const { scope } = await seed();
  assert.equal(
    (await admin.query(`select count(*)::int n from attempts where user_id = 'plan-300'`)).rows[0].n,
    10000,
  );
  const rows = await getUserLatestAttemptsIn("plan-300", scope);
  assert.equal(rows.length, 5, "the five answered questions, nothing for the unanswered ones");
  assert.ok(rows.length <= scope.length);

  const plan = await explain("plan-300", scope, true);
  assert.ok(
    rowsRead(plan) <= scope.length,
    `attempts rows read: ${rowsRead(plan)} for a scope of ${scope.length}`,
  );

  // The same read without the index is not bounded: the test can tell the two apart.
  await admin.query(`drop index ${INDEX}`);
  try {
    const unindexed = await explain("plan-300", scope, true);
    assert.ok(rowsRead(unindexed) > scope.length, `without the index: ${rowsRead(unindexed)} rows read`);
  } finally {
    await admin.query(
      `create index ${INDEX} on attempts (user_id, question_id, attempted_at desc, id desc) include (correct, domain)`,
    );
    await admin.query("ANALYZE attempts");
  }
});

test("T6 equal-timestamp ties resolve to the greatest id with and without the index", opt, async () => {
  await seed();
  const user = "plan-tie";
  await admin.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [user],
  );
  // Five questions of 20 rows sharing one instant. The row with the greatest id
  // is the only correct one; heap order is ascending id for even questions and
  // descending for odd ones, so an unspecified tie-break is wrong for half.
  for (let q = 0; q < 5; q++) {
    const { rows } = await admin.query(
      `select gen_random_uuid() id from generate_series(1, 20) order by 1 ${q % 2 === 0 ? "asc" : "desc"}`,
    );
    const max = rows.map((r) => r.id).reduce((m, id) => (id > m ? id : m));
    for (const { id } of rows) {
      await admin.query(
        `insert into attempts (id, user_id, question_id, domain, correct, attempted_at)
         values ($1, $2, $3, 'd0', $4, timestamptz '2026-03-01')`,
        [id, user, `tie-${q}`, id === max],
      );
    }
  }
  const ids = [0, 1, 2, 3, 4].map((q) => `tie-${q}`);
  const read = async () => (await getUserLatestAttemptsIn(user, ids)).map((r) => [r.questionId, r.correct]);
  const expected = ids.map((id) => [id, true]);
  assert.deepEqual(await read(), expected, "with the index");
  await admin.query(`drop index ${INDEX}`);
  try {
    assert.deepEqual(await read(), expected, "without the index");
  } finally {
    await admin.query(
      `create index ${INDEX} on attempts (user_id, question_id, attempted_at desc, id desc) include (correct, domain)`,
    );
    await admin.query("ANALYZE attempts");
  }
});
