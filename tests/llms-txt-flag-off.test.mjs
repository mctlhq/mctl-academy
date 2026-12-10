// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { assertEndpoints, assertLlmsHeaders } from "./helpers/llms-txt-mount.mjs";
import { LLMS_TXT_PATH, buildLlmsTxt } from "../server/llms-txt.mjs";
import { loadCourseCatalog } from "../server/spa.mjs";

// Own file (own process): server/app.mjs is a module singleton, so each mount
// state of /llms.txt needs a boot of its own. Here neither MCP flag is set;
// tests/llms-txt.test.mjs boots with both on.
for (const flag of ["ACADEMY_MCP", "ACADEMY_MCP_AUTH", "ACADEMY_MCP_APPS", "ACADEMY_MCP_DASHBOARD"]) {
  delete process.env[flag];
}
const { app } = await import("../server/app.mjs");

const NONE = { catalog: false, personal: false, showcase: false };

test("flags off: neither MCP endpoint is mounted, and the status says so", async () => {
  assert.deepEqual(await (await app.request("/api/mcp-status")).json(), NONE);
  for (const path of ["/mcp", "/mcp/me"]) {
    assert.equal((await app.request(path, { method: "POST" })).status, 404, path);
  }
});

test("flags off: /llms.txt is served and advertises no MCP endpoint", async () => {
  const res = await app.request(LLMS_TXT_PATH);
  assertLlmsHeaders(res);
  const body = await res.text();
  assertEndpoints(body, NONE);
  const catalog = loadCourseCatalog();
  assert.equal(body, buildLlmsTxt(catalog, NONE));
  // The rest of the file is not behind the flags.
  for (const c of catalog) assert.ok(body.includes(`/courses/${c.id})`), c.id);
});
