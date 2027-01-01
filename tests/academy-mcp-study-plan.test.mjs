// First, before server/app.mjs: it decides which dist the app serves.
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import "./helpers/client-dist-fixture.mjs";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Hono } from "hono";
import { calculateProgressStats, studyPlan } from "../shared/progress.mjs";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import { registerProgressTool } from "../server/academy/progress-tool.mjs";
import {
  DASHBOARD_APP_MIME,
  DASHBOARD_APP_URI,
  DASHBOARD_COMPACT_APP_URI,
  DASHBOARD_FALLBACK_APP_URI,
  isStudyPlanEnabled,
  PLAN_META_KEY,
  RECOMMENDATION_META_KEY,
  STUDY_PLAN_APP_URI,
  STUDY_PLAN_COMPACT_APP_URI,
} from "../server/academy/dashboard-widget.mjs";
import { PROGRESS_WIDGET_URI } from "../server/academy/progress-widget.mjs";
import { judge, median, METHOD, nearestRankP95 } from "../scripts/bench/progress-plan-latency.mjs";
import {
  writeGeneratedFixture,
  FIXTURE_BUNDLE,
  FIXTURE_CATALOG,
} from "./helpers/academy-generated-fixture.mjs";
import { FLAG_OFF_FIXTURE } from "./helpers/mcp-dashboard-wire.mjs";
import { createThrowawayDb, insertGrant } from "./helpers/oauth-db.mjs";
import { captureStudyPlanWire, NEXT_DASHBOARD_URI, WIRE_FIXTURE } from "./helpers/study-plan-pins.mjs";

// The study plan on the dashboard card (#712), ACADEMY_MCP_STUDY_PLAN. The pin
// it is compared with was generated before any plan code existed; what a server
// without the flag answers is in tests/study-plan-flag-off.test.mjs.
const PIN = JSON.parse(readFileSync(WIRE_FIXTURE, "utf8"));
const PIN_NO_DASHBOARD = JSON.parse(readFileSync(FLAG_OFF_FIXTURE, "utf8"));
const PARITY = JSON.parse(readFileSync(new URL("./fixtures/progress-parity.json", import.meta.url), "utf8"));
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const academy = (name) => readFileSync(new URL(`../server/academy/${name}`, import.meta.url), "utf8");
// 1.1.0, the first view with the plan, and 1.1.1, the one the tool links.
const VIEW = academy("dashboard-plan-widget.html");
const COMPACT_VIEW = academy("dashboard-plan-compact-widget.html");
const PLAN_VIEW_110 = VIEW;
const EARLIER_VIEWS = {
  [PROGRESS_WIDGET_URI]: academy("progress-widget.html"),
  [DASHBOARD_APP_URI]: academy("dashboard-widget.html"),
  [DASHBOARD_FALLBACK_APP_URI]: academy("dashboard-fallback-widget.html"),
  [DASHBOARD_COMPACT_APP_URI]: academy("dashboard-compact-widget.html"),
};
// One digest per published URI. Changing a view means a new version in
// dashboard-widget.mjs and a new line here, never a new digest for an old URI.
const PUBLISHED = {
  "ui://academy/dashboard/1.0.0": "ba80fc5a2c5ab59e96c2e6af5585c53be58f9dbee1db954905e025e31aa01f59",
  "ui://academy/dashboard/1.0.1": "65cadfc3d2e2a49d125eeefad9c9ea154ce10c342ce6aaaae2c83453a3a5c2cf",
  "ui://academy/dashboard/1.0.2": "d19efea9c4c8700bedd399b7bdba5a0a97f3919194c8104351fa265421f9dc78",
  "ui://academy/dashboard/1.1.0": "89c2af95ba5bf0ec140b07e27a7474d234881dee49d086cb3a021b324d2d6e6a",
  "ui://academy/dashboard/1.1.1": "87aee01283dfed20c590e73949e308d84818bad75bc876c01f07ffeab169fe2b",
};
const UI = {
  prefersBorder: true,
  csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
};
const PLAN_COUNTERS = ["weight", "published", "solved", "openMistakes", "unseen"];
const STEP_KEYS = ["domainId", "weight", "published", "solved", "openMistakes", "unseen", "state", "next"];
const STATES = ["work", "solved", "no_published_questions"];
const NEXT = ["review_mistakes", "practice_unseen", null];
const BUDGET = 2048;

const on = isStudyPlanEnabled({ ACADEMY_MCP_STUDY_PLAN: "on" });
/** The plan as the budget counts it: the key and its value, serialized. */
const planBytes = (meta) => Buffer.byteLength(JSON.stringify({ [PLAN_META_KEY]: meta[PLAN_META_KEY] }));

/** The tool's handler over `catalog`, as the personal router registers it. */
function handler(catalog, getUserLatestAttemptsIn, flags = { dashboard: true, plan: true }) {
  /** @type {any} */
  let def;
  registerProgressTool(
    /** @type {any} */ ({
      registerTool: (name, config, run) => {
        def = { name, config, run };
      },
    }),
    { catalog, getUserLatestAttemptsIn, ...flags },
  );
  return def;
}
const as = (userId) => ({ authInfo: { extra: { userId } } });
const row = (questionId, correct) => ({ questionId, correct, attemptedAt: "2026-01-01T00:00:00Z" });

