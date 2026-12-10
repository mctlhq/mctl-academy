// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// Own file (own process): server/app.mjs is a module singleton, so the
// flag-off instance in academy-flag-off.test.mjs cannot be reused.
process.env.ACADEMY_MCP = "on";
delete process.env.ACADEMY_MCP_APPS;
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

test("flag on, ACADEMY_MCP_APPS unset: no view metadata and no resource", async () => {
  const rpc = async (method) =>
    (
      await app.request("/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
      })
    ).json();
  assert.ok((await rpc("tools/list")).result.tools.every((t) => t._meta === undefined));
  assert.ok((await rpc("resources/list")).error, "resources/list must be refused");
});

test("flag on: GET /mcp is not the SPA document", async () => {
  const res = await app.request("/mcp");
  assert.equal(res.status, 405);
  assert.ok(!/<!doctype html/i.test(await res.text()));
});

test("flag on, auth off: /mcp/me and other sub-paths are not served by the anonymous catalog", async () => {
  for (const path of ["/mcp/me", "/mcp/anything", "/mcp/me/"]) {
    for (const method of ["GET", "POST"]) {
      const res = await app.request(path, {
        method,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: method === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) : undefined,
      });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.ok(!(await res.text()).includes("academy_catalog"), `${method} ${path}`);
    }
  }
});

test("flag on, auth off: /api/mcp-status reports the catalog on and the personal transport off", async () => {
  const res = await app.request("/api/mcp-status");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(await res.json(), { catalog: true, personal: false, showcase: false });
});

test("flag on, auth off: the OAuth surface stays absent", async () => {
  for (const path of [
    "/.well-known/oauth-protected-resource/mcp/me",
    "/.well-known/oauth-authorization-server/api/auth",
    "/login",
    "/oauth/consent",
  ]) {
    assert.equal((await app.request(path)).status, 404, path);
  }
});
