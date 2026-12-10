/**
 * Server time of an answer submitted over MCP through the production handler of the practice pilot (issue #746, PR5):
 * the gate is a p95 at or below 200 ms. ./mcp-submit-bench.mjs measured the harness tools before any of the pilot's
 * authorization existed; this one includes all of it, on every submit:
 *
 *   - the personal router, the real bearer verifier on a real token row, the pilot's eligibility, the step-up's and the
 *     handler's own read of the consent, the per-learner limiter;
 *   - the write transaction of the session service with the consent lock, the token re-read, the content gate and the
 *     view receipt, verified and minted;
 *   - the MCP projection and the timing line.
 *
 * The database holds 200,000 attempts of other learners (the seed of scripts/bench/practice-session-latency.mjs), and
 * the question list permits 30 of the bank's questions, as the pilot's does. The pilot is one account, so the submits
 * are sequential; nothing else runs on the database. LOCAL: in process, with no network. The production limits stay in
 * place, so the injected clock moves on two seconds at each call and to the next day when a day's sessions are used.
 *
 *   DATABASE_URL=postgresql://... node tests/session-app/mcp-pilot-submit-bench.mjs
 *
 * Exit status: 0 when the p95 of every run is at or below the limit, 1 when one is not, 2 when nothing was measured.
 */
import { randomUUID } from "node:crypto";
import { loadavg } from "node:os";
import pg from "pg";
import {
  METHOD,
  assertAnalyzed,
  nearestRank,
  nearestRankP95,
  seedAttempts,
} from "../../scripts/bench/practice-session-latency.mjs";
import { isMainModule } from "../../scripts/lib/entry-point.mjs";
import { ANSWERABLE_KEY, RECEIPT_KEY } from "../../server/academy/session/mcp-tools.mjs";
import { DAILY_CAPS } from "../../server/academy/session/policy.mjs";
import {
  BASE,
  COURSE,
  ENDPOINT,
  account,
  consent,
  createWorld,
  issue,
} from "../helpers/mcp-write-fixture.mjs";
import { createThrowawayDb, migrateMain } from "../helpers/oauth-db.mjs";
import { ERAS } from "./eras.mjs";
import { cleanSyntheticBanks, syntheticBank, syntheticBundle } from "./synthetic-bank.mjs";

const PLAN = Object.freeze({
  runs: 5,
  warmup: 30,
  measured: 300,
  size: 10,
  questions: 312,
  listed: 30,
  learners: 700,
});
const DAY_MS = 86_400_000;
const STEP_MS = 2_000;

