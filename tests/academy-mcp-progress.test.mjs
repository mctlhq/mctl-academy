// First, before server/app.mjs: it decides which dist the app serves.
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { registerProgressTool, PROGRESS_SCOPE } from "../server/academy/progress-tool.mjs";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import { createAttemptsIndexGuard, readAttemptsIndexState } from "../server/academy/attempts-index.mjs";
import { Hono } from "hono";
import { calculateProgressStats } from "../shared/progress.mjs";
import {
  writeGeneratedFixture,
  FIXTURE_BUNDLE,
  FIXTURE_CATALOG,
} from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb, insertGrant } from "./helpers/oauth-db.mjs";

const catalog = loadAcademyCatalog(writeGeneratedFixture());

function harness(getUserLatestAttemptsIn) {
  /** @type {any} */
  let def;
  const server = /** @type {any} */ ({
    registerTool: (name, config, handler) => {
      def = { name, config, handler };
    },
  });
  registerProgressTool(server, { catalog, getUserLatestAttemptsIn });
  return def;
}

/** @param {any} userId */
const auth = (userId) => ({ authInfo: { extra: { userId } } });
const row = (questionId, correct, at, id = 1) => ({
  id,
  questionId,
  domain: "domain-1",
  correct,
  attemptedAt: at,
});

function capture() {
  const lines = [];
  const orig = console.error;
  console.error = (...a) => lines.push(a.join(" "));
  return { lines, stop: () => (console.error = orig) };
}

test("registers one strict, read-only tool", () => {
  const def = harness(async () => []);
  assert.equal(def.name, "academy_get_progress");
  assert.equal(def.config.annotations.readOnlyHint, true);
  assert.equal(def.config.annotations.destructiveHint, false);
  assert.equal(def.config.annotations.idempotentHint, true);
  assert.equal(def.config.annotations.openWorldHint, false);
  assert.equal(def.config.annotations.title, def.config.title);
  assert.equal(def.config.inputSchema.safeParse({ courseId: "course-one" }).success, true);
  assert.equal(def.config.inputSchema.safeParse({ courseId: "course-one", userId: "b" }).success, false);
  assert.equal(def.config.inputSchema.safeParse({ courseId: "Bad Id" }).success, false);
});

test("returns stats plus scope, with no identity or question id", async () => {
  const seen = [];
  const def = harness(async (uid) => {
    seen.push(uid);
    return [
      row("q-fixture0000001", true, new Date("2026-01-01T00:00:00Z"), 1),
      row("q-fixture0000002", false, "2026-01-01T00:00:00Z", 2),
      row("q-retired", true, "2026-01-01T00:00:00Z", 3),
    ];
  });
  const res = await def.handler({ courseId: "course-one" }, auth("user-secret-1"));
  assert.equal(res.isError, undefined);
  const s = res.structuredContent;
  assert.equal(s.scope, PROGRESS_SCOPE);
  assert.equal(s.totalBankQuestions, 3);
  assert.equal(s.totalAttempted, 2);
  assert.equal(s.totalCorrect, 1);
  assert.equal(s.totalMistakes, 1);
  assert.equal(s.domainProgress[0].domainTitle, "First");
  assert.deepEqual(seen, ["user-secret-1"]);
  const text = JSON.stringify(res);
  for (const leak of ["user-secret-1", "q-fixture", "q-retired", "Secret"]) assert.ok(!text.includes(leak));
});

test("no rows gives zero counts, not an error", async () => {
  const def = harness(async () => []);
  const res = await def.handler({ courseId: "course-one" }, auth("u"));
  assert.equal(res.isError, undefined);
  assert.equal(res.structuredContent?.totalAttempted, 0);
  assert.equal(res.structuredContent.totalUnseen, 3);
});

test("missing identity is unauthorized and unknown course is not_found, both without a read", async () => {
  let reads = 0;
  const def = harness(async () => {
    reads += 1;
    return [];
  });
  for (const extra of [undefined, {}, { authInfo: {} }, { authInfo: { extra: {} } }, auth(""), auth(7)]) {
    const res = await def.handler({ courseId: "course-one" }, extra);
    assert.equal(res.structuredContent.error.code, "unauthorized");
  }
  const nf = await def.handler({ courseId: "nope" }, auth("u"));
  assert.equal(nf.structuredContent.error.code, "not_found");
  assert.equal(reads, 0);
});

