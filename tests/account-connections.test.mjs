import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb, insertGrant, withGuardDisabled } from "./helpers/oauth-db.mjs";

// W1b task 11 (#656): Connected apps and database-level revocation, through the
// real app on a throwaway database. Every user, client, session and token is
// synthetic; tokens are minted by the real provider plugin.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool, auth } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { createConnectionsRouter } = await import("../server/routes/account-connections.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { createBearerVerifier } = await import("../server/academy/bearer.mjs");
const { BASE, RESOURCE, SCOPE, OFFLINE_SCOPE, makeFlow, pkce } = await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });
const verifier = createBearerVerifier({ pool: authPool, resource: RESOURCE });
const verifyToken = (token) => verifier.verify(token);

const CONN = "/api/account/connections";
const del = (cookie, id, headers = {}) =>
  app.request(`${CONN}/${id}`, {
    method: "DELETE",
    headers: { Cookie: cookie, Origin: BASE, "cf-connecting-ip": flow.nextIp(), ...headers },
  });
const list = (cookie, headers = {}) =>
  app.request(CONN, { headers: { Cookie: cookie, Origin: BASE, ...headers } });

async function learner(label, scope = OFFLINE_SCOPE, clientId = `${label}-client`) {
  const u = await authedUser({ githubLogin: label });
  if (!(await clientExists(clientId))) await flow.createClient(clientId);
  const t = await flow.fullFlow(u.cookie, clientId, scope);
  return { ...u, clientId, t };
}
const clientExists = async (id) =>
  (await authPool.query(`select 1 from "oauthClient" where "clientId" = $1`, [id])).rowCount > 0;
const rowCount = async (table, userId, clientId) =>
  Number(
    (
      await authPool.query(`select count(*) n from "${table}" where "userId" = $1 and "clientId" = $2`, [
        userId,
        clientId,
      ])
    ).rows[0].n,
  );
const refresh = (u) =>
  flow.token({
    grant_type: "refresh_token",
    refresh_token: u.t.refresh_token,
    client_id: u.clientId,
    resource: RESOURCE,
  });
const pairRows = async (u) => ({
  consent: await rowCount("oauthConsent", u.userId, u.clientId),
  access: await rowCount("oauthAccessToken", u.userId, u.clientId),
  refresh: await rowCount("oauthRefreshToken", u.userId, u.clientId),
});

