import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { createStatementHold } from "./helpers/oauth-hold.mjs";
import { FakeZitadel } from "./helpers/fake-zitadel.mjs";
import { isAuthorizationCodeRow, needsFence, stampCodeValue } from "../server/academy/oauth-fence.mjs";

// #661 R12f: requests of the real provider held mid-flight across a change of
// the grant. Grants go through the provider's own endpoints; the F-numbers are
// those of the proposal's test list. Synthetic data on a throwaway database; the
// endpoints of GitHub, Google and ZITADEL are faked.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
process.env.GOOGLE_CLIENT_ID = "ci-dummy-google-id";
process.env.GOOGLE_CLIENT_SECRET = "ci-dummy-google-secret";
const zitadel = new FakeZitadel();
process.env.ZITADEL_ISSUER = zitadel.issuer;
process.env.ZITADEL_CLIENT_ID = zitadel.clientId;
process.env.ZITADEL_CLIENT_SECRET = zitadel.clientSecret;
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = () => {};

/** code -> GitHub identity, access token -> identity */
const gh = { codes: new Map(), tokens: new Map() };
/** code -> Google identity */
const google = new Map();
/** An unsigned ID token: the callback flow only decodes Google's. */
const jwt = (claims) =>
  [{ alg: "RS256", kid: "none" }, claims, "sig"]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".");
const realFetch = globalThis.fetch;
globalThis.fetch = /** @type {typeof fetch} */ (
  async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://github.com/login/oauth/access_token") {
      const login = gh.codes.get(new URLSearchParams(String(init.body ?? "")).get("code") ?? "");
      const token = `gho_${randomUUID()}`;
      gh.tokens.set(token, login);
      return Response.json({ access_token: token, token_type: "bearer", scope: "read:user,user:email" });
    }
    if (url.startsWith("https://api.github.com/user")) {
      const token = new Headers(init.headers).get("authorization")?.replace(/^Bearer /i, "") ?? "";
      const l = gh.tokens.get(token);
      if (!l) return Response.json({}, { status: 401 });
      return Response.json(
        url.endsWith("/emails")
          ? [{ email: `${l.login}@fence.test`, primary: true, verified: true }]
          : { id: l.id, login: l.login, name: l.login, email: null, avatar_url: null },
      );
    }
    if (url === "https://oauth2.googleapis.com/token") {
      const l = google.get(new URLSearchParams(String(init.body ?? "")).get("code") ?? "");
      return Response.json({
        access_token: randomUUID(),
        token_type: "Bearer",
        id_token: jwt({
          sub: String(l.id),
          email: `${l.login}@fence.test`,
          email_verified: true,
          name: l.login,
        }),
      });
    }
    return (await zitadel.fetch(input, init)) ?? realFetch(input, init);
  }
);

const hold = createStatementHold();
const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { auth, authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { BASE, REDIRECT, RESOURCE, SCOPE, OFFLINE_SCOPE, makeFlow, pkce } =
  await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  hold.restore();
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false, timeout: 120_000 };
const flow = makeFlow({ app, authPool });
/** @type {(text: string, params?: unknown[]) => Promise<any>} */
const sql = (text, params) => authPool.query(text, params);