test("a second course does not change the first", async () => {
  const log = [row("q-fixture0000001", true, "2026-01-01T00:00:00Z")];
  const def = harness(async () => log);
  const two = await def.handler({ courseId: "course-two" }, auth("u"));
  assert.equal(two.structuredContent.totalAttempted, 0);
  assert.equal(two.structuredContent.totalBankQuestions, 0);
  const one = await def.handler({ courseId: "course-one" }, auth("u"));
  assert.equal(one.structuredContent.totalAttempted, 1);
});

test("a failing or malformed read is progress_unavailable, logged once with a fixed line", async () => {
  const cases = [
    async () => {
      throw new Error("relation attempts SECRET-SQL");
    },
    async () => ({}),
    async () => [row("q-fixture0000001", "yes", "2026-01-01T00:00:00Z")],
    async () => [row("q-fixture0000001", true, "not a date")],
  ];
  for (const reader of cases) {
    const cap = capture();
    try {
      const res = await harness(reader).handler({ courseId: "course-one" }, auth("user-secret-1"));
      assert.equal(res.isError, true);
      assert.equal(res.structuredContent.error.code, "progress_unavailable");
      assert.deepEqual(cap.lines, ["[mcp] academy_get_progress: progress_unavailable"]);
    } finally {
      cap.stop();
    }
  }
});

test("mounting with auth config but no catalogue or registerTools throws", () => {
  const config = /** @type {any} */ ({ publicBaseUrl: "https://x.test", resource: "https://x.test/mcp/me" });
  /** @type {any} */
  const base = {
    config,
    verifier: { verify: async () => ({ ok: false }) },
    asServerMetadata: async () => ({}),
  };
  assert.throws(() => mountPersonalMcp(new Hono(), base), /catalogue/);
  assert.equal(mountPersonalMcp(new Hono(), { ...base, registerTools: () => {} }), true);
  assert.equal(
    mountPersonalMcp(new Hono(), { ...base, catalog, getUserLatestAttemptsIn: async () => [] }),
    true,
  );
  assert.equal(mountPersonalMcp(new Hono(), /** @type {any} */ ({})), false);
});

// ---------------------------------------------------------------------------
// Through the real app on a throwaway database: synthetic users, clients and
// tokens only.

// course-two gets two questions of its own, so isolation between courses is
// observable; "q-retired" and "q-unknown" are in no eligible bundle.
const secondCourse = ["q-fixture0000004", "q-fixture0000005"].map((id) => ({
  ...FIXTURE_BUNDLE[0],
  id,
  course_id: "course-two",
  stem: `Secret stem ${id}`,
}));
const dbBundle = [...FIXTURE_BUNDLE, ...secondCourse];
const dbCatalog = structuredClone(FIXTURE_CATALOG);
Object.assign(dbCatalog[1], { publishedQuestionCount: 2, available: true, summary: "Another summary." });

const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
const generatedDir = writeGeneratedFixture({ bundle: dbBundle, catalog: dbCatalog });
process.env.ACADEMY_MCP_GENERATED_DIR = generatedDir;

// T11: every console line from here on is kept and scanned at the end.
const captured = [];
for (const level of ["log", "warn", "error", "info", "debug"]) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    captured.push(args.map(String).join(" "));
    orig(...args);
  };
}
let fetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = /** @type {any} */ (
  async (/** @type {any[]} */ ...args) => {
    fetchCalls += 1;
    return Reflect.apply(realFetch, globalThis, args);
  }
);

const { initDb, getUserAttemptLog, getUserLatestAttemptsIn } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { createBearerVerifier, hashBearer } = await import("../server/academy/bearer.mjs");
const { createPersonalMcpRouter } = await import("../server/academy/mcp-me.mjs");
const { Client: V2Client, StreamableHTTPClientTransport: V2Transport } =
  await import("@modelcontextprotocol/client");
const { readMcpAuthConfig } = await import("../server/academy/mcp-auth.mjs");
const { BASE, RESOURCE, SCOPE, makeFlow } = await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });
const dbCat = loadAcademyCatalog(generatedDir);
/** @type {Set<string>} Values that must never reach a log line. */
const private_ = new Set();

let ipSeq = 0;
const freshIp = () => `203.0.113.${(ipSeq++ % 250) + 1}`;