describe("on the wire, against the pin, both eras", () => {
  test("only the view link, the new view and the plan of a progress result differ", async () => {
    const wire = await captureStudyPlanWire({ plan: on });
    assert.equal(STUDY_PLAN_APP_URI, NEXT_DASHBOARD_URI);
    assert.deepEqual(Object.keys(wire), Object.keys(PIN));
    const seen = { list: 0, resources: 0, view: 0, progress: 0, same: 0, anonymous: 0 };
    const plans = [];
    for (const [key, now] of Object.entries(wire)) {
      const before = PIN[key];
      assert.equal(now.status, before.status, key);
      assert.equal(now.contentType, before.contentType, key);
      if (!key.includes(" /mcp/me")) {
        // The anonymous endpoint, with ACADEMY_MCP_APPS unset and on.
        seen.anonymous += 1;
        assert.equal(now.body, before.body, key);
        continue;
      }
      const body = JSON.parse(now.body);
      const old = JSON.parse(before.body);
      if (key.endsWith(" tools/list")) {
        seen.list += 1;
        const tool = body.result.tools[2];
        assert.equal(tool.name, "academy_get_progress");
        assert.deepEqual(tool._meta, { ui: { resourceUri: STUDY_PLAN_COMPACT_APP_URI } });
        tool._meta = { ui: { resourceUri: DASHBOARD_COMPACT_APP_URI } };
        assert.deepEqual(body, old, key);
      } else if (key.endsWith(" resources/list")) {
        seen.resources += 1;
        const { resources } = body.result;
        assert.deepEqual(
          resources.map((r) => [r.uri, r.mimeType]),
          [
            [PROGRESS_WIDGET_URI, DASHBOARD_APP_MIME],
            [DASHBOARD_APP_URI, DASHBOARD_APP_MIME],
            [DASHBOARD_FALLBACK_APP_URI, DASHBOARD_APP_MIME],
            [DASHBOARD_COMPACT_APP_URI, DASHBOARD_APP_MIME],
            [STUDY_PLAN_APP_URI, DASHBOARD_APP_MIME],
            [STUDY_PLAN_COMPACT_APP_URI, DASHBOARD_APP_MIME],
          ],
        );
        assert.deepEqual(resources[4]._meta.ui, UI);
        assert.deepEqual(resources[5]._meta.ui, UI);
        resources.splice(4);
        assert.deepEqual(body, old, key);
      } else if (key.endsWith(` resources/read ${STUDY_PLAN_APP_URI}`)) {
        seen.view += 1;
        assert.ok(old.error, "the pin has no such resource");
        assert.equal(body.result.contents.length, 1);
        const [contents] = body.result.contents;
        assert.deepEqual(
          [contents.uri, contents.mimeType, contents._meta.ui],
          [STUDY_PLAN_APP_URI, DASHBOARD_APP_MIME, UI],
        );
        assert.equal(contents.text, VIEW);
      } else if (old.result?._meta?.["ai.mctl.academy/course"]) {
        seen.progress += 1;
        const { [PLAN_META_KEY]: plan, ...meta } = body.result._meta;
        plans.push([old.result._meta["ai.mctl.academy/course"].id, plan]);
        assert.deepEqual({ ...body, result: { ...body.result, _meta: meta } }, old, key);
        // The parts a model reads, byte for byte.
        assert.equal(JSON.stringify(body.result.content), JSON.stringify(old.result.content), key);
        assert.equal(
          JSON.stringify(body.result.structuredContent),
          JSON.stringify(old.result.structuredContent),
          key,
        );
      } else {
        // The earlier views, errors and everything else.
        seen.same += 1;
        assert.equal(now.body, before.body, key);
      }
    }
    // Every class of difference was really observed, in both eras.
    assert.deepEqual(seen, { list: 2, resources: 2, view: 2, progress: 4, same: 34, anonymous: 48 });
    // course-one: domain-2 is untouched, domain-1 has one open mistake.
    // course-two has one domain and no published question.
    const step = (domainId, weight, counts, state, next) => {
      const [published, solved, openMistakes, unseen] = counts;
      return { domainId, weight, published, solved, openMistakes, unseen, state, next };
    };
    const one = [
      step("domain-2", 40, [1, 0, 0, 1], "work", "practice_unseen"),
      step("domain-1", 60, [2, 1, 1, 0], "work", "review_mistakes"),
    ];
    const two = [step("domain-1", 100, [0, 0, 0, 0], "no_published_questions", null)];
    assert.deepEqual(plans, [
      ["course-one", { steps: one }],
      ["course-two", { steps: two }],
      ["course-one", { steps: one }],
      ["course-two", { steps: two }],
    ]);
  });

  test("without the dashboard view the plan flag changes nothing", async () => {
    const wire = await captureStudyPlanWire({ dashboard: false, plan: on });
    // The pin from before the dashboard has no read of the next view; it is an error either way.
    const nextView = Object.entries(PIN).filter(([key]) => !Object.hasOwn(PIN_NO_DASHBOARD, key));
    assert.equal(nextView.length, 6);
    assert.deepEqual(wire, { ...PIN_NO_DASHBOARD, ...Object.fromEntries(nextView) });
  });

  test("the earlier views are listed and served with unchanged bytes", async () => {
    const wire = await captureStudyPlanWire({ plan: on });
    // The capture reads no 1.0.1 or 1.0.2; the real application below does.
    const {
      [DASHBOARD_FALLBACK_APP_URI]: _unread,
      [DASHBOARD_COMPACT_APP_URI]: _unreadCompact,
      ...read
    } = EARLIER_VIEWS;
    for (const [uri, bytes] of Object.entries(read)) {
      const reads = Object.entries(wire).filter(
        ([key]) => key.includes(" /mcp/me ") && key.endsWith(` resources/read ${uri}`),
      );
      assert.equal(reads.length, 2, uri);
      for (const [, r] of reads) assert.equal(JSON.parse(r.body).result.contents[0].text, bytes, uri);
    }
  });
});

