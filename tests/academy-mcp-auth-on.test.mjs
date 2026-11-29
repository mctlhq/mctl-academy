import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { probe, assertProbe, BASE_STATUS_MCP_ON } from "./helpers/mcp-auth-probe.mjs";
import { MCP_AUTH_INVARIANTS } from "../server/academy/mcp-auth.mjs";

process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const lines = [];
const origWarn = console.warn;
console.warn = (...args) => {
  lines.push(args.join(" "));
  origWarn(...args);
};
const { app } = await import("../server/app.mjs");
console.warn = origWarn;

// The paths the provider now answers itself; every other probed path keeps its
// base status, and the blocked client-writing path behaves like an unknown one.
const PROVIDER_ANSWERS = new Set([
  "/api/auth/oauth2/authorize",
  "/api/auth/oauth2/token",
  "/api/auth/.well-known/oauth-authorization-server",
]);

test("T14 flag on and valid: probed paths keep base statuses except the provider's own", async () => {
  const results = await probe(app, BASE_STATUS_MCP_ON);
  const meta = results.find(
    (r) => r.method === "GET" && r.path === "/api/auth/.well-known/oauth-authorization-server",
  );
  assert.equal(meta.status, 200, "the provider serves its AS metadata");
  assertProbe(
    assert,
    results.filter((r) => !PROVIDER_ANSWERS.has(r.path)),
  );
});

test("T14 blocked client-writing paths behave like an unknown /api/auth path", async () => {
  const paths = [
    ...MCP_AUTH_INVARIANTS.blockedAuthPaths,
    "/admin/oauth2/create-client",
    "/admin/oauth2/resources",
  ];
  for (const p of paths) {
    for (const method of ["POST", "GET", "PATCH"]) {
      const control = (
        await app.request("/api/auth/oauth2/__control__", {
          method,
          headers: { "content-type": "application/json" },
          body: method === "GET" ? undefined : "{}",
        })
      ).status;
      const res = await app.request(`/api/auth${p}`, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      });
      assert.equal(res.status, control, `${method} ${p}`);
    }
  }
});

test("T14 the route table equals the flag-off one", async () => {
  const expected = JSON.parse(
    readFileSync(new URL("./fixtures/app-routes-mcp-on.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    app.routes.map((r) => `${r.method} ${r.path}`),
    expected,
  );
});

test("T6 /mcp still refuses Authorization and Cookie", async () => {
  for (const headers of [{ authorization: "Bearer x" }, { cookie: "a=b" }]) {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /credentials_not_accepted/);
  }
});

test("T6 logs exactly one [mcp-auth] line", () => {
  assert.equal(lines.filter((l) => l.startsWith("[mcp-auth]")).length, 1);
});
