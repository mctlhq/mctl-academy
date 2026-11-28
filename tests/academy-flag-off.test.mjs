// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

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

test("flag off: no protected-resource-metadata path is served", async () => {
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const res = await app.request(path);
    assert.equal(res.status, 404, path);
  }
});
