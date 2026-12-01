import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb, insertGrant, withGuardDisabled } from "./helpers/oauth-db.mjs";

// W1b task 7: the bearer verifier, on a throwaway database migrated through
// initDb(), with valid tokens minted by the real provider plugin.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { createBearerVerifier, extractBearer, bodyCarriesToken, hashBearer } =
  await import("../server/academy/bearer.mjs");
const { BASE, RESOURCE, SCOPE, OFFLINE_SCOPE, REDIRECT, makeFlow, sha256b64url } =
  await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });

let queries = 0;
const verifier = createBearerVerifier({
  pool: {
    query: (...args) => {
      queries += 1;
      return authPool.query(...args);
    },
  },
  resource: RESOURCE,
});
const verify = async (token) => {
  queries = 0;
  const r = await verifier.verify(token);
  assert.equal(queries, 1, "exactly one SQL statement per verification");
  return r;
};

const reqOf = (headers, url = `${BASE}/mcp/me`) => new Request(url, { method: "POST", headers });

// ---------------------------------------------------------------------------
// Extraction: pure, no database.

test("T4 extractBearer: missing, malformed and valid credentials", () => {
  assert.deepEqual(extractBearer(reqOf({})), { missing: true });
  const bad = [
    "Bearer",
    "Bearer ",
    "Bearer a b",
    "Basic dXNlcjpwYXNz",
    "DPoP abc",
    "",
    "Bearer a, Bearer b",
    "Bearer a,b",
    "Bearer  a",
    `Bearer ${"a".repeat(257)}`,
    "Bearer aé",
  ];
  for (const v of bad) {
    assert.deepEqual(extractBearer(reqOf({ authorization: v })), { invalid: true }, JSON.stringify(v));
  }
  const two = new Headers();
  two.append("authorization", "Bearer a");
  two.append("authorization", "Bearer b");
  assert.deepEqual(extractBearer(reqOf(two)), { invalid: true }, "two Authorization headers");
  assert.deepEqual(extractBearer(reqOf({ authorization: `Bearer ${"a".repeat(256)}` })), {
    token: "a".repeat(256),
  });
  assert.deepEqual(extractBearer(reqOf({ authorization: "bearer Abc-._~+/=" })), { token: "Abc-._~+/=" });
});

test("T4 an access_token in the query string is invalid, with or without a header", () => {
  const url = `${BASE}/mcp/me?access_token=abc`;
  assert.deepEqual(extractBearer(reqOf({}, url)), { invalid: true });
  assert.deepEqual(extractBearer(reqOf({ authorization: "Bearer abc" }, url)), { invalid: true });
});

test("T4 bodyCarriesToken: form bodies and an access_token JSON member", () => {
  assert.equal(bodyCarriesToken("application/x-www-form-urlencoded", {}), true);
  assert.equal(bodyCarriesToken("application/json", { access_token: "x" }), true);
  assert.equal(bodyCarriesToken("application/json", { params: { access_token: "x" } }), false);
  assert.equal(bodyCarriesToken("application/json", []), false);
  assert.equal(bodyCarriesToken(null, null), false);
});

// ---------------------------------------------------------------------------
// Verification against rows.

