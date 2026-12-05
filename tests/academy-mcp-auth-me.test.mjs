import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import * as z from "zod";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb, insertGrant, withGuardDisabled } from "./helpers/oauth-db.mjs";

// W1b task 8: the personal /mcp/me transport, its metadata, the token-reading
// provider endpoints and the required `resource`, through the real app on a
// throwaway database. Tokens are minted by the real provider plugin.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

// T11: every console line of the whole suite is kept and scanned at the end.
const captured = [];
for (const level of ["log", "warn", "error", "info"]) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    captured.push(args.map(String).join(" "));
    orig(...args);
  };
}
let fetchCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = /** @type {any} */ (
  async (/** @type {any[]} */ ...args) => {
    fetchCalls += 1;
    return Reflect.apply(realFetch, globalThis, args);
  }
);

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { auth, authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { createBearerVerifier, hashBearer } = await import("../server/academy/bearer.mjs");
const { createPersonalMcpRouter, challenge } = await import("../server/academy/mcp-me.mjs");
const { MCP_AUTH_INVARIANTS, readMcpAuthConfig } = await import("../server/academy/mcp-auth.mjs");
const { BASE, RESOURCE, SCOPE, OFFLINE_SCOPE, REDIRECT, makeFlow, pkce } =
  await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });
const CHALLENGE_401 = `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp/me", scope="academy:progress.read offline_access"`;
const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

let ipSeq = 0;
/** A fresh client address per test keeps the per-IP limits independent. */
const freshIp = () => `203.0.113.${(ipSeq++ % 250) + 1}`;

/**
 * POST /mcp/me (or another router) with the headers a real MCP client sends.
 *
 * @param {{ request: (input: string, init?: RequestInit) => Response | Promise<Response> }} target
 * @param {{ token?: string, headers?: any, body?: any, ip?: string, path?: string }} [options]
 */
function call(target, { token, headers = {}, body = LIST, ip = freshIp(), path = "/mcp/me" } = {}) {
  return target.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": ip,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

// A counting pool: the app's verifier shares authPool, so counting its queries
// proves which refusals are decided without any database read.
function countQueries() {
  const real = authPool.query.bind(authPool);
  let n = 0;
  authPool.query = /** @type {any} */ (
    (/** @type {any[]} */ ...a) => {
      n += 1;
      return Reflect.apply(real, authPool, a);
    }
  );
  return {
    get n() {
      return n;
    },
    stop: () => {
      authPool.query = /** @type {any} */ (real);
    },
  };
}

async function minted(label, scope = SCOPE) {
  const u = await authedUser({ githubLogin: label });
  await flow.createClient(`${label}-client`);
  const t = await flow.fullFlow(u.cookie, `${label}-client`, scope);
  return { ...u, clientId: `${label}-client`, token: t.access_token, refresh: t.refresh_token };
}

// The synthetic tool the production router never registers.
function registerWhoami(server) {
  server.registerTool(
    "test_whoami",
    { description: "test only", inputSchema: z.object({}).strict() },
    async (_args, extra) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            userId: extra.authInfo?.extra?.userId,
            extraJson: JSON.stringify(extra),
          }),
        },
      ],
    }),
  );
}

function localRouter(over = {}) {
  const { config } = readMcpAuthConfig(process.env, { isProduction: false });
  const local = new Hono();
  local.route(
    "/mcp/me",
    createPersonalMcpRouter({
      verifier: createBearerVerifier({ pool: authPool, resource: RESOURCE }),
      config,
      ...over,
    }),
  );
  return local;
}

const textOf = async (res) => JSON.parse((await res.text()).replace(/^data: /m, "").split("\n")[0]);

// ---------------------------------------------------------------------------

test(
  "T2 separation: /mcp refuses credentials, lists only catalogue tools, root PRM stays 404",
  opt,
  async () => {
    const u = await minted("t2sep");
    const withAuth = await call(app, { token: u.token, path: "/mcp" });
    assert.equal(withAuth.status, 400);
    assert.deepEqual(await withAuth.json(), { error: "credentials_not_accepted" });
    assert.equal(withAuth.headers.get("www-authenticate"), null);
    const withCookie = await call(app, { headers: { cookie: u.cookie }, path: "/mcp" });
    assert.equal(withCookie.status, 400);
    assert.equal(withCookie.headers.get("www-authenticate"), null);

    const anon = await call(app, { path: "/mcp" });
    assert.equal(anon.status, 200);
    assert.deepEqual((await textOf(anon)).result.tools.map((t) => t.name).sort(), [
      "academy_catalog",
      "academy_course",
    ]);

    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      assert.equal((await app.request(p)).status, 404, p);
    }
  },
);

