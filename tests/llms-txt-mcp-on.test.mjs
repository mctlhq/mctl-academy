// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { assertEndpoints, assertLlmsHeaders } from "./helpers/llms-txt-mount.mjs";
import { LLMS_TXT_PATH, buildLlmsTxt } from "../server/llms-txt.mjs";
import { loadCourseCatalog } from "../server/spa.mjs";

// Own file (own process): server/app.mjs is a module singleton. The public
// endpoint is on and the personal one is not, which is where switching
// ACADEMY_MCP_AUTH off (the emergency rollback) leaves the site.
process.env.ACADEMY_MCP = "on";
for (const flag of ["ACADEMY_MCP_AUTH", "ACADEMY_MCP_APPS", "ACADEMY_MCP_DASHBOARD"]) {
  delete process.env[flag];
}
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
const { app } = await import("../server/app.mjs");

const PUBLIC_ONLY = { catalog: true, personal: false, showcase: false };

test("ACADEMY_MCP only: the public endpoint is mounted, the personal one is not", async () => {
  assert.deepEqual(await (await app.request("/api/mcp-status")).json(), PUBLIC_ONLY);
  const rpc = await app.request("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(rpc.status, 200);
  assert.equal((await app.request("/mcp/me", { method: "POST" })).status, 404);
});

test("ACADEMY_MCP only: /llms.txt advertises the public endpoint and not the personal one", async () => {
  const res = await app.request(LLMS_TXT_PATH);
  assertLlmsHeaders(res);
  const body = await res.text();
  assertEndpoints(body, PUBLIC_ONLY);
  assert.equal(body, buildLlmsTxt(loadCourseCatalog(), PUBLIC_ONLY));
});
