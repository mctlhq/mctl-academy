// First, before server/app.mjs: it decides which dist the app serves.
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import "./helpers/client-dist-fixture.mjs";
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Hono } from "hono";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import {
  DASHBOARD_APP_MIME,
  DASHBOARD_APP_URI,
  DASHBOARD_COMPACT_APP_URI,
  DASHBOARD_FALLBACK_APP_URI,
  isDashboardEnabled,
  RECOMMENDATION_META_KEY,
} from "../server/academy/dashboard-widget.mjs";
import { PROGRESS_WIDGET_URI } from "../server/academy/progress-widget.mjs";
import {
  writeGeneratedFixture,
  FIXTURE_BUNDLE,
  FIXTURE_CATALOG,
} from "./helpers/academy-generated-fixture.mjs";
import { captureWire, FLAG_OFF_FIXTURE } from "./helpers/mcp-dashboard-wire.mjs";
import { createThrowawayDb, insertGrant } from "./helpers/oauth-db.mjs";

// The personal dashboard view (issue #706), ACADEMY_MCP_DASHBOARD. The flag-off
// pin was generated before the dashboard code existed.
const FLAG_OFF = JSON.parse(readFileSync(FLAG_OFF_FIXTURE, "utf8"));
const academy = (name) => readFileSync(new URL(`../server/academy/${name}`, import.meta.url), "utf8");
// The view the tool links (1.0.2), and 1.0.0 and 1.0.1, still served for hosts that cached them.
const VIEW = academy("dashboard-compact-widget.html");
const EARLIER_VIEW = academy("dashboard-widget.html");
const FALLBACK_VIEW = academy("dashboard-fallback-widget.html");
const VIEWS = {
  [DASHBOARD_APP_URI]: EARLIER_VIEW,
  [DASHBOARD_FALLBACK_APP_URI]: FALLBACK_VIEW,
  [DASHBOARD_COMPACT_APP_URI]: VIEW,
};
// One digest per published URI. Changing the view means a new version in
// dashboard-widget.mjs and a new line here, never a new digest for an old URI.
const PUBLISHED = {
  "ui://academy/dashboard/1.0.0": "ba80fc5a2c5ab59e96c2e6af5585c53be58f9dbee1db954905e025e31aa01f59",
  "ui://academy/dashboard/1.0.1": "65cadfc3d2e2a49d125eeefad9c9ea154ce10c342ce6aaaae2c83453a3a5c2cf",
  "ui://academy/dashboard/1.0.2": "d19efea9c4c8700bedd399b7bdba5a0a97f3919194c8104351fa265421f9dc78",
};
// The flag-off pin has no read of 1.0.1 or 1.0.2: the capture appends one of each on both endpoints.
const LATER = [DASHBOARD_FALLBACK_APP_URI, DASHBOARD_COMPACT_APP_URI];
/** @type {Array<[string, object, string]>} */
const APPENDED = LATER.map((uri) => ["resources/read", { uri }, uri]);
const PROGRESS_VIEW = readFileSync(
  new URL("../server/academy/progress-widget.html", import.meta.url),
  "utf8",
);
const UI = {
  prefersBorder: true,
  csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
};

describe("flag off", () => {
  for (const value of [undefined, "true", "ON", "1", "off", " on"]) {
    test(`ACADEMY_MCP_DASHBOARD=${JSON.stringify(value)}: both endpoints answer the pinned bytes`, async () => {
      const dashboard = isDashboardEnabled({ ACADEMY_MCP_DASHBOARD: value });
      assert.deepEqual(await captureWire({ personal: { dashboard } }), FLAG_OFF);
    });
  }
});