const SESSION_READ = /from \(select \* from "session"/i;
const CONSENT_READ = /from \(select \* from "oauthConsent"/i;
const CONSENT_INSERT = /insert into "oauthConsent"/i;
const CONSENT_UPDATE = /update "oauthConsent"/i;
const CODE_INSERT = /insert into "verification"/i;

let seq = 0;
async function learner() {
  const label = `f${seq++}`;
  const u = await authedUser({ githubLogin: label });
  const clientId = `${label}-client`;
  await flow.createClient(clientId);
  return { ...u, clientId };
}
let ip = 0;
const nextIp = () => `203.0.113.${(ip++ % 250) + 1}`;
async function revoke(u) {
  const res = await app.request(`/api/account/connections/${u.clientId}`, {
    method: "DELETE",
    headers: { Cookie: u.cookie, Origin: BASE, "cf-connecting-ip": nextIp() },
  });
  assert.equal(res.status, 204);
}
/** Where an answer sends the user agent. */
function outcomeOf(status, target) {
  if (!target) return { status, kind: "none" };
  const url = new URL(target, BASE);
  if (url.pathname === "/oauth/consent") return { status, kind: "consent-page", url };
  const code = url.searchParams.get("code");
  if (code) return { status, kind: "code", code, url };
  return { status, kind: `error:${url.searchParams.get("error")}`, url };
}
async function authorize(u, over = {}) {
  const { verifier, challenge } = pkce();
  const a = await flow.authorize(u.cookie, u.clientId, {
    scope: OFFLINE_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...over,
  });
  return { ...outcomeOf(a.status, a.loc), verifier };
}
/** The signed query of a consent page the learner has open. */
async function openConsentPage(u) {
  const a = await authorize(u, { prompt: "consent" });
  assert.equal(a.kind, "consent-page");
  return a.url.search.slice(1);
}
async function accept(u, oauthQuery, scope) {
  const res = await app.request("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { Cookie: u.cookie, Origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ accept: true, oauth_query: oauthQuery, ...(scope ? { scope } : {}) }),
  });
  const json = await res.json().catch(() => null);
  return outcomeOf(res.status, json?.url ?? res.headers.get("location"));
}
/** A complete, fresh consent submission that must end in a code. */
async function grant(u, scope) {
  const out = await accept(u, await openConsentPage(u), scope);
  assert.equal(out.kind, "code", `fresh consent: ${JSON.stringify(out)}`);
  return out;
}
const consents = async (u) =>
  (await sql(`select id, scopes from "oauthConsent" where "userId" = $1 order by id`, [u.userId])).rows;
const codeIds = async (u) =>
  (
    await sql(
      `select identifier from verification
        where starts_with(value, '{"type":"authorization_code",') and value::jsonb ->> 'userId' = $1
        order by 1`,
      [u.userId],
    )
  ).rows.map((r) => r.identifier);
const grantIds = async (u) =>
  (await sql(`select code_id from academy_oauth_grant where "userId" = $1 order by 1`, [u.userId])).rows.map(
    (r) => r.code_id,
  );

/**
 * Holds `request` before `re`, runs `action`, and asserts that the held request
 * changed nothing afterwards: same consent rows, no further code, no further
 * ledger row, and no code in its answer.
 */
async function assertStale(u, re, request, action) {
  /** @type {any} */
  let seen;
  const out = await hold.held(re, request, async () => {
    await action();
    seen = { consents: await consents(u), codes: await codeIds(u), grants: await grantIds(u) };
  });
  assert.deepEqual(await consents(u), seen.consents, "the stale request changed no consent");
  assert.deepEqual(await codeIds(u), seen.codes, "the stale request stored no code");
  assert.deepEqual(await grantIds(u), seen.grants, "the stale request opened no grant");
  assert.notEqual(out.kind, "code", "the stale request answered no code");
  assert.ok(
    out.kind === "consent-page" || out.kind === "error:server_error",
    `a protocol answer, not a failure: ${JSON.stringify({ status: out.status, kind: out.kind })}`,
  );
  return out;
}

const ACTIONS = /** @type {const} */ ([
  ["revoke", (u) => revoke(u)],
  [
    "revoke, fresh full consent",
    async (u) => {
      await revoke(u);
      await grant(u);
    },
  ],
  [
    "revoke, fresh narrow consent",
    async (u) => {
      await revoke(u);
      await grant(u, SCOPE);
    },
  ],
  ["narrow", (u) => grant(u, SCOPE)],
  [
    "narrow, then widen",
    async (u) => {
      await grant(u, SCOPE);
      await grant(u);
    },
  ],
  ["direct consent delete", (u) => sql(`delete from "oauthConsent" where "userId" = $1`, [u.userId])],
]);

for (const [where, re] of /** @type {const} */ ([
  ["the session read", SESSION_READ],
  ["its consent read", CONSENT_READ],
  ["its consent update", CONSENT_UPDATE],
  ["the code insert", CODE_INSERT],
])) {
  for (const [name, action] of ACTIONS) {
    test(`F1 consent submission held before ${where}: ${name}`, opt, async () => {
      const u = await learner();
      await grant(u);
      const page = await openConsentPage(u);
      await assertStale(
        u,
        re,
        () => accept(u, page),
        () => action(u),
      );
      if (name === "revoke") {
        assert.deepEqual(await consents(u), []);
        assert.equal((await authorize(u)).kind, "consent-page", "consent is asked again");
      }
    });
  }
}

for (const [where, re] of /** @type {const} */ ([
  ["the session read", SESSION_READ],
  ["its consent read", CONSENT_READ],
  ["the code insert", CODE_INSERT],
])) {
  for (const [name, action] of ACTIONS) {
    test(`F2 authorize held before ${where}: ${name}`, opt, async () => {
      const u = await learner();
      await grant(u);
      // Before its first read a request has read nothing; it is stale by the
      // rule of this fence and is refused all the same.
      await assertStale(
        u,
        re,
        () => authorize(u),
        () => action(u),
      );
    });
  }
}

test("F3 first-time submission held before its insert; another tab consents, then revoke", opt, async () => {
  const u = await learner();
  const page = await openConsentPage(u);
  await assertStale(
    u,
    CONSENT_INSERT,
    () => accept(u, page),
    async () => {
      await grant(u);
      await revoke(u);
    },
  );
  assert.deepEqual(await consents(u), []);
  assert.equal((await authorize(u)).kind, "consent-page");
});

test("F4 first-time submission held before its insert; revoke while no consent exists", opt, async () => {
  const u = await learner();
  const page = await openConsentPage(u);
  await assertStale(
    u,
    CONSENT_INSERT,
    () => accept(u, page),
    () => revoke(u),
  );
  assert.deepEqual(await consents(u), []);
  assert.equal((await authorize(u)).kind, "consent-page");
});

test("F9 two first-time submissions: the stale one adds no second consent row", opt, async () => {
  const u = await learner();
  const page = await openConsentPage(u);
  await assertStale(
    u,
    CONSENT_INSERT,
    () => accept(u, page),
    () => grant(u, SCOPE),
  );
  assert.equal((await consents(u)).length, 1);
});

for (const [name, remove] of /** @type {const} */ ([
  ["account deletion", (u) => sql(`delete from "user" where id = $1`, [u.userId])],
  ["client deletion", (u) => sql(`delete from "oauthClient" where "clientId" = $1`, [u.clientId])],
])) {
  test(`F11 held authorize and held consent across ${name}`, opt, async () => {
    for (const make of [(u) => async () => authorize(u), (u, page) => async () => accept(u, page)]) {
      const u = await learner();
      await grant(u);
      const page = await openConsentPage(u);
      const out = await hold.held(CODE_INSERT, make(u, page), () => remove(u));
      assert.notEqual(out.kind, "code");
      assert.deepEqual(await consents(u), []);
      assert.deepEqual(await codeIds(u), []);
      assert.deepEqual(await grantIds(u), []);
    }
  });
}

test("F11 account deletion leaves no fence row of the learner", opt, async () => {
  const u = await learner();
  await grant(u);
  await sql(`delete from "user" where id = $1`, [u.userId]);
  const r = await sql(`select 1 from academy_oauth_pair_fence where "userId" = $1`, [u.userId]);
  assert.equal(r.rowCount, 0);
});

async function exchange(u, a) {
  return flow.token({
    grant_type: "authorization_code",
    code: a.code,
    redirect_uri: REDIRECT,
    client_id: u.clientId,
    code_verifier: a.verifier,
    resource: RESOURCE,
  });
}

test("F13 fresh requests succeed after every change, and exchange to tokens", opt, async () => {
  const u = await learner();
  for (const step of [() => Promise.resolve(), () => grant(u, SCOPE), () => grant(u), () => revoke(u)]) {
    await step();
    const page = await authorize(u, { prompt: "consent" });
    assert.equal(page.kind, "consent-page");
    const out = await accept(u, page.url.search.slice(1), SCOPE);
    assert.equal(out.kind, "code", "a narrowing submission still receives its own code");
    const t = await exchange(u, { code: out.code, verifier: page.verifier });
    assert.equal(t.status, 200, JSON.stringify(t.json));
    const a = await authorize(u, { scope: SCOPE });
    assert.equal(a.kind, "code");
    assert.equal((await exchange(u, a)).status, 200);
  }
});

test("F13 concurrent authorizations of an already consented pair all succeed", opt, async () => {
  const u = await learner();
  await grant(u);
  const all = await Promise.all(Array.from({ length: 12 }, () => authorize(u)));
  assert.deepEqual(
    all.map((a) => a.kind),
    all.map(() => "code"),
  );
});

test("F13 a re-approval that changes nothing refuses no concurrent request", opt, async () => {
  const u = await learner();
  await grant(u);
  const out = await hold.held(
    CODE_INSERT,
    () => authorize(u),
    () => grant(u),
  );
  assert.equal(out.kind, "code");
});

test("F13 a change of one pair refuses nothing of another learner or client", opt, async () => {
  const a = await learner();
  const b = await learner();
  const other = `${a.clientId}-2`;
  await flow.createClient(other);
  const a2 = { ...a, clientId: other };
  for (const u of [a, a2, b]) await grant(u);
  for (const u of [a2, b]) {
    const out = await hold.held(
      CODE_INSERT,
      () => authorize(u),
      () => revoke(a),
    );
    assert.equal(out.kind, "code");
    await grant(a);
  }
});

test("F14 the stamp is carried, never stored on the consent, and appended to the code", opt, async () => {
  const u = await learner();
  await grant(u);
  await grant(u, SCOPE);
  const r = await sql(`select "academyFence" from "oauthConsent" where "userId" = $1`, [u.userId]);
  assert.deepEqual(r.rows, [{ academyFence: null }]);
  const v = await sql(
    `select value from verification where starts_with(value, '{"type":"authorization_code",')
      and value::jsonb ->> 'userId' = $1`,
    [u.userId],
  );
  assert.ok(v.rowCount > 0);
  for (const { value } of v.rows) {
    assert.match(value, /,"academy_fence":"[0-9a-f-]{36}\/\d+:\d+:[\d,]*"}$/);
  }
});