/** A synthetic row for a state the plugin cannot produce on demand. */
async function insertRow({
  userId,
  clientId,
  scopes = [SCOPE],
  resources = [RESOURCE],
  expiresInSeconds = 900,
  confirmation = null,
  revoked = null,
  consent = [SCOPE],
  sessionId = null,
}) {
  const bearer = `syn${randomUUID().replace(/-/g, "")}`;
  const id = randomUUID();
  if (consent) {
    await authPool.query(
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
       values ($1, $2, $3, $4, now(), now(), ${FENCE_SQL}) on conflict do nothing`,
      [randomUUID(), clientId, userId, JSON.stringify(consent)],
    );
  }
  const insert = async (client) => {
    const codeId = await insertGrant(client, userId, clientId);
    await client.query(
      `insert into "oauthAccessToken" (id, token, "clientId", "sessionId", "userId", "authorizationCodeId", resources,
         "expiresAt", "createdAt", revoked, confirmation, scopes)
       values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8), now(), $9, $10, $11)`,
      [
        id,
        hashBearer(bearer),
        clientId,
        sessionId,
        userId,
        codeId,
        resources && JSON.stringify(resources),
        expiresInSeconds,
        revoked,
        confirmation && JSON.stringify(confirmation),
        JSON.stringify(scopes),
      ],
    );
  };
  // The grant fence of migration 1755300000000 refuses a token that no consent
  // covers. Only such a state, which no issuance can produce, bypasses it.
  const covered = await authPool.query(
    `select 1 from "oauthConsent" where "userId" = $1 and "clientId" = $2 and scopes @> $3`,
    [userId, clientId, JSON.stringify(scopes)],
  );
  if (covered.rowCount > 0) await insert(authPool);
  else await withGuardDisabled(authPool, insert);
  return { bearer, id };
}

async function freshUserAndClient(label, clientOver = {}) {
  const u = await authedUser({ githubLogin: label });
  await flow.createClient(`${label}-client`, clientOver);
  return { ...u, clientId: `${label}-client` };
}

test("T18 hashBearer equals the token the plugin wrote", opt, async () => {
  const u = await freshUserAndClient("t18");
  const t = await flow.fullFlow(u.cookie, u.clientId);
  const { rows } = await authPool.query(`select token from "oauthAccessToken" where "clientId" = $1`, [
    u.clientId,
  ]);
  assert.equal(rows.length, 1);
  assert.equal(hashBearer(t.access_token), rows[0].token);
  assert.equal(hashBearer(t.access_token), sha256b64url(t.access_token));
});

test("T2 a plugin-minted token verifies and yields only the token row's identity", opt, async () => {
  const u = await freshUserAndClient("t2v");
  const t = await flow.fullFlow(u.cookie, u.clientId);
  const r = await verify(t.access_token);
  assert.equal(r.ok, true);
  assert.equal(r.authInfo.extra.userId, u.userId);
  assert.equal(r.authInfo.clientId, u.clientId);
  assert.equal(r.authInfo.token, "redacted");
  assert.equal(r.authInfo.resource.href, RESOURCE);
  assert.deepEqual(r.authInfo.scopes, [SCOPE]);
  assert.ok(!JSON.stringify(r).includes(t.access_token));
});

test("T4 tokens that must be refused: each is 401 after exactly one lookup", opt, async () => {
  const u = await freshUserAndClient("t4");
  const refused = {
    "unknown random token": "x".repeat(32),
    // There is no JWT path, so a JWT-shaped string can only miss the row.
    "JWT-shaped string": `${Buffer.from('{"alg":"ES256"}').toString("base64url")}.${Buffer.from(
      JSON.stringify({ iss: `${BASE}/api/auth`, aud: RESOURCE }),
    ).toString("base64url")}.c2ln`,
    "expired row": (await insertRow({ ...u, expiresInSeconds: -60 })).bearer,
    "another resource": (await insertRow({ ...u, resources: [`${BASE}/mcp`] })).bearer,
    "two resources": (await insertRow({ ...u, resources: [RESOURCE, `${BASE}/mcp`] })).bearer,
    "no resource": (await insertRow({ ...u, resources: null })).bearer,
    "DPoP-bound row": (await insertRow({ ...u, confirmation: { jkt: "x" } })).bearer,
    "revoked row": (await insertRow({ ...u, revoked: new Date() })).bearer,
  };
  for (const [name, bearer] of Object.entries(refused)) {
    assert.deepEqual(await verify(bearer), { ok: false, status: 401, error: "invalid_token" }, name);
  }
  // Control: the same shape with every check satisfied passes.
  assert.equal((await verify((await insertRow({ ...u })).bearer)).ok, true);
});

test("T5 a token without academy:progress.read is 403 insufficient_scope", opt, async () => {
  const u = await freshUserAndClient("t5");
  const { bearer } = await insertRow({ ...u, scopes: ["offline_access"] });
  assert.deepEqual(await verify(bearer), { ok: false, status: 403, error: "insufficient_scope" });
});

const revokeCall = (token, clientId, hint) =>
  app.request("/api/auth/oauth2/revoke", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": flow.nextIp() },
    body: new URLSearchParams({ token, client_id: clientId, token_type_hint: hint }),
  });

test("T6 revoking through /oauth2/revoke refuses the very next call", opt, async () => {
  const u = await freshUserAndClient("t6");
  const t = await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
  assert.equal((await verify(t.access_token)).ok, true);
  assert.equal((await revokeCall(t.access_token, u.clientId, "access_token")).status, 200);
  assert.equal((await verify(t.access_token)).status, 401);

  // Revoking the refresh token revokes every access token of the grant, and the
  // refresh token itself stops working.
  const t2 = await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
  const via = await flow.token({
    grant_type: "refresh_token",
    refresh_token: t2.refresh_token,
    client_id: u.clientId,
    resource: RESOURCE,
  });
  assert.equal(via.status, 200, JSON.stringify(via.json));
  assert.equal((await verify(via.json.access_token)).ok, true);
  assert.equal((await revokeCall(via.json.refresh_token, u.clientId, "refresh_token")).status, 200);
  assert.equal((await verify(via.json.access_token)).status, 401);
  const again = await flow.token({
    grant_type: "refresh_token",
    refresh_token: via.json.refresh_token,
    client_id: u.clientId,
    resource: RESOURCE,
  });
  assert.equal(again.json.error, "invalid_grant");
});

test("T7 next-use refusal, with no cache, for each way a grant can end", opt, async () => {
  // (e) two calls before and after: nothing is cached.
  const u = await freshUserAndClient("t7e");
  const t = await flow.fullFlow(u.cookie, u.clientId);
  assert.equal((await verify(t.access_token)).ok, true);
  assert.equal((await verify(t.access_token)).ok, true);
  await authPool.query(`delete from "oauthConsent" where "userId" = $1`, [u.userId]);
  assert.equal((await verify(t.access_token)).status, 401, "(a) consent deleted");
  assert.equal((await verify(t.access_token)).status, 401);

  const rev = await freshUserAndClient("t7b");
  const tb = await flow.fullFlow(rev.cookie, rev.clientId);
  assert.equal((await verify(tb.access_token)).ok, true);
  await authPool.query(`update "oauthAccessToken" set revoked = now() where "clientId" = $1`, [rev.clientId]);
  assert.equal((await verify(tb.access_token)).status, 401, "(b) access row revoked");

  const dis = await freshUserAndClient("t7c");
  const tc = await flow.fullFlow(dis.cookie, dis.clientId);
  assert.equal((await verify(tc.access_token)).ok, true);
  await authPool.query(`update "oauthClient" set disabled = true where "clientId" = $1`, [dis.clientId]);
  assert.equal((await verify(tc.access_token)).status, 401, "(c) client disabled");

  // (d) an expired session. A deleted session cascades to the access row
  // (migration 1755300000000), so sign-out is covered by (g) and by the
  // connections suite.
  const ses = await freshUserAndClient("t7d");
  const td = await flow.fullFlow(ses.cookie, ses.clientId);
  const row = (
    await authPool.query(`select "sessionId" from "oauthAccessToken" where "clientId" = $1`, [ses.clientId])
  ).rows[0];
  assert.ok(row.sessionId, "the plugin binds the access token to the web session");
  assert.equal((await verify(td.access_token)).ok, true);
  await authPool.query(`update "session" set "expiresAt" = now() - interval '1 minute' where id = $1`, [
    row.sessionId,
  ]);
  assert.equal((await verify(td.access_token)).status, 401, "(d) session expired");

  // (f) narrowing the consent. The provider's /oauth2/update-consent is blocked
  // (the connections route is the one learner-facing surface), so the narrowing
  // is done in SQL; the consent triggers revoke the pair's tokens.
  const nar = await freshUserAndClient("t7f");
  const tf = await flow.fullFlow(nar.cookie, nar.clientId, OFFLINE_SCOPE);
  assert.equal((await verify(tf.access_token)).ok, true);
  await authPool.query(`update "oauthConsent" set scopes = '["offline_access"]'::jsonb where id = $1`, [
    await consentId(nar),
  ]);
  assert.equal((await verify(tf.access_token)).status, 401, "(f) consent narrowed");
});

async function consentId({ userId, clientId }) {
  return (
    await authPool.query(`select id from "oauthConsent" where "userId" = $1 and "clientId" = $2`, [
      userId,
      clientId,
    ])
  ).rows[0].id;
}

test("T7 (g) sign-out refuses the access token and keeps the offline_access refresh token", opt, async () => {
  const u = await freshUserAndClient("t7g");
  const t = await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
  assert.equal((await verify(t.access_token)).ok, true);
  const out = await app.request("/api/auth/sign-out", {
    method: "POST",
    headers: { Cookie: u.cookie, Origin: BASE, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(out.status, 200);
  assert.equal((await verify(t.access_token)).status, 401, "the session-bound access token is gone");
  const refreshed = await flow.token({
    grant_type: "refresh_token",
    refresh_token: t.refresh_token,
    client_id: u.clientId,
    resource: RESOURCE,
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  assert.equal((await verify(refreshed.json.access_token)).ok, true);
});

test(
  "T8 a refreshed access token works; after refresh reuse every token of the grant is refused",
  opt,
  async () => {
    const u = await freshUserAndClient("t8");
    const first = await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
    const refresh = (value) =>
      flow.token({
        grant_type: "refresh_token",
        refresh_token: value,
        client_id: u.clientId,
        resource: RESOURCE,
      });
    const second = await refresh(first.refresh_token);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal((await verify(second.json.access_token)).ok, true);
    const reuse = await refresh(first.refresh_token);
    assert.equal(reuse.json.error, "invalid_grant");
    // 1.7.29 invalidates the whole family: no access token of the grant works.
    assert.equal((await verify(first.access_token)).status, 401, "first access token");
    assert.equal((await verify(second.json.access_token)).status, 401, "second access token");

    // The verifier's own refresh condition: a live access row whose refresh row
    // is revoked is refused.
    const w = await freshUserAndClient("t8r");
    const live = await flow.fullFlow(w.cookie, w.clientId, OFFLINE_SCOPE);
    assert.equal((await verify(live.access_token)).ok, true);
    const upd = await authPool.query(`update "oauthRefreshToken" set revoked = now() where "clientId" = $1`, [
      w.clientId,
    ]);
    assert.equal(upd.rowCount, 1);
    assert.equal((await verify(live.access_token)).status, 401, "refresh row revoked");
  },
);

test(
  "T9 account deletion with live grants refuses both token types; another user keeps working",
  opt,
  async () => {
    const a = await freshUserAndClient("t9a");
    const b = await authedUser({ githubLogin: "t9b" });
    const ta = await flow.fullFlow(a.cookie, a.clientId, OFFLINE_SCOPE);
    const tb = await flow.fullFlow(b.cookie, a.clientId, OFFLINE_SCOPE);
    assert.equal((await verify(ta.access_token)).ok, true);
    const del = await app.request("/api/account", {
      method: "DELETE",
      headers: { Cookie: a.cookie, Origin: BASE },
    });
    assert.equal(del.status, 200);
    assert.equal((await verify(ta.access_token)).status, 401);
    const r = await flow.token({
      grant_type: "refresh_token",
      refresh_token: ta.refresh_token,
      client_id: a.clientId,
      resource: RESOURCE,
    });
    assert.notEqual(r.status, 200);
    assert.equal((await verify(tb.access_token)).ok, true);
  },
);

test("a token whose user row is gone is refused", opt, async () => {
  const u = await freshUserAndClient("t10gone");
  const { bearer } = await insertRow({ ...u });
  assert.equal((await verify(bearer)).ok, true);
  await authPool.query(`delete from "user" where id = $1`, [u.userId]);
  assert.equal((await verify(bearer)).status, 401);
});

test("the verifier makes no outbound request and keeps no state between calls", opt, async () => {
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = /** @type {any} */ (
    (/** @type {any[]} */ ...a) => ((calls += 1), Reflect.apply(realFetch, globalThis, a))
  );
  try {
    const u = await freshUserAndClient("t11");
    const { bearer } = await insertRow({ ...u });
    await verify(bearer);
    await verify("nope");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 0);
  void REDIRECT;
});