function rpc(target, token, method, params) {
  return target.request("/mcp/me", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": freshIp(),
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  });
}
const callTool = (target, token, args) =>
  rpc(target, token, "tools/call", { name: "academy_get_progress", arguments: args });

async function stats(token, courseId = "course-one", target = app) {
  const res = await callTool(target, token, { courseId });
  assert.equal(res.status, 200);
  const { result } = await res.json();
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent;
}

/** A synthetic token row with consent and grant, for states the flow cannot produce. */
async function tokenFor(label, over = {}) {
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
     values ($1, $2, $3, $4, $5, $6, now() + make_interval(secs => $7), now(), $8, $9)`,
    [
      randomUUID(),
      hashBearer(bearer),
      clientId,
      u.userId,
      codeId,
      JSON.stringify([over.resource ?? RESOURCE]),
      over.expiresIn ?? 900,
      over.revoked ?? null,
      JSON.stringify([SCOPE]),
    ],
  );
  for (const v of [bearer, hashBearer(bearer), u.userId, `${label}@users.noreply.github.com`])
    private_.add(v);
  return { ...u, label, clientId, token: bearer };
}

async function seed(userId, rows) {
  for (const r of rows) {
    await authPool.query(
      `insert into attempts (id, user_id, question_id, domain, correct, attempted_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [r.id ?? randomUUID(), userId, r.questionId, r.domain ?? "domain-1", r.correct, r.attemptedAt],
    );
  }
}
const at = (questionId, correct, attemptedAt = "2026-01-01T00:00:00Z", id) => ({
  id,
  questionId,
  correct,
  attemptedAt,
});

/** The app's router with a reader that counts, to prove a refusal reads nothing. */
function spied(over = {}) {
  const reads = [];
  const { config } = readMcpAuthConfig(process.env, { isProduction: false });
  const router = new Hono();
  router.route(
    "/mcp/me",
    createPersonalMcpRouter({
      verifier: createBearerVerifier({ pool: authPool, resource: RESOURCE }),
      config,
      registerTools: (server) =>
        registerProgressTool(server, {
          catalog: dbCat,
          getUserLatestAttemptsIn: (userId, questionIds) => {
            reads.push(userId);
            return getUserLatestAttemptsIn(userId, questionIds);
          },
        }),
      ...over,
    }),
  );
  return { router, reads };
}

const getAttempts = async (cookie) =>
  (await (await app.request("/api/attempts", { headers: { cookie } })).json()).attempts;

test("T-list: three strict read-only tools on /mcp/me, the two catalogue tools on /mcp", opt, async () => {
  const u = await tokenFor("tlist");
  const { result } = await (await rpc(app, u.token, "tools/list")).json();
  assert.deepEqual(
    result.tools.map((t) => t.name),
    ["academy_catalog", "academy_course", "academy_get_progress"],
  );
  for (const t of result.tools) {
    assert.equal(t.annotations.readOnlyHint, true, t.name);
    assert.equal(t.annotations.destructiveHint, false, t.name);
    assert.ok(t.title, t.name);
    assert.equal(t.annotations.title, t.title, t.name);
    assert.equal(t.inputSchema.additionalProperties, false, t.name);
  }
  // The catalogue tools answer exactly what the anonymous endpoint answers.
  const anonymous = async (params) =>
    (
      await (
        await app.request("/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "cf-connecting-ip": freshIp(),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
        })
      ).json()
    ).result;
  for (const params of [
    { name: "academy_catalog", arguments: {} },
    { name: "academy_course", arguments: { courseId: "course-one" } },
  ]) {
    const mine = (await (await rpc(app, u.token, "tools/call", params)).json()).result;
    assert.equal(mine.isError, undefined, JSON.stringify(mine));
    assert.deepEqual(mine, await anonymous(params), params.name);
  }
  const tool = result.tools.find((t) => t.name === "academy_get_progress");
  assert.deepEqual(tool.annotations, {
    title: "Your progress in a course",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["courseId"]);
  assert.deepEqual(tool.inputSchema.required, ["courseId"]);

  const anon = await app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const listed = JSON.parse((await anon.text()).replace(/^data: /m, "").split("\n")[0]);
  assert.deepEqual(listed.result.tools.map((t) => t.name).sort(), ["academy_catalog", "academy_course"]);
});