test("T2 /mcp/me without a token: exact challenge, no database read, no tool", opt, async () => {
  const q = countQueries();
  try {
    const res = await call(app);
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), CHALLENGE_401);
    assert.ok(!CHALLENGE_401.includes("error="));
    assert.equal(q.n, 0);
  } finally {
    q.stop();
  }
});

test(
  "T2 /mcp/me with a valid token lists the catalogue tools and academy_get_progress in production and only the injected one in tests",
  opt,
  async () => {
    const u = await minted("t2tool");
    const res = await call(app, { token: u.token });
    assert.equal(res.status, 200, await res.clone().text());
    assert.deepEqual(
      (await textOf(res)).result.tools.map((t) => t.name),
      ["academy_catalog", "academy_course", "academy_get_progress"],
    );

    const local = localRouter({ registerTools: registerWhoami });
    const listed = await textOf(await call(local, { token: u.token }));
    assert.deepEqual(
      listed.result.tools.map((t) => t.name),
      ["test_whoami"],
    );
  },
);

test("T4 requests refused before any database read", opt, async () => {
  const u = await minted("t4nodb");
  const q = countQueries();
  try {
    const dup = new Headers({ "content-type": "application/json", "cf-connecting-ip": freshIp() });
    dup.append("authorization", `Bearer ${u.token}`);
    dup.append("authorization", `Bearer ${u.token}`);
    const cases = {
      "no credential": { headers: { authorization: "Bearer" } },
      "two tokens": { headers: { authorization: "Bearer a b" } },
      Basic: { headers: { authorization: "Basic dXNlcjpwYXNz" } },
      DPoP: { headers: { authorization: `DPoP ${u.token}` } },
      overlong: { headers: { authorization: `Bearer ${"a".repeat(257)}` } },
      "comma list": { headers: { authorization: `Bearer ${u.token}, Bearer ${u.token}` } },
      "query only": { path: `/mcp/me?access_token=${u.token}` },
      "query and header": { token: u.token, path: `/mcp/me?access_token=${u.token}` },
      "form body": {
        token: u.token,
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `access_token=${u.token}`,
      },
      "json member": { token: u.token, body: { ...LIST, access_token: u.token } },
    };
    for (const [name, opts] of Object.entries(cases)) {
      const res = await call(app, opts);
      assert.equal(res.status, 401, name);
      assert.match(res.headers.get("www-authenticate"), /error="invalid_token"/, name);
    }
    const two = await app.request("/mcp/me", {
      method: "POST",
      headers: dup,
      body: JSON.stringify(LIST),
    });
    assert.equal(two.status, 401);
    assert.equal(q.n, 0, "none of these may read the database");
  } finally {
    q.stop();
  }
  // Control: the same token, sent properly, works.
  assert.equal((await call(app, { token: u.token })).status, 200);
});

test("T4/T5 refused tokens answer 401 and 403 with the exact challenges", opt, async () => {
  const u = await minted("t4http");
  const unknown = await call(app, { token: "x".repeat(32) });
  assert.equal(unknown.status, 401);
  assert.equal(unknown.headers.get("www-authenticate"), `${CHALLENGE_401}, error="invalid_token"`);
  // A row without the required scope (consent still has it).
  // The consent does not cover offline_access, so no issuance can produce this
  // row: the guard of migration 1755300000000 is disabled for it.
  await withGuardDisabled(authPool, async (client) => {
    const codeId = await insertGrant(client, u.userId, u.clientId);
    await client.query(
      `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", resources, "expiresAt", "createdAt", scopes)
       values ('t5row', $1, $2, $3, $4, $5, now() + interval '5 minutes', now(), '["offline_access"]')`,
      [
        hashBearer("scope-less-token-0000000000000000"),
        u.clientId,
        u.userId,
        codeId,
        JSON.stringify([RESOURCE]),
      ],
    );
  });
  const res = await call(app, { token: "scope-less-token-0000000000000000" });
  assert.equal(res.status, 403);
  assert.equal(
    res.headers.get("www-authenticate"),
    `Bearer error="insufficient_scope", scope="academy:progress.read offline_access", resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp/me"`,
  );
  assert.equal(challenge({ publicBaseUrl: BASE }), CHALLENGE_401);
});

