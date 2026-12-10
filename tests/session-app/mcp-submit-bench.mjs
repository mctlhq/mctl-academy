/**
 * Server time of an answer submitted over MCP through the session harness (issue #708, task 3 of slice A5a):
 * the MCP-submit variant of the T14 measurement of scripts/bench/practice-session-latency.mjs, which stays the
 * reference for the web adapter and is only imported here, never changed.
 *
 * Same fixture, same method, same arithmetic: 200,000 synthetic attempts, 15 concurrent learners, 300 warm-up
 * and 3,000 measured submits per run, five runs, p95 by nearest rank, the verdict on the median of the five (the
 * two limits are those of the web bench: 200 ms and a spread of 50 ms). What differs is the path of a request.
 * It goes through the real personal router of server/academy/mcp-me.mjs (the request guards, the body bound, the
 * era classification, one fresh server and transport per request, JSON-RPC `tools/call`, the SDK's argument
 * validation) to the harness tools of ./session-harness.mjs, and from there to the same A4 service on the app's
 * own pool of server/db.mjs, against a local PostgreSQL. The command line has no option.
 *
 * This is a LOCAL measurement, request to response with the network excluded. It does NOT include any
 * authorization step of #746, because none exists yet:
 *   - the bearer is a stub (`harness-<learner>`): no token row is read, no revocation or expiry is checked, no
 *     auth-pool query runs (the web bench reads a better-auth session on the auth pool for every request);
 *   - no `academy_oauth_lock_consent` step and no consent or scope check (the practice scopes do not exist);
 *   - no view receipt is minted or verified;
 *   - no D3 filter: the questions are synthetic, so no allowlist lookup is measured;
 *   - the limiters are in the path with limits that cannot be reached; production values are not measured;
 *   - `ACADEMY_MCP_REQUEST_LOG` is off, and the harness is mounted on its own router, not behind server/app.mjs.
 * Adding those is #746's work and will add to every figure printed here. The protocol era is the legacy one
 * (stateless JSON POST); the modern era differs in the transport only.
 *
 * The question bank is synthetic (D3): the real content bundle is built only to read how many published
 * questions the T14 fixture has, so the synthetic bank has as many; none of its text is read or loaded.
 *
 *   DATABASE_URL=postgresql://... BETTER_AUTH_SECRET=... node tests/session-app/mcp-submit-bench.mjs
 *
 * Exit status: 0 met, 1 not met or inconclusive, 2 nothing could be measured.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  BenchInterrupted,
  METHOD,
  SERVICE_LABEL,
  SESSION_LABEL,
  assertAnalyzed,
  assertThrowaway,
  countStatements,
  createStatementCounter,
  driveRun,
  largestCourse,
  planLearners,
  report,
  runRow,
  seedAttempts,
  stopOnSignal,
  trackAcquires,
} from "../../scripts/bench/practice-session-latency.mjs";
import { createThrowawayDb } from "../helpers/oauth-db.mjs";
import { createSessionHarness, tokenFor } from "./session-harness.mjs";
import { SYNTHETIC_COURSE, cleanSyntheticBanks, syntheticBank, syntheticBundle } from "./synthetic-bank.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BASE = "http://localhost:8080";
const POOL_PATIENCE_MS = 2_000;

/** The tool each bench operation calls. */
export const TOOL_OF = Object.freeze({
  start: "academy_start_session",
  get: "academy_get_session",
  submit: "academy_submit_answer",
});

/**
 * The bench's `{ status, body }` of an MCP tool result, so that the T14 drive and its refusal rule apply
 * unchanged: a tool result that is an error, a body that is not the structured content, or an HTTP status
 * other than 200 is never a sample.
 *
 * @param {number} httpStatus
 * @param {any} json the JSON-RPC response
 */
export function asBenchAnswer(httpStatus, json) {
  if (httpStatus !== 200 || json?.error || !json?.result)
    return { status: httpStatus === 200 ? 502 : httpStatus, body: null };
  const result = json.result;
  if (result.isError === true) return { status: 409, body: result.structuredContent ?? null };
  return { status: 200, body: result.structuredContent ?? null };
}

/**
 * @param {{ request: Function }} app the harness application
 * @param {number} slot the worker, for its own client address
 */
export function mcpSender(app, slot) {
  let id = 0;
  return async (
    /** @type {"start" | "get" | "submit"} */ op,
    /** @type {any} */ learner,
    /** @type {any} */ payload,
  ) => {
    const res = await app.request(`${BASE}/mcp/me`, {
      method: "POST",
      headers: {
        host: "localhost:8080",
        origin: BASE,
        authorization: `Bearer ${tokenFor(learner.id)}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": `198.51.100.${(slot % 250) + 1}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: (id += 1),
        method: "tools/call",
        params: { name: TOOL_OF[op], arguments: payload },
      }),
    });
    const text = await res.text();
    /** @type {any} */
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // A body that is not JSON is an unexpected shape: asBenchAnswer refuses it.
    }
    return asBenchAnswer(res.status, json);
  };
}

