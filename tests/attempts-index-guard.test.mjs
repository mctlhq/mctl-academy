// #674: guard for attempts_user_question_latest_idx. Unit cases use a fake query;
// the database cases run the real catalog statement against a throwaway PG and
// mutate the index (drop, mark invalid, redefine) to prove the guard goes red.
import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { registerProgressTool } from "../server/academy/progress-tool.mjs";
import {
  ATTEMPTS_INDEX_NAME,
  ATTEMPTS_INDEX_STATE_SQL,
  createAttemptsIndexGuard,
  readAttemptsIndexState,
} from "../server/academy/attempts-index.mjs";
import { startRuntimeReport } from "../server/academy/runtime-report.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";

const rows = (state) => async () => ({ rows: state === null ? [] : [{ state }] });

test("readAttemptsIndexState: only a successful empty read is absent", async () => {
  assert.equal(await readAttemptsIndexState(rows("valid")), "valid");
  assert.equal(await readAttemptsIndexState(rows("invalid")), "invalid");
  assert.equal(await readAttemptsIndexState(rows("mismatch")), "mismatch");
  assert.equal(await readAttemptsIndexState(rows(null)), "absent");
});

test("readAttemptsIndexState: a failed or malformed read is unknown, never absent or valid", async () => {
  const bad = [
    async () => {
      throw new Error("timeout");
    },
    async () => undefined,
    async () => ({}),
    async () => ({ rows: [{ state: "maybe" }] }),
    async () => ({ rows: [{}] }),
    async () => ({ rows: [{ state: "valid" }, { state: "valid" }] }),
  ];
  for (const q of bad) assert.equal(await readAttemptsIndexState(q), "unknown");
});

test("guard caches only valid, so a repair is seen at once", async () => {
  let t = 0;
  /** @type {import("../server/academy/attempts-index.mjs").AttemptsIndexState[]} */
  const seq = ["valid", "invalid", "valid", "valid"];
  let reads = 0;
  const guard = createAttemptsIndexGuard({ read: async () => seq[reads++], ttlMs: 30_000, now: () => t });
  assert.equal(await guard(), "valid");
  t = 10_000;
  assert.equal(await guard(), "valid"); // cached, no read
  assert.equal(reads, 1);
  t = 31_000;
  assert.equal(await guard(), "invalid"); // ttl over, bad state
  assert.equal(await guard(), "valid"); // not cached after invalid: repaired at once
  assert.equal(reads, 3);
});

const catalog = loadAcademyCatalog(writeGeneratedFixture());
/** @param {Record<string, any>} deps @returns {(args: any, extra: any) => Promise<any>} */
function tool(deps) {
  /** @type {any} */
  let def;
  registerProgressTool(
    /** @type {any} */ ({
      registerTool: (/** @type {any} */ _n, /** @type {any} */ _c, /** @type {any} */ h) => (def = h),
    }),
    {
      catalog,
      getUserLatestAttemptsIn: async () => [],
      ...deps,
    },
  );
  return def;
}
const auth = { authInfo: { extra: { userId: "u-1" } } };

