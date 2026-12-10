import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { randomBytes } from "node:crypto";
import { createThrowawayDb, insertGrant } from "./helpers/oauth-db.mjs";
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";

// ACADEMY_MCP_AUTH=on with ACADEMY_MCP_DCR unset: registration stays closed and
// a dynamic client left in the table (registered while the flag was on) gets
// nothing at authorize or token.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
delete process.env.ACADEMY_MCP_DCR;
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = () => {};

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { hashBearer } = await import("../server/academy/bearer.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { RESOURCE, REDIRECT, SCOPE, makeFlow, pkce } = await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false, timeout: 60_000 };
const flow = makeFlow({ app, authPool });

test("registration answers exactly like any other blocked path", opt, async () => {
  const body = JSON.stringify({
    redirect_uris: ["https://mcp.mctl.ai/servers-callback"],
    token_endpoint_auth_method: "none",
  });
  const req = (path) =>
    app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body });
  const reg = await req("/api/auth/oauth2/register");
  const other = await req("/api/auth/oauth2/create-client");
  assert.equal(reg.status, other.status);
  assert.equal(await reg.text(), await other.text());
  assert.notEqual(reg.status, 201);
  const n = (await authPool.query(`select count(*)::int n from "oauthClient"`)).rows[0].n;
  assert.equal(n, 0);
});

test("the AS metadata does not advertise registration", opt, async () => {
  const m = await (await app.request("/.well-known/oauth-authorization-server/api/auth")).json();
  assert.equal(m.registration_endpoint, undefined);
});

test("a stored dynamic client is refused at authorize and token", opt, async () => {
  // The same row an operator-created client has, under a dcr_ id.
  const dcrId = `dcr_${"c".repeat(32)}`;
  // Nothing in this file has made the provider seed its resource yet.
  await authPool.query(
    `insert into "oauthResource" (id, identifier, name, "createdAt") values ('r-test', $1, 'Academy', now())
     on conflict (identifier) do nothing`,
    [RESOURCE],
  );
  await flow.createClient(dcrId);
  const u = await authedUser({ githubLogin: "dcr-off" });
  const a = await flow.authorize(u.cookie, dcrId, {
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.equal(a.params.get("code"), null);
  assert.ok(!a.loc || !a.loc.includes("/oauth/consent"), a.loc ?? "");
  const t = await flow.token({
    grant_type: "refresh_token",
    refresh_token: "x".repeat(40),
    client_id: dcrId,
    resource: RESOURCE,
  });
  assert.equal(t.status, 400);
  assert.equal(t.json.error, "invalid_client");

  // Control: the same row under an operator id reaches consent, so the refusal
  // above is the dcr_ class, not the row.
  await flow.createClient("operator-control");
  const c = await flow.authorize(u.cookie, "operator-control", {
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.ok(c.loc?.includes("/oauth/consent") || c.params.get("code"), c.loc ?? JSON.stringify(c.json));
  assert.equal(REDIRECT.startsWith("http://127.0.0.1"), true);
});

test("a live token of a stored dynamic client gets 401 from /mcp/me", opt, async () => {
  // Identical rows for both clients, so only the dcr_ class can tell the answers apart.
  const statusFor = async (clientId) => {
    await flow.createClient(clientId);
    const { userId } = await authedUser({ githubLogin: `me-${clientId}` });
    const bearer = randomBytes(24).toString("hex");
    await authPool.query(
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
       values ($1, $2, $3, $4, now(), now(), ${FENCE_SQL})`,
      [`k-${clientId}`, clientId, userId, JSON.stringify([SCOPE])],
    );
    const codeId = await insertGrant(authPool, userId, clientId);
    await authPool.query(
      `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", resources, "expiresAt", "createdAt", scopes)
       values ($1, $2, $3, $4, $5, $6, now() + interval '15 minutes', now(), $7)`,
      [
        `t-${clientId}`,
        hashBearer(bearer),
        clientId,
        userId,
        codeId,
        JSON.stringify([RESOURCE]),
        JSON.stringify([SCOPE]),
      ],
    );
    const res = await app.request("/mcp/me", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "cf-connecting-ip": flow.nextIp(),
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    return res.status;
  };
  assert.equal(await statusFor("operator-live"), 200);
  assert.equal(await statusFor(`dcr_${"d".repeat(32)}`), 401);
});