/**
 * The pool the service ran on lent at least one client to every submit of the run (the app pool only: the MCP
 * path has no auth-pool read, see the header).
 *
 * @param {{ count: number }} app
 * @param {number} submits
 */
export function assertAppPoolUsed(app, submits) {
  if (app.count < submits) {
    throw new Error(
      `the service lent ${app.count} app-pool clients to ${submits} submits: it ran on another pool`,
    );
  }
}

/** The number of published questions of the T14 fixture, read from a freshly built content bundle. */
function fixtureCounts(dir) {
  execFileSync(process.execPath, [join(ROOT, "scripts", "build-content-bundle.mjs")], {
    env: {
      ...process.env,
      ACADEMY_BUNDLE_OUT: join(dir, "web", "content-bundle.json"),
      ACADEMY_CATALOG_OUT: join(dir, "web", "course-catalog.json"),
      ACADEMY_SERVER_GENERATED_DIR: join(dir, "generated"),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  return join(dir, "generated");
}

const ms = (/** @type {number} */ n) => n.toFixed(2);

/**
 * @param {{ method?: typeof METHOD, log?: (line: string) => void }} [options] only the tests pass a method
 */
export async function measureMcp({ method = METHOD, log = console.log } = {}) {
  if (!process.env.DATABASE_URL || !process.env.BETTER_AUTH_SECRET) {
    throw new Error("DATABASE_URL and BETTER_AUTH_SECRET must be set");
  }
  const load = () => loadavg()[0].toFixed(2);
  const held = {
    /** @type {string | null} */ dir: null,
    /** @type {any} */ db: null,
    /** @type {Promise<any> | null} */ creating: null,
    /** @type {Array<{ end: () => Promise<void> }>} */ pools: [],
  };
  /** @type {Promise<void> | null} */
  let cleaning = null;
  const cleanup = () =>
    (cleaning ??= (async () => {
      await Promise.race([
        Promise.allSettled(held.pools.map((pool) => pool.end())),
        delay(POOL_PATIENCE_MS, undefined, { ref: false }),
      ]);
      if (held.dir !== null) rmSync(held.dir, { recursive: true, force: true });
      cleanSyntheticBanks();
      if (held.creating !== null) {
        const created = await held.creating.catch(() => null);
        if (created && !created.skip) held.db ??= created;
      }
      await held.db?.drop();
    })());
  /** @type {string | null} */
  let interrupted = null;
  const onSignal = (/** @type {string} */ signal) => {
    interrupted ??= signal;
    process.on("uncaughtException", () => {});
    void stopOnSignal(signal, { cleanup });
  };
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  for (const signal of signals) process.on(signal, onSignal);

  try {
    held.dir = mkdtempSync(join(tmpdir(), "academy-mcp-bench-"));
    log(`work directory: ${held.dir}`);
    const { readVerifiedArtefacts } = await import("../../server/academy/catalog.mjs");
    const { bundle, catalog } = readVerifiedArtefacts(fixtureCounts(held.dir));
    const publishedTotal = bundle.length;
    const realCourse = largestCourse(catalog);
    // Only the counts are kept; the bundle is not loaded into any service.
    const synthetic = syntheticBundle({ count: publishedTotal });
    const questions = synthetic.map((q) => ({ id: q.id, domain: q.domain }));
    const plan = planLearners(publishedTotal, method);

    held.creating = createThrowawayDb();
    const db = await held.creating;
    if (db.skip) throw new Error(db.skip);
    held.db = db;
    const throwaway = new URL(db.url).pathname.slice(1);
    log(`throwaway database: ${throwaway}`);
    process.env.DATABASE_URL = db.url;
    process.env.PUBLIC_BASE_URL = BASE;
    const { initDb, getAppPool } = await import("../../server/db.mjs");
    await initDb();
    log("migrations done");
    const appPool = getAppPool();
    if (!appPool) throw new Error("the app has no pool");
    held.pools.push(appPool);
    await assertThrowaway(throwaway, [["app", appPool]]);

    const ids = Array.from({ length: plan.total }, (_, i) => `bench-${i}`);
    await appPool.query(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       select id, 'bench', id || '@example.test', true, now(), now() from unnest($1::text[]) as id`,
      [ids],
    );
    const learners = ids.map((id) => ({ id }));
    const seeded = await seedAttempts(appPool, plan, questions, method);
    await appPool.query("ANALYZE");
    await assertAnalyzed(appPool, seeded);

    const { createSessionService } = await import("../../server/academy/session/service.mjs");
    const bank = syntheticBank(synthetic);
    const acquires = trackAcquires(appPool);
    const harness = createSessionHarness({ service: createSessionService({ pool: appPool, bank }), bank });
    let nextSlot = 0;
    const send = async (/** @type {any} */ op, /** @type {any} */ learner, /** @type {any} */ payload) => {
      learner.slot ??= nextSlot++;
      return mcpSender(harness.app, learner.slot)(op, learner, payload);
    };

    const [{ server_version: postgres }] = (await appPool.query("show server_version")).rows;
    const startLoad = load();
    log(`measuring on PostgreSQL ${postgres.split(" ")[0]}, load average ${startLoad}`);

    const runs = [];
    for (let run = 0; run < method.runs; run += 1) {
      const mine = learners.slice(run * plan.perRun, (run + 1) * plan.perRun);
      const before = load();
      const seen = acquires.count;
      const result = await driveRun({
        send,
        learners: mine,
        courseId: SYNTHETIC_COURSE,
        concurrency: method.concurrency,
        warmupSubmits: method.warmupSubmits,
        measuredSubmits: method.measuredSubmits,
        sessionsPerLearner: method.sessionsPerLearner,
        sessionSize: method.sessionSize,
        filter: method.filter,
      });
      assertAppPoolUsed({ count: acquires.count - seen }, result.issued);
      const row = runRow(result, before, load());
      runs.push(row);
      log(`run ${run + 1}: submit p95 ${ms(row.submit.p95)} ms (load ${row.before} -> ${row.after})`);
    }

    const counter = createStatementCounter();
    const counted = createSessionHarness({
      service: createSessionService({ pool: counter.wrap(appPool, SERVICE_LABEL), bank }),
      bank,
    });
    const perOp = await countStatements({
      counter,
      send: mcpSender(counted.app, 0),
      learner: learners[plan.counting],
      courseId: SYNTHETIC_COURSE,
      method,
    });

    const { result, lines, exitCode } = report({
      runs,
      perOp,
      method,
      header: [
        "",
        "LOCAL measurement of an MCP submit through the session harness; not an authorization-complete figure.",
        "Not included (none exists yet, #746): bearer verification against a token row, revocation, consent lock and",
        "scope check, view receipt, D3 filter, production limiter values, request log. See the header of",
        "tests/session-app/mcp-submit-bench.mjs.",
        `runtime: ${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`}`,
        `PostgreSQL: ${postgres.split(" ")[0]}`,
        `data: ${plan.total} learners, ${seeded} attempts; ${publishedTotal} synthetic published questions (the T14 fixture has ${publishedTotal}; its largest real course has ${realCourse.publishedQuestionCount}); machine load average (1 min) when the runs began ${startLoad}; per run below`,
        `measured course: ${SYNTHETIC_COURSE} (all ${publishedTotal} synthetic questions); sessions of ${method.sessionSize}, filter ${method.filter}; legacy protocol era, in-process request, stub bearer`,
        `per run: ${method.concurrency} workers, ${method.warmupSubmits} warm-up and ${method.measuredSubmits} measured submits; pool: app 6`,
      ],
    });
    log(
      lines
        .join("\n")
        .replace("web session read (auth pool)", `bearer check (stub, not measured; "${SESSION_LABEL}")`),
    );
    return { exitCode, result, runs, perOp, seeded, throwaway, publishedTotal };
  } catch (err) {
    if (interrupted !== null) throw new BenchInterrupted(interrupted);
    throw err;
  } finally {
    try {
      await cleanup();
    } finally {
      for (const signal of signals) process.off(signal, onSignal);
    }
  }
}

export async function main(run = measureMcp) {
  try {
    const { exitCode } = await run();
    if (exitCode !== 0 && exitCode !== 1) throw new Error("the bench ended with no verdict");
    process.exit(exitCode);
  } catch (err) {
    console.error(`mcp bench: ${/** @type {Error} */ (err).message}`);
    process.exit(err instanceof BenchInterrupted ? err.code : 2);
  }
}

/** Whether this file is the program being run (the path is resolved: macOS's /tmp is a symlink). */
export function isEntryPoint(argv1 = process.argv[1], url = import.meta.url) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(url));
  } catch {
    // A path that cannot be resolved is not proof that this is the program being run: import, do not run.
    return false;
  }
}

if (isEntryPoint()) await main();