test("T10 identity comes only from the token row; arguments cannot select a user", opt, async () => {
  const a = await minted("t10a");
  const b = await minted("t10b");
  const local = localRouter({ registerTools: registerWhoami });
  const whoami = async (token, args = {}) =>
    textOf(
      await call(local, {
        token,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "test_whoami", arguments: args },
        },
      }),
    );
  const ra = await whoami(a.token);
  const rb = await whoami(b.token);
  const pa = JSON.parse(ra.result.content[0].text);
  const pb = JSON.parse(rb.result.content[0].text);
  assert.equal(pa.userId, a.userId);
  assert.equal(pb.userId, b.userId);
  for (const args of [{ userId: b.userId }, { email: "x@example.com" }]) {
    const refused = await whoami(a.token, args);
    assert.ok(refused.error || refused.result?.isError, JSON.stringify(refused));
  }
  // No bearer, hash or authorization header can be read through `extra`.
  for (const [p, token] of [
    [pa, a.token],
    [pb, b.token],
  ]) {
    assert.ok(!p.extraJson.includes(token));
    assert.ok(!p.extraJson.includes(hashBearer(token)));
    assert.doesNotMatch(p.extraJson, /authorization/i);
  }
  // A token whose user is gone is refused.
  await authPool.query(`delete from "user" where id = $1`, [b.userId]);
  assert.equal((await call(local, { token: b.token })).status, 401);
});

test("T15 /mcp/me guards: method, cookie, origin, size", opt, async () => {
  const u = await minted("t15g");
  assert.equal((await app.request("/mcp/me", { method: "GET" })).status, 405);
  assert.equal((await call(app, { token: u.token, headers: { cookie: "a=b" } })).status, 400);
  assert.deepEqual(await (await call(app, { token: u.token, headers: { cookie: "a=b" } })).json(), {
    error: "credentials_not_accepted",
  });
  assert.equal(
    (await call(app, { token: u.token, headers: { origin: "https://evil.example" } })).status,
    403,
  );
  assert.equal((await call(app, { token: u.token, headers: { origin: BASE } })).status, 200);
  const big = JSON.stringify({ ...LIST, pad: "x".repeat(9000) });
  assert.equal((await call(app, { token: u.token, body: big })).status, 413);
  assert.equal(
    (await call(app, { token: u.token, body: big, headers: { "content-length": "9000" } })).status,
    413,
  );
});

test("T15 per-IP limit answers 429 before any database read", opt, async () => {
  const ip = freshIp();
  const q = countQueries();
  try {
    let last;
    for (let i = 0; i <= MCP_AUTH_INVARIANTS.meRateMax; i += 1) {
      last = await call(app, { token: "y".repeat(32), ip });
      if (i < MCP_AUTH_INVARIANTS.meRateMax) assert.equal(last.status, 401);
    }
    assert.equal(last.status, 429);
    assert.equal(q.n, MCP_AUTH_INVARIANTS.meRateMax, "the 429 request reads nothing");
  } finally {
    q.stop();
  }
});

test("T15 per-token limit is keyed by the token row, not the address", opt, async () => {
  const a = await minted("t15ta");
  const b = await minted("t15tb");
  const local = localRouter({ limits: { ipMax: 1000, tokenMax: 3 } });
  const ip = freshIp();
  for (let i = 0; i < 3; i += 1) assert.equal((await call(local, { token: a.token, ip })).status, 200);
  assert.equal((await call(local, { token: a.token, ip })).status, 429);
  assert.equal((await call(local, { token: b.token, ip })).status, 200, "another token, same address");
});

