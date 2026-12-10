import { test } from "node:test";
import assert from "node:assert/strict";
import {
  academyDcrPlugin,
  checkDcrRegistration,
  generateDcrClientId,
  isDcrClientId,
  isIssuedDcrClientId,
  matchDcrRedirectUri,
  readExtraRedirectUris,
} from "../server/academy/dcr.mjs";
import { CLIENT_ID_RE, isUrlClientId } from "../server/academy/oauth-client-policy.mjs";
import {
  MCP_AUTH_INVARIANTS,
  advertisedAuthMetadata,
  isBlockedAuthPath,
  mcpAuthProviderOptions,
  readMcpAuthConfig,
} from "../server/academy/mcp-auth.mjs";
import { SWEEP_LIMITS } from "../server/academy/oauth-ledger-sweep.mjs";

const PORTAL = "https://mcp.mctl.ai/servers-callback";
// The shape of the portal's admin callback; the account id is a placeholder.
const DASHBOARD =
  "https://dash.cloudflare.com/ACCOUNT_ID/one/access-controls/ai-controls/mcp-server/oauth-callback/academy";
const CURSOR = [
  "http://localhost:8787/callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
];
const google = (env, kind, id = "abc123") =>
  `https://oauth-redirect${env}.googleusercontent.com/${kind}/user_bound_custom-mcp-${id}`;
const GOOGLE = ["", "-sandbox", "-test"].flatMap((env) => [google(env, "r"), google(env, "a")]);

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

test("allowlisted redirect URIs pass, and what is logged of them names no user and no account", () => {
  for (const u of [PORTAL, ...CURSOR]) assert.equal(matchDcrRedirectUri(u), u);
  for (const u of GOOGLE) assert.equal(matchDcrRedirectUri(u), "google-custom-connector", u);
  assert.equal(matchDcrRedirectUri(DASHBOARD, [DASHBOARD]), "ACADEMY_MCP_DCR_REDIRECT_URIS");
});

test("everything else is refused", () => {
  for (const u of [
    "https://evil.example/callback",
    "https://www.cursor.com/agents/mcp/oauth/callback/extra",
    "https://www.cursor.com/agents/mcp/oauth/callback?x=1",
    "https://cursor.com/agents/mcp/oauth/callback",
    "cursor://anysphere.cursor-mcp/oauth/callback?x=1",
    "cursor://anysphere.cursor-retrieval/oauth/callback",
    "evil://anysphere.cursor-mcp/oauth/callback",
    // Loopback is Cursor's one callback, not any port and path.
    "http://localhost:8788/callback",
    "http://localhost:8787/other",
    "http://127.0.0.1:8787/callback",
    "https://localhost:8787/callback",
    "https://oauth-redirect.googleusercontent.com/r/other",
    google("", "r", ""),
    google("", "x"),
    google("", "r", "x/y"),
    google("", "r", "x?y=1"),
    google("", "r", "x#frag"),
    google("", "r", "x\n"),
    google("", "r", "x/../../evil"),
    google("", "r", "../evil"),
    google("", "r", "%2e%2e/evil"),
    google("", "r", "a".repeat(129)),
    google(".evil.example/", "r"),
    google("", "r").replace("https:", "http:"),
    google("", "r").replace("https://", "https://u:p@"),
    // Dropped by the owner on 2026-12-10, with no exact callback on record.
    "https://app.notion.com/oauth/callback",
    "https://ray.run/oauth/callback",
    `${PORTAL}/`,
    `${PORTAL}#frag`,
    "https://mcp.mctl.ai:8443/servers-callback",
    "https://MCP.mctl.ai/servers-callback",
    DASHBOARD,
    "",
    "not a uri",
    42,
  ]) {
    assert.equal(matchDcrRedirectUri(u), null, String(u));
  }
  for (const u of [`${DASHBOARD}/x`, `${DASHBOARD}?x=1`, DASHBOARD.replace("ACCOUNT_ID", "OTHER_ID")]) {
    assert.equal(matchDcrRedirectUri(u, [DASHBOARD]), null, u);
  }
});

