import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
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
const documents = new Map([CLAUDE, CLAUDE_CODE].map((d) => [d.client_id, d]));
/** @type {string[]} */
const fetched = [];

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { cimdTransport, isTrustedClientIdUrl } = await import("../server/academy/cimd.mjs");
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
  for (const ok of [CLAUDE.client_id, CLAUDE_CODE.client_id]) {
    assert.equal(isTrustedClientIdUrl(ok), true, ok);
  }
  for (const bad of [
    "https://evil.example/oauth/x",
    "https://chatgpt.com/oauth/client.json",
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
  ]) {
    assert.equal(isTrustedClientIdUrl(bad), false, bad);
  }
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

test("Claude Code connects on a loopback port its document does not name", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-code" });
  const t = await connect(u, CLAUDE_CODE.client_id, "http://localhost:8765/callback");
  assert.equal((await tools(t.access_token)).status, 200);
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