test("T15 /oauth2/token and /oauth2/revoke are rate limited per IP", opt, async () => {
  // The provider has its own limiter, on in production only: switch it on so
  // both layers are held to the same bound.
  const ctx = await auth.$context;
  const was = ctx.rateLimit.enabled;
  ctx.rateLimit.enabled = true;
  try {
    for (const path of ["/api/auth/oauth2/token", "/api/auth/oauth2/revoke"]) {
      const ip = freshIp();
      let status;
      for (let i = 0; i <= MCP_AUTH_INVARIANTS.tokenEndpointRateMax; i += 1) {
        status = (
          await app.request(path, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": ip },
            body: new URLSearchParams({ token: "x", client_id: "nobody" }),
          })
        ).status;
        if (i < MCP_AUTH_INVARIANTS.tokenEndpointRateMax) assert.notEqual(status, 429, `${path} #${i}`);
      }
      assert.equal(status, 429, path);
    }
  } finally {
    ctx.rateLimit.enabled = was;
  }
});

test(
  "T16 metadata: PRM and AS metadata agree and carry no introspection or DPoP in the PRM",
  opt,
  async () => {
    const prm = await app.request("/.well-known/oauth-protected-resource/mcp/me");
    assert.equal(prm.status, 200);
    const prmDoc = await prm.json();
    assert.deepEqual(prmDoc, {
      resource: RESOURCE,
      authorization_servers: [`${BASE}/api/auth`],
      scopes_supported: ["academy:progress.read", "offline_access"],
      bearer_methods_supported: ["header"],
    });
    const asRes = await app.request(MCP_AUTH_INVARIANTS.asMetadataPath);
    assert.equal(asRes.status, 200);
    const meta = await asRes.json();
    assert.equal(meta.issuer, `${BASE}/api/auth`);
    assert.equal(prmDoc.authorization_servers[0], meta.issuer);
    assert.equal(
      MCP_AUTH_INVARIANTS.asMetadataPath,
      `/.well-known/oauth-authorization-server${new URL(meta.issuer).pathname}`,
    );
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
    assert.equal(meta.registration_endpoint, undefined);
    assert.ok(Object.keys(meta).every((k) => !k.startsWith("introspection_endpoint")));
    assert.ok(meta.revocation_endpoint);
    for (const p of [
      "/api/auth/.well-known/oauth-authorization-server",
      "/.well-known/openid-configuration/api/auth",
    ]) {
      assert.notEqual((await app.request(p)).status, 200, p);
    }
  },
);

const get = (path, init) => app.request(path, init);
const control = async (method, headers = {}, body) =>
  (await app.request("/api/auth/oauth2/__control__", { method, headers, body })).status;

test("T17 token-reading provider endpoints answer like an unknown path", opt, async () => {
  const u = await minted("t17");
  for (const p of [
    "/oauth2/userinfo",
    "/oauth2/introspect",
    "/oauth2/end-session",
    "/oauth2/end-session/confirm",
    "/.well-known/oauth-authorization-server",
  ]) {
    for (const method of ["GET", "POST"]) {
      for (const headers of [{}, { authorization: `Bearer ${u.token}` }, { cookie: u.cookie }]) {
        const init = { method, headers, body: method === "POST" ? "" : undefined };
        const res = await get(`/api/auth${p}`, init);
        assert.equal(res.status, await control(method, headers, init.body), `${method} ${p}`);
        const text = await res.text();
        assert.ok(!/@users\.noreply|t17|"sub"|"email"|"name"/.test(text), `${p} leaks nothing`);
      }
    }
  }
  const post = await get("/api/auth/oauth2/userinfo", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ access_token: u.token }),
  });
  assert.equal(
    post.status,
    await control("POST", { "content-type": "application/x-www-form-urlencoded" }, "a=b"),
  );
});

