/**
 * Plans and timings of the learner-scoped attempts reads, with and without
 * attempts_user_question_latest_idx (#667). Synthetic data in a throwaway
 * database next to DATABASE_URL's; nothing else is touched.
 *
 *   DATABASE_URL=postgres://... node scripts/bench/attempts-progress-plans.mjs [heavyRows ...]
 *
 * What it does not measure: production table size and distribution, the
 * production server's hardware and settings, concurrent load, and the production
 * PostgreSQL major version. Treat the numbers as a shape comparison only.
 */
import pg from "pg";
import { createThrowawayDb, migrateMain } from "../../tests/helpers/oauth-db.mjs";
import {
  LATEST_ATTEMPTS_IN_SQL,
  LATEST_PER_QUESTION_FULL_SQL,
  LATEST_PER_QUESTION_SQL,
} from "../../server/db.mjs";

const INDEX = "attempts_user_question_latest_idx";
const heavySizes = process.argv.slice(2).map(Number).filter(Boolean);
if (heavySizes.length === 0) heavySizes.push(1_000, 10_000, 100_000);
const BACKGROUND_ROWS = 200_000;
const SCOPE_SIZE = 150;

const statements = {
  "log (old tool read)": (u) => ({
    text: `SELECT id, question_id, domain, correct, attempted_at FROM attempts WHERE user_id = $1 ORDER BY attempted_at ASC, id ASC`,
    values: [u],
  }),
  "GET /api/attempts (plain)": (u) => ({ text: LATEST_PER_QUESTION_FULL_SQL, values: [u] }),
  "GET /api/attempts": (u) => ({ text: LATEST_PER_QUESTION_SQL, values: [u] }),
  "scoped latest (new tool read)": (u, scope) => ({ text: LATEST_ATTEMPTS_IN_SQL, values: [u, scope] }),
};

const db = await createThrowawayDb();
if (db.skip) {
  console.error(`bench: ${db.skip}`);
  process.exit(1);
}
try {
  await migrateMain(db.url, "up");
  const c = new pg.Client({ connectionString: db.url });
  await c.connect();
  const [{ version }] = (await c.query("select version()")).rows;
  console.log(version);
  await c.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     select 'bench-' || g, 'n', 'bench-' || g || '@x.test', true, now(), now() from generate_series(0, 1000) g`,
  );
  await c.query(
    `insert into attempts (user_id, question_id, domain, correct, attempted_at)
     select 'bench-' || (g % 1000), 'q-' || (g % 500), 'd' || (g % 8), g % 3 = 0,
            timestamptz '2026-01-01' + make_interval(secs => g)
       from generate_series(1, $1::int) g`,
    [BACKGROUND_ROWS],
  );
  const scope = Array.from({ length: SCOPE_SIZE }, (_, i) => `q-${i * 3}`);

  for (const heavy of heavySizes) {
    const user = "bench-1000";
    await c.query(`delete from attempts where user_id = $1`, [user]);
    await c.query(
      `insert into attempts (user_id, question_id, domain, correct, attempted_at)
       select $1, 'q-' || ((g * 7) % 500), 'd' || (g % 8), g % 2 = 0,
              timestamptz '2026-02-01' + make_interval(secs => g)
         from generate_series(1, $2::int) g`,
      [user, heavy],
    );
    await c.query("VACUUM ANALYZE attempts");
    for (const withIndex of [true, false]) {
      if (!withIndex) await c.query(`drop index ${INDEX}`);
      else if (!(await c.query(`select 1 from pg_indexes where indexname = '${INDEX}'`)).rowCount) {
        await c.query(
          `create index ${INDEX} on attempts (user_id, question_id, attempted_at desc, id desc) include (correct, domain)`,
        );
        await c.query("VACUUM ANALYZE attempts");
      }
      console.log(`\n== learner with ${heavy} attempts, index ${withIndex ? "present" : "absent"}`);
      for (const [name, build] of Object.entries(statements)) {
        // The application never runs this one without the index (getUserAttempts
        // falls back to the plain statement), and it takes minutes there.
        if (!withIndex && name === "GET /api/attempts") continue;
        const q = build(user, scope);
        const runs = [];
        for (let i = 0; i < 7; i++) {
          const plan = (
            await c.query({
              text: `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q.text}`,
              values: q.values,
            })
          ).rows[0]["QUERY PLAN"][0];
          runs.push(plan);
        }
        runs.sort((a, b) => a["Execution Time"] - b["Execution Time"]);
        const plan = runs[3];
        const walk = (n, out = []) => (out.push(n), (n.Plans ?? []).forEach((p) => walk(p, out)), out);
        const nodes = walk(plan.Plan);
        const att = nodes.filter((n) => n["Relation Name"] === "attempts");
        const read = att.reduce((s, n) => s + n["Actual Rows"] * n["Actual Loops"], 0);
        const buffers = plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"];
        console.log(
          `${name.padEnd(32)} median_ms=${plan["Execution Time"].toFixed(2).padStart(9)} ` +
            `attempts_rows_read=${String(read).padStart(8)} buffers=${String(buffers).padStart(7)} ` +
            `nodes=${[...new Set(att.map((n) => n["Node Type"]))].join("+")} sort=${nodes.some((n) => n["Node Type"] === "Sort")}`,
        );
      }
    }
  }
  await c.end();
} finally {
  await db.drop();
}
