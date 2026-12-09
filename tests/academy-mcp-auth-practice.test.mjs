import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// The practice-scope latch (issue #746, PR 2): ACADEMY_PRACTICE_SCOPES=on lets the provider accept academy:practice.read
// and .write and advertises nothing new. Off, every output is what it was (the pinned suites cover that); this file
// covers on, on its own throwaway database like tests/academy-mcp-auth-provider.test.mjs.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_PRACTICE_SCOPES = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { auth, authPool, asServerMetadata } = await import("../server/auth.mjs");
const { MCP_AUTH_INVARIANTS, advertisedAuthMetadata, mcpAuthProviderOptions, readMcpAuthConfig } =
  await import("../server/academy/mcp-auth.mjs");
const { challenge, protectedResourceMetadata } = await import("../server/academy/mcp-me.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const BASELINE = ["academy:progress.read", "offline_access"];
const PRACTICE = ["academy:practice.read", "academy:practice.write"];
const valid = {
  ACADEMY_MCP: "on",
  ACADEMY_MCP_AUTH: "on",
  PUBLIC_BASE_URL: "https://academy.example",
  BETTER_AUTH_URL: "https://academy.example",
};

test("the latch is exactly `on` and only with the personal endpoint on", () => {
  for (const v of [undefined, "", "On", "ON", "true", "1", " on", "on ", "off"]) {
    const { config } = readMcpAuthConfig({ ...valid, ACADEMY_PRACTICE_SCOPES: v }, { isProduction: false });
    assert.equal(config.practice, undefined, String(v));
  }
  const on = readMcpAuthConfig({ ...valid, ACADEMY_PRACTICE_SCOPES: "on" }, { isProduction: false });
  assert.equal(on.config.practice, true);
  assert.deepEqual(readMcpAuthConfig({ ACADEMY_PRACTICE_SCOPES: "on" }, { isProduction: false }), {});
});

test("provider options: off is the baseline alone; on adds the practice scopes and cuts the advertised list back", () => {
  const off = mcpAuthProviderOptions({ resource: "https://academy.example/mcp/me" });
  assert.deepEqual(off.scopes, BASELINE);
  for (const k of [
    "advertisedMetadata",
    "clientRegistrationDefaultScopes",
    "clientRegistrationAllowedScopes",
  ]) {
    assert.equal(Object.hasOwn(off, k), false, k);
  }
  const on = mcpAuthProviderOptions({
    resource: "https://academy.example/mcp/me",
    practice: true,
    cimd: true,
  });
  assert.deepEqual(on.scopes, [...BASELINE, ...PRACTICE]);
  assert.deepEqual(on.advertisedMetadata, { scopes_supported: BASELINE });
  assert.deepEqual(on.clientRegistrationDefaultScopes, BASELINE);
  assert.deepEqual(on.clientRegistrationAllowedScopes, PRACTICE);
  assert.deepEqual(MCP_AUTH_INVARIANTS.scopes, BASELINE, "the invariant baseline never moves");
  assert.equal(MCP_AUTH_INVARIANTS.requiredScope, "academy:progress.read");
});

test("advertisedAuthMetadata keeps scopes_supported at the baseline with the latch on, and leaves it alone off", () => {
  const meta = { scopes_supported: [...BASELINE, ...PRACTICE], token_endpoint_auth_methods_supported: ["x"] };
  assert.deepEqual(advertisedAuthMetadata(meta, { practice: true }).scopes_supported, BASELINE);
  assert.deepEqual(advertisedAuthMetadata(meta, {}).scopes_supported, [...BASELINE, ...PRACTICE]);
});

test("booted with the latch on: the provider accepts the practice scopes, and nothing advertises them", async () => {
  /** @type {any} */
  const plugin = auth.options.plugins.find((p) => p.id === "oauth-provider");
  assert.deepEqual(plugin.options.scopes, [...BASELINE, ...PRACTICE]);
  const raw = await auth.api.getOAuthServerConfig({ asResponse: false });
  assert.deepEqual(raw.scopes_supported, BASELINE, "the library's own document");
  assert.deepEqual((await asServerMetadata()).scopes_supported, BASELINE, "the served document");
  const config = { publicBaseUrl: "https://academy.example", resource: "https://academy.example/mcp/me" };
  assert.deepEqual(protectedResourceMetadata({ config, issuer: "x" }).scopes_supported, BASELINE);
  assert.ok(!challenge(config).includes("practice"));
  assert.ok(!challenge(config, "insufficient_scope").includes("practice"));
});
