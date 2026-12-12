import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// CIMD: a client of a trusted vendor connects with no operator registration.
// The metadata documents are the ones the vendors served on 2026-12-04, answered
// by a stub transport: nothing here leaves the machine.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_MCP_CIMD = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = () => {};

const CLAUDE = {
  client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata",
  client_name: "Claude",
  client_uri: "https://claude.ai",
  redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
const CLAUDE_CODE = {
  client_id: "https://claude.ai/oauth/claude-code-client-metadata",
  client_name: "Claude Code",
  client_uri: "https://claude.ai",
  redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
const CHATGPT = {
  client_id: "https://chatgpt.com/oauth/client.json",
  client_uri: "https://chatgpt.com/",
  redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
  token_endpoint_auth_method: "private_key_jwt",
  token_endpoint_auth_methods_supported: ["none", "private_key_jwt"],
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
  response_types: ["code"],
  client_name: "ChatGPT",
  logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
  token_endpoint_auth_signing_alg: "RS256",
  jwks_uri: "https://chatgpt.com/oauth/jwks.json",
};
// Served on 2026-12-12.
const CODEX = {
  client_id: "https://chatgpt.com/oauth/codex/client.json",
  client_uri: "https://chatgpt.com/codex",
  application_type: "native",
  redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
  token_endpoint_auth_method: "none",
  token_endpoint_auth_methods_supported: ["none"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  client_name: "Codex",
  logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
};
const OPENAI_REVIEW = {
  ...CHATGPT,
  client_id: "https://chatgpt.com/oauth/t9G_22qaMzvR/client.json",
  redirect_uris: ["https://chatgpt.com/connector/oauth/t9G_22qaMzvR"],
};
const GROK = {
  client_id: "https://grok.com/oauth/mcp-client.json",
  client_name: "Grok",
  client_uri: "https://grok.com",
  logo_uri: "https://grok.com/icon-512x512.png",
  redirect_uris: [
    "https://grok.com/connectors-oauth-exchange-code/",
    "https://console.x.ai/connectors-oauth-exchange-code/",
    "http://localhost:8787/callback",
    "http://127.0.0.1:8787/callback",
  ],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
// Served on 2026-12-06. The extra client_ip_ranges_uri is Cursor's own field.
const CURSOR = {
  client_id: "https://cursor.com/oauth/mcp-client.json",
  client_name: "Cursor",
  client_uri: "https://cursor.com",
  logo_uri: "https://ptht05hbb1ssoooe.public.blob.vercel-storage.com/assets/uploads/cursorlogomcpv3.svg",
  redirect_uris: [
    "https://www.cursor.com/agents/mcp/oauth/callback",
    "https://www.cursor.com/bot/mcp/oauth/callback",
    "https://grok.com/connectors-oauth-exchange-code/",
    "http://localhost:8787/callback",
    "http://127.0.0.1:8787/callback",
  ],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  client_ip_ranges_uri: "https://cursor.com/oauth/mcp-client-ip-ranges.json",
};
// Served on 2026-12-06.
const VSCODE = {
  client_name: "Visual Studio Code",
  grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
  application_type: "native",
  client_id: "https://vscode.dev/oauth/client-metadata.json",
  client_uri: "https://vscode.dev/product",
  redirect_uris: ["http://127.0.0.1:33418/", "https://vscode.dev/redirect"],
};
const ANTIGRAVITY = {
  client_id: "https://antigravity.google/oauth/client-metadata.json",
  client_name: "Google Antigravity",
  client_uri: "https://antigravity.google",
  redirect_uris: ["https://antigravity.google/oauth-callback"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
const TOWN = {
  application_type: "web",
  client_id: "https://www.town.com/.well-known/oauth-client-id",
  client_name: "Town",
  client_uri: "https://www.town.com",
  grant_types: ["authorization_code", "refresh_token"],
  redirect_uris: ["https://www.town.com/api/mcp/oauth/callback"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
// Shape from mctl-telegram docs/platforms/compatibility.md; no pod served one
// on 2026-12-06, so this document is synthetic.
const HERMES = {
  client_id: "https://agentspodium.com/oauth/mcp/clients/pod-1/academy.json",
  client_name: "Hermes Agent",
  redirect_uris: ["https://agentspodium.com/oauth/mcp/cb/pod-1/academy"],
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
// Served on 2026-12-09.
const GLAMA = {
  client_id: "https://glama.ai/api/app/mcp/oauth/client-metadata.json",
  client_name: "Glama",
  client_uri: "https://glama.ai/",
  grant_types: ["authorization_code", "refresh_token"],
  redirect_uris: ["https://glama.ai/api/app/mcp/oauth/callback"],
  response_types: ["code"],
  token_endpoint_auth_method: "none",
};
const PUBLIC_VENDORS = [CODEX, GROK, CURSOR, VSCODE, ANTIGRAVITY, TOWN, HERMES, GLAMA];
const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const vendorKey = rsa();
const JWKS = {
  keys: [{ ...vendorKey.publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" }],
};
const documents = new Map(
  [CLAUDE, CLAUDE_CODE, CHATGPT, OPENAI_REVIEW, ...PUBLIC_VENDORS].map((d) => [d.client_id, d]),
);
documents.set(CHATGPT.jwks_uri, /** @type {any} */ (JWKS));
/** @type {string[]} */
const fetched = [];

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const {
  academyCimdOptions,
  cimdTransport,
  describeRefusedClientId,
  isTrustedClientIdUrl,
  preferPublicReviewClient,
} = await import("../server/academy/cimd.mjs");
const { advertisedAuthMetadata } = await import("../server/academy/mcp-auth.mjs");
const { validateCreateSpec } = await import("../server/academy/oauth-client-policy.mjs");
const { createClient } = await import("../server/academy/oauth-client-store.mjs");
const { runLedgerSweep } = await import("../server/academy/oauth-ledger-sweep.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { BASE, OFFLINE_SCOPE, RESOURCE, makeFlow, pkce } = await import("./helpers/mcp-oauth-flow.mjs");

cimdTransport.fetch = async (input) => {
  const url = String(input instanceof Request ? input.url : input);
  fetched.push(url);
  const doc = documents.get(url);
  return doc
    ? Response.json(doc, { headers: { "cache-control": "max-age=0" } })
    : new Response("no", { status: 404 });
};

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false, timeout: 60_000 };
const flow = makeFlow({ app, authPool });

async function connect(user, clientId, redirectUri) {
  const { verifier, challenge } = pkce();
  const over = {
    redirect_uri: redirectUri,
    scope: OFFLINE_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  };
  const a = await flow.authorizeWithConsent(user.cookie, clientId, over);
  const code = a.params.get("code");
  assert.ok(code, `no code: ${a.loc}`);
  const t = await flow.token({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: verifier,
    resource: RESOURCE,
  });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  return t.json;
}
const tools = (token) =>
  app.request("/mcp/me", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": flow.nextIp(),
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });

test("only trusted vendor metadata URLs are accepted", () => {
  const head = "https://claude.ai/oauth/";
  const tail = "-client-metadata";
  const ofLength = (n) => head + "a".repeat(n - head.length - tail.length) + tail;
  for (const ok of [CLAUDE, CLAUDE_CODE, CHATGPT, OPENAI_REVIEW, ...PUBLIC_VENDORS].map((d) => d.client_id)) {
    assert.equal(isTrustedClientIdUrl(ok), true, ok);
  }
  for (const bad of [
    "https://evil.example/oauth/x",
    "https://chatgpt.com/oauth/abc123/client.json",
    "https://chatgpt.com/oauth/codex/x/client.json",
    "https://chatgpt.com/oauth/codexclient.json",
    "https://chatgpt.com/oauth/codex/client.json/x",
    "https://chatgpt.com/oauth/jwks.json",
    "https://chatgpt.com/oauth/x-client-metadata",
    "https://grok.com/oauth/client.json",
    "https://grok.com/oauth/mcp-client.json/x",
    "https://console.x.ai/oauth/mcp-client.json",
    "https://www.cursor.com/oauth/mcp-client.json",
    "https://cursor.com/oauth/mcp-client-ip-ranges.json",
    "https://cursor.com/oauth/client.json",
    "https://chatgpt.com/oauth/mcp-client.json",
    "https://vscode.dev/oauth/client-metadata",
    "https://insiders.vscode.dev/oauth/client-metadata.json",
    "https://antigravity.google/oauth/jwks.json",
    "https://town.com/.well-known/oauth-client-id",
    "https://www.town.com/.well-known/openid-configuration",
    "https://agentspodium.com/oauth/mcp/cb/pod-1/academy",
    "https://agentspodium.com/oauth/mcp/clients/pod-1/a/b.json",
    "https://agentspodium.com/oauth/mcp/clients/../x.json",
    "https://agentspodium.com/oauth/mcp/clients/Pod/x.json",
    "https://glama.ai/api/app/mcp/oauth/callback",
    "https://glama.ai/api/app/mcp/oauth/client-metadata.json/x",
    "https://www.glama.ai/api/app/mcp/oauth/client-metadata.json",
    "https://glama.ai/oauth/client-metadata.json",
    "https://claude.ai/oauth/client.json",
    "https://claude.ai.evil.example/oauth/x",
    "https://evil.claude.ai/oauth/x",
    "http://claude.ai/oauth/x",
    "https://claude.ai:8443/oauth/x",
    "https://claude.ai/public/artifacts/x",
    "https://claude.ai/oauth/../public/x",
    "https://u:p@claude.ai/oauth/x",
    "https://claude.ai/oauth/x?y=1",
    "https://claude.ai/oauth/mcp-oauth-client-metadata?",
    "https://claude.ai/oauth/mcp-oauth-client-metadata#",
    "https://claude.ai/oauth/anything-else",
    "https://claude.ai/oauth/a/b-client-metadata",
    "not a url",
    ofLength(513),
  ]) {
    assert.equal(isTrustedClientIdUrl(bad), false, bad);
  }
  assert.equal(isTrustedClientIdUrl(ofLength(512)), true);
});

test("a refused client_id is logged as origin and path only", () => {
  const lines = [];
  const real = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    const { isMetadataDocumentUrlAllowed: allowed } = academyCimdOptions();
    assert.equal(allowed("https://evil.example/oauth/c.json?secret=1#frag"), false);
    assert.equal(allowed(GROK.client_id), true);
  } finally {
    console.log = real;
  }
  assert.equal(lines.length, 1, "only the refusal is logged");
  assert.deepEqual(JSON.parse(lines[0]), {
    level: "warn",
    msg: "oauth_cimd_refused",
    client_url: "https://evil.example/oauth/c.json",
  });
  assert.equal(describeRefusedClientId("x".repeat(500)), "not-a-url");
  assert.ok(describeRefusedClientId(`https://a.example/${"p".repeat(500)}`).length <= 200);
  assert.equal(describeRefusedClientId(42), "not-a-string");
});

test("the AS metadata advertises CIMD and no registration endpoint", opt, async () => {
  const m = await (await app.request("/.well-known/oauth-authorization-server/api/auth")).json();
  assert.equal(m.client_id_metadata_document_supported, true);
  assert.equal(m.registration_endpoint, undefined);
});

test("Claude connects with its metadata URL; revoke and operator disable hold", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-claude" });
  const t = await connect(u, CLAUDE.client_id, CLAUDE.redirect_uris[0]);
  assert.equal((await tools(t.access_token)).status, 200);
  const row = (
    await authPool.query(
      `select "tokenEndpointAuthMethod" m, "skipConsent" s, "requirePKCE" p, "clientSecret" k
         from "oauthClient" where "clientId" = $1`,
      [CLAUDE.client_id],
    )
  ).rows[0];
  assert.deepEqual([row.m, row.k], ["none", null]);
  assert.notEqual(row.s, true);

  const revoked = await app.request(`/api/account/connections/${encodeURIComponent(CLAUDE.client_id)}`, {
    method: "DELETE",
    headers: { Cookie: u.cookie, Origin: BASE, "cf-connecting-ip": flow.nextIp() },
  });
  assert.equal(revoked.status, 204);
  assert.equal((await tools(t.access_token)).status, 401);

  // A disabled client stays disabled when its document is fetched again.
  await authPool.query(`update "oauthClient" set disabled = true where "clientId" = $1`, [CLAUDE.client_id]);
  const again = await flow.authorize(u.cookie, CLAUDE.client_id, {
    redirect_uri: CLAUDE.redirect_uris[0],
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.equal(again.params.get("code"), null);
  const still = await authPool.query(`select disabled from "oauthClient" where "clientId" = $1`, [
    CLAUDE.client_id,
  ]);
  assert.equal(still.rows[0].disabled, true);
});

for (const { doc, redirectUri } of [
  { doc: GROK, redirectUri: GROK.redirect_uris[0] },
  { doc: CURSOR, redirectUri: CURSOR.redirect_uris[0] },
  { doc: CURSOR, redirectUri: CURSOR.redirect_uris[1] },
  { doc: VSCODE, redirectUri: "https://vscode.dev/redirect" },
  { doc: VSCODE, redirectUri: "http://127.0.0.1:33418/" },
  { doc: ANTIGRAVITY, redirectUri: ANTIGRAVITY.redirect_uris[0] },
  { doc: TOWN, redirectUri: TOWN.redirect_uris[0] },
  { doc: HERMES, redirectUri: HERMES.redirect_uris[0] },
  { doc: GLAMA, redirectUri: GLAMA.redirect_uris[0] },
]) {
  test(`${doc.client_name} connects as a public client via ${redirectUri}`, opt, async () => {
    const u = await authedUser({
      // Port, else the first path segment: Cursor has two web callbacks.
      githubLogin: `cimd-${doc.client_name.toLowerCase().replace(/\W+/g, "-")}-${new URL(redirectUri).port || new URL(redirectUri).pathname.split("/")[1]}`,
    });
    const t = await connect(u, doc.client_id, redirectUri);
    assert.equal((await tools(t.access_token)).status, 200);
    const row = (
      await authPool.query(
        `select "tokenEndpointAuthMethod" m, "clientSecret" k from "oauthClient" where "clientId" = $1`,
        [doc.client_id],
      )
    ).rows[0];
    assert.deepEqual([row.m, row.k], ["none", null]);
  });
}

test("a trusted client cannot use a redirect URI its document does not name", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-bad-redirect" });
  const a = await flow.authorize(u.cookie, TOWN.client_id, {
    redirect_uri: "https://evil.example/callback",
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.equal(a.params.get("code"), null);
});

test("Claude Code connects on a loopback port its document does not name", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-code" });
  const t = await connect(u, CLAUDE_CODE.client_id, "http://localhost:8765/callback");
  assert.equal((await tools(t.access_token)).status, 200);
});

test("Codex connects on a loopback port its document does not name", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-codex-loopback" });
  const t = await connect(u, CODEX.client_id, "http://127.0.0.1:63836/callback");
  assert.equal((await tools(t.access_token)).status, 200);
  const row = (
    await authPool.query(
      `select "tokenEndpointAuthMethod" m, "clientSecret" k from "oauthClient" where "clientId" = $1`,
      [CODEX.client_id],
    )
  ).rows[0];
  assert.deepEqual([row.m, row.k], ["none", null]);
});

test("Codex cannot use a loopback callback on another path", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-codex-badpath" });
  const a = await flow.authorize(u.cookie, CODEX.client_id, {
    redirect_uri: "http://127.0.0.1:63836/other",
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.equal(a.params.get("code"), null);
});

test("an untrusted client_id is neither fetched nor stored", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-evil" });
  const evil = "https://evil.example/oauth/client.json";
  documents.set(evil, { ...CLAUDE, client_id: evil });
  const before = fetched.length;
  const a = await flow.authorize(u.cookie, evil, {
    redirect_uri: CLAUDE.redirect_uris[0],
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.equal(a.params.get("code"), null);
  assert.equal(fetched.length, before);
  assert.equal(
    (await authPool.query(`select 1 from "oauthClient" where "clientId" = $1`, [evil])).rowCount,
    0,
  );
});

test("the operator script can disable a discovered client", opt, async () => {
  const { spawnSync } = await import("node:child_process");
  const run = spawnSync(
    process.execPath,
    [
      "scripts/oauth-client.mjs",
      "disable",
      "--client-id",
      CLAUDE_CODE.client_id,
      "--actor",
      "ci",
      "--reason",
      "test",
      "--json",
    ],
    { env: process.env, encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  const { rows } = await authPool.query(`select disabled from "oauthClient" where "clientId" = $1`, [
    CLAUDE_CODE.client_id,
  ]);
  assert.equal(rows[0].disabled, true);
});

const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
/** A client assertion as ChatGPT signs it; `claims` and `key` break it for the negatives. */
function assertion(claims = {}, key = vendorKey.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const body = `${b64({ alg: "RS256", kid: "k1", typ: "JWT" })}.${b64({
    iss: CHATGPT.client_id,
    sub: CHATGPT.client_id,
    aud: `${BASE}/api/auth/oauth2/token`,
    iat: now,
    exp: now + 60,
    jti: randomUUID(),
    ...claims,
  })}`;
  return `${body}.${createSign("RSA-SHA256").update(body).sign(key).toString("base64url")}`;
}
const signed = (jwt) => ({ client_assertion_type: ASSERTION_TYPE, client_assertion: jwt });

test("OpenAI review defaults to the Academy resource and read-only scope", opt, async () => {
  const user = await authedUser({ githubLogin: "cimd-openai-review" });
  const clientId = OPENAI_REVIEW.client_id;
  const redirectUri = OPENAI_REVIEW.redirect_uris[0];
  const { verifier, challenge } = pkce();
  const authorize = {
    redirect_uri: redirectUri,
    scope: undefined,
    resource: undefined,
    code_challenge: challenge,
    code_challenge_method: "S256",
  };
  for (const options of [
    { redirect_uri: CHATGPT.redirect_uris[0] },
    { resource: "https://example.org/mcp" },
  ]) {
    const denied = await flow.authorize(user.cookie, clientId, { ...authorize, ...options });
    assert.equal(denied.json.error, "invalid_target");
  }

  const consent = await flow.authorizeWithConsent(user.cookie, clientId, authorize);
  const code = consent.params.get("code");
  assert.ok(code);
  const exchange = {
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code,
    code_verifier: verifier,
  };
  const wrongResource = await flow.token({ ...exchange, resource: "https://example.org/mcp" });
  assert.equal(wrongResource.json.error, "invalid_target");
  // The review document lists "none", and the Platform exchanges with no assertion.
  const token = await flow.token(exchange);
  assert.equal(token.status, 200, JSON.stringify(token.json));
  assert.equal(token.json.scope, OFFLINE_SCOPE);
  assert.equal((await tools(token.json.access_token)).status, 200);

  const refreshed = await flow.token({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: token.json.refresh_token,
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.equal((await tools(refreshed.json.access_token)).status, 200);
});

test("the review document is public only when it lists none; others pass unchanged", async () => {
  const body = (d) => Response.json(d);
  const pub = await (await preferPublicReviewClient(body(OPENAI_REVIEW))).json();
  assert.equal(pub.token_endpoint_auth_method, "none");
  assert.equal(pub.jwks_uri, undefined);
  assert.equal(pub.token_endpoint_auth_signing_alg, undefined);
  assert.deepEqual(pub.redirect_uris, OPENAI_REVIEW.redirect_uris);
  const strict = { ...OPENAI_REVIEW, token_endpoint_auth_methods_supported: ["private_key_jwt"] };
  assert.deepEqual(await (await preferPublicReviewClient(body(strict))).json(), strict);
  const notJson = await preferPublicReviewClient(new Response("not json", { status: 200 }));
  assert.equal(await notJson.text(), "not json");
  const big = await preferPublicReviewClient(new Response("x".repeat(6000), { status: 200 }));
  assert.ok((await big.text()).length > 5120, "an oversize body is left for the library to refuse");
  const cut = new Response(JSON.stringify(OPENAI_REVIEW), { headers: { "content-length": "4000" } });
  await assert.rejects(preferPublicReviewClient(cut), /declared length/);
  const gz = new Response(JSON.stringify(OPENAI_REVIEW), {
    headers: { "content-length": "40", "content-encoding": "gzip" },
  });
  assert.equal((await (await preferPublicReviewClient(gz)).json()).token_endpoint_auth_method, "none");
  const gzBig = new Response(JSON.stringify(OPENAI_REVIEW), {
    headers: { "content-length": "5200", "content-encoding": "gzip" },
  });
  assert.equal((await (await preferPublicReviewClient(gzBig)).json()).token_endpoint_auth_method, "none");
  const missing = new Response("no", { status: 404 });
  assert.equal(await preferPublicReviewClient(missing), missing);
  // Only the review document goes through the rewrite.
  const options = academyCimdOptions();
  const stable = await (await options.fetchClientMetadataResource(CHATGPT.client_id, {})).json();
  assert.equal(stable.token_endpoint_auth_method, "private_key_jwt");
  const review = await (await options.fetchClientMetadataResource(OPENAI_REVIEW.client_id, {})).json();
  assert.equal(review.token_endpoint_auth_method, "none");
});

test("the provided OpenAI review client uses its exact callback and PKCE", opt, async () => {
  const clientId = "openai-platform-review";
  const redirectUri = OPENAI_REVIEW.redirect_uris[0];
  const spec = { clientId, name: "OpenAI Platform Review", redirectUris: [redirectUri], actor: "test" };
  assert.ok("problem" in validateCreateSpec({ ...spec, clientId: "other-client" }, { resource: RESOURCE }));
  assert.ok(
    "problem" in
      validateCreateSpec({ ...spec, redirectUris: [CHATGPT.redirect_uris[0]] }, { resource: RESOURCE }),
  );
  const validated = validateCreateSpec(spec, { resource: RESOURCE });
  assert.ok("row" in validated);
  assert.equal((await createClient(authPool, { ...validated, script: "test" })).result, "created");

  const user = await authedUser({ githubLogin: "cimd-openai-platform-public" });
  const { verifier, challenge } = pkce();
  const consent = await flow.authorizeWithConsent(user.cookie, clientId, {
    redirect_uri: redirectUri,
    scope: undefined,
    resource: undefined,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const code = consent.params.get("code");
  assert.ok(code);
  const exchange = {
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code,
  };
  assert.notEqual((await flow.token(exchange)).status, 200);
  const token = await flow.token({ ...exchange, code_verifier: verifier });
  assert.equal(token.status, 200, JSON.stringify(token.json));
  assert.equal(token.json.scope, OFFLINE_SCOPE);
  assert.equal((await tools(token.json.access_token)).status, 200);

  const refreshed = await flow.token({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: token.json.refresh_token,
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
});

test("ChatGPT connects with private_key_jwt; a bad assertion gets nothing", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-chatgpt" });
  const redirectUri = CHATGPT.redirect_uris[0];
  const { verifier, challenge } = pkce();
  const a = await flow.authorizeWithConsent(u.cookie, CHATGPT.client_id, {
    redirect_uri: redirectUri,
    scope: OFFLINE_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  // RFC 9207: without `iss` ChatGPT would not use its stable client id.
  assert.equal(a.params.get("iss"), `${BASE}/api/auth`);
  const exchange = {
    grant_type: "authorization_code",
    code: a.params.get("code"),
    redirect_uri: redirectUri,
    client_id: CHATGPT.client_id,
    code_verifier: verifier,
    resource: RESOURCE,
  };
  // PKCE alone is not enough for a client registered with private_key_jwt.
  const bare = await flow.token(exchange);
  assert.notEqual(bare.status, 200);
  assert.equal(bare.json.access_token, undefined);
  const t = await flow.token({ ...exchange, ...signed(assertion()) });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  assert.equal((await tools(t.json.access_token)).status, 200);
  assert.ok(fetched.includes(CHATGPT.jwks_uri));

  const refresh = (token, extra) =>
    flow.token({
      grant_type: "refresh_token",
      client_id: CHATGPT.client_id,
      refresh_token: token,
      resource: RESOURCE,
      ...extra,
    });
  const now = Math.floor(Date.now() / 1000);
  for (const [name, extra] of Object.entries({
    none: {},
    "wrong key": signed(assertion({}, rsa().privateKey)),
    expired: signed(assertion({ iat: now - 120, exp: now - 60 })),
    "too long lived": signed(assertion({ exp: now + 3600 })),
    "wrong audience": signed(assertion({ aud: "https://evil.example/token" })),
    "another client": signed(assertion({ iss: CLAUDE.client_id, sub: CLAUDE.client_id })),
    "no jti": signed(assertion({ jti: undefined })),
  })) {
    const r = await refresh(t.json.refresh_token, extra);
    assert.notEqual(r.status, 200, name);
    assert.equal(r.json.access_token, undefined, name);
  }
  const once = assertion();
  const second = await refresh(t.json.refresh_token, signed(once));
  assert.equal(second.status, 200, JSON.stringify(second.json));
  const replay = await refresh(second.json.refresh_token, signed(once));
  assert.notEqual(replay.status, 200);
  assert.match(replay.json.error_description ?? "", /jti/);

  const row = (
    await authPool.query(
      `select "tokenEndpointAuthMethod" m, "clientSecret" k, "jwksUri" j from "oauthClient" where "clientId" = $1`,
      [CHATGPT.client_id],
    )
  ).rows[0];
  assert.deepEqual([row.m, row.k, row.j], ["private_key_jwt", null, CHATGPT.jwks_uri]);

  // Expired replay tombstones are swept; live ones stay.
  await authPool.query(
    `insert into "oauthClientAssertion" (id, "expiresAt") values ('old', now() - interval '2 hours')`,
  );
  const counts = await runLedgerSweep({ pool: authPool, log: () => {} });
  assert.equal(/** @type {any} */ (counts).assertions, 1);
  const left = await authPool.query(`select count(*)::int n from "oauthClientAssertion"`);
  assert.ok(left.rows[0].n >= 1);
});

test("only a discovered client may be an assertion client, and never with a secret", opt, async () => {
  const insert = (id, discovery, jwksUri, secret = null) =>
    authPool.query(
      `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod",
         "clientDiscoveryId", "jwksUri", "clientSecret") values ($1, $1, '[]', 'private_key_jwt', $2, $3, $4)`,
      [id, discovery, jwksUri, secret],
    );
  await assert.rejects(insert("pk-operator", null, "https://x.example/jwks"), /oauthClient_public_only/);
  await assert.rejects(insert("pk-nokeys", "cimd", null), /oauthClient_public_only/);
  await assert.rejects(insert("pk-http", "cimd", "http://x.example/jwks"), /oauthClient_public_only/);
  await assert.rejects(insert("pk-secret", "cimd", "https://x.example/jwks", "s"), /oauthClient_no_secret/);
});

test("a metadata document pointing its keys at another origin is refused", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-xorigin" });
  const other = "https://claude.ai/oauth/other-client-metadata";
  documents.set(other, { ...CHATGPT, client_id: other, jwks_uri: "https://evil.example/jwks.json" });
  const a = await flow.authorize(u.cookie, other, {
    redirect_uri: CHATGPT.redirect_uris[0],
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.equal(a.params.get("code"), null);
  assert.equal(
    (await authPool.query(`select 1 from "oauthClient" where "clientId" = $1`, [other])).rowCount,
    0,
  );
});

test("the metadata advertises only the methods this server accepts", opt, async () => {
  const m = await (await app.request("/.well-known/oauth-authorization-server/api/auth")).json();
  assert.deepEqual(m.token_endpoint_auth_methods_supported, ["none", "private_key_jwt"]);
  assert.deepEqual(m.revocation_endpoint_auth_methods_supported, ["none", "private_key_jwt"]);
  assert.ok(m.token_endpoint_auth_signing_alg_values_supported.includes("RS256"));
  const off = advertisedAuthMetadata(m, {});
  assert.deepEqual(off.token_endpoint_auth_methods_supported, ["none"]);
  assert.equal(off.token_endpoint_auth_signing_alg_values_supported, undefined);
});
