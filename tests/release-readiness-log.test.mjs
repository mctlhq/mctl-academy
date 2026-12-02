import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  emitLog,
  formatLogLine,
  logFenceOutcome,
  runtimeReport,
  startRuntimeReport,
} from "../server/academy/runtime-report.mjs";
import { writeRequestLog } from "../server/middleware/request-log.mjs";
import { createConnectionsRouter } from "../server/routes/account-connections.mjs";

const SECRETISH = /Bearer|[A-Za-z0-9_-]{32,}|@|\d+\.\d+\.\d+\.\d+/;

test("runtimeReport returns exactly the allowlisted keys", () => {
  const r = runtimeReport({ ACADEMY_MCP: "on", ACADEMY_MCP_AUTH: "on" });
  assert.deepEqual(Object.keys(r), ["level", "msg", "version", "mcp_on", "mcp_auth_on", "fence"]);
  assert.equal(r.mcp_on, 1);
  assert.equal(r.mcp_auth_on, 1);
  assert.equal(r.fence, 1);
  assert.doesNotMatch(JSON.stringify(r), SECRETISH);
});

test("flags use the exact-string rule", () => {
  for (const v of ["ON", " on", "true", "1", undefined]) {
    const r = runtimeReport({ ACADEMY_MCP: v, ACADEMY_MCP_AUTH: v });
    assert.equal(r.mcp_on, 0);
    assert.equal(r.mcp_auth_on, 0);
  }
});

test("the writer rejects unknown keys and emitLog never throws", () => {
  assert.throws(() => formatLogLine({ level: "info", userId: "x" }));
  const lines = [];
  emitLog({ level: "info", userId: "x" }, (l) => lines.push(l));
  assert.deepEqual(lines, []);
  assert.doesNotThrow(() =>
    emitLog({ level: "info", msg: "m" }, () => {
      throw new Error("boom");
    }),
  );
});

test("startRuntimeReport writes at boot, then on the interval, on an unref'd timer", async () => {
  const lines = [];
  const timer = startRuntimeReport({ env: {}, intervalMs: 10, write: (l) => lines.push(l) });
  assert.equal(lines.length, 1);
  await new Promise((r) => setTimeout(r, 45));
  clearInterval(timer);
  assert.ok(lines.length >= 2);
  assert.equal(timer.hasRef(), false);
  assert.equal(JSON.parse(lines[0]).msg, "academy_runtime");
});

test("apiErrorLog key order is pinned for the Promtail regex", () => {
  const lines = [];
  writeRequestLog({ method: "POST", path: "/mcp/me", status: 401, ms: 3 }, (l) => lines.push(l));
  assert.deepEqual(Object.keys(JSON.parse(lines[0])), ["level", "msg", "method", "path", "status", "ms"]);
  assert.match(lines[0], /"msg":"api_response".*"path":"\/mcp\/me","status":401/);
});

test("logFenceOutcome: refusals logged, success silent, response untouched", async () => {
  const lines = [];
  const w = (l) => lines.push(JSON.parse(l));
  const refused = new Response(null, {
    status: 302,
    headers: { location: "https://client.invalid/cb?error=server_error&state=SECRET&code=SECRETCODE" },
  });
  logFenceOutcome("/oauth2/authorize", refused, w);
  logFenceOutcome("/oauth2/consent", Response.json({ error: "x" }, { status: 503 }), w);
  logFenceOutcome(
    "/oauth2/authorize",
    new Response(null, { status: 302, headers: { location: "https://c.invalid/cb?code=abc&state=s" } }),
    w,
  );
  logFenceOutcome("/oauth2/token", Response.json({ ok: true }), w);
  assert.deepEqual(lines, [
    { level: "warn", msg: "oauth_fence_outcome", path: "/oauth2/authorize", outcome: "refused", status: 302 },
    { level: "warn", msg: "oauth_fence_outcome", path: "/oauth2/consent", outcome: "refused", status: 503 },
  ]);
  assert.doesNotMatch(JSON.stringify(lines), /SECRET|client\.invalid/);
  assert.equal(refused.bodyUsed, false);
  assert.equal(refused.headers.get("location")?.includes("state=SECRET"), true);
  assert.doesNotThrow(() =>
    logFenceOutcome("/x", Response.json({}, { status: 500 }), () => {
      throw new Error("boom");
    }),
  );
});

test("oauth_db_conflict: retried once, then failed, response unchanged", async () => {
  const flaky = (failures) => {
    let calls = 0;
    return {
      connect: async () => ({
        query: async (sql) => {
          if (typeof sql === "string" && sql.startsWith("DELETE")) {
            calls += 1;
            if (calls <= failures) throw Object.assign(new Error("deadlock"), { code: "40P01" });
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };
  };
  const run = async (failures) => {
    const router = new Hono().route(
      "/",
      createConnectionsRouter({
        pool: flaky(failures),
        getSession: async () => ({ user: { id: "user-1" } }),
      }),
    );
    const lines = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (l) => lines.push(JSON.parse(l));
    console.error = () => {};
    try {
      const res = await router.request("/client-1", {
        method: "DELETE",
        headers: { Origin: "http://localhost:8080", Host: "localhost:8080" },
      });
      return { status: res.status, lines };
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  };
  const once = await run(1);
  assert.deepEqual(
    once.lines.map((l) => l.outcome),
    ["retried"],
  );
  assert.equal(once.lines[0].msg, "oauth_db_conflict");
  assert.equal(once.lines[0].code, "40P01");
  assert.doesNotMatch(JSON.stringify(once.lines), /user-1|client-1/);
  const twice = await run(2);
  assert.equal(twice.status, 500);
  assert.deepEqual(
    twice.lines.map((l) => l.outcome),
    ["retried", "failed"],
  );
});