/** One legacy `tools/call` over the stateless JSON transport; the answer is parsed inside the measured time. */
const legacyCaller = (/** @type {any} */ app, /** @type {string} */ bearer) => {
  let id = 0;
  return async (/** @type {string} */ name, /** @type {any} */ args) => {
    const res = await app.request(ENDPOINT, {
      method: "POST",
      headers: {
        host: "localhost:8080",
        origin: BASE,
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": "198.51.100.7",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: (id += 1),
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const json = await res.json();
    if (res.status !== 200 || !json.result) throw new Error(`HTTP ${res.status}: ${JSON.stringify(json)}`);
    return json.result;
  };
};

async function measure(log = console.log) {
  const db = await createThrowawayDb();
  if (db.skip) throw new Error(String(db.skip));
  /** @type {pg.Pool | undefined} */
  let pool;
  try {
    await migrateMain(db.url, "up");
    const bench = new pg.Pool({ connectionString: /** @type {string} */ (/** @type {unknown} */ (db.url)) });
    pool = bench;
    await bench.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       SELECT 'bench-' || g, 'n', 'bench-' || g || '@x.test', true, now(), now()
         FROM generate_series(0, $1::int - 1) g`,
      [PLAN.learners],
    );
    const bundle = syntheticBundle({ count: PLAN.questions });
    const questions = bundle.map((q) => ({ id: q.id, domain: q.domain }));
    await seedAttempts(bench, { total: PLAN.learners }, questions, METHOD);
    await bench.query("ANALYZE");
    await assertAnalyzed(bench, METHOD.attempts);

    const user = await account(bench);
    await consent(bench, user);
    const bearer = await issue(bench, user);
    const world = createWorld({
      pool: bench,
      user,
      bank: syntheticBank(bundle),
      permit: questions.slice(0, PLAN.listed).map((q) => q.id),
    });
    const modern = await ERAS.modern(world.app, ENDPOINT, bearer);
    const callers = {
      legacy: legacyCaller(world.app, bearer),
      modern: (/** @type {string} */ name, /** @type {any} */ args) =>
        modern.callTool({ name, arguments: args }),
    };
    let sessionsToday = 0;
    const ok = (/** @type {any} */ r) => {
      if (r.isError === true || r._meta?.[ANSWERABLE_KEY] !== true)
        throw new Error(`not a sample: ${JSON.stringify(r).slice(0, 300)}`);
      return r;
    };
    const tick = () => {
      world.clock.date = new Date(world.clock.date.getTime() + STEP_MS);
    };

    /** @param {(name: string, args: any) => Promise<any>} call @param {number} count */
    const drive = async (call, count) => {
      /** @type {number[]} */
      const samples = [];
      /** @type {any} */
      let shown = null;
      while (samples.length < count) {
        tick();
        if (!shown?.structuredContent.snapshot.currentItem) {
          if (sessionsToday === Math.min(DAILY_CAPS.mcp.sessions, DAILY_CAPS.mcp.items / PLAN.size)) {
            world.clock.date = new Date(world.clock.date.getTime() + DAY_MS);
            sessionsToday = 0;
          }
          shown = ok(
            await call("academy_start_session", {
              courseId: COURSE,
              idempotencyKey: randomUUID(),
              filter: "all",
              size: PLAN.size,
            }),
          );
          sessionsToday += shown.structuredContent.resumed ? 0 : 1;
          continue;
        }
        const s = shown.structuredContent.snapshot;
        const args = {
          sessionId: s.sessionId,
          expectedSessionVersion: s.sessionVersion,
          questionId: s.currentItem.questionId,
          questionRevision: s.currentItem.questionRevision,
          action: "answer",
          optionId: s.currentItem.options[samples.length % 4].id,
          idempotencyKey: randomUUID(),
          viewReceipt: shown._meta[RECEIPT_KEY],
        };
        const began = performance.now();
        const r = await call("academy_submit_answer", args);
        samples.push(performance.now() - began);
        shown = ok(r);
        if (r.structuredContent.replayed !== false) throw new Error("a replay is not a sample");
      }
      // A run ends on a session boundary, so that the next one never resumes a session of this one.
      if (shown.structuredContent.snapshot.currentItem) throw new Error("the run left a session open");
      return samples;
    };

    log(
      `${METHOD.attempts} attempts of ${PLAN.learners} other learners, ${PLAN.questions} questions, ${PLAN.listed} listed`,
    );
    log("| Era | Run | submit p50 ms | submit p95 ms | max ms | load before -> after |");
    log("| --- | --- | --- | --- | --- | --- |");
    /** @type {number[]} */
    const p95s = [];
    for (const era of /** @type {const} */ (["legacy", "modern"])) {
      for (let run = 1; run <= PLAN.runs; run += 1) {
        const load = loadavg()[0].toFixed(2);
        await drive(callers[era], PLAN.warmup);
        const samples = await drive(callers[era], PLAN.measured);
        const p95 = nearestRankP95(samples);
        p95s.push(p95);
        log(
          `| ${era} | ${run} | ${nearestRank(samples, 50).toFixed(2)} | ${p95.toFixed(2)} | ${Math.max(...samples).toFixed(2)} | ${load} -> ${loadavg()[0].toFixed(2)} |`,
        );
      }
    }
    await modern.close();
    const recorded = await bench.query(
      `SELECT count(*)::int AS n FROM academy_session_item i JOIN academy_session s ON s.id = i.session_id
        WHERE s.user_id = $1 AND i.answered_via = 'mcp' AND i.attempt_id IS NOT NULL`,
      [user],
    );
    const sent = 2 * PLAN.runs * (PLAN.warmup + PLAN.measured);
    if (recorded.rows[0].n !== sent) throw new Error(`${recorded.rows[0].n} answers stored, ${sent} sent`);
    const worst = Math.max(...p95s);
    const met = worst <= METHOD.limitMs;
    log(`worst p95 ${worst.toFixed(2)} ms, limit ${METHOD.limitMs} ms: ${met ? "met" : "not met"}`);
    return met;
  } finally {
    await pool?.end();
    await db.drop();
    cleanSyntheticBanks();
  }
}

if (isMainModule(import.meta.url)) {
  measure().then(
    (met) => {
      process.exitCode = met ? 0 : 1;
    },
    (err) => {
      console.error(err);
      process.exitCode = 2;
    },
  );
}
