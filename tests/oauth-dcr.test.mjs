import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// Dynamic client registration with ACADEMY_MCP_DCR=on: a host registers a
// public client on an allowlisted redirect URI and connects; everything else is
// refused before it is stored.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_MCP_DCR = "on";
// The shape of the portal's admin callback; the account id is a placeholder.
const DASHBOARD =
  "https://dash.cloudflare.com/ACCOUNT_ID/one/access-controls/ai-controls/mcp-server/oauth-callback/academy";
process.env.ACADEMY_MCP_DCR_REDIRECT_URIS = DASHBOARD;
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
/** @type {string[]} */
const logged = [];
for (const level of ["info", "warn", "error", "debug"]) console[level] = () => {};
console.log = (...a) => logged.push(a.join(" "));

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { createBearerVerifier, hashBearer } = await import("../server/academy/bearer.mjs");
const { isIssuedDcrClientId } = await import("../server/academy/dcr.mjs");
const { MCP_AUTH_INVARIANTS } = await import("../server/academy/mcp-auth.mjs");
const { MAX_BODY_BYTES } = await import("../server/academy/mcp-guards.mjs");
const { runLedgerSweep } = await import("../server/academy/oauth-ledger-sweep.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { BASE, OFFLINE_SCOPE, RESOURCE, makeFlow, pkce } = await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false, timeout: 60_000 };
const flow = makeFlow({ app, authPool });

let ipSeq = 0;
async function register(body, ip = `203.0.113.${(ipSeq++ % 250) + 1}`) {
  const res = await app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const PORTAL = "https://mcp.mctl.ai/servers-callback";
const LOOPBACK = "http://localhost:8787/callback";
const CURSOR = [
  LOOPBACK,
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
];
const GOOGLE = ["", "-sandbox", "-test"].flatMap((env) =>
  ["r", "a"].map(
    (kind) => `https://oauth-redirect${env}.googleusercontent.com/${kind}/user_bound_custom-mcp-abc`,
  ),
);
/** @param {string | string[]} redirects */
const publicClient = (redirects, extra = {}) => ({
  client_name: "Test host",
  redirect_uris: [redirects].flat(),
  token_endpoint_auth_method: "none",
  grant_types: ["authorization_code", "refresh_token"],
  response_types: ["code"],
  ...extra,
});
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

async function connect(user, clientId, redirectUri) {
  const { verifier, challenge } = pkce();
  const a = await flow.authorizeWithConsent(user.cookie, clientId, {
    redirect_uri: redirectUri,
    scope: OFFLINE_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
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

test("the AS metadata advertises the registration endpoint and only public clients", opt, async () => {
  const m = await (await app.request("/.well-known/oauth-authorization-server/api/auth")).json();
  assert.equal(m.registration_endpoint, `${BASE}/api/auth/oauth2/register`);
  assert.deepEqual(m.token_endpoint_auth_methods_supported, ["none"]);
});

// Each host with the set of callbacks it sends in one registration, and the type the server infers.
for (const [host, redirects, type] of /** @type {[string, string[], string][]} */ ([
  ["the portal", [PORTAL, DASHBOARD], "web"],
  ["cursor desktop", CURSOR, "native"],
  ["cursor scheme only", [CURSOR[2]], "native"],
  ["google", GOOGLE, "web"],
])) {
  test(`${host} registers its callbacks and connects on each`, opt, async () => {
    const logFrom = logged.length;
    const r = await register(publicClient(redirects));
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(isIssuedDcrClientId(r.json.client_id), true, r.json.client_id);
    assert.equal(r.json.client_secret, undefined);
    assert.equal(r.json.application_type, type);
    assert.equal(r.json.token_endpoint_auth_method, "none");
    const row = (
      await authPool.query(
        `select "clientSecret" k, "tokenEndpointAuthMethod" m, "skipConsent" s, "clientDiscoveryId" d, scopes
           from "oauthClient" where "clientId" = $1`,
        [r.json.client_id],
      )
    ).rows[0];
    assert.deepEqual([row.k, row.m, row.d], [null, "none", null]);
    assert.notEqual(row.s, true);
    assert.deepEqual([...row.scopes].sort(), [...MCP_AUTH_INVARIANTS.scopes].sort());
    const u = await authedUser({ githubLogin: `dcr-${host.replace(/\W+/g, "-")}` });
    for (const redirect of redirects) {
      const t = await connect(u, r.json.client_id, redirect);
      assert.equal((await tools(t.access_token)).status, 200, redirect);
    }
    const lines = logged.slice(logFrom).filter((l) => l.includes("dcr_register_accepted"));
    assert.equal(lines.length, 1);
    assert.doesNotMatch(logged.slice(logFrom).join("\n"), /ACCOUNT_ID|user_bound_custom-mcp-abc/);
  });
}

test("an unknown registration field is dropped and an oversized body is refused", opt, async () => {
  const r = await register(
    publicClient(PORTAL, { metadata: { note: "unlisted" }, enable_end_session: true }),
  );
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const row = (await authPool.query(`select * from "oauthClient" where "clientId" = $1`, [r.json.client_id]))
    .rows[0];
  assert.doesNotMatch(JSON.stringify(row), /unlisted/);
  assert.notEqual(row.enableEndSession, true);

  const big = publicClient(PORTAL, { metadata: { note: "x".repeat(MAX_BODY_BYTES) } });
  const before = (await authPool.query(`select count(*)::int n from "oauthClient"`)).rows[0].n;
  const refused = await register(big);
  assert.equal(refused.status, 413, JSON.stringify(refused.json));
  assert.equal(refused.json.error, "invalid_client_metadata");
  // Chunked, so no content-length says how large it is.
  const chunked = await app.request(
    "/api/auth/oauth2/register",
    /** @type {any} */ ({
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": flow.nextIp() },
      body: new Blob([JSON.stringify(big)]).stream(),
      duplex: "half",
    }),
  );
  assert.equal(chunked.status, 413);
  const afterCount = (await authPool.query(`select count(*)::int n from "oauthClient"`)).rows[0].n;
  assert.equal(afterCount, before);
});

test("no other spelling of the registration path gets past its limits", opt, async () => {
  for (const path of ["register/", "%72egister", "/register", "register//", "x/../register;a"]) {
    const res = await app.request(`/api/auth/oauth2/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": flow.nextIp() },
      body: JSON.stringify(publicClient(PORTAL)),
    });
    assert.notEqual(res.status, 201, path);
  }
});

test("a spelling only the URL parser resolves is held to the same limits", opt, async () => {
  // Bun passes an absolute-form request target on as sent, backslash included; Request would normalise it.
  const post = (url, type, body, ip) => {
    const req = new Request(url, {
      method: "POST",
      headers: { "content-type": type, "cf-connecting-ip": ip },
      body,
    });
    Object.defineProperty(req, "url", { value: url });
    return app.fetch(req);
  };
  for (const [name, max, type, body] of /** @type {[string, number, string, string][]} */ ([
    [
      "register",
      MCP_AUTH_INVARIANTS.registerRateMax,
      "application/json",
      JSON.stringify(publicClient(PORTAL)),
    ],
    ["token", MCP_AUTH_INVARIANTS.tokenEndpointRateMax, "application/x-www-form-urlencoded", "client_id=x"],
    ["revoke", MCP_AUTH_INVARIANTS.tokenEndpointRateMax, "application/x-www-form-urlencoded", "client_id=x"],
  ])) {
    const ip = `192.0.2.${100 + name.length}`;
    for (let i = 0; i < max; i++) {
      const res = await post(`${BASE}/api/auth/oauth2/${name}`, type, body, ip);
      assert.equal(res.status, name === "register" ? 201 : 400, `${name} #${i}`);
    }
    for (const url of [`${BASE}/api/auth/oauth2\\${name}`, `${BASE}/api/auth/oauth2/x/../${name}`]) {
      assert.equal((await post(url, type, body, ip)).status, 429, url);
    }
  }
  const big = JSON.stringify(publicClient(PORTAL, { metadata: { note: "x".repeat(MAX_BODY_BYTES) } }));
  const res = await post(`${BASE}/api/auth/oauth2\\register`, "application/json", big, flow.nextIp());
  assert.equal(res.status, 413);
});

test("refused registrations store nothing", opt, async () => {
  const before = (await authPool.query(`select count(*)::int n from "oauthClient"`)).rows[0].n;
  for (const [body, error] of [
    [publicClient("https://evil.example/cb"), "invalid_redirect_uri"],
    [publicClient([PORTAL, "http://127.0.0.1:9/cb"]), "invalid_redirect_uri"],
    [
      publicClient(LOOPBACK, { token_endpoint_auth_method: "client_secret_basic" }),
      "invalid_client_metadata",
    ],
    [{ ...publicClient(LOOPBACK), token_endpoint_auth_method: undefined }, "invalid_client_metadata"],
    [publicClient(LOOPBACK, { jwks_uri: "https://evil.example/jwks" }), "invalid_client_metadata"],
    [publicClient(LOOPBACK, { scope: "openid email" }), "invalid_scope"],
    [publicClient(LOOPBACK, { resources: ["https://evil.example/mcp"] }), "invalid_client_metadata"],
    [publicClient(LOOPBACK, { grant_types: ["client_credentials"] }), "invalid_client_metadata"],
  ]) {
    const r = await register(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.error, error, JSON.stringify(r.json));
  }
  const afterCount = (await authPool.query(`select count(*)::int n from "oauthClient"`)).rows[0].n;
  assert.equal(afterCount, before);
});

test("authorize refuses a redirect URI the client did not register", opt, async () => {
  const r = await register(publicClient(PORTAL));
  assert.equal(r.status, 201);
  const u = await authedUser({ githubLogin: "dcr-wrong-redirect" });
  const a = await flow.authorize(u.cookie, r.json.client_id, {
    redirect_uri: "https://www.cursor.com/agents/mcp/oauth/callback",
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  assert.equal(a.params.get("code"), null);
  assert.ok(!a.loc || new URL(a.loc, BASE).origin === BASE, a.loc ?? "");
});

test("registration is rate limited per client address", opt, async () => {
  const ip = "192.0.2.77";
  const statuses = [];
  for (let i = 0; i <= MCP_AUTH_INVARIANTS.registerRateMax; i++) {
    statuses.push((await register(publicClient(LOOPBACK), ip)).status);
  }
  assert.equal(statuses.filter((s) => s === 201).length, MCP_AUTH_INVARIANTS.registerRateMax);
  assert.equal(statuses.at(-1), 429);
});

test("revoke in Connected apps and operator disable cut a dynamic client off", opt, async () => {
  const redirect = LOOPBACK;
  const r = await register(publicClient(redirect));
  const u = await authedUser({ githubLogin: "dcr-revoke" });
  const t = await connect(u, r.json.client_id, redirect);
  assert.equal((await tools(t.access_token)).status, 200);
  const list = await app.request("/api/account/connections", { headers: { Cookie: u.cookie } });
  assert.equal(list.status, 200);
  assert.ok(JSON.stringify(await list.json()).includes(r.json.client_id));
  const revoked = await app.request(`/api/account/connections/${encodeURIComponent(r.json.client_id)}`, {
    method: "DELETE",
    headers: { Cookie: u.cookie, Origin: BASE, "cf-connecting-ip": flow.nextIp() },
  });
  assert.equal(revoked.status, 204);
  assert.equal((await tools(t.access_token)).status, 401);

  const u2 = await authedUser({ githubLogin: "dcr-disable" });
  const t2 = await connect(u2, r.json.client_id, redirect);
  assert.equal((await tools(t2.access_token)).status, 200);
  await authPool.query(`update "oauthClient" set disabled = true where "clientId" = $1`, [r.json.client_id]);
  assert.equal((await tools(t2.access_token)).status, 401);
});

test("with DCR off the bearer check refuses a dynamic client's token", opt, async () => {
  const redirect = LOOPBACK;
  const r = await register(publicClient(redirect));
  const u = await authedUser({ githubLogin: "dcr-flag-off-bearer" });
  const t = await connect(u, r.json.client_id, redirect);
  const on = createBearerVerifier({ pool: authPool, resource: RESOURCE, allowDynamic: true });
  const off = createBearerVerifier({ pool: authPool, resource: RESOURCE });
  assert.equal((await on.verify(t.access_token)).ok, true);
  assert.deepEqual(await off.verify(t.access_token), { ok: false, status: 401, error: "invalid_token" });
  assert.ok(hashBearer(t.access_token));
});

test("the database holds the dcr_ class to a public client", opt, async () => {
  await assert.rejects(
    authPool.query(
      `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "jwksUri", "clientDiscoveryId")
       values ('x1', 'dcr_${"a".repeat(32)}', '[]', 'private_key_jwt', 'https://evil.example/jwks', 'cimd')`,
    ),
    /oauthClient_(dcr_public|public_only)/,
  );
  await assert.rejects(
    authPool.query(
      `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent")
       values ('x2', 'dcr_${"b".repeat(32)}', '[]', 'none', true)`,
    ),
    /oauthClient_dcr_public/,
  );
});

test("the sweep removes idle dynamic clients and keeps used and fresh ones", opt, async () => {
  const idle = await register(publicClient(LOOPBACK));
  const fresh = await register(publicClient(LOOPBACK));
  const used = await register(publicClient(LOOPBACK));
  const u = await authedUser({ githubLogin: "dcr-sweep" });
  await connect(u, used.json.client_id, LOOPBACK);
  await authPool.query(
    `update "oauthClient" set "createdAt" = now() - interval '2 days' where "clientId" = any($1)`,
    [[idle.json.client_id, used.json.client_id]],
  );
  const counts = await runLedgerSweep({ pool: authPool, log: () => {} });
  assert.ok(counts.dcrClients >= 1, JSON.stringify(counts));
  const left = (
    await authPool.query(`select "clientId" from "oauthClient" where "clientId" = any($1)`, [
      [idle.json.client_id, fresh.json.client_id, used.json.client_id],
    ])
  ).rows.map((r) => r.clientId);
  assert.deepEqual(left.sort(), [fresh.json.client_id, used.json.client_id].sort());
});

test(
  "the sweep keeps a dynamic client that any one of consent, grant or token still names",
  opt,
  async () => {
    const { randomUUID } = await import("node:crypto");
    for (const kind of ["consent", "grant", "access", "refresh"]) {
      const reg = await register(publicClient(LOOPBACK));
      const clientId = reg.json.client_id;
      const u = await authedUser({ githubLogin: `dcr-keep-${kind}` });
      const { userId } = u;
      const conn = await authPool.connect();
      try {
        await conn.query("BEGIN");
        // Synthetic state: only the one dependent row, so a missing guard shows.
        await conn.query(`ALTER TABLE "oauthAccessToken" DISABLE TRIGGER academy_oauth_requires_grant`);
        await conn.query(`ALTER TABLE "oauthRefreshToken" DISABLE TRIGGER academy_oauth_requires_grant`);
        await conn.query(`ALTER TABLE "oauthConsent" DISABLE TRIGGER USER`);
        const id = randomUUID();
        if (kind === "consent") {
          await conn.query(
            `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt") values ($1, $2, $3, '[]', now(), now())`,
            [id, clientId, userId],
          );
        } else if (kind === "grant") {
          await conn.query(
            `insert into academy_oauth_grant (code_id, "userId", "clientId") values ($1, $2, $3)`,
            [id, userId, clientId],
          );
        } else {
          const table = kind === "access" ? "oauthAccessToken" : "oauthRefreshToken";
          await conn.query(
            `insert into "${table}" (id, token, "clientId", "userId", scopes, "expiresAt", "createdAt") values ($1, $1, $2, $3, '[]', now() + interval '1 hour', now())`,
            [id, clientId, userId],
          );
        }
        await conn.query(`ALTER TABLE "oauthAccessToken" ENABLE TRIGGER academy_oauth_requires_grant`);
        await conn.query(`ALTER TABLE "oauthRefreshToken" ENABLE TRIGGER academy_oauth_requires_grant`);
        await conn.query(`ALTER TABLE "oauthConsent" ENABLE TRIGGER USER`);
        await conn.query(
          `update "oauthClient" set "createdAt" = now() - interval '2 days' where "clientId" = $1`,
          [clientId],
        );
        await conn.query("COMMIT");
      } catch (e) {
        await conn.query("ROLLBACK").catch(() => {});
        throw e;
      } finally {
        conn.release();
      }
      await runLedgerSweep({ pool: authPool, log: () => {} });
      const kept = (await authPool.query(`select 1 from "oauthClient" where "clientId" = $1`, [clientId]))
        .rowCount;
      assert.equal(kept, 1, `a client with only a ${kind} row must survive the sweep`);
    }
  },
);

test("the sweep keeps a client whose connection commits between its snapshot and its lock", opt, async () => {
  const r = await register(publicClient(LOOPBACK));
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const u = await authedUser({ githubLogin: "dcr-sweep-race" });
  const clientId = r.json.client_id;
  await authPool.query(
    `update "oauthClient" set "createdAt" = now() - interval '2 days' where "clientId" = $1`,
    [clientId],
  );
  // The scan that looks for idle clients waits on an advisory lock of this test: by
  // then its statement has its snapshot, and it has not locked a row yet.
  const KEY = 787_787;
  const SCAN = `left(c."clientId", 4) = 'dcr_'`;
  let held = 0;
  const pool = {
    connect: async () => {
      const client = await authPool.connect();
      return new Proxy(client, {
        get(target, prop) {
          if (prop !== "query") {
            const v = Reflect.get(target, prop);
            return typeof v === "function" ? v.bind(target) : v;
          }
          return (sql, params) => {
            if (!sql.includes(SCAN)) return target.query(sql, params);
            held++;
            return target.query(
              sql.replace(
                SCAN,
                () => `left(c."clientId" || pg_advisory_xact_lock_shared(${KEY})::text, 4) = 'dcr_'`,
              ),
              params,
            );
          };
        },
      });
    },
  };
  const holder = await authPool.connect();
  let sweep;
  try {
    await holder.query("select pg_advisory_lock($1)", [KEY]);
    sweep = runLedgerSweep({ pool, limits: { STATEMENT_TIMEOUT_MS: 30_000 }, log: () => {} });
    sweep.catch(() => {});
    for (let i = 0; ; i++) {
      const { rows } = await holder.query(
        `select 1 from pg_locks where locktype = 'advisory' and not granted and objid = $1
            and database = (select oid from pg_database where datname = current_database())`,
        [KEY],
      );
      if (rows.length === 1) break;
      assert.ok(i < 500, "the sweep never reached its scan");
      await new Promise((done) => setTimeout(done, 10));
    }
    await connect(u, clientId, LOOPBACK);
  } finally {
    await holder.query("select pg_advisory_unlock($1)", [KEY]);
    holder.release();
  }
  const counts = await sweep;
  assert.equal(held, 1);
  assert.equal(counts.errors + counts.busy, 0, JSON.stringify(counts));
  const left = await authPool.query(
    `select (select count(*)::int from "oauthClient" where "clientId" = $1) clients,
            (select count(*)::int from "oauthConsent" where "clientId" = $1) consents`,
    [clientId],
  );
  assert.deepEqual(left.rows[0], { clients: 1, consents: 1 });
});