test("the extra redirect URIs are exact https URLs, and a bad one is named by position only", () => {
  for (const unset of [undefined, "", "  "]) assert.deepEqual(readExtraRedirectUris(unset), { uris: [] });
  assert.deepEqual(readExtraRedirectUris(` ${DASHBOARD} , https://portal.example/cb`), {
    uris: [DASHBOARD, "https://portal.example/cb"],
  });
  for (const bad of [
    DASHBOARD.replace("https:", "http:"),
    "cursor://x.y/ACCOUNT_ID",
    "https://dash.example/ACCOUNT_ID/*",
    "https://dash.example/ACCOUNT_ID?x=1",
    "https://dash.example/ACCOUNT_ID?",
    "https://dash.example/ACCOUNT_ID#x",
    "https://u:p@dash.example/ACCOUNT_ID",
    "https://DASH.example/ACCOUNT_ID",
    "https://dash.example/ACCOUNT_ID/../x",
    "https://ACCOUNT_ID.example/".toLowerCase(),
    `https://dash.example/ACCOUNT_ID/${"a".repeat(512)}`,
    "ACCOUNT_ID",
    "",
  ]) {
    const r = readExtraRedirectUris(`https://portal.example/cb,${bad}`);
    assert.match(r.problem ?? "", /^ACADEMY_MCP_DCR_REDIRECT_URIS entry 2 must be/, bad);
    assert.doesNotMatch(r.problem ?? "", /account_id/i);
  }
  const nine = Array.from({ length: 9 }, (_, i) => `https://portal.example/${i}`).join(",");
  assert.match(readExtraRedirectUris(nine).problem ?? "", /at most 8/);
});

test("a host's whole set of callbacks registers in one request", () => {
  assert.equal(checkDcrRegistration(ok(CURSOR)), null);
  assert.equal(checkDcrRegistration(ok(GOOGLE)), null);
  assert.equal(checkDcrRegistration(ok([PORTAL, DASHBOARD]), [DASHBOARD]), null);
  assert.equal(checkDcrRegistration(ok([PORTAL, DASHBOARD]))?.error, "invalid_redirect_uri");
});

/** The hook of the plugin, called with the context better-auth would give it. */
async function runHook(config, ctx) {
  const logs = [];
  const lib = {
    createAuthMiddleware: (fn) => fn,
    APIError: class extends Error {
      constructor(_status, body) {
        super(body.error);
      }
    },
    log: (l) => logs.push(l),
  };
  for (const { matcher, handler } of academyDcrPlugin(config, lib).hooks.before) {
    if (matcher(ctx)) await handler(ctx);
  }
  return logs;
}

test("only allowlisted registration fields reach the provider", async () => {
  const known = ok([PORTAL, DASHBOARD], { client_name: "Portal", application_type: "web" });
  const body = {
    ...known,
    metadata: { a: "x".repeat(4000) },
    enable_end_session: true,
    client_credentials_scopes: ["openid"],
    type: "web",
    disabled: false,
    client_id: "chosen-by-caller",
  };
  const logs = await runHook({ dcr: true, dcrRedirectUris: [DASHBOARD] }, { path: "/oauth2/register", body });
  assert.deepEqual(body, known);
  assert.equal(logs.length, 1);
  assert.deepEqual(JSON.parse(logs[0]).redirects, [PORTAL, "ACADEMY_MCP_DCR_REDIRECT_URIS"]);
});

test("with DCR off the guard finds the client of consent and continue in the signed query", async () => {
  const dcrId = generateDcrClientId();
  for (const path of ["/oauth2/consent", "/oauth2/continue"]) {
    const body = (id) => ({ accept: true, oauth_query: new URLSearchParams({ client_id: id }).toString() });
    await assert.rejects(runHook({}, { path, body: body(dcrId) }), /invalid_client/);
    await assert.rejects(
      runHook({}, { path, body: { oauth_query: `client_id=operator&client_id=${dcrId}` } }),
      /invalid_client/,
    );
    await runHook({}, { path, body: body("operator") });
  }
});