test("tool: a non-valid index refuses before the heavy read; valid runs it; warn is rate limited", async () => {
  const lines = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (l) => lines.push(String(l));
  console.error = (l) => errs.push(String(l));
  try {
    let reads = 0;
    let state = "absent";
    let t = 0;
    const h = tool({
      getUserLatestAttemptsIn: async () => {
        reads++;
        return [];
      },
      attemptsIndexState: async () => state,
      now: () => t,
    });
    for (const s of ["absent", "invalid", "mismatch", "unknown"]) {
      state = s;
      const res = await h({ courseId: "course-one" }, auth);
      assert.equal(res.structuredContent.error.code, "progress_unavailable", s);
    }
    assert.equal(reads, 0, "the heavy statement never ran");
    assert.equal(
      lines.filter((l) => l.includes("attempts_index_not_valid")).length,
      1,
      "one warn per window",
    );
    t = 61_000;
    await h({ courseId: "course-one" }, auth);
    assert.equal(lines.filter((l) => l.includes("attempts_index_not_valid")).length, 2);
    state = "valid";
    const ok = await h({ courseId: "course-one" }, auth);
    assert.equal(ok.isError ?? false, false);
    assert.equal(reads, 1);
    // a throwing guard is unknown, not valid
    const h2 = tool({
      getUserLatestAttemptsIn: async () => [],
      attemptsIndexState: async () => {
        throw new Error("boom");
      },
    });
    assert.equal(
      (await h2({ courseId: "course-one" }, auth)).structuredContent.error.code,
      "progress_unavailable",
    );
    assert.ok(!lines.join("").includes("boom") && !errs.join("").includes("boom"));
    // no guard dependency: behaviour unchanged
    const h3 = tool({ getUserLatestAttemptsIn: async () => [] });
    assert.equal((await h3({ courseId: "course-one" }, auth)).isError ?? false, false);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
});

test("heartbeat carries attempts_index: off without auth, the state with it", async () => {
  const off = [];
  clearInterval(startRuntimeReport({ env: {}, intervalMs: 1e6, write: (l) => off.push(JSON.parse(l)) }));
  assert.equal(off[0].attempts_index, "off");
  const on = [];
  clearInterval(
    startRuntimeReport({
      env: { ACADEMY_MCP: "on", ACADEMY_MCP_AUTH: "on" },
      intervalMs: 1e6,
      write: (l) => on.push(JSON.parse(l)),
      attemptsIndexState: async () => "absent",
    }),
  );
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(on[0].attempts_index, "absent");
  assert.deepEqual(Object.keys(on[0]).slice(0, 6), [
    "level",
    "msg",
    "version",
    "mcp_on",
    "mcp_auth_on",
    "fence",
  ]);
});

const db = await createThrowawayDb();
after(() => db.drop());
const dbOpts = { skip: db.skip ?? false };

test(
  "real catalog: valid after migrations, then absent, invalid, mismatch after each mutation",
  dbOpts,
  async () => {
    await migrateMain(db.url);
    const client = new pg.Client({ connectionString: db.url });
    await client.connect();
    try {
      const q = (sql) => client.query(sql);
      assert.equal(await readAttemptsIndexState(q), "valid");
      assert.ok(ATTEMPTS_INDEX_STATE_SQL.includes(ATTEMPTS_INDEX_NAME));

      await q(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${ATTEMPTS_INDEX_NAME}'::regclass`);
      assert.equal(await readAttemptsIndexState(q), "invalid");
      await q(`UPDATE pg_index SET indisvalid = true WHERE indexrelid = '${ATTEMPTS_INDEX_NAME}'::regclass`);
      assert.equal(await readAttemptsIndexState(q), "valid");

      await q(`DROP INDEX ${ATTEMPTS_INDEX_NAME}`);
      assert.equal(await readAttemptsIndexState(q), "absent");

      await q(`CREATE INDEX ${ATTEMPTS_INDEX_NAME} ON attempts (user_id, question_id)`);
      assert.equal(await readAttemptsIndexState(q), "mismatch");

      await q(`DROP INDEX ${ATTEMPTS_INDEX_NAME}`);
      await client.query("SELECT 1");
      // a failed read (the table is gone from the search path) is unknown, not absent
      assert.equal(
        await readAttemptsIndexState(async () => {
          throw Object.assign(new Error("57014 statement timeout"), { code: "57014" });
        }),
        "unknown",
      );
    } finally {
      await client.end();
    }
  },
);

test("readAttemptsIndexState: a hung read is unknown after the deadline", async () => {
  const hung = () => new Promise(() => {});
  assert.equal(await readAttemptsIndexState(hung, 20), "unknown");
});

test("ATTEMPTS_INDEX_STATE_SQL: a NULL index definition cannot fall through to valid", () => {
  // NULL <> text is NULL and would reach ELSE 'valid'; IS DISTINCT FROM maps it to mismatch.
  assert.match(ATTEMPTS_INDEX_STATE_SQL, /pg_get_indexdef\(i\.indexrelid\) IS DISTINCT FROM format\(/);
  assert.doesNotMatch(ATTEMPTS_INDEX_STATE_SQL, /pg_get_indexdef\(i\.indexrelid\) <> /);
});

test("guard: concurrent cache misses share one read", async () => {
  let calls = 0;
  const guard = createAttemptsIndexGuard({
    read: async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 10));
      return "valid";
    },
  });
  const out = await Promise.all([guard(), guard(), guard()]);
  assert.deepEqual(out, ["valid", "valid", "valid"]);
  assert.equal(calls, 1);
});

test("heartbeat: a throwing log writer does not become an unhandled rejection", async () => {
  const seen = [];
  const onRej = (e) => seen.push(e);
  process.on("unhandledRejection", onRej);
  const timer = startRuntimeReport({
    env: { ACADEMY_MCP_AUTH: "on" },
    intervalMs: 3_600_000,
    write: () => {
      throw new Error("boom");
    },
    attemptsIndexState: async () => "valid",
  });
  await new Promise((r) => setTimeout(r, 30));
  clearInterval(timer);
  process.off("unhandledRejection", onRej);
  assert.deepEqual(seen, []);
});
