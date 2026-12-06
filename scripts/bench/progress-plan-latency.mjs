/**
 * Server p95 of academy_get_progress with the study plan of the dashboard card
 * off and on (#712 task 6), by the method the proposal fixed before measuring:
 *
 * - the in-process personal MCP app (real bearer verifier, attempt read and
 *   index guard) against a local PostgreSQL, rate limits raised only through
 *   the injected `limits` of that app;
 * - synthetic data: 100 learners, each with three attempts on every published
 *   question of every course, then ANALYZE;
 * - one measured learner and the course with most published questions,
 *   concurrency 1; per run 200 discarded warm-up calls and 2000 measured ones;
 * - five runs per flag state, alternating off and on, the dashboard on in both;
 * - p95 by nearest rank per run; the compared value is the median of the five.
 *
 * Met: the median with the plan is at most 200 ms and at most 10 ms above the
 * median without it. If the five p95 values without the plan differ among
 * themselves by more than 10 ms, the result is inconclusive and counts as not
 * met. None of these numbers can be changed from outside.
 *
 *   DATABASE_URL=postgresql://... BETTER_AUTH_SECRET=... \
 *     bun scripts/bench/progress-plan-latency.mjs [legacy|modern]
 *
 * The database of DATABASE_URL is not written to: a throwaway one is created
 * next to it (the user needs CREATEDB, and the role academy_readonly has to
 * exist) and dropped at the end. The argument is the protocol era of the
 * measured calls, `legacy` by default. Exit status: 0 met, 1 not met or
 * inconclusive, 2 nothing could be measured.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const METHOD = Object.freeze({
  learners: 100,
  attemptsPerQuestion: 3,
  warmupCalls: 200,
  measuredCalls: 2000,
  runsPerState: 5,
  limitMs: 200,
  addedMs: 10,
  spreadMs: 10,
});

/** @param {number[]} values */
const ascending = (values) => {
  if (values.length === 0 || !values.every(Number.isFinite)) throw new Error("no usable samples");
  return [...values].sort((a, b) => a - b);
};

/**
 * The 95th percentile by nearest rank: the smallest sample with at least 95 per
 * cent of the samples at or below it.
 *
 * @param {number[]} samples
 */
export function nearestRankP95(samples) {
  const sorted = ascending(samples);
  return sorted[Math.ceil((95 * sorted.length) / 100) - 1];
}