describe("flag on, against the pin, both eras", () => {
  const personal = { dashboard: isDashboardEnabled({ ACADEMY_MCP_DASHBOARD: "on" }) };

  test("only the view link, the new resources and the recommendation metadata differ", async () => {
    const previous = process.env.ACADEMY_MCP_DASHBOARD;
    process.env.ACADEMY_MCP_DASHBOARD = "on";
    let on;
    try {
      on = await captureWire({ personal, appended: APPENDED });
    } finally {
      if (previous === undefined) delete process.env.ACADEMY_MCP_DASHBOARD;
      else process.env.ACADEMY_MCP_DASHBOARD = previous;
    }
    const appended = Object.keys(on).filter((key) => !Object.hasOwn(FLAG_OFF, key));
    // Two eras, each: /mcp with ACADEMY_MCP_APPS unset and on, then /mcp/me.
    assert.equal(appended.length, 12);
    assert.deepEqual(
      Object.keys(on).filter((key) => !appended.includes(key)),
      Object.keys(FLAG_OFF),
    );
    for (const key of appended) {
      const uri = LATER.find((u) => key.endsWith(` resources/read ${u}`));
      assert.ok(uri, key);
      const body = JSON.parse(on[key].body);
      if (key.includes(" /mcp/me ")) {
        const [contents] = body.result.contents;
        assert.deepEqual(
          [contents.uri, contents.mimeType, contents.text, contents._meta.ui],
          [uri, DASHBOARD_APP_MIME, VIEWS[uri], UI],
          key,
        );
      } else assert.ok(body.error, key);
    }
    const seen = { list: 0, resources: 0, view: 0, progress: 0, same: 0, anonymous: 0 };
    for (const [key, now] of Object.entries(on)) {
      if (appended.includes(key)) continue;
      const before = FLAG_OFF[key];
      assert.equal(now.status, before.status, key);
      assert.equal(now.contentType, before.contentType, key);
      const mine = key.includes(" /mcp/me ");
      const body = JSON.parse(now.body);
      const old = JSON.parse(before.body);
      if (!mine) {
        // The anonymous endpoint, with ACADEMY_MCP_APPS on and off.
        if (key.includes(" /mcp apps=")) seen.anonymous += 1;
      }
      if (mine && key.endsWith(" tools/list")) {
        seen.list += 1;
        assert.deepEqual(
          body.result.tools.map((t) => t.name),
          ["academy_catalog", "academy_course", "academy_get_progress"],
        );
        const tool = body.result.tools[2];
        assert.deepEqual(tool._meta, { ui: { resourceUri: DASHBOARD_COMPACT_APP_URI } });
        tool._meta = { ui: { resourceUri: PROGRESS_WIDGET_URI } };
        assert.deepEqual(body, old, key);
      } else if (mine && key.endsWith(" resources/list")) {
        seen.resources += 1;
        const { resources } = body.result;
        assert.deepEqual(
          resources.map((r) => [r.uri, r.mimeType]),
          [
            [PROGRESS_WIDGET_URI, "text/html;profile=mcp-app"],
            [DASHBOARD_APP_URI, DASHBOARD_APP_MIME],
            [DASHBOARD_FALLBACK_APP_URI, DASHBOARD_APP_MIME],
            [DASHBOARD_COMPACT_APP_URI, DASHBOARD_APP_MIME],
          ],
        );
        assert.deepEqual(resources[1]._meta.ui, UI);
        assert.deepEqual(resources[2]._meta.ui, UI);
        assert.deepEqual(resources[3]._meta.ui, UI);
        resources.splice(1);
        assert.deepEqual(body, old, key);
      } else if (mine && key.endsWith(` resources/read ${DASHBOARD_APP_URI}`)) {
        seen.view += 1;
        assert.ok(old.error, "the pin has no such resource");
        assert.equal(body.result.contents.length, 1);
        const [contents] = body.result.contents;
        assert.equal(contents.uri, DASHBOARD_APP_URI);
        assert.equal(contents.mimeType, DASHBOARD_APP_MIME);
        // 1.0.0 keeps its bytes.
        assert.equal(contents.text, EARLIER_VIEW);
        assert.deepEqual(contents._meta.ui, UI);
      } else if (mine && old.result?._meta?.["ai.mctl.academy/course"]) {
        seen.progress += 1;
        const { [RECOMMENDATION_META_KEY]: advice, ...meta } = body.result._meta;
        const course = old.result._meta["ai.mctl.academy/course"].id;
        // course-one: domain-2 is untouched; course-two has no published question.
        assert.deepEqual(advice, { domainId: course === "course-one" ? "domain-2" : null }, key);
        assert.deepEqual({ ...body, result: { ...body.result, _meta: meta } }, old, key);
        // The model-visible parts, byte for byte.
        assert.equal(JSON.stringify(body.result.content), JSON.stringify(old.result.content));
        assert.equal(
          JSON.stringify(body.result.structuredContent),
          JSON.stringify(old.result.structuredContent),
        );
      } else {
        seen.same += 1;
        assert.equal(now.body, before.body, key);
      }
    }
    // Every class of difference was really observed, in both eras.
    assert.equal(seen.list, 2);
    assert.equal(seen.resources, 2);
    assert.equal(seen.view, 2);
    assert.equal(seen.progress, 4);
    assert.equal(seen.anonymous, 44);
    assert.ok(seen.same > 60, String(seen.same));
  });

  test("the earlier progress view is still served unchanged", async () => {
    const on = await captureWire({ personal });
    const reads = Object.entries(on).filter(
      ([key]) => key.includes(" /mcp/me ") && key.endsWith(` resources/read ${PROGRESS_WIDGET_URI}`),
    );
    assert.equal(reads.length, 2);
    for (const [, r] of reads) assert.equal(JSON.parse(r.body).result.contents[0].text, PROGRESS_VIEW);
  });

  test("no tool answer carries a question, an answer or a learner id", async () => {
    const on = await captureWire({ personal });
    for (const [key, r] of Object.entries(on)) {
      if (!key.includes(" tools/call ")) continue;
      for (const leak of ["q-fixture", "Secret", "Private source", "example.test", '"alice"', '"broken"']) {
        assert.ok(!r.body.includes(leak), `${key}: ${leak}`);
      }
    }
  });
});

