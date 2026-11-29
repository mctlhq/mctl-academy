// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// Own file (own process): server/app.mjs is a module singleton, so the
// flag-off instance in academy-flag-off.test.mjs cannot be reused.
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
delete process.env.PUBLIC_BASE_URL;
const { app } = await import("../server/app.mjs");

test("flag on: POST /mcp answers tools/list with the security headers", async () => {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  const body = await res.json();
  assert.deepEqual(body.result.tools.map((t) => t.name).sort(), ["academy_catalog", "academy_course"]);
});

test("flag on: GET /mcp is not the SPA document", async () => {
  for (const path of ["/mcp", "/mcp/anything"]) {
    const res = await app.request(path);
    assert.equal(res.status, 405, path);
    assert.ok(!/<!doctype html/i.test(await res.text()), path);
  }
});