test("a registration must be a public client on allowlisted URIs", () => {
  assert.equal(checkDcrRegistration(ok([PORTAL])), null);
  assert.equal(
    checkDcrRegistration(
      ok(["http://localhost:8787/callback"], {
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        scope: "academy:progress.read offline_access",
        client_name: "Cursor",
        client_uri: "https://host.example",
        logo_uri: "https://host.example/logo.png?size=64",
        application_type: "native",
      }),
    ),
    null,
  );
  const refused = [
    [{ redirect_uris: ["http://localhost:8787/callback"] }, "invalid_client_metadata"],
    [
      ok(["http://localhost:8787/callback"], { token_endpoint_auth_method: "client_secret_basic" }),
      "invalid_client_metadata",
    ],
    [
      { ...ok(["http://localhost:8787/callback"]), token_endpoint_auth_method: "private_key_jwt" },
      "invalid_client_metadata",
    ],
    [
      ok(["http://localhost:8787/callback"], { jwks_uri: "https://evil.example/jwks" }),
      "invalid_client_metadata",
    ],
    [ok(["http://localhost:8787/callback"], { client_secret: "x" }), "invalid_client_metadata"],
    [ok(["http://localhost:8787/callback"], { contacts: ["a@b.c"] }), "invalid_client_metadata"],
    [
      ok(["http://localhost:8787/callback"], { resources: ["https://evil.example/mcp"] }),
      "invalid_client_metadata",
    ],
    [ok(["http://localhost:8787/callback"], { require_pkce: false }), "invalid_client_metadata"],
    [ok([PORTAL], { dpop_bound_access_tokens: true }), "invalid_client_metadata"],
    [ok([PORTAL], { backchannel_logout_session_required: true }), "invalid_client_metadata"],
    [ok([PORTAL], { application_type: "service" }), "invalid_client_metadata"],
    [ok([PORTAL], { application_type: ["web"] }), "invalid_client_metadata"],
    [
      ok(["http://localhost:8787/callback"], { grant_types: ["client_credentials"] }),
      "invalid_client_metadata",
    ],
    [ok(["http://localhost:8787/callback"], { grant_types: ["implicit"] }), "invalid_client_metadata"],
    [ok(["http://localhost:8787/callback"], { response_types: ["token"] }), "invalid_client_metadata"],
    [ok(["http://localhost:8787/callback"], { scope: "openid" }), "invalid_scope"],
    [ok(["http://localhost:8787/callback"], { client_name: "x".repeat(600) }), "invalid_client_metadata"],
    ...["client_uri", "logo_uri", "tos_uri", "policy_uri"].flatMap((f) =>
      ["javascript:alert(1)", "data:text/html,x", "http://host.example/", "host.example", ""].map((v) => [
        ok([PORTAL], { [f]: v }),
        "invalid_client_metadata",
      ]),
    ),
    [ok([]), "invalid_redirect_uri"],
    [ok(["http://localhost:8787/callback", "https://evil.example/cb"]), "invalid_redirect_uri"],
    [ok(Array.from({ length: 9 }, (_, i) => google("", "r", String(i)))), "invalid_redirect_uri"],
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
  assert.deepEqual(on.dcrRedirectUris, []);
  // The extra redirect URIs are read only with the flag on, and a bad value stops the boot.
  const extra = (value, flag) =>
    readMcpAuthConfig(
      { ...env, ACADEMY_MCP_DCR: flag, ACADEMY_MCP_DCR_REDIRECT_URIS: value },
      { isProduction: true },
    );
  assert.deepEqual(extra(DASHBOARD, "on").config?.dcrRedirectUris, [DASHBOARD]);
  assert.equal(extra("http://x.example/cb", "on").config, undefined);
  assert.match(extra("http://x.example/cb", "on").problem ?? "", /ACADEMY_MCP_DCR_REDIRECT_URIS entry 1/);
  assert.deepEqual(extra("http://x.example/cb", undefined), { config: off });
  for (const own of ["https://academy.example/oauth/consent", "https://academy.example/cb"]) {
    assert.match(extra(`${DASHBOARD},${own}`, "on").problem ?? "", /entry 2 must not be on Academy's own/);
  }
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

test("the sweep removes more registrations than the shared limit lets in", () => {
  const { registerRateMax, registerTotalRateMax, rateWindowMs } = MCP_AUTH_INVARIANTS;
  const { SWEEP_INTERVAL_MS, JITTER, DCR_CLIENTS_PER_RUN } = SWEEP_LIMITS;
  // Fixed windows: an interval between two runs can touch one window more than fits in it.
  const windows = Math.ceil((SWEEP_INTERVAL_MS * (1 + JITTER)) / rateWindowMs) + 1;
  assert.ok(registerTotalRateMax * windows < DCR_CLIENTS_PER_RUN);
  // The provider has a limiter of its own, 5 a minute by default, which is on in production.
  const { rateLimit } = mcpAuthProviderOptions({ resource: "https://academy.example/mcp/me", dcr: true });
  assert.deepEqual(rateLimit.register, { window: rateWindowMs / 1000, max: registerRateMax });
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