describe("the view document", () => {
  test("every published URI keeps its bytes", () => {
    const digest = (text) => createHash("sha256").update(text).digest("hex");
    assert.deepEqual(
      {
        [DASHBOARD_APP_URI]: digest(EARLIER_VIEWS[DASHBOARD_APP_URI]),
        [DASHBOARD_FALLBACK_APP_URI]: digest(EARLIER_VIEWS[DASHBOARD_FALLBACK_APP_URI]),
        [DASHBOARD_COMPACT_APP_URI]: digest(EARLIER_VIEWS[DASHBOARD_COMPACT_APP_URI]),
        [STUDY_PLAN_APP_URI]: digest(VIEW),
        [STUDY_PLAN_COMPACT_APP_URI]: digest(COMPACT_VIEW),
      },
      PUBLISHED,
    );
  });

  for (const [name, VIEW] of [
    ["1.1.0", PLAN_VIEW_110],
    ["1.1.1", COMPACT_VIEW],
  ])
    test(`${name}: one self-contained document within budget`, () => {
      assert.match(VIEW, /^<!doctype html>/);
      assert.doesNotMatch(
        VIEW,
        /<script[^>]+src|<link\b|<img\b|<iframe\b|@import|url\(|fetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|Worker\(|import\(|window\.open|innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|localStorage|sessionStorage|indexedDB|document\.cookie|ui\/message|ui\/update-model-context|\s(src|href)=/,
      );
      // The only absolute URL is the site the "open" request names.
      assert.deepEqual(VIEW.match(/https?:\/\/[^"'\s)]+/g), ["https://academy.mctl.ai/"]);
      // The only tools the view names.
      assert.deepEqual([...new Set(VIEW.match(/academy_[a-z_]+/g))].sort(), [
        "academy_catalog",
        "academy_get_progress",
      ]);
      assert.ok(Buffer.byteLength(VIEW) <= 40_960, `raw ${Buffer.byteLength(VIEW)}`);
      assert.ok(gzipSync(VIEW, { level: 9 }).length <= 12_288, `gzip ${gzipSync(VIEW, { level: 9 }).length}`);
    });
});

// ---------------------------------------------------------------------------
// What the plan holds and how large it is.

/** Four ways a learner can stand in a course, plus an attempt on a retired question. */
function patterns(questions) {
  const retired = row("q-retired-synthetic", true);
  return {
    untouched: [retired],
    "all wrong": [...questions.map((q) => row(q.id, false)), retired],
    "all solved": [...questions.map((q) => row(q.id, true)), retired],
    mixed: [...questions.flatMap((q, i) => (i % 4 === 0 ? [] : [row(q.id, i % 3 === 0)])), retired],
  };
}

/**
 * The plan of every pattern of one course, checked for its shape and size.
 * Returns the sizes.
 */
async function checkPlans(catalog, courseId) {
  const scope = catalog.progressScope(courseId);
  const domains = catalog.getCourse(courseId).domains.map((d) => d.id);
  const sizes = [];
  for (const [name, log] of Object.entries(patterns(scope.questions))) {
    const label = `${courseId}, ${name}`;
    const result = await handler(catalog, async () => log).run({ courseId }, as("synthetic-learner-id"));
    assert.equal(result.isError, undefined, label);
    // An allowlist of keys all the way down, and of every value that is text.
    assert.deepEqual(
      Object.keys(result._meta),
      ["ai.mctl.academy/course", RECOMMENDATION_META_KEY, PLAN_META_KEY],
      label,
    );
    const plan = result._meta[PLAN_META_KEY];
    assert.deepEqual(Object.keys(plan), ["steps"], label);
    assert.deepEqual(plan.steps.map((s) => s.domainId).sort(), [...domains].sort(), label);
    for (const step of plan.steps) {
      assert.deepEqual(Object.keys(step), STEP_KEYS, label);
      assert.ok(domains.includes(step.domainId), label);
      for (const key of PLAN_COUNTERS) {
        assert.ok(Number.isInteger(step[key]) && step[key] >= 0, `${label}: ${key}`);
      }
      assert.ok(STATES.includes(step.state), label);
      assert.ok(NEXT.includes(step.next), label);
    }
    // The first step is the recommended domain whenever there is one.
    const recommended = result._meta[RECOMMENDATION_META_KEY].domainId;
    if (recommended !== null) assert.equal(plan.steps[0].domainId, recommended, label);
    else
      assert.ok(
        plan.steps.every((s) => s.state !== "work"),
        label,
      );
    const text = JSON.stringify(plan);
    for (const leak of ["synthetic-learner-id", "q-retired", ...scope.questions.map((q) => q.id)]) {
      assert.ok(!text.includes(leak), `${label}: ${leak}`);
    }
    const size = planBytes(result._meta);
    assert.ok(size <= BUDGET, `${label}: ${size} bytes`);
    sizes.push(size);
  }
  return sizes;
}

describe("the plan in _meta", () => {
  const dir = mkdtempSync(join(tmpdir(), "academy-plan-catalogue-"));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("every course of content/: allowed keys and values, no id or text, at most 2 KiB", async () => {
    // The real catalogue, built as the image builds it; no tracked file is written.
    execFileSync(process.execPath, [join(repoRoot, "scripts", "build-content-bundle.mjs")], {
      env: {
        ...process.env,
        ACADEMY_BUNDLE_OUT: join(dir, "web", "content-bundle.json"),
        ACADEMY_CATALOG_OUT: join(dir, "web", "course-catalog.json"),
        ACADEMY_SERVER_GENERATED_DIR: join(dir, "generated"),
      },
      stdio: "ignore",
    });
    const catalog = loadAcademyCatalog(join(dir, "generated"));
    const bundle = JSON.parse(readFileSync(join(dir, "generated", "eligible-bundle.json"), "utf8"));
    const source = JSON.parse(readFileSync(join(dir, "generated", "course-catalog.json"), "utf8"));
    const courses = catalog.listCourses().courses;
    assert.ok(courses.length > 0);
    for (const { id } of courses) {
      await checkPlans(catalog, id);
      // No title, objective, stem or source of the course in any plan.
      const questions = bundle.filter((q) => q.course_id === id);
      const course = source.find((c) => c.id === id);
      const result = await handler(catalog, async () => []).run({ courseId: id }, as("u"));
      // A numeric answer such as "0" must not occur as text. Numeric counters may
      // legitimately contain that digit. checkPlans checks their types and the full size.
      const plan = result._meta[PLAN_META_KEY];
      assert.deepEqual(Object.keys(plan), ["steps"], id);
      assert.ok(Array.isArray(plan.steps), id);
      const text = JSON.stringify(plan, function (key, value) {
        if (typeof value !== "number") return value;
        assert.ok(
          plan.steps.includes(this) && PLAN_COUNTERS.includes(key),
          `${id}: unexpected number in ${key}`,
        );
        return null;
      });
      const forbidden = [
        id,
        course.title,
        ...course.mock.domains.flatMap((d) => [d.title, ...d.objectives.map((o) => o.title)]),
        ...questions.flatMap((q) => [
          q.objective,
          q.stem,
          ...q.sources.flatMap((s) => [s.title, s.url, s.excerpt]),
          ...q.options.flatMap((o) => [o.text, o.explanation]),
        ]),
      ];
      assert.ok(forbidden.length > 10, id);
      for (const value of forbidden) assert.ok(!text.includes(value), `${id}: ${value}`);
    }
  });

  test("a synthetic eight-domain course with the longest ids and four-digit counts fits 2 KiB", async () => {
    // 64 characters is the longest domain id the view accepts.
    const ids = Array.from({ length: 8 }, (_, i) => `domain-${i + 1}-${"x".repeat(55)}`);
    assert.ok(ids.every((id) => id.length === 64));
    const bundle = ids.flatMap((domain, d) =>
      Array.from({ length: 3333 }, (_, i) => ({ id: `q-${d}-${i}`, course_id: "course-wide", domain })),
    );
    const course = structuredClone(FIXTURE_CATALOG[0]);
    Object.assign(course, { id: "course-wide", publishedQuestionCount: bundle.length });
    course.mock.domains = ids.map((id) => ({
      id,
      title: "T".repeat(200),
      weight: 100,
      mockQuestions: 1,
      objectives: [],
    }));
    const catalog = loadAcademyCatalog(writeGeneratedFixture({ bundle, catalog: [course] }));
    // In every domain a third solved, a third wrong, a third unseen.
    const log = bundle.flatMap((q, i) => (i % 3 === 2 ? [] : [row(q.id, i % 3 === 0)]));
    const result = await handler(catalog, async () => log).run({ courseId: "course-wide" }, as("u"));
    const [first] = result._meta[PLAN_META_KEY].steps;
    assert.deepEqual(
      [first.published, first.solved, first.openMistakes, first.unseen],
      [3333, 1111, 1111, 1111],
    );
    const size = planBytes(result._meta);
    assert.ok(size <= BUDGET, `${size} bytes`);
    // Near enough the bound to mean something: titles or per-question data would break it.
    assert.ok(size > BUDGET / 2, `${size} bytes`);
    await checkPlans(catalog, "course-wide");
  });

  test("without the dashboard the plan dependency adds nothing", async () => {
    const catalog = loadAcademyCatalog(writeGeneratedFixture());
    for (const flags of [{ plan: true }, { dashboard: false, plan: true }]) {
      const def = handler(catalog, async () => [], /** @type {any} */ (flags));
      assert.equal(def.config._meta.ui.resourceUri, PROGRESS_WIDGET_URI);
      const result = await def.run({ courseId: "course-one" }, as("u"));
      assert.deepEqual(Object.keys(result._meta), ["ai.mctl.academy/course"]);
    }
  });
});

// ---------------------------------------------------------------------------
// The latency gate of task 6: the arithmetic of scripts/bench/progress-plan-latency.mjs.

describe("the latency verdict", () => {
  const five = (...values) => (values.length === 1 ? Array(5).fill(values[0]) : values);

  test("the method is the one fixed before measuring", () => {
    assert.deepEqual(METHOD, {
      learners: 100,
      attemptsPerQuestion: 3,
      warmupCalls: 200,
      measuredCalls: 2000,
      runsPerState: 5,
      limitMs: 200,
      addedMs: 10,
      spreadMs: 10,
    });
  });

  test("p95 is by nearest rank and the compared value is the median", () => {
    const twenty = Array.from({ length: 20 }, (_, i) => 20 - i);
    assert.equal(nearestRankP95(twenty), 19);
    assert.equal(nearestRankP95(Array.from({ length: 2000 }, (_, i) => i + 1)), 1900);
    assert.equal(nearestRankP95([7]), 7);
    assert.equal(median([9, 1, 5, 100, 3]), 5);
    assert.equal(median([1, 2, 3, 4]), 2.5);
    assert.throws(() => nearestRankP95([]));
    assert.throws(() => median([1, Number.NaN]));
  });

  test("met at both limits, not met above either, inconclusive with a noisy baseline", () => {
    assert.equal(judge(five(190), five(200)).verdict, "met");
    assert.equal(judge(five(20), five(30)).verdict, "met");
    assert.equal(judge(five(20), five(30.001)).verdict, "not_met");
    assert.equal(judge(five(195), five(200.001)).verdict, "not_met");
    // One slow run of five does not move the median.
    assert.equal(judge(five(20), five(21, 22, 21, 22, 400)).verdict, "met");
    // The five values without the plan: 10 ms apart is still a result, more is not.
    assert.equal(judge(five(20, 30, 20, 20, 20), five(20)).verdict, "met");
    const noisy = judge(five(20, 30.001, 20, 20, 20), five(20));
    assert.equal(noisy.verdict, "inconclusive");
    assert.ok(noisy.spread > METHOD.spreadMs);
    // Noise is not excused by a passing median, nor is a missing run a verdict.
    assert.equal(judge(five(20, 60, 20, 20, 20), five(500)).verdict, "inconclusive");
    assert.throws(() => judge([20, 20, 20, 20], five(20)));
    assert.throws(() => judge(five(20), [20, 20, 20, 20]));
    assert.throws(() => judge(five(20), five(20, 20, 20, 20, Number.NaN)));
  });

  test("a run that cannot create its database leaves no temporary catalogue", () => {
    const tmp = mkdtempSync(join(tmpdir(), "academy-bench-run-"));
    try {
      const script = join(repoRoot, "scripts", "bench", "progress-plan-latency.mjs");
      const r = spawnSync(process.execPath, [script], {
        env: {
          ...process.env,
          TMPDIR: tmp,
          // Nothing listens on port 1.
          DATABASE_URL: "postgresql://postgres@127.0.0.1:1/none",
          BETTER_AUTH_SECRET: "synthetic-secret-of-a-test-run",
        },
        timeout: 60_000,
        encoding: "utf8",
      });
      assert.equal(r.status, 2, r.stderr);
      assert.match(r.stderr, /cannot CREATE DATABASE/);
      assert.deepEqual(readdirSync(tmp), []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// Through the real app with both flags on, on a throwaway database: synthetic
// users, clients and tokens only.

const generatedDir = writeGeneratedFixture();
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
Object.assign(process.env, {
  ACADEMY_MCP: "on",
  ACADEMY_MCP_AUTH: "on",
  ACADEMY_MCP_DASHBOARD: "on",
  ACADEMY_MCP_STUDY_PLAN: "on",
  PUBLIC_BASE_URL: "http://localhost:8080",
  BETTER_AUTH_URL: "http://localhost:8080",
  ACADEMY_MCP_GENERATED_DIR: generatedDir,
});

const captured = [];
for (const level of ["log", "warn", "error", "info", "debug"]) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    captured.push(args.map(String).join(" "));
    orig(...args);
  };
}

const { initDb, getUserLatestAttemptsIn } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { createBearerVerifier, hashBearer } = await import("../server/academy/bearer.mjs");
const { readMcpAuthConfig } = await import("../server/academy/mcp-auth.mjs");
const { RESOURCE, SCOPE, makeFlow } = await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });

let ipSeq = 0;
function rpc(target, token, method, params) {
  return target.request("/mcp/me", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": `203.0.113.${(ipSeq++ % 250) + 1}`,
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
}
const callProgress = (target, token, args = { courseId: "course-one" }) =>
  rpc(target, token, "tools/call", { name: "academy_get_progress", arguments: args });
async function result(target, token, args) {
  const res = await callProgress(target, token, args);
  assert.equal(res.status, 200);
  return (await res.json()).result;
}
const steps = (r) => r._meta?.[PLAN_META_KEY]?.steps;

async function tokenFor(label) {
  const u = await authedUser({ githubLogin: label });
  const clientId = `${label}-client`;
  await flow.createClient(clientId);
  const bearer = `syn${randomUUID().replace(/-/g, "")}`;
  await authPool.query(
    `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
     values ($1, $2, $3, $4, now(), now(), ${FENCE_SQL})`,
    [randomUUID(), clientId, u.userId, JSON.stringify([SCOPE])],
  );
  const codeId = await insertGrant(authPool, u.userId, clientId);
  await authPool.query(
    `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", resources, "expiresAt",
       "createdAt", revoked, scopes)
     values ($1, $2, $3, $4, $5, $6, now() + interval '15 minutes', now(), null, $7)`,
    [
      randomUUID(),
      hashBearer(bearer),
      clientId,
      u.userId,
      codeId,
      JSON.stringify([RESOURCE]),
      JSON.stringify([SCOPE]),
    ],
  );
  return { ...u, clientId, token: bearer };
}

async function seed(userId, rows) {
  for (const r of rows) {
    await authPool.query(
      `insert into attempts (id, user_id, question_id, domain, correct, attempted_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [r.id ?? randomUUID(), userId, r.questionId, r.domain, r.correct, r.attemptedAt],
    );
  }
}
const attempt = (questionId, correct, domain = "domain-1") => ({
  questionId,
  correct,
  domain,
  attemptedAt: "2026-01-01T00:00:00Z",
});

/** The personal router with the real verifier, a counting reader and the plan on. */
function spied(over = {}) {
  const reads = [];
  const router = new Hono();
  mountPersonalMcp(router, {
    config: readMcpAuthConfig(process.env, { isProduction: false }).config,
    verifier: createBearerVerifier({ pool: authPool, resource: RESOURCE }),
    asServerMetadata: async () => ({}),
    catalog: loadAcademyCatalog(generatedDir),
    getUserLatestAttemptsIn: (userId, ids) => {
      reads.push(userId);
      return getUserLatestAttemptsIn(userId, ids);
    },
    dashboard: true,
    plan: true,
    ...over,
  });
  return { router, reads };
}

/** A catalogue of one course with exactly the questions and domains of a parity case. */
function parityCatalog(f, domainWeights) {
  const bundle = f.scope.map((q) => ({ ...FIXTURE_BUNDLE[0], ...q, course_id: f.courseId }));
  const course = structuredClone(FIXTURE_CATALOG[0]);
  course.publishedQuestionCount = bundle.length;
  course.mock.domains = Object.entries(domainWeights).map(([id, weight]) => ({
    id,
    title: f.domainTitles[id],
    weight,
    mockQuestions: 1,
    objectives: [],
  }));
  return loadAcademyCatalog(writeGeneratedFixture({ bundle, catalog: [course] }));
}

test("the card plan and the plan of the web read equal the shared fixture", opt, async () => {
  // Each log with the weights it is planned under and the plan it must give.
  const logs = [
    ["parity", PARITY, [PARITY]],
    ["tie", PARITY.tie, PARITY.tie.weightCases],
    ["empty", PARITY.emptyDomain, [PARITY.emptyDomain]],
  ];
  let checked = 0;
  for (const [label, f, cases] of logs) {
    const u = await tokenFor(`pparity${label}`);
    await seed(u.userId, f.rows);
    // What the Progress page reads from the server.
    const res = await app.request("/api/attempts", { headers: { cookie: u.cookie } });
    assert.equal(res.status, 200);
    const { attempts } = await res.json();
    assert.deepEqual(attempts, f.apiAttempts, label);
    for (const { domainWeights, expectedPlan, expectedRecommendation } of cases) {
      const catalog = parityCatalog(f, domainWeights);
      const scope = catalog.progressScope(f.courseId);
      assert.deepEqual(scope.questions, f.scope, label);
      const { router } = spied({ catalog });
      const r = await result(router, u.token, { courseId: f.courseId });
      assert.deepEqual(steps(r), expectedPlan, label);
      assert.equal(r._meta[RECOMMENDATION_META_KEY].domainId, expectedRecommendation, label);
      const web = studyPlan(
        calculateProgressStats(scope.questions, attempts, scope.domainTitles).domainProgress,
        new Map(Object.entries(domainWeights)),
        catalog.getCourse(f.courseId).domains,
      );
      assert.deepEqual(steps(r), web, label);
      checked += 1;
    }
  }
  assert.equal(checked, 4);
});

test("each learner gets only their own plan", opt, async () => {
  const a = await tokenFor("palice");
  const b = await tokenFor("pbob");
  await seed(a.userId, [attempt("q-fixture0000001", true), attempt("q-fixture0000002", true)]);
  await seed(b.userId, [attempt("q-fixture0000003", false, "domain-2")]);
  const ra = await result(app, a.token);
  const rb = await result(app, b.token);
  const numbers = (r) => steps(r).map((s) => [s.domainId, s.solved, s.openMistakes, s.unseen, s.next]);
  assert.deepEqual(numbers(ra), [
    ["domain-2", 0, 0, 1, "practice_unseen"],
    ["domain-1", 2, 0, 0, null],
  ]);
  assert.deepEqual(numbers(rb), [
    ["domain-1", 0, 0, 2, "practice_unseen"],
    ["domain-2", 0, 1, 0, "review_mistakes"],
  ]);
  for (const r of [ra, rb]) {
    const text = JSON.stringify(r);
    for (const leak of [a.userId, b.userId, "q-fixture", "Secret", "palice", "pbob"]) {
      assert.ok(!text.includes(leak), leak);
    }
  }
});

test("userId or any extra argument is refused with no read and no plan", opt, async () => {
  const a = await tokenFor("pextraa");
  const b = await tokenFor("pextrab");
  const { router, reads } = spied();
  for (const extra of [{ userId: b.userId }, { plan: true }, { accountId: b.userId }]) {
    for (const target of [router, app]) {
      const res = await (await callProgress(target, a.token, { courseId: "course-one", ...extra })).json();
      assert.ok(res.error || res.result.isError, JSON.stringify(res));
      assert.equal(res.result?.structuredContent?.totalAttempted, undefined);
      assert.equal(res.result?._meta?.[PLAN_META_KEY], undefined);
    }
  }
  assert.equal(reads.length, 0);
  assert.equal(steps(await result(router, a.token)).length, 2);
  assert.deepEqual(reads, [a.userId]);
});

test("a failed or malformed read and an invalid index give an error and no plan", opt, async () => {
  const u = await tokenFor("pfail");
  const broken = spied({
    getUserLatestAttemptsIn: async () => {
      throw new Error("relation attempts SECRET-SQL");
    },
  });
  const malformed = spied({ getUserLatestAttemptsIn: async () => [{}] });
  const half = spied({
    getUserLatestAttemptsIn: async () => [
      attempt("q-fixture0000001", true),
      { questionId: "q-fixture0000002" },
    ],
  });
  const invalid = spied({ attemptsIndexState: async () => "invalid" });
  for (const { router } of [broken, malformed, half, invalid]) {
    const r = await result(router, u.token);
    assert.deepEqual(r.structuredContent, { error: { code: "progress_unavailable" } });
    assert.equal(r._meta, undefined);
  }
  assert.equal(invalid.reads.length, 0);
});

test("the real application links the new view and keeps the earlier ones readable", opt, async () => {
  const u = await tokenFor("papp");
  const { tools } = (await (await rpc(app, u.token, "tools/list")).json()).result;
  assert.equal(
    tools.find((t) => t.name === "academy_get_progress")._meta.ui.resourceUri,
    STUDY_PLAN_COMPACT_APP_URI,
  );
  const { resources } = (await (await rpc(app, u.token, "resources/list")).json()).result;
  assert.deepEqual(
    resources.map((r) => r.uri),
    [
      PROGRESS_WIDGET_URI,
      DASHBOARD_APP_URI,
      DASHBOARD_FALLBACK_APP_URI,
      DASHBOARD_COMPACT_APP_URI,
      STUDY_PLAN_APP_URI,
      STUDY_PLAN_COMPACT_APP_URI,
    ],
  );
  const all = { ...EARLIER_VIEWS, [STUDY_PLAN_APP_URI]: VIEW, [STUDY_PLAN_COMPACT_APP_URI]: COMPACT_VIEW };
  for (const [uri, bytes] of Object.entries(all)) {
    const read = await (await rpc(app, u.token, "resources/read", { uri })).json();
    assert.equal(read.result.contents[0].text, bytes, uri);
  }
  assert.equal(steps(await result(app, u.token)).length, 2);
});

test("a call with the plan on logs nothing a call without it does not", opt, async () => {
  const u = await tokenFor("plog");
  const linesOf = async (target) => {
    const from = captured.length;
    await result(target, u.token);
    return captured.slice(from).map((line) => line.replace(/"ms":\d+/, '"ms":0'));
  };
  // The default: ACADEMY_MCP_REQUEST_LOG off writes nothing at all.
  assert.deepEqual(await linesOf(spied().router), []);
  assert.deepEqual(await linesOf(spied({ plan: false }).router), []);
  // With the request log on, each call writes its one mcp_request line
  // (server/academy/mcp-request-log.mjs); the flag adds nothing to it and no
  // line of its own. Only the duration differs.
  const on = await linesOf(spied({ requestLog: true }).router);
  assert.deepEqual(on, await linesOf(spied({ plan: false, requestLog: true }).router));
  assert.equal(on.length, 1);
  assert.deepEqual(
    { ...JSON.parse(on[0]), client: undefined },
    {
      level: "info",
      msg: "mcp_request",
      endpoint: "/mcp/me",
      client: undefined,
      method: "tools/call",
      tool: "academy_get_progress",
      status: "ok",
      ms: 0,
    },
  );
});

// ---------------------------------------------------------------------------
// Boot, in processes of their own: server/app.mjs reads the flags at import.

const PROBE = `
const { app } = await import("./server/app.mjs");
const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
if (process.env.PROBE_BEARER) headers.authorization = "Bearer " + process.env.PROBE_BEARER;
const ask = async (method) => {
  const res = await app.request("/mcp/me", {
    method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
  });
  return { status: res.status, result: res.status === 200 ? (await res.json()).result : undefined };
};
const tools = await ask("tools/list");
const resources = await ask("resources/list");
console.log("PROBE " + JSON.stringify({
  status: tools.status,
  linked: tools.result?.tools.map((t) => t._meta?.ui?.resourceUri).filter(Boolean),
  served: resources.result?.resources.map((r) => r.uri),
}));
process.exit(0);
`;

// Makes the document of the new view unreadable in a booted process.
const NO_PLAN_VIEW = `data:text/javascript,${encodeURIComponent(`
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
  if (String(path).endsWith("dashboard-plan-widget.html")) throw new Error("synthetic: no plan view");
  return read(path, ...rest);
};
syncBuiltinESMExports();
`)}`;

const ON_LINE = "[mcp] dashboard study plan: on";
const NOT_MOUNTED = "[boot] ACADEMY_MCP_STUDY_PLAN=on ignored: /mcp/me is not mounted";
const NO_DASHBOARD = "[boot] ACADEMY_MCP_STUDY_PLAN=on ignored: ACADEMY_MCP_DASHBOARD is not on";

function spawnBoot(env, imports = []) {
  /** @type {Record<string, string | undefined>} */
  const base = { ...process.env, NODE_ENV: "test" };
  for (const k of ["ACADEMY_MCP", "ACADEMY_MCP_AUTH", "ACADEMY_MCP_DASHBOARD", "ACADEMY_MCP_STUDY_PLAN"]) {
    delete base[k];
  }
  delete base.PROBE_BEARER;
  const args = ["./tests/helpers/client-dist-fixture.mjs", ...imports].flatMap((i) => ["--import", i]);
  const r = spawnSync(process.execPath, [...args, "--input-type=module", "-e", PROBE], {
    cwd: repoRoot,
    env: { ...base, ...env },
    timeout: 30_000,
    encoding: "utf8",
  });
  return { status: r.status, lines: (r.stdout + r.stderr).split("\n") };
}

function boot(env, imports) {
  const { status, lines } = spawnBoot(env, imports);
  assert.equal(status, 0, lines.join("\n"));
  const count = (line) => lines.filter((l) => l === line).length;
  return {
    probe: JSON.parse(lines.find((l) => l.startsWith("PROBE ")).slice(6)),
    plan: [count(ON_LINE), count(NOT_MOUNTED), count(NO_DASHBOARD)],
    mentions: lines.filter((l) => /study.?plan/i.test(l) && !l.startsWith("PROBE ")).length,
    dashboardOn: count("[mcp] dashboard view: on"),
  };
}

const AUTH = { ACADEMY_MCP: "on", ACADEMY_MCP_AUTH: "on" };

describe("boot", () => {
  /** @type {Array<[string, Record<string, string>]>} */
  const unmounted = [
    ["with ACADEMY_MCP on", { ACADEMY_MCP: "on" }],
    ["with ACADEMY_MCP_AUTH=off", { ACADEMY_MCP: "on", ACADEMY_MCP_AUTH: "off" }],
    ["with no MCP flag at all", {}],
  ];
  for (const [name, env] of unmounted) {
    for (const dashboard of [{ ACADEMY_MCP_DASHBOARD: "on" }, {}]) {
      const state = dashboard.ACADEMY_MCP_DASHBOARD ? "dashboard on" : "no dashboard";
      test(`plan flag on without /mcp/me, ${state}, boots and warns once: ${name}`, () => {
        const r = boot({ ...env, ...dashboard, ACADEMY_MCP_STUDY_PLAN: "on" });
        assert.equal(r.probe.status, 404);
        assert.deepEqual([r.plan, r.mentions], [[0, 1, 0], 1]);
      });
    }
  }

  for (const value of ["true", "ON"]) {
    test(`ACADEMY_MCP_STUDY_PLAN=${value} without /mcp/me says nothing`, () => {
      const r = boot({ ACADEMY_MCP: "on", ACADEMY_MCP_DASHBOARD: "on", ACADEMY_MCP_STUDY_PLAN: value });
      assert.equal(r.probe.status, 404);
      assert.deepEqual([r.plan, r.mentions], [[0, 0, 0], 0]);
    });
  }

  test("plan flag on without the dashboard flag is inert and warns once", opt, async () => {
    const u = await tokenFor("pbootnodash");
    const r = boot({ ...AUTH, ACADEMY_MCP_STUDY_PLAN: "on", PROBE_BEARER: u.token });
    assert.deepEqual(r.probe, { status: 200, linked: [PROGRESS_WIDGET_URI], served: [PROGRESS_WIDGET_URI] });
    assert.deepEqual([r.plan, r.mentions, r.dashboardOn], [[0, 0, 1], 1, 0]);
  });

  test("plan flag on with the dashboard logs the one boot line and links the new view", opt, async () => {
    const u = await tokenFor("pbooton");
    const env = { ...AUTH, ACADEMY_MCP_DASHBOARD: "on", ACADEMY_MCP_STUDY_PLAN: "on" };
    const r = boot({ ...env, PROBE_BEARER: u.token });
    assert.deepEqual(r.probe, {
      status: 200,
      linked: [STUDY_PLAN_COMPACT_APP_URI],
      served: [
        PROGRESS_WIDGET_URI,
        DASHBOARD_APP_URI,
        DASHBOARD_FALLBACK_APP_URI,
        DASHBOARD_COMPACT_APP_URI,
        STUDY_PLAN_APP_URI,
        STUDY_PLAN_COMPACT_APP_URI,
      ],
    });
    assert.deepEqual([r.plan, r.mentions, r.dashboardOn], [[1, 0, 0], 1, 1]);
  });

  for (const value of [undefined, "true", "ON", "1", " on"]) {
    test(
      `ACADEMY_MCP_STUDY_PLAN=${JSON.stringify(value)}: the application keeps the 1.0.2 view and says nothing`,
      opt,
      async () => {
        const u = await tokenFor(`pbootoff${randomUUID().slice(0, 8)}`);
        const r = boot({
          ...AUTH,
          ACADEMY_MCP_DASHBOARD: "on",
          PROBE_BEARER: u.token,
          ...(value === undefined ? {} : { ACADEMY_MCP_STUDY_PLAN: value }),
        });
        assert.deepEqual(r.probe, {
          status: 200,
          linked: [DASHBOARD_COMPACT_APP_URI],
          served: [
            PROGRESS_WIDGET_URI,
            DASHBOARD_APP_URI,
            DASHBOARD_FALLBACK_APP_URI,
            DASHBOARD_COMPACT_APP_URI,
          ],
        });
        assert.deepEqual([r.plan, r.mentions, r.dashboardOn], [[0, 0, 0], 0, 1]);
      },
    );
  }

  test("only a server with the plan in effect depends on the new view's file", () => {
    const env = { ...AUTH, ACADEMY_MCP_DASHBOARD: "on" };
    assert.equal(boot(env, [NO_PLAN_VIEW]).probe.status, 401);
    assert.equal(boot({ ...AUTH, ACADEMY_MCP_STUDY_PLAN: "on" }, [NO_PLAN_VIEW]).probe.status, 401);
    const broken = spawnBoot({ ...env, ACADEMY_MCP_STUDY_PLAN: "on" }, [NO_PLAN_VIEW]);
    assert.equal(broken.status, 1, broken.lines.join("\n"));
    assert.ok(broken.lines.includes("[boot] Fatal: synthetic: no plan view"), broken.lines.join("\n"));
  });
});
