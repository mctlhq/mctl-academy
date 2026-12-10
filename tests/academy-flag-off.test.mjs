// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { probe, assertProbe, BASE_STATUS_MCP_OFF } from "./helpers/mcp-auth-probe.mjs";

// ACADEMY_MCP is unset in the suite, so this is the flag-off baseline: /mcp
// is whatever it was before the adapter existed (the SPA's not-found page for
// GET, the router's default 404 for other methods), never a JSON-RPC answer.
delete process.env.ACADEMY_MCP;
const { app } = await import("../server/app.mjs");

test("flag off: /mcp does not exist, for any method", async () => {
  for (const method of ["GET", "POST", "DELETE"]) {
    const res = await app.request("/mcp", {
      method,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: method === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) : undefined,
    });
    assert.equal(res.status, 404, method);
    assert.ok(!(res.headers.get("content-type") ?? "").includes("event-stream"), method);
    assert.ok(!(await res.text()).includes('"jsonrpc"'), method);
  }
});

test("flag off: /api/mcp-status reports everything off", async () => {
  const res = await app.request("/api/mcp-status");
  assert.deepEqual(await res.json(), { catalog: false, personal: false, showcase: false });
});

test("flag off: no protected-resource-metadata path is served", async () => {
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const res = await app.request(path);
    assert.equal(res.status, 404, path);
  }
});

test("flag off: userinfo and introspect answer like an unknown /api/auth path", async () => {
  for (const method of ["GET", "POST"]) {
    const control = await app.request("/api/auth/oauth2/__control__", { method });
    for (const path of ["/api/auth/oauth2/userinfo", "/api/auth/oauth2/introspect"]) {
      assert.equal((await app.request(path, { method })).status, control.status, `${method} ${path}`);
    }
  }
});

test("flag off: OAuth and well-known paths answer as on base 929b216, and the route table is unchanged", async () => {
  assertProbe(assert, await probe(app, BASE_STATUS_MCP_OFF));
  const expected = JSON.parse(readFileSync(new URL("./fixtures/app-routes.json", import.meta.url), "utf8"));
  assert.deepEqual(
    app.routes.map((r) => `${r.method} ${r.path}`),
    expected,
  );
});

test("flag off: the first-party app frame is not served", async () => {
  const res = await app.request("/app-frame/catalog/1.1.0");
  assert.notEqual((await res.text()).includes("mctl-academy-catalog"), true);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
});
