import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { auth } = await import("../server/auth.mjs");
const { MCP_AUTH_INVARIANTS } = await import("../server/academy/mcp-auth.mjs");

const plugin = auth.options.plugins.find((p) => p.id === "oauth-provider");

test("T15a AS metadata: S256 only, no registration endpoint, no OIDC scopes", async () => {
  const res = await auth.handler(
    new Request("http://localhost:8080/api/auth/.well-known/oauth-authorization-server"),
  );
  assert.equal(res.status, 200);
  const meta = await res.json();
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  assert.equal(meta.registration_endpoint, undefined);
  assert.equal(meta.authorization_response_iss_parameter_supported, true);
  for (const s of ["openid", "profile", "email", "offline_access"]) {
    assert.ok(!(meta.scopes_supported ?? []).includes(s), s);
  }
  assert.ok(
    (meta.scopes_supported ?? []).includes("academy:progress.read") || meta.scopes_supported === undefined,
  );
});

test("T16 endpoint inventory equals the fixture; client-writing paths are blocked", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/oauth-provider-endpoints.json", import.meta.url), "utf8"),
  );
  const rows = Object.values(plugin.endpoints)
    .map((e) => `${[].concat(e.options?.method ?? "*").join(",")} ${e.path}`)
    .sort();
  assert.deepEqual(rows, fixture);
  const writes = fixture
    .filter((r) => !r.startsWith("GET ") && !r.startsWith("GET,"))
    .map((r) => r.split(" ")[1])
    .filter((p) => /(register|create-client|update-client|delete-client|rotate-|resources)/.test(p));
  assert.ok(writes.length >= 6);
  for (const p of writes) {
    const blocked =
      MCP_AUTH_INVARIANTS.blockedAuthPaths.includes(p) ||
      MCP_AUTH_INVARIANTS.blockedAuthPrefixes.some((x) => p.startsWith(x));
    assert.ok(blocked, `${p} must be blocked`);
  }
});