const sha256 = (v) => createHash("sha256").update(v).digest("base64url");
/** A real, unexchanged authorization code of a learner who already consented. */
async function pendingCode(u, scope = SCOPE) {
  const a = await flow.authorizeWithConsent(u.cookie, u.clientId, {
    scope,
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  const code = a.params.get("code");
  assert.ok(code, a.loc);
  return sha256(code);
}
const codeCount = async (identifier) =>
  (await authPool.query(`select 1 from verification where identifier = $1`, [identifier])).rowCount;
/** Every OAuth row of one learner, to show that another operation left it alone. */
const rowsOf = async (userId) => {
  const out = {};
  for (const t of ["oauthConsent", "oauthAccessToken", "oauthRefreshToken", "academy_oauth_grant"]) {
    const order = t === "academy_oauth_grant" ? "code_id" : "id";
    out[t] = (
      await authPool.query(`select * from "${t}" where "userId" = $1 order by ${order}`, [userId])
    ).rows;
  }
  return out;
};

test(
  "T7 revoke through Connected apps: AT and RT refused, and a later consent does not revive them",
  opt,
  async () => {
    const u = await learner("r-t7");
    assert.equal((await verifyToken(u.t.access_token)).ok, true);
    const res = await del(u.cookie, u.clientId);
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");
    assert.equal((await verifyToken(u.t.access_token)).status, 401);
    assert.equal((await refresh(u)).json.error, "invalid_grant");
    assert.deepEqual(await pairRows(u), { consent: 0, access: 0, refresh: 0 });
    // B3 revival: the same learner grants the same client again.
    await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
    assert.equal((await verifyToken(u.t.access_token)).status, 401, "old AT stays refused");
    assert.equal((await refresh(u)).json.error, "invalid_grant", "old RT stays refused");
  },
);

test(
  "R7b B3 through other paths: direct consent delete, narrowing, client delete; widening keeps tokens",
  opt,
  async () => {
    const a = await learner("r-7b-a");
    await authPool.query(`delete from "oauthConsent" where "userId" = $1`, [a.userId]);
    assert.equal((await verifyToken(a.t.access_token)).status, 401);
    assert.equal((await refresh(a)).json.error, "invalid_grant");
    assert.deepEqual(await pairRows(a), { consent: 0, access: 0, refresh: 0 });

    const n = await learner("r-7b-n");
    await authPool.query(`update "oauthConsent" set scopes = '["offline_access"]' where "userId" = $1`, [
      n.userId,
    ]);
    assert.equal((await verifyToken(n.t.access_token)).status, 401);
    assert.equal((await refresh(n)).json.error, "invalid_grant");
    assert.deepEqual(await pairRows(n), { consent: 1, access: 0, refresh: 0 });

    const w = await learner("r-7b-w");
    await authPool.query(
      `update "oauthConsent" set scopes = scopes || '["extra:scope"]'::jsonb, "academyFence" = ${FENCE_SQL} where "userId" = $1`,
      [w.userId],
    );
    assert.equal((await verifyToken(w.t.access_token)).ok, true, "widening keeps tokens");
    assert.equal((await refresh(w)).status, 200);

    const c = await learner("r-7b-c");
    const cascaded = await pendingCode(c);
    assert.equal(await codeCount(cascaded), 1);
    await authPool.query(`delete from "oauthClient" where "clientId" = $1`, [c.clientId]);
    assert.equal((await verifyToken(c.t.access_token)).status, 401);
    const refused = await refresh(c);
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, "invalid_client");
    assert.deepEqual(await pairRows(c), { consent: 0, access: 0, refresh: 0 });
    assert.equal(await codeCount(cascaded), 0, "R21: the pending code goes with the client");
    assert.equal(
      (await authPool.query(`select count(*) n from academy_oauth_grant where "clientId" = $1`, [c.clientId]))
        .rows[0].n,
      "0",
    );
  },
);

test("R7c the provider consent endpoints are blocked while the flag is on", opt, async () => {
  const u = await learner("r-7c");
  const control = (
    await app.request("/api/auth/oauth2/__control__", {
      method: "POST",
      headers: { Cookie: u.cookie, Origin: BASE },
    })
  ).status;
  for (const p of ["get-consent", "get-consents", "update-consent", "delete-consent"]) {
    for (const method of ["GET", "POST"]) {
      const res = await app.request(`/api/auth/oauth2/${p}`, {
        method,
        headers: { Cookie: u.cookie, Origin: BASE, "content-type": "application/json" },
        body: method === "POST" ? "{}" : undefined,
      });
      assert.equal(res.status, control, `${method} ${p}`);
    }
  }
  assert.equal((await pairRows(u)).consent, 1);
});

test("R8b B4: a deleted session deletes its access row; offline_access refresh survives", opt, async () => {
  const u = await learner("r-8b");
  assert.equal((await verifyToken(u.t.access_token)).ok, true);
  await authPool.query(`delete from "session" where "userId" = $1`, [u.userId]);
  assert.equal((await verifyToken(u.t.access_token)).status, 401, "no TTL wait");
  assert.equal(await rowCount("oauthAccessToken", u.userId, u.clientId), 0);
  const rt = await authPool.query(`select "sessionId" from "oauthRefreshToken" where "userId" = $1`, [
    u.userId,
  ]);
  assert.equal(rt.rowCount, 1);
  assert.equal(rt.rows[0].sessionId, null);
  const r = await refresh(u);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal((await verifyToken(r.json.access_token)).ok, true);
  const at = await authPool.query(`select "sessionId" from "oauthAccessToken" where "userId" = $1`, [
    u.userId,
  ]);
  assert.equal(at.rows[0].sessionId, null);
});

test("R8b a real sign-out behaves the same way", opt, async () => {
  const u = await learner("r-8b-out");
  const out = await app.request("/api/auth/sign-out", {
    method: "POST",
    headers: { Cookie: u.cookie, Origin: BASE, "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(out.status, 200);
  assert.equal((await verifyToken(u.t.access_token)).status, 401);
  assert.equal((await refresh(u)).status, 200, "offline_access survives sign-out");
});

test(
  "T9 account deletion with OAuth rows, a pending code and an unrelated non-JSON verification row",
  opt,
  async () => {
    const u = await learner("r-t9");
    const other = await learner("r-t9-other", OFFLINE_SCOPE, u.clientId);
    const odd = `unrelated-${Date.now()}`;
    await authPool.query(
      `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
     values ($1, $2, 'not json {', now() + interval '1 hour', now(), now())`,
      [odd, odd],
    );
    const pending = await pendingCode(u);
    assert.equal(await codeCount(pending), 1);
    const otherCode = await pendingCode(other);
    const otherRows = await rowsOf(other.userId);
    const res = await app.request("/api/account", {
      method: "DELETE",
      headers: { Cookie: u.cookie, Origin: BASE },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await pairRows(u), { consent: 0, access: 0, refresh: 0 });
    assert.equal(
      (await authPool.query(`select count(*) n from academy_oauth_grant where "userId" = $1`, [u.userId]))
        .rows[0].n,
      "0",
    );
    assert.equal((await verifyToken(u.t.access_token)).status, 401);
    const refused = await refresh(u);
    assert.notEqual(refused.status, 200);
    assert.equal(refused.json.error, "invalid_grant");
    assert.equal(await codeCount(pending), 0, "the pending code is gone");
    assert.equal(await codeCount(otherCode), 1, "another user's pending code stays");
    assert.deepEqual(await rowsOf(other.userId), otherRows, "no row of another user is touched");
    assert.equal(
      (await authPool.query(`select 1 from verification where identifier = $1`, [odd])).rowCount,
      1,
    );
    assert.equal((await verifyToken(other.t.access_token)).ok, true, "another user is untouched");
  },
);

test("R10 transactionality: a failure after the consent DELETE rolls everything back", opt, async () => {
  const u = await learner("r-10");
  const pending = await pendingCode(u);
  const released = [];
  const failing = {
    query: (/** @type {any} */ sql, /** @type {any} */ p) => authPool.query(sql, p),
    connect: async () => {
      const client = await authPool.connect();
      const real = client.query.bind(client);
      client.query = (sql, ...rest) =>
        typeof sql === "string" && sql.includes("academy_oauth_revoke_pair")
          ? Promise.reject(Object.assign(new Error("boom"), { code: "XX000" }))
          : real(sql, ...rest);
      const release = client.release.bind(client);
      client.release = (err) => {
        released.push(err);
        client.query = real;
        client.release = release;
        return release(err);
      };
      return client;
    },
  };
  const { Hono } = await import("hono");
  const router = new Hono().route(
    "/",
    createConnectionsRouter({
      pool: failing,
      getSession: (headers) => auth.api.getSession({ headers }),
    }),
  );
  const res = await router.request(`/${u.clientId}`, {
    method: "DELETE",
    headers: { Cookie: u.cookie, Origin: BASE },
  });
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "revocation_failed" });
  assert.deepEqual(await pairRows(u), { consent: 1, access: 1, refresh: 1 });
  assert.equal((await verifyToken(u.t.access_token)).ok, true);
  assert.equal(await codeCount(pending), 1, "the pending code is still present");
  assert.equal(released.length, 1);
  assert.equal(released[0]?.message, "boom", "the client is released as broken");
});

test(
  "R11 idempotency and isolation: identical 204 for every case, and another learner's grant survives",
  opt,
  async () => {
    const a = await learner("r-11-a");
    const b = await learner("r-11-b");
    const first = await del(a.cookie, a.clientId);
    const again = await del(a.cookie, a.clientId);
    const unknown = await del(a.cookie, "no-such-client");
    const foreign = await del(a.cookie, b.clientId);
    const bodies = await Promise.all([first, again, unknown, foreign].map((r) => r.text()));
    assert.deepEqual(
      [first, again, unknown, foreign].map((r) => r.status),
      [204, 204, 204, 204],
    );
    assert.deepEqual(bodies, ["", "", "", ""]);
    assert.equal((await verifyToken(b.t.access_token)).ok, true);
    assert.equal((await refresh(b)).status, 200);

    const c = await learner("r-11-c");
    const both = await Promise.all([del(c.cookie, c.clientId), del(c.cookie, c.clientId)]);
    assert.deepEqual(
      both.map((r) => r.status),
      [204, 204],
    );
    assert.deepEqual(await pairRows(c), { consent: 0, access: 0, refresh: 0 });
  },
);

test("R13 CSRF, session and method handling", opt, async () => {
  const u = await learner("r-13");
  for (const [name, call] of /** @type {[string, (h: Record<string, string>) => Promise<Response>][]} */ ([
    ["GET", (h) => list(u.cookie, h)],
    ["DELETE", (h) => del(u.cookie, u.clientId, h)],
  ])) {
    assert.equal((await call({ Origin: "https://attacker.example" })).status, 403, `${name} foreign origin`);
    assert.equal((await call({ "Sec-Fetch-Site": "cross-site" })).status, 403, `${name} cross-site`);
  }
  assert.equal((await pairRows(u)).consent, 1, "nothing was revoked");
  assert.equal((await app.request(CONN, { headers: { Origin: BASE } })).status, 401);
  const noSession = await app.request(`${CONN}/${u.clientId}`, { method: "DELETE" });
  assert.equal(noSession.status, 401);
  assert.deepEqual(await noSession.json(), { error: "Authentication required" });
  for (const method of ["POST", "PUT", "PATCH"]) {
    for (const type of [
      "text/plain",
      "application/x-www-form-urlencoded",
      "multipart/form-data; boundary=x",
    ]) {
      const res = await app.request(`${CONN}/${u.clientId}`, {
        method,
        headers: { Cookie: u.cookie, "content-type": type },
        body: "x",
      });
      assert.equal(res.status, 404, `${method} ${type}`);
      assert.deepEqual(await res.json(), { error: "not_found" });
    }
  }
  assert.equal((await pairRows(u)).consent, 1);
  for (const bad of ["a%2Fb", "a b", "x".repeat(256), "a%00b", "caf%C3%A9"]) {
    const res = await del(u.cookie, bad);
    assert.equal(res.status, 400, bad);
    assert.deepEqual(await res.json(), { error: "invalid_client_id" });
  }
  assert.equal((await pairRows(u)).consent, 1);
  // A missing Origin with a session is accepted, as for DELETE /api/account.
  const noOrigin = await app.request(CONN, { headers: { Cookie: u.cookie } });
  assert.equal(noOrigin.status, 200);
  assert.equal((await app.request(CONN)).status, 401, "GET with neither Origin nor session");
  const scripted = await app.request(`${CONN}/${u.clientId}`, {
    method: "DELETE",
    headers: { Cookie: u.cookie, "cf-connecting-ip": flow.nextIp() },
  });
  assert.equal(scripted.status, 204, "DELETE without Origin, with a session");
  assert.equal((await pairRows(u)).consent, 0);
});

test("R14 R15 R6 list shape, IDOR and user isolation", opt, async () => {
  const a = await learner("r-14-a");
  const b = await learner("r-14-b", OFFLINE_SCOPE, a.clientId);
  const c2 = await learner("r-14-a2", OFFLINE_SCOPE, "r-14-other-client");
  const res = await list(a.cookie);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const raw = await res.text();
  const body = JSON.parse(raw);
  assert.equal(body.connections.length, 1);
  assert.deepEqual(Object.keys(body.connections[0]).sort(), [
    "clientId",
    "clientName",
    "consentedAt",
    "scopes",
  ]);
  assert.equal(body.connections[0].clientId, a.clientId);
  assert.equal(body.connections[0].clientName, null);
  assert.deepEqual([...body.connections[0].scopes].sort(), ["academy:progress.read", "offline_access"]);
  for (const secret of [a.t.access_token, a.t.refresh_token, b.userId, a.userId, b.t.access_token]) {
    assert.ok(!raw.includes(secret), "no secret or id in the body");
  }
  // User ids in the path, query or body select nothing.
  const cid = await authPool.query(`select id from "oauthConsent" where "userId" = $1`, [b.userId]);
  for (const target of [
    `${a.clientId}?userId=${b.userId}`,
    `${a.clientId}?user_id=${b.userId}`,
    cid.rows[0].id,
  ]) {
    await del(a.cookie, target);
  }
  await app.request(`${CONN}/${a.clientId}`, {
    method: "DELETE",
    headers: {
      Cookie: a.cookie,
      Origin: BASE,
      "content-type": "application/json",
      "cf-connecting-ip": flow.nextIp(),
    },
    body: JSON.stringify({ userId: b.userId }),
  });
  // (A, C1) is gone; (B, C1) and (A, C2) still work through access and refresh.
  assert.equal((await verifyToken(b.t.access_token)).ok, true);
  assert.equal((await refresh(b)).status, 200);
  assert.equal((await verifyToken(c2.t.access_token)).ok, true);
  assert.equal((await refresh(c2)).status, 200);
});

test("R6 an extra column from the pool never reaches the response", opt, async () => {
  const { Hono } = await import("hono");
  const extra = {
    query: async () => ({
      rows: [
        {
          clientId: "c1",
          clientName: "C One",
          scopes: ["academy:progress.read"],
          consentedAt: new Date("2026-01-01T00:00:00Z"),
          token: "hash-should-not-leak",
          userId: "user-should-not-leak",
        },
      ],
    }),
  };
  const router = new Hono().route(
    "/",
    createConnectionsRouter({ pool: extra, getSession: async () => ({ user: { id: "u" } }) }),
  );
  const raw = await (await router.request("/", { headers: { Origin: BASE } })).text();
  assert.deepEqual(JSON.parse(raw), {
    connections: [
      {
        clientId: "c1",
        clientName: "C One",
        scopes: ["academy:progress.read"],
        consentedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  });
  assert.ok(!raw.includes("leak"));
});

test("R17 and R20 list failure is a 500, and a deadlock is retried once", opt, async () => {
  const { Hono } = await import("hono");
  const mk = (pool, extra = {}) =>
    new Hono().route(
      "/",
      createConnectionsRouter({ pool, getSession: async () => ({ user: { id: "u" } }), ...extra }),
    );
  const broken = mk({ query: async () => Promise.reject(new Error("down")) });
  const r17 = await broken.request("/", { headers: { Origin: BASE } });
  assert.equal(r17.status, 500);
  assert.deepEqual(await r17.json(), { error: "connections_unavailable" });

  const flaky = (failures, code = "40P01") => {
    let calls = 0;
    return {
      connect: async () => ({
        query: async (sql) => {
          if (typeof sql === "string" && sql.startsWith("DELETE")) {
            calls += 1;
            if (calls <= failures) throw Object.assign(new Error("deadlock"), { code });
          }
          return { rows: [] };
        },
        release: () => {},
      }),
    };
  };
  const once = await mk(flaky(1)).request("/c1", { method: "DELETE", headers: { Origin: BASE } });
  assert.equal(once.status, 204);
  const twice = await mk(flaky(2)).request("/c1", { method: "DELETE", headers: { Origin: BASE } });
  assert.equal(twice.status, 500);
  assert.deepEqual(await twice.json(), { error: "revocation_failed" });
  const remove = { method: "DELETE", headers: { Origin: BASE } };
  assert.equal((await mk(flaky(1, "40001")).request("/c1", remove)).status, 204);
  assert.equal((await mk(flaky(2, "40001")).request("/c1", remove)).status, 500);
  assert.equal((await mk(flaky(1, "XX000")).request("/c1", remove)).status, 500, "no retry for other errors");
});

test("R21 ordering, one item per client for duplicate consents, and the DELETE rate limit", opt, async () => {
  const u = await authedUser({ githubLogin: "r-21" });
  for (const id of ["r21-b", "r21-a"]) await flow.createClient(id);
  const ins = (id, client, scopes, at) =>
    authPool.query(
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence") values ($1, $2, $3, $4, $5, $5, ${FENCE_SQL})`,
      [id, client, u.userId, JSON.stringify(scopes), at],
    );
  await ins("r21-k1", "r21-a", ["academy:progress.read"], "2026-02-01T00:00:00Z");
  await ins("r21-k2", "r21-a", ["offline_access"], "2026-03-01T00:00:00Z");
  await ins("r21-k3", "r21-b", ["academy:progress.read"], "2026-04-01T00:00:00Z");
  const body = await (await list(u.cookie)).json();
  assert.deepEqual(
    body.connections.map((c) => c.clientId),
    ["r21-b", "r21-a"],
  );
  assert.deepEqual([...body.connections[1].scopes].sort(), ["academy:progress.read", "offline_access"]);
  assert.equal(body.connections[1].consentedAt, "2026-02-01T00:00:00.000Z");
  // 30 per 10 minutes per IP, then 429.
  const ip = "198.51.100.250";
  const statuses = [];
  for (let i = 0; i < 31; i++)
    statuses.push((await del(u.cookie, "nobody", { "cf-connecting-ip": ip })).status);
  assert.equal(statuses.filter((s) => s === 204).length, 30);
  assert.equal(statuses[30], 429);
});

test(
  "R23 and R24 registration: a code needs a covering consent; a token needs its grant row",
  opt,
  async () => {
    const u = await authedUser({ githubLogin: "r-23" });
    await flow.createClient("r23-client");
    // No consent: an authorization code row is rejected.
    const code = "A".repeat(43);
    const stamp = (await authPool.query(`select ${FENCE_SQL} as s`)).rows[0].s;
    const value = JSON.stringify({
      type: "authorization_code",
      query: { client_id: "r23-client", scope: SCOPE },
      userId: u.userId,
      academy_fence: stamp,
    });
    await assert.rejects(
      authPool.query(
        `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") values ($1, $1, $2, now() + interval '1 min', now(), now())`,
        [code, value],
      ),
      /oauth grant revoked/,
    );
    // Unreadable and incomplete values are rejected too.
    for (const bad of ['{"type":"authorization_code","query":', '{"type":"authorization_code","x":1}']) {
      await assert.rejects(
        authPool.query(
          `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") values ($1, $1, $2, now() + interval '1 min', now(), now())`,
          ["B".repeat(43), bad],
        ),
        /authorization code rejected/,
      );
    }
    // A token naming a missing grant is rejected.
    await authPool.query(
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence") values ('r23-k', 'r23-client', $1, '["academy:progress.read"]', now(), now(), ${FENCE_SQL})`,
      [u.userId],
    );
    await assert.rejects(
      authPool.query(
        `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt") values ('r23-at', 'r23-h', 'r23-client', $1, 'missing', '["academy:progress.read"]', now(), now())`,
        [u.userId],
      ),
      /oauth grant revoked/,
    );
    // Non-code verification rows are stored untouched, whatever the text.
    for (const [id, v] of [
      ["r24-plain", "plain text"],
      ["r24-json", '{"type":"other"}'],
      ["r24-nul", '{"type":"authorization_code",'],
    ]) {
      await authPool.query(
        `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") values ($1, $2, $3, now() + interval '1 min', now(), now())`,
        [id, `state:${id}`, v],
      );
    }
    assert.equal(
      (await authPool.query(`select count(*) n from verification where id like 'r24-%'`)).rows[0].n,
      "3",
    );
    // Control: the same row naming a real grant is accepted by the guard.
    const codeId = await insertGrant(authPool, u.userId, "r23-client");
    await authPool.query(
      `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt") values ('r23-at2', 'r23-h2', 'r23-client', $1, $2, '["academy:progress.read"]', now(), now())`,
      [u.userId, codeId],
    );
  },
);

test("R7d the route's revoke sweeps orphaned tokens of a pair that has no consent", opt, async () => {
  const u = await authedUser({ githubLogin: "r-7d" });
  await flow.createClient("r7d-client");
  const pairOf = { userId: u.userId, clientId: "r7d-client" };
  // No issuance can store a token without a consent, hence the disabled guard.
  await withGuardDisabled(authPool, async (client) => {
    const codeId = await insertGrant(client, u.userId, "r7d-client");
    for (const [table, id] of [
      ["oauthRefreshToken", "r7d-rt"],
      ["oauthAccessToken", "r7d-at"],
    ]) {
      await client.query(
        `insert into "${table}" (id, token, "clientId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt")
         values ($1, $1, 'r7d-client', $2, $3, '["academy:progress.read"]', now() + interval '1 hour', now())`,
        [id, u.userId, codeId],
      );
    }
  });
  assert.deepEqual(await pairRows(pairOf), { consent: 0, access: 1, refresh: 1 });
  assert.equal((await del(u.cookie, "r7d-client")).status, 204);
  assert.deepEqual(await pairRows(pairOf), { consent: 0, access: 0, refresh: 0 });
  assert.deepEqual((await rowsOf(u.userId)).academy_oauth_grant, []);
});

test(
  "R6 after a revoke and a new grant no bearer is stored and no bearer or hash is listed",
  opt,
  async () => {
    const u = await learner("r-6");
    const storedTokens = async () =>
      (
        await authPool.query(
          `select token from "oauthAccessToken" where "userId" = $1
         union all select token from "oauthRefreshToken" where "userId" = $1`,
          [u.userId],
        )
      ).rows.map((r) => r.token);
    const oldHashes = await storedTokens();
    assert.equal((await del(u.cookie, u.clientId)).status, 204);
    const t = await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
    const bearers = [u.t.access_token, u.t.refresh_token, t.access_token, t.refresh_token];
    const hashes = await storedTokens();
    assert.equal(oldHashes.length, 2);
    assert.equal(hashes.length, 2);
    for (const stored of [...oldHashes, ...hashes])
      assert.ok(!bearers.includes(stored), "a bearer is stored");
    const res = await list(u.cookie);
    assert.equal(res.status, 200);
    const raw = await res.text();
    assert.equal(JSON.parse(raw).connections.length, 1);
    for (const value of [...bearers, ...oldHashes, ...hashes]) assert.ok(!raw.includes(value));
  },
);

test(
  "R23 one grant row per code, kept through every rotation; a foreign grant is rejected",
  opt,
  async () => {
    const u = await authedUser({ githubLogin: "r-23-chain" });
    const other = await authedUser({ githubLogin: "r-23-other" });
    for (const id of ["r23c-client", "r23c-other"]) await flow.createClient(id);
    const me = { ...u, clientId: "r23c-client" };
    const first = await flow.fullFlow(u.cookie, me.clientId, OFFLINE_SCOPE);
    const grantIds = async () => (await rowsOf(u.userId)).academy_oauth_grant.map((g) => g.code_id);
    const [codeId, ...rest] = await grantIds();
    assert.deepEqual(rest, [], "one code, one grant row");
    const pending = await pendingCode(me);
    assert.deepEqual((await grantIds()).sort(), [codeId, pending].sort(), "the grant is keyed by the code");
    let current = { ...me, t: first };
    for (let i = 0; i < 2; i++) {
      const r = await refresh(current);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      current = { ...me, t: r.json };
    }
    for (const table of ["oauthAccessToken", "oauthRefreshToken"]) {
      const { rows } = await authPool.query(
        `select "authorizationCodeId" c from "${table}" where "userId" = $1`,
        [u.userId],
      );
      assert.ok(rows.length >= 2, table);
      assert.deepEqual([...new Set(rows.map((r) => r.c))], [codeId], table);
    }
    // Both users and both clients hold a covering consent, so only the grant differs.
    await flow.fullFlow(u.cookie, "r23c-other", OFFLINE_SCOPE);
    await flow.fullFlow(other.cookie, "r23c-client", OFFLINE_SCOPE);
    const grantOf = async (userId, clientId) =>
      (
        await authPool.query(
          `select code_id from academy_oauth_grant where "userId" = $1 and "clientId" = $2`,
          [userId, clientId],
        )
      ).rows[0].code_id;
    const insert = (table, grant) =>
      authPool.query(
        `insert into "${table}" (id, token, "clientId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt")
       values ($1, $1, 'r23c-client', $2, $3, '["academy:progress.read"]', now() + interval '1 hour', now())`,
        [`r23c-${table}-${grant}`, u.userId, grant],
      );
    for (const table of ["oauthAccessToken", "oauthRefreshToken"]) {
      for (const [name, grant] of [
        ["missing grant", "r23c-missing"],
        ["no grant id", null],
        ["foreign user's grant", await grantOf(other.userId, "r23c-client")],
        ["foreign client's grant", await grantOf(u.userId, "r23c-other")],
      ]) {
        await assert.rejects(insert(table, grant), /oauth grant revoked/, `${table}: ${name}`);
      }
      await insert(table, codeId);
    }
  },
);

test(
  "R21 a consent cannot be moved to another user or client, and the old pair is untouched",
  opt,
  async () => {
    for (const column of ["userId", "clientId"]) {
      const u = await learner(`r-21-move-${column}`);
      const target =
        column === "userId" ? (await authedUser({ githubLogin: "r-21-target" })).userId : "r21-move-target";
      if (column === "clientId") await flow.createClient(target);
      const pending = await pendingCode(u);
      const before = {
        pair: await pairRows(u),
        grants: (await rowsOf(u.userId)).academy_oauth_grant,
        codes: await codeCount(pending),
      };
      for (const fence of [`, "academyFence" = ${FENCE_SQL}`, ""]) {
        await assert.rejects(
          authPool.query(`update "oauthConsent" set "${column}" = $1${fence} where "userId" = $2`, [
            target,
            u.userId,
          ]),
          /the pair cannot change/,
          column,
        );
      }
      assert.deepEqual(
        {
          pair: await pairRows(u),
          grants: (await rowsOf(u.userId)).academy_oauth_grant,
          codes: await codeCount(pending),
        },
        before,
        column,
      );
      assert.equal((await verifyToken(u.t.access_token)).ok, true, column);
    }
  },
);
