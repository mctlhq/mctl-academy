import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { REVIEWER_EMAIL, REVIEWER_ID } from "../server/academy/reviewer.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// T15 runs on its own throwaway database, migrated through the real boot path
// (initDb), with the provider registered (flag on, tests only).
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_REVIEWER_LOGIN = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { auth, authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser, oauthResourceSeeded } = await import("./helpers/auth-test-helper.mjs");
const { MCP_AUTH_INVARIANTS } = await import("../server/academy/mcp-auth.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

/** @type {any} */
const plugin = auth.options.plugins.find((p) => p.id === "oauth-provider");

test("T15a AS metadata: S256 only, no registration endpoint, no OIDC scopes", async () => {
  // The HTTP route under /api/auth is blocked; the server-side API is not.
  const meta = await auth.api.getOAuthServerConfig({ asResponse: false });
  assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
  assert.equal(meta.registration_endpoint, undefined);
  assert.equal(meta.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(meta.scopes_supported, ["academy:progress.read", "offline_access"]);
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
  // Token-reading endpoints and the in-path AS metadata are blocked as well.
  for (const p of [
    "/oauth2/userinfo",
    "/oauth2/introspect",
    "/oauth2/end-session",
    "/oauth2/end-session/confirm",
    "/.well-known/oauth-authorization-server",
    // R7c: consent management is Academy's own route, /api/account/connections.
    "/oauth2/get-consent",
    "/oauth2/get-consents",
    "/oauth2/update-consent",
    "/oauth2/delete-consent",
  ]) {
    assert.ok(MCP_AUTH_INVARIANTS.blockedAuthPaths.includes(p), `${p} must be blocked`);
  }
});

// ---------------------------------------------------------------------------
// T15 b-g: a synthetic public client, created server-side the way the
// operator script will (HTTP client creation is blocked), drives the flow.

const BASE = "http://localhost:8080";
const RESOURCE = `${BASE}/mcp/me`;
const REDIRECT = "http://127.0.0.1:9/cb";
const SCOPE = "academy:progress.read";
const OFFLINE_SCOPE = `${SCOPE} offline_access`;
const opt = { skip: db.skip ?? false };

async function createClient(clientId) {
  await oauthResourceSeeded();
  await authPool.query(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent",
       "requirePKCE", scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt")
     values ($1, $1, $2, 'none', false, true, $3, '["authorization_code","refresh_token"]', '["code"]', now(), now())`,
    [clientId, JSON.stringify([REDIRECT]), JSON.stringify(OFFLINE_SCOPE.split(" "))],
  );
  await authPool.query(
    `insert into "oauthClientResource" (id, "clientId", "resourceId", "createdAt") values ($1, $2, $3, now())`,
    [`cr-${clientId}`, clientId, RESOURCE],
  );
}

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** GET /oauth2/authorize; returns the redirect target's query parameters. */
async function authorize(cookie, clientId, over = {}) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: SCOPE,
    state: "st",
    resource: RESOURCE,
    ...over,
  });
  for (const [k, v] of Object.entries(over)) if (v === undefined) q.delete(k);
  const res = await app.request(`/api/auth/oauth2/authorize?${q}`, { headers: { Cookie: cookie } });
  const loc = res.headers.get("location");
  const json = loc ? {} : await res.json().catch(() => ({}));
  return {
    status: res.status,
    loc,
    json,
    params: loc ? new URL(loc, BASE).searchParams : new URLSearchParams(),
  };
}

/**
 * authorize through the consent page's own endpoint. A code is stored only
 * with a consent covering its scopes (migration 1755300000000), so the former
 * skipConsent client can no longer obtain one.
 */
async function authorizeWithConsent(cookie, clientId, over = {}) {
  const first = await authorize(cookie, clientId, over);
  if (first.params.get("code") || !first.loc) return first;
  const consentUrl = new URL(first.loc, BASE);
  if (consentUrl.pathname !== "/oauth/consent") return first;
  const res = await app.request("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { Cookie: cookie, Origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
  });
  const json = await res.json().catch(() => ({}));
  assert.equal(res.status, 200, JSON.stringify(json));
  const target = json.url ?? json.redirect_uri ?? json.redirectUri;
  assert.ok(target, `no redirect target: ${JSON.stringify(json)}`);
  return { status: res.status, loc: target, json, params: new URL(target, BASE).searchParams };
}

async function token(body) {
  const res = await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

async function fullFlow(cookie, clientId, scope = SCOPE) {
  const { verifier, challenge } = pkce();
  const a = await authorizeWithConsent(cookie, clientId, {
    scope,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const code = a.params.get("code");
  assert.ok(code, `no code: ${a.loc}`);
  assert.equal(a.params.get("iss"), `${BASE}/api/auth`);
  const t = await token({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: verifier,
    resource: RESOURCE,
  });
  assert.equal(t.status, 200, JSON.stringify(t.json));
  return t.json;
}

const sha256b64url = (v) => createHash("sha256").update(v).digest("base64url");

test(
  "T15b an unknown resource gets invalid_target and an unknown scope gets invalid_scope",
  opt,
  async () => {
    const { cookie } = await authedUser({ githubLogin: "t15b" });
    await createClient("t15b-client");
    const { challenge } = pkce();
    const pk = { code_challenge: challenge, code_challenge_method: "S256" };
    const r1 = await authorize(cookie, "t15b-client", { ...pk, resource: `${BASE}/mcp` });
    // Refused by the resource plugin before the provider runs: 400, no redirect.
    assert.equal(r1.status, 400);
    assert.equal(r1.json.error, "invalid_target");
    assert.equal(r1.loc, null);
    const r2 = await authorize(cookie, "t15b-client", { ...pk, scope: `${SCOPE} academy:progress.write` });
    assert.equal(r2.params.get("error"), "invalid_scope", r2.loc);
    for (const s of ["openid", "profile", "email"]) {
      // Through consent: an accepted scope would end in a code, not stop at the page.
      const r = await authorizeWithConsent(cookie, "t15b-client", { ...pk, scope: `${SCOPE} ${s}` });
      assert.ok(!r.params.get("code"), `${s} must not yield a code: ${r.loc}`);
    }
  },
);

test("T15c PKCE S256 is required and the redirect URI must match exactly", opt, async () => {
  const { cookie } = await authedUser({ githubLogin: "t15c" });
  await createClient("t15c-client");
  const { challenge } = pkce();
  // Through consent: an accepted request would end in a code, not stop at the page.
  const noChallenge = await authorizeWithConsent(cookie, "t15c-client");
  assert.ok(!noChallenge.params.get("code"), `missing code_challenge must fail: ${noChallenge.loc}`);
  const plain = await authorizeWithConsent(cookie, "t15c-client", {
    code_challenge: challenge,
    code_challenge_method: "plain",
  });
  assert.ok(!plain.params.get("code"), `plain must fail: ${plain.loc}`);
  const off = await authorizeWithConsent(cookie, "t15c-client", {
    code_challenge: challenge,
    code_challenge_method: "S256",
    redirect_uri: `${REDIRECT}x`,
  });
  assert.ok(!off.params.get("code"), `a one-character redirect difference must fail: ${off.loc}`);
  assert.ok(!(off.loc ?? "").startsWith(`${REDIRECT}x`), "must never redirect to an unregistered URI");
  // A wrong verifier is refused at the token endpoint.
  const ok = await authorizeWithConsent(cookie, "t15c-client", {
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const bad = await token({
    grant_type: "authorization_code",
    code: ok.params.get("code"),
    redirect_uri: REDIRECT,
    client_id: "t15c-client",
    code_verifier: randomBytes(32).toString("base64url"),
    resource: RESOURCE,
  });
  assert.notEqual(bad.status, 200);
});

test("T15d tokens are stored as the plugin hash, bound to /mcp/me, access TTL 900 s", opt, async () => {
  const { cookie, userId } = await authedUser({ githubLogin: "t15d" });
  await createClient("t15d-client");
  const before = Date.now();
  const t = await fullFlow(cookie, "t15d-client");
  assert.equal(t.token_type, "Bearer");
  assert.equal(t.scope, SCOPE);
  assert.equal(t.expires_in, 900);
  const { rows } = await authPool.query(
    `select token, "expiresAt", resources, "userId", scopes from "oauthAccessToken" where "clientId" = 't15d-client'`,
  );
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].token, t.access_token);
  assert.equal(rows[0].token, sha256b64url(t.access_token));
  assert.deepEqual(rows[0].resources, [RESOURCE]);
  assert.deepEqual(rows[0].scopes, [SCOPE]);
  assert.equal(rows[0].userId, userId);
  assert.equal(t.refresh_token, undefined, "no refresh token without offline_access");
  const ttl = (new Date(rows[0].expiresAt).getTime() - before) / 1000;
  assert.ok(ttl > 890 && ttl <= 902, `access TTL ${ttl}`);
  // The provider seeds exactly one resource: /mcp/me, never the anonymous /mcp.
  const res = await authPool.query(`select identifier from "oauthResource" order by 1`);
  assert.deepEqual(
    res.rows.map((r) => r.identifier),
    [RESOURCE],
  );
});

const refreshRows = async (clientId) =>
  (
    await authPool.query(
      `select token, "expiresAt", "rotatedAt" from "oauthRefreshToken" where "clientId" = $1`,
      [clientId],
    )
  ).rows;

test("T15e offline_access yields a hashed refresh token that expires in 30 days", opt, async () => {
  const { cookie } = await authedUser({ githubLogin: "t15e" });
  await createClient("t15e-client");
  const before = Date.now();
  const t = await fullFlow(cookie, "t15e-client", OFFLINE_SCOPE);
  assert.equal(t.scope, OFFLINE_SCOPE);
  assert.equal(t.expires_in, 900);
  assert.equal(t.id_token, undefined);
  assert.ok(t.refresh_token, JSON.stringify(Object.keys(t)));
  const rows = await refreshRows("t15e-client");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].token, sha256b64url(t.refresh_token));
  const ttl = (new Date(rows[0].expiresAt).getTime() - before) / 1000;
  assert.ok(ttl > 2592000 - 10 && ttl <= 2592000 + 2, `refresh TTL ${ttl}`);
});

test("T15f a refresh rotates the token and the old one cannot be reused", opt, async () => {
  const { cookie } = await authedUser({ githubLogin: "t15f" });
  await createClient("t15f-client");
  const first = await fullFlow(cookie, "t15f-client", OFFLINE_SCOPE);
  const refresh = (value) =>
    token({
      grant_type: "refresh_token",
      refresh_token: value,
      client_id: "t15f-client",
      resource: RESOURCE,
    });
  const second = await refresh(first.refresh_token);
  assert.equal(second.status, 200, JSON.stringify(second.json));
  assert.equal(second.json.scope, OFFLINE_SCOPE);
  assert.ok(second.json.refresh_token);
  assert.notEqual(second.json.refresh_token, first.refresh_token);
  const old = (await refreshRows("t15f-client")).find((r) => r.token === sha256b64url(first.refresh_token));
  assert.ok(old?.rotatedAt, "the old row must be marked rotated");
  const reuse = await refresh(first.refresh_token);
  assert.equal(reuse.status, 400, JSON.stringify(reuse.json));
  assert.equal(reuse.json.error, "invalid_grant");
  assert.equal(reuse.json.access_token, undefined);
});

/** A signed-in write sent as JSON, with the Origin better-auth requires. */
const write = (cookie, path, body) =>
  new Request(`${BASE}/api/auth${path}`, {
    method: "POST",
    headers: { Cookie: cookie, Origin: BASE, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

const clientSnapshot = async () =>
  (
    await authPool.query(
      `select (select coalesce(json_agg(c order by c.id), '[]') from "oauthClient" c) clients,
              (select coalesce(json_agg(r order by r.id), '[]') from "oauthResource" r) resources`,
    )
  ).rows[0];

test("T20 the provider denies client writes to a signed-in session", opt, async () => {
  const { cookie, userId } = await authedUser({ githubLogin: "t20" });
  const redirects = ["https://client.example/cb"];
  // Owned by the caller and otherwise valid, so only the privilege hook
  // stands between the session and each write.
  await createClient("t20-client");
  await authPool.query(
    `update "oauthClient" set "userId" = $1, "redirectUris" = $2 where "clientId" = 't20-client'`,
    [userId, JSON.stringify(redirects)],
  );
  const before = await clientSnapshot();
  const got = [];
  // auth.handler skips the path block in handleAuthRequest on purpose.
  for (const [path, body] of [
    ["/oauth2/create-client", { redirect_uris: redirects, token_endpoint_auth_method: "none" }],
    ["/oauth2/update-client", { client_id: "t20-client", update: { client_name: "x" } }],
    ["/oauth2/delete-client", { client_id: "t20-client" }],
  ]) {
    got.push([path, (await auth.handler(write(cookie, path, body))).status]);
  }
  assert.deepEqual(got, [
    ["/oauth2/create-client", 401],
    ["/oauth2/update-client", 401],
    ["/oauth2/delete-client", 401],
  ]);
  assert.deepEqual(await clientSnapshot(), before);
});

test("T21 other spellings of a client-writing path write nothing", opt, async () => {
  const { cookie } = await authedUser({ githubLogin: "t21" });
  const before = await clientSnapshot();
  for (const path of [
    "/oauth2/create-client/",
    "//oauth2/create-client",
    "/oauth2//create-client",
    "/oauth2/%63reate-client",
    "/oauth2%2Fcreate-client",
    "/OAuth2/Create-Client",
    "/oauth2/%72egister",
  ]) {
    const res = await app.request(
      write(cookie, path, { redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    );
    assert.ok(res.status >= 400, `${path}: ${res.status}`);
  }
  assert.deepEqual(await clientSnapshot(), before);
});

test("T15g DELETE /api/account removes that user's OAuth rows and keeps another user's", opt, async () => {
  const a = await authedUser({ githubLogin: "t15g-a" });
  const b = await authedUser({ githubLogin: "t15g-b" });
  await createClient("t15g-client");
  await fullFlow(a.cookie, "t15g-client", OFFLINE_SCOPE);
  await fullFlow(b.cookie, "t15g-client", OFFLINE_SCOPE);
  const count = async (uid) =>
    Number(
      (
        await authPool.query(
          `select (select count(*) from "oauthAccessToken" where "userId" = $1)
                + (select count(*) from "oauthRefreshToken" where "userId" = $1)
                + (select count(*) from "oauthConsent" where "userId" = $1) n`,
          [uid],
        )
      ).rows[0].n,
    );
  assert.ok((await count(a.userId)) >= 1);
  const del = await app.request("/api/account", {
    method: "DELETE",
    headers: { Cookie: a.cookie, Origin: BASE },
  });
  assert.equal(del.status, 200);
  assert.equal(await count(a.userId), 0);
  assert.ok((await count(b.userId)) >= 1);
});

test("T3 an unknown or a disabled client gets no code", opt, async () => {
  const { cookie } = await authedUser({ githubLogin: "t3c" });
  await createClient("t3-client");
  const { challenge } = pkce();
  const pk = { code_challenge: challenge, code_challenge_method: "S256" };
  // Control: the same request from the enabled client is granted.
  assert.ok((await authorizeWithConsent(cookie, "t3-client", pk)).params.get("code"));
  const unknown = await authorizeWithConsent(cookie, "t3-nobody", pk);
  assert.ok(!unknown.params.get("code"), `unknown client: ${unknown.loc}`);
  await authPool.query(`update "oauthClient" set disabled = true where "clientId" = 't3-client'`);
  const disabled = await authorize(cookie, "t3-client", pk);
  assert.ok(!disabled.params.get("code"), `disabled client: ${disabled.loc}`);
});

test(
  "T17 the consent page reads the client name from the provider's public-client endpoint: public fields only",
  opt,
  async () => {
    const { cookie } = await authedUser({ githubLogin: "t17" });
    await createClient("t17-client");
    await authPool.query(
      `update "oauthClient" set name = 'Synthetic Host', metadata = '{"audit":"internal"}' where "clientId" = 't17-client'`,
    );
    const ok = await app.request("/api/auth/oauth2/public-client?client_id=t17-client", {
      headers: { Cookie: cookie },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.client_name, "Synthetic Host");
    const allowed = new Set([
      "client_id",
      "client_name",
      // Registered by the operator for this client; the provider returns it and
      // it carries no audit or learner data (checked via metadata below).
      "redirect_uris",
      "client_uri",
      "contacts",
      "logo_uri",
      "tos_uri",
      "policy_uri",
    ]);
    for (const key of Object.keys(body)) assert.ok(allowed.has(key), `unexpected public field ${key}`);
    assert.equal(body.metadata, undefined);
    assert.equal(JSON.stringify(body).includes("internal"), false);
    const missing = await app.request("/api/auth/oauth2/public-client?client_id=nope", {
      headers: { Cookie: cookie },
    });
    assert.equal(missing.status, 404);
    const anon = await app.request("/api/auth/oauth2/public-client?client_id=t17-client");
    assert.equal(anon.status, 401);
  },
);

test("directory reviewer can sign in and authorize the personal read-only MCP tools", opt, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "academy-reviewer-bundle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync(process.execPath, ["scripts/build-content-bundle.mjs"], {
    env: {
      ...process.env,
      ACADEMY_SERVER_GENERATED_DIR: dir,
      ACADEMY_BUNDLE_OUT: join(dir, "client-bundle.json"),
      ACADEMY_CATALOG_OUT: join(dir, "client-catalog.json"),
      ACADEMY_SITEMAP_OUT: join(dir, "sitemap.xml"),
    },
    stdio: "ignore",
  });
  const password = randomBytes(24).toString("base64url");
  const provision = () =>
    execFileSync(process.execPath, ["scripts/provision-reviewer.mjs"], {
      env: { ...process.env, ACADEMY_MCP_GENERATED_DIR: dir, ACADEMY_REVIEWER_PASSWORD: password },
    });
  provision();
  provision();
  const {
    rows: [seeded],
  } = await authPool.query("SELECT count(*)::int AS count FROM attempts WHERE user_id = $1", [REVIEWER_ID]);
  assert.equal(seeded.count, 8);

  const passwordRequest = (path, email, supplied) =>
    app.request(`${BASE}/api/auth/${path}`, {
      method: "POST",
      headers: { Origin: BASE, "content-type": "application/json", "cf-connecting-ip": "192.0.2.1" },
      body: JSON.stringify({ email, name: "Extra test user", password: supplied }),
    });
  assert.equal((await passwordRequest("sign-up/email", "other@example.invalid", password)).ok, false);
  assert.equal((await passwordRequest("sign-in/email", "other@example.invalid", password)).status, 401);
  assert.equal((await passwordRequest("sign-in/email", REVIEWER_EMAIL, "wrong-password")).status, 401);
  const signedIn = await passwordRequest("sign-in/email", REVIEWER_EMAIL, password);
  assert.equal(signedIn.status, 200);
  assert.equal((await signedIn.json()).user.id, REVIEWER_ID);
  const cookie = signedIn.headers
    .getSetCookie()
    .map((entry) => entry.split(";", 1)[0])
    .join("; ");
  assert.ok(cookie);

  const clientId = "directory-reviewer-test-client";
  await createClient(clientId);
  const grant = await fullFlow(cookie, clientId);
  const response = await app.request(`${BASE}/mcp/me`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${grant.access_token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.deepEqual(
    result.tools.map((tool) => tool.name),
    ["academy_catalog", "academy_course", "academy_get_progress"],
  );
  for (const tool of result.tools) assert.equal(tool.annotations.readOnlyHint, true, tool.name);
});

test("an invalid_client refusal at /oauth2/token writes one oauth_token_refused line", opt, async (t) => {
  const lines = [];
  const original = console.log;
  console.log = (...args) => {
    lines.push(args.join(" "));
  };
  t.after(() => {
    console.log = original;
  });
  const r = await token({
    grant_type: "authorization_code",
    code: "the-code-value",
    client_id: "no-such-client",
    redirect_uri: `${BASE}/cb`,
    code_verifier: "the-verifier-value-0123456789012345678901234",
    resource: RESOURCE,
  });
  console.log = original;
  assert.equal(r.json.error, "invalid_client", JSON.stringify(r.json));
  const refused = lines.filter((l) => l.includes('"oauth_token_refused"'));
  assert.equal(refused.length, 1, lines.join("\n"));
  const entry = JSON.parse(refused[0]);
  assert.equal(entry.description, "client not found");
  assert.equal(entry.client, "unknown:len14");
  assert.equal(entry.client_auth, "none");
  assert.ok(!refused[0].includes("the-code-value") && !refused[0].includes("the-verifier-value"));
});
