import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// The practice-scope latch (issue #746, PR 2): ACADEMY_PRACTICE_SCOPES=on lets the provider accept academy:practice.read
// and .write and advertises nothing new. T6: the AS metadata, the PRM, the 401 challenge and the operator rows are
// byte-identical with the latch on and off, and an authorize without `scope` yields the baseline, also for a client
// discovered by CIMD under the latch (whose stored scopes name the practice scopes). On its own throwaway database
// like tests/academy-mcp-auth-provider.test.mjs; CIMD on, its documents answered by a stub transport.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_PRACTICE_SCOPES = "on";
process.env.ACADEMY_MCP_CIMD = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { auth, authPool, asServerMetadata } = await import("../server/auth.mjs");
const { MCP_AUTH_INVARIANTS, advertisedAuthMetadata, mcpAuthProviderOptions, readMcpAuthConfig } =
  await import("../server/academy/mcp-auth.mjs");
const { challenge, protectedResourceMetadata } = await import("../server/academy/mcp-me.mjs");
const { validateCreateSpec } = await import("../server/academy/oauth-client-policy.mjs");
const { cimdTransport } = await import("../server/academy/cimd.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false, timeout: 60_000 };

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

// ---------------------------------------------------------------------------------------------------------- T6

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** AS metadata, PRM and the 401 challenge of a server booted in its own process with `extra` over this environment. */
function surfaces(extra) {
  const env = { ...process.env, ...extra };
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete env[k];
  const r = spawnSync(
    process.execPath,
    ["--import", "./tests/helpers/client-dist-fixture.mjs", "tests/helpers/print-practice-surfaces.mjs"],
    { cwd: repoRoot, env, encoding: "utf8", timeout: 60_000 },
  );
  assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.split("\n").find((l) => l.startsWith("SURFACES "));
  assert.ok(line, r.stdout);
  return line.slice("SURFACES ".length);
}

test("T6 AS metadata, PRM and the 401 challenge are byte-identical with the latch on and off", opt, () => {
  for (const cimd of ["on", undefined]) {
    const off = surfaces({ ACADEMY_PRACTICE_SCOPES: undefined, ACADEMY_MCP_CIMD: cimd });
    const on = surfaces({ ACADEMY_PRACTICE_SCOPES: "on", ACADEMY_MCP_CIMD: cimd });
    assert.equal(on, off, `CIMD ${cimd ?? "off"}`);
    // And both are the baseline itself, not merely equal to each other.
    const parsed = JSON.parse(on);
    assert.equal(parsed.as.status, 200);
    assert.deepEqual(JSON.parse(parsed.as.body).scopes_supported, BASELINE);
    assert.equal(parsed.prm.status, 200);
    assert.deepEqual(JSON.parse(parsed.prm.body).scopes_supported, BASELINE);
    assert.equal(parsed.challenge.status, 401);
    assert.match(parsed.challenge.wwwAuthenticate, /^Bearer /);
    assert.doesNotMatch(on, /practice/);
  }
});

test("T6 operator rows keep the baseline scopes and their specDigest", () => {
  const spec = {
    clientId: "t6-operator",
    name: "T6 operator",
    redirectUris: ["http://127.0.0.1:33418/cb"],
    actor: "t6",
  };
  const r = /** @type {any} */ (validateCreateSpec(spec, { resource: "http://localhost:8080/mcp/me" }));
  assert.deepEqual(r.row.scopes, BASELINE);
  // Pinned on main before the latch could matter (b02e7b9): an operator row is the same with the latch on or off.
  assert.equal(r.specDigest, "7b2b366aa275a3637d3004f155131f1b0a86ee080b36487a91193e55b457e2e8");
});

const CLAUDE = {
  client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  client_name: "Claude",
  client_uri: "https://claude.ai",
  redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
cimdTransport.fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  return url === CLAUDE.client_id
    ? Response.json(CLAUDE, { headers: { "cache-control": "max-age=0" } })
    : new Response("no", { status: 404 });
};

test(
  "T6 a client discovered by CIMD under the latch, authorizing without scope, is asked for the baseline only",
  opt,
  async () => {
    const user = await authedUser({ githubLogin: "t6-cimd" });
    const verifier = randomBytes(32).toString("base64url");
    const q = new URLSearchParams({
      response_type: "code",
      client_id: CLAUDE.client_id,
      redirect_uri: CLAUDE.redirect_uris[0],
      state: "st",
      resource: "http://localhost:8080/mcp/me",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
      code_challenge_method: "S256",
    });
    const res = await app.request(`/api/auth/oauth2/authorize?${q}`, { headers: { Cookie: user.cookie } });
    const loc = res.headers.get("location") ?? "";
    const page = new URL(loc, "http://localhost:8080");
    assert.equal(page.pathname, "/oauth/consent", `${res.status} ${loc}`);
    assert.equal(page.searchParams.get("scope"), BASELINE.join(" "));
    // What the provider would have fallen back to: the stored client names the practice scopes too.
    const row = await authPool.query(`select scopes from "oauthClient" where "clientId" = $1`, [
      CLAUDE.client_id,
    ]);
    assert.ok(row.rows[0].scopes.includes("academy:practice.read"), JSON.stringify(row.rows[0].scopes));

    const granted = await app.request("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { Cookie: user.cookie, Origin: "http://localhost:8080", "content-type": "application/json" },
      body: JSON.stringify({ accept: true, oauth_query: page.search.slice(1) }),
    });
    const json = await granted.json();
    assert.equal(granted.status, 200, JSON.stringify(json));
    const code = new URL(json.url).searchParams.get("code");
    assert.ok(code, json.url);
    const consent = await authPool.query(`select scopes from "oauthConsent" where "userId" = $1`, [
      user.userId,
    ]);
    assert.deepEqual(consent.rows[0].scopes, BASELINE);
    const t = await app.request("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: CLAUDE.redirect_uris[0],
        client_id: CLAUDE.client_id,
        code_verifier: verifier,
        resource: "http://localhost:8080/mcp/me",
      }),
    });
    const tokens = await t.json();
    assert.equal(t.status, 200, JSON.stringify(tokens));
    assert.equal(tokens.scope, BASELINE.join(" "));
  },
);