test("T-shape: exact keys, catalogue titles, nothing personal or secret in the response", opt, async () => {
  const u = await tokenFor("tshape");
  const other = await tokenFor("tshapeother");
  await seed(u.userId, [at("q-fixture0000001", true), at("q-fixture0000003", false)]);
  await seed(other.userId, [at("q-fixture0000002", true)]);
  const res = await callTool(app, u.token, { courseId: "course-one" });
  const text = await res.text();
  const s = JSON.parse(text).result.structuredContent;
  const keys = Object.keys(calculateProgressStats([], [], {}));
  assert.deepEqual(Object.keys(s).sort(), [...keys, "scope"].sort());
  assert.equal(s.scope, "server_recorded_attempts");
  assert.deepEqual(
    s.domainProgress.map((d) => d.domainTitle),
    ["First", "Second"],
  );
  for (const leak of [
    u.userId,
    other.userId,
    "tshape",
    "q-fixture",
    "Secret",
    "Private source",
    "example.test",
  ]) {
    assert.ok(!text.includes(leak), leak);
  }

  const empty = await tokenFor("tshapeempty");
  const zero = await stats(empty.token);
  assert.equal(zero.totalAttempted, 0);
  assert.equal(zero.totalUnseen, 3);
});

test(
  "T-shape: unknown course reads nothing, a bad pattern is an input error, courses are isolated",
  opt,
  async () => {
    const u = await tokenFor("tcourses");
    const { router, reads } = spied();
    const unknown = (await (await callTool(router, u.token, { courseId: "course-zzz" })).json()).result;
    assert.deepEqual(unknown.structuredContent, { error: { code: "not_found" } });
    const bad = await (await callTool(router, u.token, { courseId: "Bad Id" })).json();
    assert.ok(bad.error || bad.result.isError, JSON.stringify(bad));
    assert.equal(bad.result?.structuredContent?.totalAttempted, undefined);
    assert.equal(reads.length, 0);

    await seed(u.userId, [at("q-fixture0000001", true)]);
    const before = await stats(u.token, "course-one", router);
    await seed(u.userId, [at("q-fixture0000004", true), at("q-fixture0000005", false)]);
    assert.deepEqual(await stats(u.token, "course-one", router), before);
    const two = await stats(u.token, "course-two", router);
    assert.equal(two.totalBankQuestions, 2);
    assert.equal(two.totalAttempted, 2);
  },
);

test(
  "T10: each token reads only its own learner; extra arguments are refused with no read",
  opt,
  async () => {
    const a = await tokenFor("tidora");
    const b = await tokenFor("tidorb");
    await seed(a.userId, [at("q-fixture0000001", true)]);
    await seed(b.userId, [at("q-fixture0000001", false), at("q-fixture0000002", false)]);
    const { router, reads } = spied();
    const sa = await stats(a.token, "course-one", router);
    const sb = await stats(b.token, "course-one", router);
    assert.deepEqual([sa.totalAttempted, sa.totalCorrect], [1, 1]);
    assert.deepEqual([sb.totalAttempted, sb.totalCorrect], [2, 0]);
    assert.deepEqual(reads, [a.userId, b.userId]);

    reads.length = 0;
    for (const extra of [{ userId: b.userId }, { email: "x@example.com" }, { accountId: b.userId }]) {
      for (const target of [router, app]) {
        const res = await (await callTool(target, a.token, { courseId: "course-one", ...extra })).json();
        assert.ok(res.error || res.result.isError, JSON.stringify(res));
        assert.equal(res.result?.structuredContent?.totalAttempted, undefined);
      }
    }
    assert.equal(reads.length, 0);
  },
);

test(
  "T10: foreign, revoked, expired, disabled-client and deleted-user tokens never reach the tool",
  opt,
  async () => {
    const foreign = await tokenFor("tforeign", { resource: `${BASE}/mcp` });
    const revoked = await tokenFor("trevoked", { revoked: new Date() });
    const expired = await tokenFor("texpired", { expiresIn: -60 });
    const disabled = await tokenFor("tdisabled");
    await authPool.query(`update "oauthClient" set disabled = true where "clientId" = $1`, [
      disabled.clientId,
    ]);
    const gone = await tokenFor("tgone");
    const { router, reads } = spied();
    // Control first, so the 401 below is caused by the deletion.
    assert.equal((await callTool(router, gone.token, { courseId: "course-one" })).status, 200);
    await authPool.query(`delete from "user" where id = $1`, [gone.userId]);
    reads.length = 0;
    for (const t of [foreign, revoked, expired, disabled, gone]) {
      for (const target of [router, app]) {
        const res = await callTool(target, t.token, { courseId: "course-one" });
        assert.equal(res.status, 401, t.label);
        assert.ok(!(await res.text()).includes("totalAttempted"), t.label);
      }
    }
    assert.equal(reads.length, 0);
  },
);