describe("the view documents", () => {
  test("every published URI keeps its bytes", () => {
    const digest = (text) => createHash("sha256").update(text).digest("hex");
    assert.deepEqual(
      Object.fromEntries(Object.entries(VIEWS).map(([uri, text]) => [uri, digest(text)])),
      PUBLISHED,
    );
  });

  for (const [uri, doc] of Object.entries(VIEWS))
    test(`${uri}: one self-contained document within budget`, () => {
      assert.match(doc, /^<!doctype html>/);
      assert.doesNotMatch(
        doc,
        /<script[^>]+src|<link\b|<img\b|<iframe\b|@import|url\(|fetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|Worker\(|import\(|window\.open|innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|localStorage|sessionStorage|indexedDB|document\.cookie|ui\/message|ui\/update-model-context|\s(src|href)=/,
      );
      // The only absolute URL is the site the "open" request names.
      assert.deepEqual(doc.match(/https?:\/\/[^"'\s)]+/g), ["https://academy.mctl.ai/"]);
      // The only tools the view names.
      assert.deepEqual([...new Set(doc.match(/academy_[a-z_]+/g))].sort(), [
        "academy_catalog",
        "academy_get_progress",
      ]);
      assert.ok(Buffer.byteLength(doc) <= 40_960, `raw ${Buffer.byteLength(doc)}`);
      assert.ok(gzipSync(doc, { level: 9 }).length <= 12_288, `gzip ${gzipSync(doc, { level: 9 }).length}`);
    });
});

// ---------------------------------------------------------------------------
// Through the real app with the flag on, on a throwaway database: synthetic
// users, clients and tokens only.

const second = ["q-fixture0000004", "q-fixture0000005"].map((id) => ({
  ...FIXTURE_BUNDLE[0],
  id,
  course_id: "course-two",
  stem: `Secret stem ${id}`,
}));
const dbCatalog = structuredClone(FIXTURE_CATALOG);
Object.assign(dbCatalog[1], { publishedQuestionCount: 2, available: true });
const generatedDir = writeGeneratedFixture({ bundle: [...FIXTURE_BUNDLE, ...second], catalog: dbCatalog });

const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
Object.assign(process.env, {
  ACADEMY_MCP: "on",
  ACADEMY_MCP_AUTH: "on",
  ACADEMY_MCP_DASHBOARD: "on",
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
const { BASE, RESOURCE, SCOPE, makeFlow } = await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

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
const readView = (target, token, uri = DASHBOARD_COMPACT_APP_URI) =>
  rpc(target, token, "resources/read", { uri });
async function result(target, token, args) {
  const res = await callProgress(target, token, args);
  assert.equal(res.status, 200);
  return (await res.json()).result;
}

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
  for (const [questionId, correct] of rows) {
    await authPool.query(
      `insert into attempts (id, user_id, question_id, domain, correct, attempted_at)
       values ($1, $2, $3, 'domain-1', $4, '2026-01-01T00:00:00Z')`,
      [randomUUID(), userId, questionId, correct],
    );
  }
}

/** The personal router with the real verifier, a counting reader and the flag on. */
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
    ...over,
  });
  return { router, reads };
}

const advice = (r) => r._meta?.[RECOMMENDATION_META_KEY];

test("each learner gets only their own numbers and recommendation", opt, async () => {
  const a = await tokenFor("dalice");
  const b = await tokenFor("dbob");
  await seed(a.userId, [
    ["q-fixture0000001", true],
    ["q-fixture0000002", true],
  ]);
  await seed(b.userId, [["q-fixture0000003", true]]);
  const ra = await result(app, a.token);
  const rb = await result(app, b.token);
  assert.deepEqual([ra.structuredContent.totalCorrect, advice(ra)], [2, { domainId: "domain-2" }]);
  assert.deepEqual([rb.structuredContent.totalCorrect, advice(rb)], [1, { domainId: "domain-1" }]);
  for (const r of [ra, rb]) {
    const text = JSON.stringify(r);
    for (const leak of [a.userId, b.userId, "q-fixture", "Secret", "dalice", "dbob"]) {
      assert.ok(!text.includes(leak), leak);
    }
  }
  const all = await tokenFor("dsolved");
  await seed(all.userId, [
    ["q-fixture0000001", true],
    ["q-fixture0000002", true],
    ["q-fixture0000003", true],
  ]);
  assert.deepEqual(advice(await result(app, all.token)), { domainId: null });
});

test("the real application links and serves the view with the flag on", opt, async () => {
  const u = await tokenFor("dapp");
  const { tools } = (await (await rpc(app, u.token, "tools/list")).json()).result;
  assert.equal(
    tools.find((t) => t.name === "academy_get_progress")._meta.ui.resourceUri,
    DASHBOARD_COMPACT_APP_URI,
  );
  for (const [uri, text] of Object.entries(VIEWS)) {
    assert.equal((await (await readView(app, u.token, uri)).json()).result.contents[0].text, text, uri);
  }
});

test("userId or any extra argument is refused with no read", opt, async () => {
  const a = await tokenFor("dextraa");
  const b = await tokenFor("dextrab");
  const { router, reads } = spied();
  for (const extra of [{ userId: b.userId }, { email: "x@example.com" }, { accountId: b.userId }]) {
    for (const target of [router, app]) {
      const res = await (await callProgress(target, a.token, { courseId: "course-one", ...extra })).json();
      assert.ok(res.error || res.result.isError, JSON.stringify(res));
      assert.equal(res.result?.structuredContent?.totalAttempted, undefined);
      assert.equal(res.result?._meta?.[RECOMMENDATION_META_KEY], undefined);
    }
  }
  assert.equal(reads.length, 0);
  await result(router, a.token);
  assert.deepEqual(reads, [a.userId]);
});

test("after a revoke the next call and the next view read are 401", opt, async () => {
  const u = await authedUser({ githubLogin: "drevoke" });
  await flow.createClient("drevoke-client");
  const t = await flow.fullFlow(u.cookie, "drevoke-client", SCOPE);
  assert.equal((await callProgress(app, t.access_token)).status, 200);
  assert.equal((await readView(app, t.access_token)).status, 200);
  const revoke = await app.request("/api/auth/oauth2/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": flow.nextIp() },
    body: new URLSearchParams({ token: t.access_token, client_id: "drevoke-client" }),
  });
  assert.equal(revoke.status, 200);
  for (const res of [await callProgress(app, t.access_token), await readView(app, t.access_token)]) {
    assert.equal(res.status, 401);
    assert.doesNotMatch(await res.text(), /totalAttempted|<!doctype/);
  }
});

test("a revoked token or a withdrawn consent ends the card's calls", opt, async () => {
  for (const [label, sql] of [
    ["dwtoken", `update "oauthAccessToken" set revoked = now() where "userId" = $1`],
    ["dwconsent", `delete from "oauthConsent" where "userId" = $1`],
  ]) {
    const u = await tokenFor(label);
    assert.equal((await callProgress(app, u.token)).status, 200);
    await authPool.query(sql, [u.userId]);
    for (const res of [await callProgress(app, u.token), await readView(app, u.token)]) {
      assert.equal(res.status, 401, label);
      assert.doesNotMatch(await res.text(), /totalAttempted|<!doctype/);
    }
  }
});

test("clearing history shows zeros; deleting the account ends access", opt, async () => {
  const u = await tokenFor("dgone");
  await seed(u.userId, [["q-fixture0000001", true]]);
  assert.equal((await result(app, u.token)).structuredContent.totalAttempted, 1);
  const headers = { cookie: u.cookie, origin: BASE };
  assert.equal((await app.request("/api/attempts", { method: "DELETE", headers })).status, 200);
  const cleared = await result(app, u.token);
  assert.deepEqual([cleared.structuredContent.totalAttempted, cleared.structuredContent.totalUnseen], [0, 3]);
  assert.deepEqual(advice(cleared), { domainId: "domain-1" });
  assert.equal((await app.request("/api/account", { method: "DELETE", headers })).status, 200);
  for (const res of [await callProgress(app, u.token), await readView(app, u.token)]) {
    assert.equal(res.status, 401);
    assert.doesNotMatch(await res.text(), /totalAttempted|<!doctype/);
  }
});

test("a failed read and an invalid index are progress_unavailable with no recommendation", opt, async () => {
  const u = await tokenFor("dfail");
  const broken = spied({
    getUserLatestAttemptsIn: async () => {
      throw new Error("relation attempts SECRET-SQL");
    },
  });
  const invalid = spied({ attemptsIndexState: async () => "invalid" });
  for (const { router } of [broken, invalid]) {
    const r = await result(router, u.token);
    assert.deepEqual(r.structuredContent, { error: { code: "progress_unavailable" } });
    assert.equal(r._meta, undefined);
  }
  assert.equal(invalid.reads.length, 0);
});

test("a call with the flag on logs nothing a call without it does not", opt, async () => {
  const u = await tokenFor("dlog");
  const linesOf = async (target) => {
    const from = captured.length;
    await result(target, u.token);
    return captured.slice(from).map((line) => line.replace(/"ms":\d+/, '"ms":0'));
  };
  // The default: ACADEMY_MCP_REQUEST_LOG off writes nothing at all.
  assert.deepEqual(await linesOf(spied().router), []);
  assert.deepEqual(await linesOf(spied({ dashboard: false }).router), []);
  // With the request log on, each call writes its one mcp_request line
  // (server/academy/mcp-request-log.mjs); the flag adds nothing to it and no
  // line of its own. Only the duration differs.
  const on = await linesOf(spied({ requestLog: true }).router);
  assert.deepEqual(on, await linesOf(spied({ dashboard: false, requestLog: true }).router));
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
const res = await app.request("/mcp/me", {
  method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
const body = res.status === 200 ? await res.json() : undefined;
console.log("PROBE " + JSON.stringify({
  status: res.status,
  views: body?.result.tools.map((t) => t._meta?.ui?.resourceUri).filter(Boolean),
}));
process.exit(0);
`;

function boot(env) {
  const base = { ...process.env, NODE_ENV: "test" };
  for (const k of ["ACADEMY_MCP", "ACADEMY_MCP_AUTH", "ACADEMY_MCP_DASHBOARD", "PROBE_BEARER"])
    delete base[k];
  const r = spawnSync(
    process.execPath,
    ["--import", "./tests/helpers/client-dist-fixture.mjs", "--input-type=module", "-e", PROBE],
    { cwd: repoRoot, env: { ...base, ...env }, timeout: 30_000, encoding: "utf8" },
  );
  const out = r.stdout + r.stderr;
  assert.equal(r.status, 0, out);
  const lines = out.split("\n");
  return {
    probe: JSON.parse(lines.find((l) => l.startsWith("PROBE ")).slice(6)),
    on: lines.filter((l) => l === "[mcp] dashboard view: on").length,
    ignored: lines.filter((l) => l === "[boot] ACADEMY_MCP_DASHBOARD=on ignored: /mcp/me is not mounted")
      .length,
    mentions: lines.filter((l) => /dashboard/i.test(l) && !l.startsWith("PROBE ")).length,
  };
}

describe("boot", () => {
  /** @type {Array<[string, Record<string, string>]>} */
  const unmounted = [
    ["with ACADEMY_MCP on", { ACADEMY_MCP: "on" }],
    ["with ACADEMY_MCP_AUTH=off", { ACADEMY_MCP: "on", ACADEMY_MCP_AUTH: "off" }],
    ["with no MCP flag at all", {}],
  ];
  for (const [name, env] of unmounted) {
    test(`flag on without /mcp/me boots, serves nothing and warns once: ${name}`, () => {
      const r = boot({ ...env, ACADEMY_MCP_DASHBOARD: "on" });
      assert.equal(r.probe.status, 404);
      assert.deepEqual([r.on, r.ignored, r.mentions], [0, 1, 1]);
    });
  }

  test("flag on with ACADEMY_MCP_AUTH=on logs the one boot line", () => {
    const r = boot({ ACADEMY_MCP: "on", ACADEMY_MCP_AUTH: "on", ACADEMY_MCP_DASHBOARD: "on" });
    assert.equal(r.probe.status, 401);
    assert.deepEqual([r.on, r.ignored, r.mentions], [1, 0, 1]);
  });

  for (const value of [undefined, "true", "ON"]) {
    test(
      `ACADEMY_MCP_DASHBOARD=${JSON.stringify(value)}: the application keeps the progress view`,
      opt,
      async () => {
        const u = await tokenFor(`dboot${String(value).toLowerCase()}${value === "ON" ? "caps" : ""}`);
        const r = boot({
          ACADEMY_MCP: "on",
          ACADEMY_MCP_AUTH: "on",
          PROBE_BEARER: u.token,
          ...(value === undefined ? {} : { ACADEMY_MCP_DASHBOARD: value }),
        });
        assert.deepEqual(r.probe, { status: 200, views: [PROGRESS_WIDGET_URI] });
        assert.deepEqual([r.on, r.ignored, r.mentions], [0, 0, 0]);
      },
    );
  }
});
