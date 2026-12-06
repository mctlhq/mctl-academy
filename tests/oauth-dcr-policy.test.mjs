import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkDcrRegistration,
  generateDcrClientId,
  isAllowedDcrRedirectUri,
  isDcrClientId,
  isIssuedDcrClientId,
} from "../server/academy/dcr.mjs";
import { CLIENT_ID_RE, isUrlClientId } from "../server/academy/oauth-client-policy.mjs";
import {
  advertisedAuthMetadata,
  isBlockedAuthPath,
  mcpAuthProviderOptions,
  readMcpAuthConfig,
} from "../server/academy/mcp-auth.mjs";

const ok = (uris, extra = {}) => ({ token_endpoint_auth_method: "none", redirect_uris: uris, ...extra });

test("issued ids are in the dcr class and in no other class", () => {
  for (let i = 0; i < 50; i++) {
    const id = generateDcrClientId();
    assert.equal(isIssuedDcrClientId(id), true, id);
    assert.equal(isDcrClientId(id), true);
    assert.equal(CLIENT_ID_RE.test(id), false, "an operator id cannot be a dcr id");
    assert.equal(isUrlClientId(id), false);
  }
  assert.equal(isIssuedDcrClientId("dcr_short"), false);
  assert.equal(isDcrClientId("dcr-operator"), false);
});

test("allowlisted redirect URIs pass", () => {
  for (const u of [
    "https://www.cursor.com/agents/mcp/oauth/callback",
    "cursor://anysphere.cursor-mcp/oauth/callback",
    "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-abc123",
    "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-x",
    "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-1/2",
    "https://app.notion.com/oauth/callback",
    "https://ray.run/mcp/callback",
    "https://mcp.mctl.ai/servers-callback",
    "http://127.0.0.1:33418/callback",
    "http://localhost:6274/oauth/callback",
    "http://[::1]:8080/cb",
  ]) {
    assert.equal(isAllowedDcrRedirectUri(u), true, u);
  }
});

test("everything else is refused", () => {
  for (const u of [
    "https://evil.example/callback",
    "https://www.cursor.com/agents/mcp/oauth/callback/extra",
    "https://cursor.com/agents/mcp/oauth/callback",
    "cursor://anysphere.cursor-mcp/oauth/callback?x=1",
    "evil://anysphere.cursor-mcp/oauth/callback",
    "https://oauth-redirect.googleusercontent.com/r/other",
    "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-x/../../evil",
    "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-x/%2e%2e/evil",
    "https://app.notion.com.evil.example/cb",
    "https://app.notion.com@evil.example/cb",
    "https://u:p@app.notion.com/cb",
    "http://app.notion.com/cb",
    "https://APP.notion.com/cb",
    "https://app.notion.com:8443/cb",
    "https://app.notion.com/cb#frag",
    "https://app.notion.com/c b",
    "https://mcp.mctl.ai/servers-callback/",
    "https://dash.cloudflare.com/x/one/access-controls/ai-controls/mcp-server/oauth-callback/academy",
    "http://127.0.0.1/cb",
    "http://127.0.0.1:9/",
    "http://127.0.0.1:9/cb?x=1",
    "https://127.0.0.1:9/cb",
    "http://10.0.0.1:9/cb",
    "",
    "not a uri",
    `https://app.notion.com/${"a".repeat(600)}`,
    42,
  ]) {
    assert.equal(isAllowedDcrRedirectUri(u), false, String(u));
  }
});