test("F14 a client cannot supply the stamp", opt, async () => {
  const u = await learner();
  await grant(u);
  const forged = `${randomUUID()}/1000000:1000000:`;
  const out = await hold.held(
    CODE_INSERT,
    () => authorize(u, { academy_fence: forged, academyFence: forged }),
    async () => {
      await revoke(u);
      await grant(u);
    },
  );
  assert.equal(out.kind, "error:server_error");
});

test("F10 the code issued through /oauth2/continue is fenced", opt, async () => {
  const u = await learner();
  await grant(u);
  const { challenge } = pkce();
  const a = await flow.authorize("", u.clientId, {
    scope: OFFLINE_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const oauth_query = new URL(a.loc, BASE).search.slice(1);
  const resume = async () => {
    const res = await app.request("/api/auth/oauth2/continue", {
      method: "POST",
      headers: { Cookie: u.cookie, Origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ postLogin: true, oauth_query }),
    });
    const json = await res.json().catch(() => null);
    return outcomeOf(res.status, json?.url ?? res.headers.get("location"));
  };
  assert.equal((await resume()).kind, "code");
  await assertStale(u, CODE_INSERT, resume, async () => {
    await revoke(u);
    await grant(u);
  });
});

const cookiesOf = (res) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");

/**
 * Starts a sign-in with `provider` and returns the function that delivers the
 * provider's callback.
 */
async function signIn(provider, identity, body = {}) {
  const start = await app.request("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ provider, callbackURL: "/", ...body }),
  });
  assert.equal(start.status, 200, await start.clone().text());
  const url = (await start.json()).url;
  const state = new URL(url).searchParams.get("state") ?? "";
  const code = randomUUID();
  if (provider === "github") gh.codes.set(code, identity);
  if (provider === "google") google.set(code, identity);
  if (provider === "zitadel") {
    zitadel.approve(code, url, {
      sub: String(identity.id),
      email: `${identity.login}@fence.test`,
      name: identity.login,
    });
  }
  const path = provider === "zitadel" ? "oauth2/callback/zitadel" : `callback/${provider}`;
  return async () => {
    const res = await app.request(`/api/auth/${path}?${new URLSearchParams({ code, state })}`, {
      headers: { cookie: cookiesOf(start), "sec-fetch-mode": "navigate" },
    });
    const json = await res
      .clone()
      .json()
      .catch(() => null);
    return {
      ...outcomeOf(res.status, res.headers.get("location") ?? json?.url),
      location: res.headers.get("location"),
      cookie: cookiesOf(res),
    };
  };
}