test("T10: a verifier result without extra.userId is unauthorized and reads nothing", opt, async () => {
  const { router, reads } = spied({
    verifier: {
      verify: async () => ({
        ok: true,
        rowId: "stub",
        authInfo: { token: "redacted", clientId: "stub", scopes: [SCOPE], extra: {} },
      }),
    },
  });
  const res = await (await callTool(router, "stubtoken", { courseId: "course-one" })).json();
  assert.deepEqual(res.result.structuredContent, { error: { code: "unauthorized" } });
  assert.equal(reads.length, 0);
});

test("T10: a zitadel account and a github account each get only their own data", opt, async () => {
  const z = await tokenFor("tzitadel");
  const g = await tokenFor("tgithub");
  for (const { u, providerId } of [
    { u: z, providerId: "zitadel" },
    { u: g, providerId: "github" },
  ]) {
    await authPool.query(
      `insert into "account" (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
       values ($1, $1, $2, $3, now(), now())`,
      [randomUUID(), providerId, u.userId],
    );
  }
  await seed(z.userId, [at("q-fixture0000001", true)]);
  await seed(g.userId, [at("q-fixture0000002", false), at("q-fixture0000003", false)]);
  const sz = await stats(z.token);
  const sg = await stats(g.token);
  assert.deepEqual([sz.totalAttempted, sz.totalCorrect], [1, 1]);
  assert.deepEqual([sg.totalAttempted, sg.totalCorrect], [2, 0]);
});

test("T12: tied and microsecond-apart attempts resolve like GET /api/attempts, 100 times", opt, async () => {
  const u = await tokenFor("ttie");
  // Tie: the larger id is inserted first, so physical order cannot stand in
  // for ORDER BY id; it is the correct one and must win.
  await seed(u.userId, [
    at("q-fixture0000001", true, "2026-02-01T00:00:00Z", "ffffffff-1111-4000-8000-000000000000"),
    at("q-fixture0000001", false, "2026-02-01T00:00:00Z", "00000000-1111-4000-8000-000000000000"),
  ]);
  // Microseconds: the later row has the smaller id and is the incorrect one.
  await seed(u.userId, [
    at("q-fixture0000002", true, "2026-02-02T00:00:00.000001Z", "ffffffff-2222-4000-8000-000000000000"),
    at("q-fixture0000002", false, "2026-02-02T00:00:00.000002Z", "00000000-2222-4000-8000-000000000000"),
  ]);
  const web = await getAttempts(u.cookie);
  assert.deepEqual(
    web.map((r) => [r.questionId, r.correct]),
    [
      ["q-fixture0000001", true],
      ["q-fixture0000002", false],
    ],
  );
  const first = await stats(u.token);
  assert.deepEqual([first.totalAttempted, first.totalCorrect, first.totalMistakes], [2, 1, 1]);
  const scope = dbCat.progressScope("course-one");
  assert.deepEqual(first, {
    ...calculateProgressStats(scope.questions, web, scope.domainTitles),
    scope: "server_recorded_attempts",
  });
  // Through the handler with the real reader: the route limit is 60/min.
  const def = /** @type {any} */ ({});
  registerProgressTool(/** @type {any} */ ({ registerTool: (_n, _c, handler) => (def.handler = handler) }), {
    catalog: dbCat,
    getUserLatestAttemptsIn,
  });
  for (let i = 0; i < 100; i += 1) {
    const res = await def.handler({ courseId: "course-one" }, auth(u.userId));
    assert.deepEqual(res.structuredContent, first, `call ${i}`);
  }
});

test("T13: retired and unknown question rows are excluded everywhere and left untouched", opt, async () => {
  const u = await tokenFor("tretired");
  await seed(u.userId, [at("q-fixture0000001", true), at("q-retired", true), at("q-unknown", false)]);
  const rows = async () =>
    (await authPool.query(`select * from attempts where user_id = $1 order by id`, [u.userId])).rows;
  const before = await rows();
  const s = await stats(u.token);
  assert.deepEqual([s.totalBankQuestions, s.totalAttempted, s.totalCorrect, s.totalMistakes], [3, 1, 1, 0]);
  const scope = dbCat.progressScope("course-one");
  const web = calculateProgressStats(scope.questions, await getAttempts(u.cookie), scope.domainTitles);
  assert.deepEqual(s, { ...web, scope: "server_recorded_attempts" });
  assert.deepEqual(await rows(), before);
});