test("a registration must be a public client on allowlisted URIs", () => {
  assert.equal(checkDcrRegistration(ok(["https://mcp.mctl.ai/servers-callback"])), null);
  assert.equal(
    checkDcrRegistration(
      ok(["http://127.0.0.1:9/cb"], {
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "academy:progress.read offline_access",
        client_name: "Claude Code",
      }),
    ),
    null,
  );
  const refused = [
    [{ redirect_uris: ["http://127.0.0.1:9/cb"] }, "invalid_client_metadata"],
    [
      ok(["http://127.0.0.1:9/cb"], { token_endpoint_auth_method: "client_secret_basic" }),
      "invalid_client_metadata",
    ],
    [
      { ...ok(["http://127.0.0.1:9/cb"]), token_endpoint_auth_method: "private_key_jwt" },
      "invalid_client_metadata",
    ],
    [ok(["http://127.0.0.1:9/cb"], { jwks_uri: "https://evil.example/jwks" }), "invalid_client_metadata"],
    [ok(["http://127.0.0.1:9/cb"], { client_secret: "x" }), "invalid_client_metadata"],
    [ok(["http://127.0.0.1:9/cb"], { contacts: ["a@b.c"] }), "invalid_client_metadata"],
    [ok(["http://127.0.0.1:9/cb"], { resources: ["https://evil.example/mcp"] }), "invalid_client_metadata"],
    [ok(["http://127.0.0.1:9/cb"], { require_pkce: false }), "invalid_client_metadata"],
    [ok(["http://127.0.0.1:9/cb"], { grant_types: ["client_credentials"] }), "invalid_client_metadata"],
    [ok(["http://127.0.0.1:9/cb"], { grant_types: ["implicit"] }), "invalid_client_metadata"],
    [ok(["http://127.0.0.1:9/cb"], { response_types: ["token"] }), "invalid_client_metadata"],
    [ok(["http://127.0.0.1:9/cb"], { scope: "openid" }), "invalid_scope"],
    [ok(["http://127.0.0.1:9/cb"], { client_name: "x".repeat(600) }), "invalid_client_metadata"],
    [ok([]), "invalid_redirect_uri"],
    [ok(["http://127.0.0.1:9/cb", "https://evil.example/cb"]), "invalid_redirect_uri"],
    [ok(Array.from({ length: 9 }, (_, i) => `http://127.0.0.1:${i + 1}/cb`)), "invalid_redirect_uri"],
    [null, "invalid_client_metadata"],
    [[], "invalid_client_metadata"],
  ];
  for (const [body, error] of refused) {
    assert.equal(checkDcrRegistration(body)?.error, error, JSON.stringify(body)?.slice(0, 120));
  }
});

test("the flag opens /oauth2/register and nothing else", () => {
  const env = {
    ACADEMY_MCP: "on",
    ACADEMY_MCP_AUTH: "on",
    PUBLIC_BASE_URL: "https://academy.example",
    BETTER_AUTH_URL: "https://academy.example/api/auth",
  };
  const off = readMcpAuthConfig(env, { isProduction: true }).config;
  const on = readMcpAuthConfig({ ...env, ACADEMY_MCP_DCR: "on" }, { isProduction: true }).config;
  assert.equal(off.dcr, undefined);
  assert.equal(
    readMcpAuthConfig({ ...env, ACADEMY_MCP_DCR: "ON" }, { isProduction: true }).config.dcr,
    undefined,
  );
  assert.equal(on.dcr, true);
  assert.equal(isBlockedAuthPath("/oauth2/register", off), true);
  assert.equal(isBlockedAuthPath("/oauth2/register", on), false);
  for (const p of [
    "/oauth2/create-client",
    "/oauth2/update-client",
    "/admin/oauth2/x",
    "/oauth2/introspect",
  ]) {
    assert.equal(isBlockedAuthPath(p, on), true, p);
  }
  const optsOff = mcpAuthProviderOptions(off);
  assert.equal(optsOff.allowDynamicClientRegistration, false);
  assert.equal(optsOff.allowUnauthenticatedClientRegistration, undefined);
  assert.equal(optsOff.generateClientId, undefined);
  const optsOn = mcpAuthProviderOptions(on);
  assert.equal(optsOn.allowDynamicClientRegistration, true);
  assert.equal(optsOn.allowUnauthenticatedClientRegistration, true);
  assert.equal(optsOn.clientRegistrationDefaultApplicationType, "infer");
  assert.deepEqual(optsOn.clientRegistrationDefaultResources, ["https://academy.example/mcp/me"]);
  assert.equal(isIssuedDcrClientId(optsOn.generateClientId()), true);
});

test("the advertised metadata carries registration_endpoint only with the flag on", () => {
  const meta = {
    issuer: "https://a.example",
    registration_endpoint: "https://a.example/api/auth/oauth2/register",
  };
  assert.equal(advertisedAuthMetadata(meta, {}).registration_endpoint, undefined);
  assert.equal(advertisedAuthMetadata(meta, { cimd: true }).registration_endpoint, undefined);
  assert.equal(advertisedAuthMetadata(meta, { dcr: true }).registration_endpoint, meta.registration_endpoint);
});