/** Unauthenticated authorize, then a sign-in carrying the signed query. */
async function signInForOauth(u, identity, provider = "github") {
  const { challenge } = pkce();
  const a = await flow.authorize("", u.clientId, {
    scope: OFFLINE_SCOPE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  const oauth_query = new URL(a.loc, BASE).search.slice(1);
  return signIn(provider, identity, { oauth_query });
}

test("F10 the code issued after a social callback is fenced", opt, async () => {
  const client = await learner();
  const identity = { id: 661001, login: "fence-callback" };
  // First sign-in: no consent yet, so it lands on the consent page.
  const first = await (await signInForOauth(client, identity))();
  assert.equal(first.kind, "consent-page", JSON.stringify(first));
  const userId = (await sql(`select id from "user" where "githubLogin" = $1`, [identity.login])).rows[0].id;
  const u = { clientId: client.clientId, userId, cookie: first.cookie };
  await grant(u);
  const fresh = await (await signInForOauth(u, identity))();
  assert.equal(fresh.kind, "code", JSON.stringify(fresh));
  const callback = await signInForOauth(u, identity);
  await assertStale(u, CODE_INSERT, callback, async () => {
    await revoke(u);
    await grant(u);
  });
});

test("F10 the code issued after a ZITADEL callback on the registered path is fenced", opt, async () => {
  const client = await learner();
  const identity = { id: 661003, login: "fence-zitadel" };
  const first = await (await signInForOauth(client, identity, "zitadel"))();
  assert.equal(first.kind, "consent-page", JSON.stringify(first));
  const userId = (await sql(`select id from "user" where email = $1`, [`${identity.login}@fence.test`]))
    .rows[0].id;
  const u = { clientId: client.clientId, userId, cookie: first.cookie };
  await grant(u);
  const fresh = await (await signInForOauth(u, identity, "zitadel"))();
  assert.equal(fresh.kind, "code", JSON.stringify(fresh));
  const callback = await signInForOauth(u, identity, "zitadel");
  await assertStale(u, CODE_INSERT, callback, async () => {
    await revoke(u);
    await grant(u);
  });
});

/** Runs `fn` while every capture query fails; returns how many were attempted. */
async function withCaptureFailing(fn) {
  let attempts = 0;
  const original = authPool.query;
  authPool.query = /** @type {any} */ (
    function (/** @type {any[]} */ ...args) {
      if (/pg_current_snapshot\(\)::text/.test(String(args[0]))) {
        attempts++;
        return Promise.reject(Object.assign(new Error("injected"), { code: "57P01" }));
      }
      return original.apply(this, /** @type {any} */ (args));
    }
  );
  try {
    await fn();
  } finally {
    authPool.query = original;
  }
  return attempts;
}

for (const [provider, id] of /** @type {const} */ ([
  ["github", 661011],
  ["google", 661012],
  ["zitadel", 661013],
])) {
  test(`F12 capture failure: an ordinary ${provider} sign-in still succeeds`, opt, async () => {
    const identity = { id, login: `fence-plain-${provider}` };
    const attempts = await withCaptureFailing(async () => {
      const out = await (await signIn(provider, identity))();
      assert.equal(out.status, 302, JSON.stringify(out));
      assert.equal(out.location, "/");
      assert.match(out.cookie, /session_token=/);
    });
    assert.equal(attempts, 2, "both the sign-in and the callback tried to capture");
    const r = await sql(`select 1 from "user" where email = $1`, [`${identity.login}@fence.test`]);
    assert.equal(r.rowCount, 1);
  });
}

test("F12 capture failure: sign-in works, no code and no consent are written", opt, async () => {
  const client = await learner();
  const identity = { id: 661002, login: "fence-capture" };
  const first = await (await signInForOauth(client, identity))();
  const userId = (await sql(`select id from "user" where "githubLogin" = $1`, [identity.login])).rows[0].id;
  const u = { clientId: client.clientId, userId, cookie: first.cookie };
  await grant(u);
  const page = await openConsentPage(u);
  const callback = await signInForOauth(u, identity);
  const before = { consents: await consents(u), codes: await codeIds(u) };
  await withCaptureFailing(async () => {
    assert.equal((await authorize(u)).kind, "error:server_error");
    assert.equal((await accept(u, page, SCOPE)).status, 503);
    const signedIn = await callback();
    assert.equal(signedIn.kind, "error:server_error");
    assert.match(signedIn.cookie, /session_token=/, "the sign-in itself succeeded");
  });
  assert.deepEqual({ consents: await consents(u), codes: await codeIds(u) }, before);
});

// A definition, not a defect: freshness is decided by when the server starts to
// handle a request, not by when the page it was sent from was rendered.
test(
  "F16 a consent page opened before a revocation and submitted after it is a fresh grant",
  opt,
  async () => {
    const u = await learner();
    await grant(u);
    const page = await openConsentPage(u);
    await revoke(u);
    assert.equal((await accept(u, page)).kind, "code");
  },
);

test("F17 a replayed submission after a later narrowing is a new request", opt, async () => {
  const u = await learner();
  const page = await openConsentPage(u);
  assert.equal((await accept(u, page)).kind, "code");
  await grant(u, SCOPE);
  assert.equal((await accept(u, page)).kind, "code");
  assert.equal((await consents(u))[0].scopes.length, 2);
  // The same signed query keeps working, after later revocations too.
  for (let i = 0; i < 2; i++) {
    await revoke(u);
    assert.equal((await accept(u, page)).kind, "code");
    assert.equal((await consents(u)).length, 1);
  }
  const query = new URLSearchParams(page);
  const lifetime = Number(query.get("exp")) - Math.floor(Number(query.get("ba_iat")) / 1000);
  assert.ok(lifetime >= 599 && lifetime <= 601, `signed query lifetime: ${lifetime}`);
});

test("F18 other verification rows written through better-auth are stored byte for byte", opt, async () => {
  const { internalAdapter } = await auth.$context;
  const code43 = "A".repeat(42);
  const rows = [
    // an ordinary sign-in state row
    [`state-${randomUUID()}`, JSON.stringify({ callbackURL: "/", codeVerifier: "v", expiresAt: 1 })],
    // the value of a code, under an identifier that is not a code hash
    [`other-${randomUUID()}`, '{"type":"authorization_code","userId":"u"}'],
    // a code-shaped identifier with a value that is not a code
    [`${code43}b`, '{"type":"authorization_code_state","userId":"u"}'],
    [`${code43}c`, "not json }"],
  ];
  for (const [identifier, value] of rows) {
    await internalAdapter.createVerificationValue({
      identifier,
      value,
      expiresAt: new Date(Date.now() + 60_000),
    });
    const stored = await sql(`select identifier, value from verification where value = $1`, [value]);
    assert.deepEqual(stored.rows, [{ identifier, value }], `stored unchanged: ${value}`);
  }
});

const rejectedConsent = (p) => assert.rejects(p, /oauth consent rejected/);

test("F15 outside a fenced request only a removal of access is written", opt, async () => {
  const u = await learner();
  await grant(u, SCOPE);
  const where = `where "userId" = $1`;
  await rejectedConsent(
    sql(
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt")
       values ($1, $2, $3, '[]', now(), now())`,
      [randomUUID(), u.clientId, u.userId],
    ),
  );
  await rejectedConsent(
    sql(`update "oauthConsent" set scopes = scopes || '["offline_access"]' ${where}`, [u.userId]),
  );
  await rejectedConsent(
    sql(`update "oauthConsent" set resources = coalesce(resources, '[]') || '["x:y"]' ${where}`, [u.userId]),
  );
  for (const bad of ["x", "x/y", "/1:1:"]) {
    await rejectedConsent(sql(`update "oauthConsent" set "academyFence" = $2 ${where}`, [u.userId, bad]));
  }
});

test("F15 an unfenced removal is written and refuses a request in flight", opt, async () => {
  const u = await learner();
  await grant(u);
  const out = await hold.held(
    CODE_INSERT,
    () => authorize(u, { scope: SCOPE }),
    () =>
      sql(`update "oauthConsent" set scopes = $2 where "userId" = $1`, [u.userId, JSON.stringify([SCOPE])]),
  );
  assert.equal(out.kind, "error:server_error");
});

test("F19 consents stored before the migration keep working", opt, async () => {
  const u = await learner();
  await grant(u);
  // What the migration's backfill leaves: a row that records no change.
  await sql(
    `update academy_oauth_pair_fence set changed_xid = null, changed_by = null, changed_cluster = null where "userId" = $1`,
    [u.userId],
  );
  assert.equal((await authorize(u)).kind, "code");
});

test("F15 an unfenced writer can neither move a consent nor widen it in any field", opt, async () => {
  const u = await learner();
  const other = await learner();
  await grant(u, SCOPE);
  await sql(
    `update "oauthConsent" set resources = '["r:a","r:b"]', "requestedUserInfoClaims" = '["email"]',
       "academyFence" = gen_random_uuid() || '/' || pg_current_snapshot()::text where "userId" = $1`,
    [u.userId],
  );
  const set = (clause, value) =>
    sql(`update "oauthConsent" set ${clause} where "userId" = $1`, [
      u.userId,
      ...(value === undefined ? [] : [value]),
    ]);
  for (const clause of [
    `scopes = '"${SCOPE}"'`,
    `resources = '"r:a"'`,
    `resources = 'null'`,
    `"requestedUserInfoClaims" = '"email"'`,
    `resources = '["r:a","r:c"]'`,
    `"requestedUserInfoClaims" = '["email","name"]'`,
    `"referenceId" = 'ref'`,
  ]) {
    await rejectedConsent(set(clause));
  }
  // A consent never changes its pair, with a stamp or without one.
  const stamped = `"academyFence" = gen_random_uuid() || '/' || pg_current_snapshot()::text`;
  for (const clause of [`"userId" = $2`, `"userId" = $2, scopes = '[]'`, `"userId" = $2, ${stamped}`]) {
    await rejectedConsent(set(clause, other.userId));
  }
  await rejectedConsent(set(`"clientId" = $2`, other.clientId));
  // Removals are still written.
  for (const clause of [
    `resources = '["r:a"]'`,
    `resources = null`,
    `"requestedUserInfoClaims" = '[]'`,
    `scopes = '[]'`,
  ]) {
    assert.equal((await set(clause)).rowCount, 1, clause);
  }
});

test("F20 a code row with an unreadable stamp is rejected without echoing it", opt, async () => {
  const u = await learner();
  await grant(u);
  for (const stamp of ["nonce/SECRETVALUE", "SECRETVALUE", `${randomUUID()}/SECRETVALUE:1:`]) {
    const value = JSON.stringify({
      type: "authorization_code",
      query: { client_id: u.clientId, scope: SCOPE },
      userId: u.userId,
      academy_fence: stamp,
    });
    const err = await sql(
      `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
       values ($1, $2, $3, now() + interval '1 min', now(), now())`,
      [randomUUID(), randomUUID().replaceAll("-", "").padEnd(43, "x"), value],
    ).then(
      () => assert.fail("stored"),
      (e) => e,
    );
    assert.match(err.message, /oauth authorization code rejected/);
    assert.doesNotMatch(
      JSON.stringify([err.message, err.detail, err.hint, err.where, err.internalQuery]),
      /SECRETVALUE/,
    );
  }
});

test("F21 a record written by another cluster does not block fresh grants", opt, async () => {
  const u = await learner();
  await grant(u);
  const record = (cluster) =>
    sql(
      `update academy_oauth_pair_fence set changed_xid = '900000000000'::xid8, changed_by = null,
         changed_cluster = ${cluster} where "userId" = $1`,
      [u.userId],
    );
  // The known limit: an id this cluster has not reached, recorded as its own.
  await record(`(select system_identifier from pg_control_system())`);
  assert.equal((await authorize(u)).kind, "error:server_error");
  // What a logical restore into another cluster leaves.
  await record(`(select system_identifier + 1 from pg_control_system())`);
  assert.equal((await authorize(u)).kind, "code");
  await revoke(u);
  await record(`(select system_identifier + 1 from pg_control_system())`);
  await grant(u);
});

test(
  "F23 an unfenced change is recorded when a foreign record names the same transaction id",
  opt,
  async () => {
    const u = await learner();
    await grant(u);
    const narrow = async () => {
      const c = await authPool.connect();
      try {
        await c.query("begin");
        // What a carried-over record can look like: this transaction's id, another cluster's.
        await c.query(
          `update academy_oauth_pair_fence set changed_xid = pg_current_xact_id(), changed_by = null,
           changed_cluster = (select system_identifier + 1 from pg_control_system()) where "userId" = $1`,
          [u.userId],
        );
        await c.query(`update "oauthConsent" set scopes = $2 where "userId" = $1`, [
          u.userId,
          JSON.stringify([SCOPE]),
        ]);
        await c.query("commit");
      } finally {
        c.release();
      }
    };
    const out = await hold.held(CODE_INSERT, () => authorize(u, { scope: SCOPE }), narrow);
    assert.equal(out.kind, "error:server_error");
  },
);

test("F22 sign-in requests capture a stamp, other requests do not", opt, async () => {
  const read = await countingCaptures(() =>
    app.request("/api/auth/get-session", { headers: { Origin: BASE } }),
  );
  assert.equal(read.captures, 0);
  const signedIn = await countingCaptures(() =>
    app.request("/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ provider: "github", callbackURL: "/" }),
    }),
  );
  assert.equal(signedIn.captures, 1);
});

/** Captures taken while `fn` runs. */
async function countingCaptures(fn) {
  let captures = 0;
  const original = authPool.query;
  authPool.query = /** @type {any} */ (
    function (/** @type {any[]} */ ...args) {
      if (/pg_current_snapshot\(\)::text/.test(String(args[0]))) captures++;
      return original.apply(this, /** @type {any} */ (args));
    }
  );
  try {
    return { out: await fn(), captures };
  } finally {
    authPool.query = original;
  }
}

function authorizePath(path, u) {
  const { challenge } = pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: u.clientId,
    redirect_uri: REDIRECT,
    scope: OFFLINE_SCOPE,
    state: "s",
    resource: RESOURCE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return app.request(`${path}?${query}`, { headers: { Cookie: u.cookie } });
}

test("F24 a trailing slash is captured like the path without it; the router answers 404", opt, async () => {
  const u = await learner();
  await grant(u);
  const codes = await codeIds(u);
  const { out, captures } = await countingCaptures(() => authorizePath("/api/auth/oauth2/authorize/", u));
  assert.equal(captures, 1);
  assert.equal(out.status, 404);
  assert.deepEqual(await codeIds(u), codes);
});

// An encoded spelling gets no stamp. Today better-auth does not serve it; if a
// later version did, the database would refuse its unstamped writes.
test("F24 a percent-encoded spelling is not served: no code, no consent write", opt, async () => {
  const u = await learner();
  await grant(u, SCOPE);
  const page = await openConsentPage(u);
  const before = { consents: await consents(u), codes: await codeIds(u) };
  const { captures } = await countingCaptures(async () => {
    assert.equal((await authorizePath("/api/auth/oauth2/%61uthorize", u)).status, 404);
    const res = await app.request("/api/auth/oauth2/%63onsent", {
      method: "POST",
      headers: { Cookie: u.cookie, Origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ accept: true, oauth_query: page }),
    });
    assert.equal(res.status, 404);
  });
  assert.equal(captures, 0);
  assert.deepEqual({ consents: await consents(u), codes: await codeIds(u) }, before);
});

// The pure module (server/academy/oauth-fence.mjs).
const STAMP = "0f9c1c1e-6a4d-4e55-9a53-2d7b0f1c2a10/100:105:101,103";

test("unit: needsFence matches exactly the paths that can write a consent or a code", () => {
  for (const path of [
    "/oauth2/authorize",
    "/oauth2/consent",
    "/oauth2/continue",
    "/callback/github",
    "/callback/zitadel",
    "/sign-in/social",
  ]) {
    assert.equal(needsFence(path), true, path);
  }
  for (const path of [
    "",
    "/get-session",
    "/sign-out",
    "/oauth2/token",
    "/oauth2/revoke",
    "/oauth2/authorize-x",
    "/oauth2/consents",
    "/callback",
    "/sign-in",
    // The caller strips trailing slashes; percent-encoding is not decoded.
    "/oauth2/consent/",
    "/oauth2/%63onsent",
  ]) {
    assert.equal(needsFence(path), false, path);
  }
});

test("unit: isAuthorizationCodeRow takes code rows only", () => {
  const identifier = "A".repeat(43);
  const value = '{"type":"authorization_code","userId":"u"}';
  assert.equal(isAuthorizationCodeRow({ identifier, value }), true);
  for (const row of [
    { identifier: "A".repeat(42), value },
    { identifier: "A".repeat(44), value },
    { identifier: `${"A".repeat(42)}!`, value },
    { identifier, value: '{"type":"authorization_code_state"}' },
    { identifier, value: ' {"type":"authorization_code","userId":"u"}' },
    { identifier, value: 1 },
    { identifier },
    { value },
    undefined,
  ]) {
    assert.equal(isAuthorizationCodeRow(row), false, JSON.stringify(row));
  }
});

test("unit: stampCodeValue appends the stamp and changes no earlier byte", () => {
  for (const value of [
    '{"type":"authorization_code","userId":"u"}',
    '{"type":"authorization_code","n":1.50,"s":"\\u00e9 }","big":12345678901234567890}',
  ]) {
    const out = stampCodeValue(value, STAMP);
    assert.equal(out, `${value.slice(0, -1)},"academy_fence":"${STAMP}"}`);
    assert.equal(JSON.parse(out).academy_fence, STAMP);
  }
});

test("unit: stampCodeValue refuses a malformed stamp and a value not ending in a brace", () => {
  const value = '{"type":"authorization_code","userId":"u"}';
  for (const stamp of ["", "nonce/1:1:", `${STAMP}"`, STAMP.replace("/", ""), `${STAMP}/x`]) {
    assert.throws(() => stampCodeValue(value, stamp), /cannot stamp/, stamp);
  }
  for (const bad of [`${value} `, value.slice(0, -1), "[1]"]) {
    assert.throws(() => stampCodeValue(bad, STAMP), /cannot stamp/, bad);
  }
});