test(
  "T17 the plugin itself, called directly, gives no claim and refuses a public introspector",
  opt,
  async () => {
    const u = await minted("t17d");
    const ui = await auth.handler(
      new Request(`${BASE}/api/auth/oauth2/userinfo`, { headers: { authorization: `Bearer ${u.token}` } }),
    );
    assert.equal(ui.status, 400);
    const body = await ui.json();
    assert.equal(body.error, "invalid_scope");
    for (const k of ["name", "email", "picture", "sub"]) assert.equal(body[k], undefined, k);
    assert.equal((await auth.handler(new Request(`${BASE}/api/auth/oauth2/userinfo`))).status, 401);

    const intro = await auth.handler(
      new Request(`${BASE}/api/auth/oauth2/introspect`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: u.token, client_id: u.clientId }),
      }),
    );
    assert.equal(intro.status, 401);
    assert.equal((await intro.json()).error, "invalid_client");

    const before = (
      await authPool.query(`select count(*)::int n from "session" where "userId" = $1`, [u.userId])
    ).rows[0].n;
    await auth.handler(new Request(`${BASE}/api/auth/oauth2/end-session`, { headers: { cookie: u.cookie } }));
    const after = (
      await authPool.query(`select count(*)::int n from "session" where "userId" = $1`, [u.userId])
    ).rows[0].n;
    assert.equal(after, before, "GET end-session without id_token_hint leaves the session in place");
  },
);

// ---------------------------------------------------------------------------
// TR: the required resource.

const tables = ["verification", "oauthAccessToken", "oauthRefreshToken", "oauthConsent"];
async function snapshot() {
  const out = {};
  for (const t of tables) {
    out[t] = (await authPool.query(`select count(*)::int n from "${t}"`)).rows[0].n;
  }
  return out;
}

test(
  "TR authorize without, with a foreign, or with an extra foreign resource is 400 invalid_target",
  opt,
  async () => {
    const u = await authedUser({ githubLogin: "tr1" });
    await flow.createClient("tr1-client", { skipConsent: true });
    const { challenge: ch } = pkce();
    const pk = { code_challenge: ch, code_challenge_method: "S256" };
    const before = await snapshot();
    const expectRefused = (r, name) => {
      assert.equal(r.status, 400, `${name}: ${r.loc}`);
      assert.equal(r.json.error, "invalid_target", name);
      assert.equal(r.loc, null, `${name}: never a redirect`);
    };
    expectRefused(await flow.authorize(u.cookie, "tr1-client", { ...pk, resource: undefined }), "GET none");
    expectRefused(
      await flow.authorize(u.cookie, "tr1-client", { ...pk, resource: `${BASE}/mcp` }),
      "GET foreign",
    );
    for (const [name, resource] of /** @type {[string, string[]][]} */ ([
      ["GET canonical+foreign", [RESOURCE, `${BASE}/mcp`]],
      ["GET foreign+canonical", [`${BASE}/mcp`, RESOURCE]],
    ])) {
      const q = new URLSearchParams({
        response_type: "code",
        client_id: "tr1-client",
        redirect_uri: REDIRECT,
        scope: SCOPE,
        state: "s",
        ...pk,
      });
      for (const r of resource) q.append("resource", r);
      const res = await app.request(`/api/auth/oauth2/authorize?${q}`, { headers: { Cookie: u.cookie } });
      assert.equal(res.status, 400, name);
      assert.equal((await res.json()).error, "invalid_target", name);
    }
    // POST authorize, form encoded.
    const base = {
      response_type: "code",
      client_id: "tr1-client",
      redirect_uri: REDIRECT,
      scope: SCOPE,
      state: "s",
      ...pk,
    };
    const post = (qs) =>
      app.request("/api/auth/oauth2/authorize", {
        method: "POST",
        headers: {
          Cookie: u.cookie,
          Origin: BASE,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: qs.toString(),
      });
    const withRes = (...rs) => {
      const q = new URLSearchParams(base);
      for (const r of rs) q.append("resource", r);
      return q;
    };
    for (const [name, qs] of /** @type {[string, URLSearchParams][]} */ ([
      ["POST none", withRes()],
      ["POST foreign", withRes(`${BASE}/mcp`)],
      ["POST canonical+foreign", withRes(RESOURCE, `${BASE}/mcp`)],
    ])) {
      const res = await post(qs);
      assert.equal(res.status, 400, name);
      assert.equal((await res.json()).error, "invalid_target", name);
    }
    assert.deepEqual(await snapshot(), before, "nothing was issued");
  },
);

test("TR token requests without resource are refused for every grant and consume nothing", opt, async () => {
  const u = await authedUser({ githubLogin: "tr2" });
  await flow.createClient("tr2-client");
  const { verifier, challenge: ch } = pkce();
  const a = await flow.authorizeWithConsent(u.cookie, "tr2-client", {
    scope: OFFLINE_SCOPE,
    code_challenge: ch,
    code_challenge_method: "S256",
  });
  const code = a.params.get("code");
  const exchange = (extra = {}) =>
    flow.token({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: "tr2-client",
      code_verifier: verifier,
      ...extra,
    });
  const noRes = await exchange();
  assert.equal(noRes.status, 400);
  assert.equal(noRes.json.error, "invalid_target");
  const foreign = await exchange({ resource: `${BASE}/mcp` });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.json.error, "invalid_target");
  const before = await snapshot();
  assert.equal(before.oauthAccessToken >= 0, true);
  // The code was not consumed by the refusals: the proper exchange still works.
  const good = await exchange({ resource: RESOURCE });
  assert.equal(good.status, 200, JSON.stringify(good.json));

  for (const grant of [
    { grant_type: "client_credentials", client_id: "tr2-client" },
    { grant_type: "refresh_token", client_id: "tr2-client", refresh_token: good.json.refresh_token },
    { grant_type: "urn:example:unknown", client_id: "tr2-client" },
  ]) {
    const r = await flow.token(grant);
    assert.equal(r.status, 400, grant.grant_type);
    assert.equal(r.json.error, "invalid_target", grant.grant_type);
  }
  // The refresh token was not rotated by the refused request.
  const rows = (
    await authPool.query(`select "rotatedAt" from "oauthRefreshToken" where "clientId" = 'tr2-client'`)
  ).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rotatedAt, null);
  const refreshed = await flow.token({
    grant_type: "refresh_token",
    client_id: "tr2-client",
    refresh_token: good.json.refresh_token,
    resource: RESOURCE,
  });
  assert.equal(refreshed.status, 200, JSON.stringify(refreshed.json));
  // Repeated resource in the form body: the foreign one is not hidden by the canonical one.
  const repeated = await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": flow.nextIp() },
    body: `grant_type=refresh_token&client_id=tr2-client&refresh_token=${refreshed.json.refresh_token}&resource=${encodeURIComponent(`${BASE}/mcp`)}&resource=${encodeURIComponent(RESOURCE)}`,
  });
  assert.equal(repeated.status, 400);
  assert.equal((await repeated.json()).error, "invalid_target");
});