test("T14: GET /api/attempts and the tool match the fixture the client test replays", opt, async () => {
  const f = JSON.parse(readFileSync(new URL("./fixtures/progress-parity.json", import.meta.url), "utf8"));
  const u = await tokenFor("tparity");
  await seed(u.userId, f.rows);
  assert.deepEqual(await getAttempts(u.cookie), f.apiAttempts);
  const scope = dbCat.progressScope(f.courseId);
  assert.deepEqual(scope.questions, f.scope);
  assert.deepEqual(scope.domainTitles, f.domainTitles);
  const { scope: label, ...rest } = await stats(u.token, f.courseId);
  assert.equal(label, "server_recorded_attempts");
  assert.deepEqual(rest, f.expected);
  const weights = Object.fromEntries(dbCat.getCourse(f.courseId).domains.map((d) => [d.id, d.weight]));
  assert.deepEqual(weights, f.domainWeights);
  await assertDashboard(u.token, dbCat, f.courseId, f.expectedRecommendation, f.expectedOpenMistakes);
});

/** The dashboard result of one token: the recommended domain and the open mistakes per domain. */
async function assertDashboard(token, catalog_, courseId, recommended, openMistakes) {
  const { router } = spied({
    registerTools: (server) =>
      registerProgressTool(server, { catalog: catalog_, getUserLatestAttemptsIn, dashboard: true }),
  });
  const { result } = await (await callTool(router, token, { courseId })).json();
  assert.deepEqual(result._meta["ai.mctl.academy/recommendation"], { domainId: recommended });
  assert.deepEqual(
    Object.fromEntries(
      result.structuredContent.domainProgress.map((d) => [
        d.domainId,
        d.attemptedQuestions - d.correctQuestions,
      ]),
    ),
    openMistakes,
  );
  return result.structuredContent;
}

test("T14: a tied recommendation follows the weight, then the domain id", opt, async () => {
  const f = JSON.parse(readFileSync(new URL("./fixtures/progress-parity.json", import.meta.url), "utf8")).tie;
  const u = await tokenFor("ttierec");
  await seed(u.userId, f.rows);
  assert.deepEqual(await getAttempts(u.cookie), f.apiAttempts);
  for (const { domainWeights, expectedRecommendation } of f.weightCases) {
    // Same eligible questions as the fixture scope, with the case's weights.
    const bundle = f.scope.map((q) => ({ ...FIXTURE_BUNDLE[0], ...q, course_id: f.courseId }));
    const course = structuredClone(FIXTURE_CATALOG[0]);
    course.publishedQuestionCount = bundle.length;
    for (const d of course.mock.domains) d.weight = domainWeights[d.id];
    const tied = loadAcademyCatalog(writeGeneratedFixture({ bundle, catalog: [course] }));
    assert.deepEqual(tied.progressScope(f.courseId).questions, f.scope);
    const { scope: _label, ...rest } = await assertDashboard(
      u.token,
      tied,
      f.courseId,
      expectedRecommendation,
      f.expectedOpenMistakes,
    );
    assert.deepEqual(rest, f.expected);
  }
});

test("T-e2e: consent flow, list, call, revoke, next call is 401", opt, async () => {
  const u = await authedUser({ githubLogin: "te2e" });
  await flow.createClient("te2e-client");
  const t = await flow.fullFlow(u.cookie, "te2e-client", SCOPE);
  private_.add(u.userId);
  await seed(u.userId, [at("q-fixture0000001", true), at("q-fixture0000002", false)]);
  const listed = await (await rpc(app, t.access_token, "tools/list")).json();
  assert.deepEqual(
    listed.result.tools.map((x) => x.name),
    ["academy_catalog", "academy_course", "academy_get_progress"],
  );
  const s = await stats(t.access_token);
  assert.deepEqual([s.totalAttempted, s.totalCorrect, s.totalUnseen], [2, 1, 1]);
  const revoke = await app.request("/api/auth/oauth2/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": flow.nextIp() },
    body: new URLSearchParams({ token: t.access_token, client_id: "te2e-client" }),
  });
  assert.equal(revoke.status, 200);
  const refused = await callTool(app, t.access_token, { courseId: "course-one" });
  assert.equal(refused.status, 401);
  assert.match(refused.headers.get("www-authenticate"), /^Bearer .*error="invalid_token"/);
});