/** @param {number[]} values */
export function median(values) {
  const sorted = ascending(values);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The verdict on the p95 values of all runs, in milliseconds. A missing run is
 * an error, never a verdict.
 *
 * @param {number[]} off one p95 per run without the plan
 * @param {number[]} on one p95 per run with it
 */
export function judge(off, on) {
  if (off.length !== METHOD.runsPerState || on.length !== METHOD.runsPerState) {
    throw new Error(`${METHOD.runsPerState} runs of each state are needed`);
  }
  const sorted = ascending(off);
  const spread = sorted[sorted.length - 1] - sorted[0];
  const offMedian = median(off);
  const onMedian = median(on);
  const added = onMedian - offMedian;
  /** @type {"met" | "not_met" | "inconclusive"} */
  let verdict = onMedian <= METHOD.limitMs && added <= METHOD.addedMs ? "met" : "not_met";
  if (spread > METHOD.spreadMs) verdict = "inconclusive";
  return { offMedian, onMedian, added, spread, verdict };
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BASE = "http://localhost:8080";
const MODERN = "2026-07-28";
const PLAN_KEY = "ai.mctl.academy/plan";

/** The eligible bundle and course catalogue of content/, as the image builds them. */
function buildCatalogue(dir) {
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

/** @param {"legacy" | "modern"} era */
async function measure(era) {
  if (!process.env.DATABASE_URL || !process.env.BETTER_AUTH_SECRET) {
    throw new Error("DATABASE_URL and BETTER_AUTH_SECRET must be set");
  }
  const { createThrowawayDb, insertGrant } = await import("../../tests/helpers/oauth-db.mjs");
  const { FENCE_SQL } = await import("../../tests/helpers/oauth-fence-stamp.mjs");
  const dir = mkdtempSync(join(tmpdir(), "academy-bench-"));
  let db;
  let authPool;
  // From here on a failed run removes what it created.
  try {
    const generated = buildCatalogue(dir);
    db = await createThrowawayDb();
    if (db.skip) throw new Error(db.skip);
    // Before the server modules: their pools read it.
    process.env.DATABASE_URL = db.url;
    const { Hono } = await import("hono");
    const { initDb, getUserLatestAttemptsIn, getAttemptsIndexState } = await import("../../server/db.mjs");
    ({ authPool } = await import("../../server/auth.mjs"));
    const { loadAcademyCatalog } = await import("../../server/academy/catalog.mjs");
    const { mountPersonalMcp } = await import("../../server/academy/mcp-me.mjs");
    const { createBearerVerifier, hashBearer } = await import("../../server/academy/bearer.mjs");
    const { createAttemptsIndexGuard } = await import("../../server/academy/attempts-index.mjs");
    const { MCP_AUTH_INVARIANTS, MCP_ME_PATH } = await import("../../server/academy/mcp-auth.mjs");
    await initDb();

    const catalog = loadAcademyCatalog(generated);
    const courses = catalog.listCourses().courses;
    const questions = courses.flatMap((c) => catalog.progressScope(c.id).questions);
    const course = courses.reduce((a, b) => (b.publishedQuestionCount > a.publishedQuestionCount ? b : a));

    await authPool.query(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       select 'bench-' || g, 'bench', 'bench-' || g || '@example.test', true, now(), now()
         from generate_series(1, $1::int) g`,
      [METHOD.learners],
    );
    // Interleaved by time, as a log written by many learners is.
    const inserted = await authPool.query(
      `insert into attempts (user_id, question_id, domain, correct, attempted_at)
       select 'bench-' || u, q.id, q.domain, (u + q.n + k) % 3 = 0,
              timestamptz '2026-01-01' + make_interval(days => k, secs => q.n)
         from generate_series(1, $3::int) u
        cross join unnest($1::text[], $2::text[]) with ordinality as q(id, domain, n)
        cross join generate_series(1, $4::int) k
        order by k, q.n, u`,
      [
        questions.map((q) => q.id),
        questions.map((q) => q.domain),
        METHOD.learners,
        METHOD.attemptsPerQuestion,
      ],
    );
    const expected = METHOD.learners * METHOD.attemptsPerQuestion * questions.length;
    if (inserted.rowCount !== expected) throw new Error(`seeded ${inserted.rowCount} rows, not ${expected}`);
    await authPool.query("ANALYZE");

    // One long-lived synthetic token of one learner.
    const userId = `bench-${Math.ceil(METHOD.learners / 2)}`;
    const clientId = "bench-client";
    const resource = `${BASE}${MCP_ME_PATH}`;
    const scopes = JSON.stringify([MCP_AUTH_INVARIANTS.requiredScope]);
    const bearer = `bench${randomBytes(24).toString("hex")}`;
    await authPool.query(
      `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", scopes, "createdAt", "updatedAt")
       values ($1, $1, '["http://127.0.0.1:9/cb"]', 'none', $2, now(), now())`,
      [clientId, scopes],
    );
    await authPool.query(
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
       values ($1, $2, $3, $4, now(), now(), ${FENCE_SQL})`,
      [randomUUID(), clientId, userId, scopes],
    );
    await authPool.query(
      `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", resources, "expiresAt",
         "createdAt", revoked, scopes)
       values ($1, $2, $3, $4, $5, $6, now() + interval '1 day', now(), null, $7)`,
      [
        randomUUID(),
        hashBearer(bearer),
        clientId,
        userId,
        await insertGrant(authPool, userId, clientId),
        JSON.stringify([resource]),
        scopes,
      ],
    );

    const unlimited = Number.MAX_SAFE_INTEGER;
    const application = (plan) => {
      const app = new Hono();
      mountPersonalMcp(app, {
        config: { publicBaseUrl: BASE, authBaseUrl: BASE, issuerOrigin: BASE, resource },
        verifier: createBearerVerifier({ pool: authPool, resource }),
        asServerMetadata: async () => ({}),
        catalog,
        getUserLatestAttemptsIn,
        attemptsIndexState: createAttemptsIndexGuard({ read: getAttemptsIndexState }),
        dashboard: true,
        plan,
        limits: { ipMax: unlimited, tokenMax: unlimited },
      });
      return app;
    };

    const modern = era === "modern";
    const params = { name: "academy_get_progress", arguments: { courseId: course.id } };
    const envelope = {
      "io.modelcontextprotocol/protocolVersion": MODERN,
      "io.modelcontextprotocol/clientInfo": { name: "bench", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const init = {
      method: "POST",
      headers: {
        host: "localhost:8080",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": "198.51.100.1",
        authorization: `Bearer ${bearer}`,
        ...(modern
          ? { "mcp-protocol-version": MODERN, "mcp-method": "tools/call", "mcp-name": params.name }
          : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: modern ? { ...params, _meta: envelope } : params,
      }),
    };

    /** One timed call. An answer other than the expected one ends the run: it is not a sample. */
    async function call(app, plan) {
      const start = performance.now();
      const res = await app.request(`${BASE}${MCP_ME_PATH}`, init);
      const text = await res.text();
      const ms = performance.now() - start;
      const result = res.status === 200 ? JSON.parse(text).result : undefined;
      const usable =
        result !== undefined &&
        !result.isError &&
        result.structuredContent?.totalAttempted === course.publishedQuestionCount &&
        result._meta !== undefined &&
        Object.hasOwn(result._meta, PLAN_KEY) === plan;
      if (!usable)
        throw new Error(`unexpected answer with plan ${plan ? "on" : "off"}: status ${res.status}`);
      return ms;
    }

    const apps = { off: application(false), on: application(true) };
    const p95 = { off: [], on: [] };
    for (let run = 0; run < METHOD.runsPerState; run += 1) {
      for (const state of /** @type {const} */ (["off", "on"])) {
        const plan = state === "on";
        for (let i = 0; i < METHOD.warmupCalls; i += 1) await call(apps[state], plan);
        const samples = [];
        for (let i = 0; i < METHOD.measuredCalls; i += 1) samples.push(await call(apps[state], plan));
        p95[state].push(nearestRankP95(samples));
        console.log(`run ${run + 1} plan ${state}: p95 ${p95[state][run].toFixed(3)} ms`);
      }
    }

    const [{ server_version: postgres }] = (await authPool.query("show server_version")).rows;
    const result = judge(p95.off, p95.on);
    const ms = (n) => n.toFixed(3);
    console.log(
      [
        "",
        `runtime: ${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`}`,
        `PostgreSQL: ${postgres.split(" ")[0]}`,
        `protocol era: ${era}`,
        `data: ${METHOD.learners} learners, ${inserted.rowCount} attempts; ${courses.length} courses, ${questions.length} published questions`,
        `measured course: ${course.id} (${course.publishedQuestionCount} published questions)`,
        "",
        "| Run | p95 plan off, ms | p95 plan on, ms |",
        "| --- | --- | --- |",
        ...p95.off.map((off, i) => `| ${i + 1} | ${ms(off)} | ${ms(p95.on[i])} |`),
        `| median | ${ms(result.offMedian)} | ${ms(result.onMedian)} |`,
        "",
        `added by the plan: ${ms(result.added)} ms (limit ${METHOD.addedMs})`,
        `p95 with the plan: ${ms(result.onMedian)} ms (limit ${METHOD.limitMs})`,
        `spread of the p95 values without the plan: ${ms(result.spread)} ms (limit ${METHOD.spreadMs})`,
        `verdict: ${result.verdict}`,
      ].join("\n"),
    );
    return result.verdict === "met" ? 0 : 1;
  } finally {
    await authPool?.end().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
    // db.mjs has no handle to close its pool: dropping the database ends its
    // idle connections, which it may report after the verdict.
    await db?.drop();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const era = process.argv[2] ?? "legacy";
  if (era !== "legacy" && era !== "modern") {
    console.error("usage: progress-plan-latency.mjs [legacy|modern]");
    process.exit(2);
  }
  try {
    process.exit(await measure(era));
  } catch (err) {
    console.error(`bench: ${err.message}`);
    process.exit(2);
  }
}