test("T11 no outbound request and no secret in any log line, across the suite", opt, async () => {
  assert.equal(fetchCalls, 0, "no outbound HTTP");
  assert.ok(flow.secrets.size > 10);
  const text = captured.join("\n");
  for (const s of flow.secrets) assert.ok(!text.includes(s), "a secret reached a log line");
  assert.ok(
    captured.some((l) => l.includes("api_response")),
    "failures are logged by apiErrorLog",
  );
  assert.doesNotMatch(text, /Bearer [A-Za-z0-9]/);
  void OFFLINE_SCOPE;
});

test("with the CIMD flag off, a stored discovered client is cut off at once", opt, async () => {
  const u = await authedUser({ githubLogin: "cimd-off" });
  const clientId = "stored-discovered-client";
  await flow.createClient(clientId);
  const t = await flow.fullFlow(u.cookie, clientId, OFFLINE_SCOPE);
  assert.equal((await call(app, { token: t.access_token })).status, 200);
  // What the same rows look like after CIMD was on and has been turned off.
  await authPool.query(`update "oauthClient" set "clientDiscoveryId" = 'cimd' where "clientId" = $1`, [
    clientId,
  ]);

  assert.equal((await call(app, { token: t.access_token })).status, 401);
  const on = createBearerVerifier({ pool: authPool, resource: RESOURCE, allowDiscovered: true });
  assert.equal((await on.verify(t.access_token)).ok, true, "the flag is what refuses it");

  const refreshed = await flow.token({
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: t.refresh_token,
    resource: RESOURCE,
  });
  assert.notEqual(refreshed.status, 200);
  assert.equal(refreshed.json.access_token, undefined);
  const again = await flow.authorize(u.cookie, clientId, {
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.equal(again.params.get("code"), null);
});