test("T-e2e 2026-07-28: the v2 client reads real progress, and revocation ends it", opt, async () => {
  const u = await authedUser({ githubLogin: "temodern" });
  await flow.createClient("temodern-client");
  const t = await flow.fullFlow(u.cookie, "temodern-client", SCOPE);
  private_.add(u.userId);
  await seed(u.userId, [at("q-fixture0000001", true), at("q-fixture0000002", false)]);
  const client = new V2Client(
    { name: "v2-synthetic", version: "0.0.0" },
    { versionNegotiation: { mode: { pin: "2026-07-28" } } },
  );
  const ip = freshIp();
  await client.connect(
    new V2Transport(new URL(`${BASE}/mcp/me`), {
      requestInit: { headers: { authorization: `Bearer ${t.access_token}`, "cf-connecting-ip": ip } },
      fetch: async (url, init) => app.request(String(url), init),
    }),
  );
  assert.equal(client.getProtocolEra(), "modern");
  const progress = () =>
    client.callTool({ name: "academy_get_progress", arguments: { courseId: "course-one" } });
  const s = /** @type {any} */ ((await progress()).structuredContent);
  assert.deepEqual([s.totalAttempted, s.totalCorrect, s.totalUnseen], [2, 1, 1]);
  assert.deepEqual(s, await stats(t.access_token));
  const revoke = await app.request("/api/auth/oauth2/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": flow.nextIp() },
    body: new URLSearchParams({ token: t.access_token, client_id: "temodern-client" }),
  });
  assert.equal(revoke.status, 200);
  await assert.rejects(progress());
  await client.close();
});

test("T-bounds: the response does not grow with history; measurement for the PR", opt, async (t) => {
  const small = await tokenFor("tsmall");
  const big = await tokenFor("tbig");
  const insert = (userId, n) =>
    authPool.query(
      `insert into attempts (user_id, question_id, domain, correct, attempted_at)
       select $1, (array['q-fixture0000001','q-fixture0000002','q-fixture0000003',
                         'q-fixture0000004','q-fixture0000005'])[1 + (g % 5)],
              'domain-1', (g % 5) < 3, timestamptz '2026-01-01' + make_interval(secs => g)
       from generate_series(1, $2::int) g`,
      [userId, n],
    );
  await insert(small.userId, 10);
  await insert(big.userId, 10000);
  const size = async (u) => (await (await callTool(app, u.token, { courseId: "course-one" })).text()).length;
  assert.equal(await size(big), await size(small));

  // Retained heap of one 10,000-row read, between two forced collections.
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  gc();
  const base = process.memoryUsage().heapUsed;
  const held = await getUserAttemptLog(big.userId);
  gc();
  const retained = process.memoryUsage().heapUsed - base;
  assert.equal(held.length, 10000);
  // The bounded read the tool makes now: at most one row per question of the scope.
  const scopeIds = dbCat.progressScope("course-one").questions.map((q) => q.id);
  const bounded = await getUserLatestAttemptsIn(big.userId, scopeIds);

  const times = [];
  for (let i = 0; i < 20; i += 1) {
    const start = performance.now();
    const res = await callTool(app, big.token, { courseId: "course-one" });
    await res.text();
    times.push(performance.now() - start);
  }
  times.sort((x, y) => x - y);
  t.diagnostic(
    `rows=${held.length} tool_rows_returned=${bounded.length} scope=${scopeIds.length} retained_heap_mib=${(retained / 1048576).toFixed(1)} median_ms=${((times[9] + times[10]) / 2).toFixed(1)} response_bytes=${await size(big)}`,
  );
});

test("T-fault: a renamed attempts table is progress_unavailable with the fixed line only", opt, async () => {
  const u = await tokenFor("tfault");
  await authPool.query(`alter table attempts rename to attempts_away`);
  const from = captured.length;
  try {
    const res = await callTool(app, u.token, { courseId: "course-one" });
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.deepEqual(JSON.parse(text).result.structuredContent, { error: { code: "progress_unavailable" } });
    assert.doesNotMatch(text, /relation|attempts/);
  } finally {
    await authPool.query(`alter table attempts_away rename to attempts`);
  }
  const lines = captured.slice(from);
  assert.equal(
    lines.filter((l) => l === "[mcp] academy_get_progress: progress_unavailable").length,
    1,
    lines.join("\n"),
  );
  assert.ok(!lines.some((l) => /relation|does not exist/.test(l)), lines.join("\n"));
});

const INDEX_NAME = "attempts_user_question_latest_idx";
const INDEX_DDL = `create index ${INDEX_NAME} on attempts using btree (user_id, question_id, attempted_at desc, id desc) include (correct, domain)`;

test(
  "T-index: /mcp/me refuses without the attempts index, reads nothing, warns once per window across requests, recovers",
  opt,
  async () => {
    const u = await tokenFor("tindex");
    await seed(u.userId, [at("q-1", true)]);
    const reads = [];
    let clock = 1_000_000;
    const { config } = readMcpAuthConfig(process.env, { isProduction: false });
    const mount = new Hono();
    mountPersonalMcp(mount, {
      config,
      verifier: createBearerVerifier({ pool: authPool, resource: RESOURCE }),
      asServerMetadata: async () => ({ issuer: BASE }),
      catalog: dbCat,
      getUserLatestAttemptsIn: (userId, questionIds) => {
        reads.push(userId);
        return getUserLatestAttemptsIn(userId, questionIds);
      },
      attemptsIndexState: createAttemptsIndexGuard({
        read: () => readAttemptsIndexState((sql) => authPool.query(sql)),
        ttlMs: 0,
      }),
      now: () => clock,
    });
    const warns = [];
    const realLog = console.log;
    console.log = (...a) => {
      const line = a.map(String).join(" ");
      if (line.includes("attempts_index_not_valid")) warns.push(line);
      else realLog(...a);
    };
    const refused = async () => {
      const res = await callTool(mount, u.token, { courseId: "course-one" });
      assert.equal(res.status, 200);
      const { result } = await res.json();
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.error.code, "progress_unavailable");
    };
    try {
      await stats(u.token, "course-one", mount);
      assert.equal(reads.length, 1);

      await authPool.query(`drop index ${INDEX_NAME}`);
      // Several separate requests = several McpServer instances: one warning, no read.
      await refused();
      await refused();
      await refused();
      assert.equal(reads.length, 1, "a refusal never reaches the attempts reader");
      assert.equal(warns.length, 1, "the warning throttle outlives a single request");
      clock += 61_000;
      await refused();
      assert.equal(warns.length, 2);
      assert.ok(warns.every((l) => l.includes("absent")));
    } finally {
      console.log = realLog;
      await authPool.query(`drop index if exists ${INDEX_NAME}`);
      await authPool.query(INDEX_DDL);
    }
    // Repaired: the next request reads again.
    await stats(u.token, "course-one", mount);
    assert.equal(reads.length, 2);
  },
);

test("T-flag-off: with the flags unset the catalogue is never loaded", opt, () => {
  const boot = (flag) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "./tests/helpers/client-dist-fixture.mjs",
        "--input-type=module",
        "-e",
        'await import("./server/app.mjs"); process.exit(0);',
      ],
      {
        cwd: new URL("..", import.meta.url),
        env: {
          ...process.env,
          ACADEMY_MCP: flag,
          ACADEMY_MCP_AUTH: "",
          ACADEMY_MCP_GENERATED_DIR: "/nonexistent-academy-generated",
        },
        encoding: "utf8",
        timeout: 30000,
      },
    );
  const off = boot("");
  assert.equal(off.status, 0, off.stderr);
  // Control: with the flag on the same directory is fatal, so the check bites.
  assert.equal(boot("on").status, 1);
});

// Last: it scans everything the suite logged and counted.
test("T11: no outbound request, nothing secret or personal in the logs", opt, () => {
  assert.equal(fetchCalls, 0);
  const all = captured.join("\n");
  assert.ok(private_.size > 20 && flow.secrets.size >= 4, "control: there are values to look for");
  for (const v of [...private_, ...flow.secrets]) assert.ok(!all.includes(v), "a private value was logged");
  assert.doesNotMatch(
    all,
    /course-one|course-two|course-zzz|server_recorded_attempts|totalAttempted|Secret stem|users\.noreply/,
  );
});
