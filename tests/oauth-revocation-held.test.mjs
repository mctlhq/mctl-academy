import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { createStatementHold } from "./helpers/oauth-hold.mjs";

// W1b task 11 (#656), R12: requests of the real provider held mid-flight while
// the grant is revoked or narrowed. Synthetic data on a throwaway database.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const logged = [];
for (const level of ["log", "info", "warn", "error", "debug"]) {
  console[level] = (...args) =>
    logged.push(args.map((a) => a?.stack ?? (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
}

const hold = createStatementHold();
const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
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
const sql = (text, params) => authPool.query(text, params);
const sha256 = (v) => createHash("sha256").update(v).digest("base64url");
const ALL = OFFLINE_SCOPE.split(" ");

let ip = 0;
async function revoke(u) {
  const res = await app.request(`/api/account/connections/${u.clientId}`, {
    method: "DELETE",
    headers: { Cookie: u.cookie, Origin: BASE, "cf-connecting-ip": `203.0.113.${(ip++ % 250) + 1}` },
  });
  assert.equal(res.status, 204);
}
const consent = (u, scopes) =>
  sql(
    `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt")
     values ($1, $2, $3, $4, now(), now())`,
    [randomUUID(), u.clientId, u.userId, JSON.stringify(scopes)],
  );
const setScopes = async (u, scopes) => {
  const r = await sql(`update "oauthConsent" set scopes = $3 where "userId" = $1 and "clientId" = $2`, [
    u.userId,
    u.clientId,
    JSON.stringify(scopes),
  ]);
  assert.equal(r.rowCount, 1);
};
/** @type {[string, (u: any) => Promise<unknown>][]} */
const ACTIONS = [
  ["revoke", (u) => revoke(u)],
  [
    "revoke then consent",
    async (u) => {
      await revoke(u);
      await consent(u, ALL);
    },
  ],
  [
    "revoke then new flow",
    async (u) => {
      await revoke(u);
      await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
    },
  ],
  ["narrow", (u) => setScopes(u, ["offline_access"])],
  [
    "narrow then re-widen",
    async (u) => {
      await setScopes(u, ["offline_access"]);
      await setScopes(u, ALL);
    },
  ],
];

let seq = 0;
async function learner(clientId) {
  const label = `h${seq++}`;
  const u = await authedUser({ githubLogin: label });
  const id = clientId ?? `${label}-client`;
  if (!clientId) await flow.createClient(id);
  return { ...u, clientId: id };
}

/** A real code from the consent flow, with the identifier the provider stores. */
async function newCode(u, scope = OFFLINE_SCOPE, over = {}) {
  const { verifier, challenge } = pkce();
  const a = await flow.authorizeWithConsent(u.cookie, u.clientId, {
    scope,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...over,
  });
  const code = a.params.get("code");
  assert.ok(code, `no code: ${a.loc}`);
  return { code, verifier, id: sha256(code) };
}

/** The token endpoint with the raw body, to tell an empty answer from `{}`. */
async function token(body) {
  const res = await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": flow.nextIp() },
    body: new URLSearchParams(body),
  });
  const text = await res.text();
  return { status: res.status, text, json: text ? JSON.parse(text) : null };
}
const exchange = (u, c) =>
  token({
    grant_type: "authorization_code",
    code: c.code,
    redirect_uri: REDIRECT,
    client_id: u.clientId,
    code_verifier: c.verifier,
    resource: RESOURCE,
  });

/** Every row that still belongs to the grant opened by the code `id`. */
const grantRows = async (id) =>
  (
    await sql(
      `select (select count(*) from "oauthAccessToken" where "authorizationCodeId" = $1)::int access,
              (select count(*) from "oauthRefreshToken" where "authorizationCodeId" = $1)::int refresh,
              (select count(*) from academy_oauth_grant where code_id = $1)::int "grant",
              (select count(*) from verification where identifier = $1)::int code`,
      [id],
    )
  ).rows[0];
const NO_ROWS = { access: 0, refresh: 0, grant: 0, code: 0 };

const SESSION_READ = /^select [\s\S]*from "session"/i;
const REFRESH_INSERT = /insert into "oauthRefreshToken"/i;
const ACCESS_INSERT = /insert into "oauthAccessToken"/i;
const POINTS = {
  "(b) exchange": [
    ["session read", SESSION_READ],
    ["code consume", /delete from "verification"/i],
    ["refresh insert", REFRESH_INSERT],
    ["access insert", ACCESS_INSERT],
  ],
  "(a) refresh": [
    ["session read", SESSION_READ],
    ["rotation update", /update "oauthRefreshToken"/i],
    ["refresh insert", REFRESH_INSERT],
    ["access insert", ACCESS_INSERT],
  ],
};

for (const [kind, points] of Object.entries(POINTS)) {
  for (const [point, re] of points) {
    test(`R12 ${kind} held before the ${point}: nothing is issued after revoke or narrow`, opt, async () => {
      const got = [];
      const want = [];
      for (const [name, action] of ACTIONS) {
        const u = await learner();
        const c = await newCode(u);
        let request = () => exchange(u, c);
        if (kind === "(a) refresh") {
          const first = await exchange(u, c);
          assert.equal(first.status, 200, first.text);
          request = () =>
            token({
              grant_type: "refresh_token",
              refresh_token: first.json.refresh_token,
              client_id: u.clientId,
              resource: RESOURCE,
            });
        }
        const res = await hold.held(re, request, () => action(u));
        const emptyError = point === "refresh insert";
        got.push({
          name,
          status: res.status,
          answer: emptyError ? res.text : res.json?.error,
          issued: Boolean(res.json?.access_token || res.json?.refresh_token),
          rows: await grantRows(c.id),
        });
        want.push({
          name,
          status: emptyError ? 500 : 400,
          answer: emptyError ? "" : "invalid_grant",
          issued: false,
          rows: NO_ROWS,
        });
      }
      assert.deepEqual(got, want, `observed: ${JSON.stringify(got)}`);
    });
  }
}

/** The raw authorize answer, to check that an error carries an empty body. */
async function rawAuthorize(u, over = {}) {
  const { verifier, challenge } = pkce();
  const query = new URLSearchParams({
    response_type: "code",
    client_id: u.clientId,
    redirect_uri: REDIRECT,
    scope: OFFLINE_SCOPE,
    state: "st",
    resource: RESOURCE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    ...over,
  });
  const res = await app.request(`/api/auth/oauth2/authorize?${query}`, { headers: { Cookie: u.cookie } });
  const location = res.headers.get("location");
  const code = location ? new URL(location, BASE).searchParams.get("code") : null;
  return { status: res.status, text: await res.text(), code, verifier };
}
const codeRows = async () =>
  (
    await sql(
      `select * from verification where starts_with(value, '{"type":"authorization_code",') order by id`,
    )
  ).rows;
const grantsOf = async (userId) =>
  (await sql(`select code_id from academy_oauth_grant where "userId" = $1 order by code_id`, [userId])).rows;

test("R12c unreadable code values are never stored, and no user id is logged", opt, async () => {
  for (const over of [{ state: "a\u0000b" }, { extra: "\u0000" }]) {
    const u = await learner();
    await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
    const codes = await codeRows();
    const grants = await grantsOf(u.userId);
    const mark = logged.length;
    const res = await rawAuthorize(u, over);
    assert.equal(res.status, 500, JSON.stringify(over));
    assert.equal(res.text, "");
    assert.equal(res.code, null);
    assert.deepEqual(await codeRows(), codes, "no code row");
    assert.deepEqual(await grantsOf(u.userId), grants, "no grant row");
    assert.ok(!logged.slice(mark).join("\n").includes(u.userId), "no user id is logged");
  }
  // The guard's own error replaces the parser error, whose CONTEXT quotes the value.
  for (const value of [
    '{"type":"authorization_code","query":{"state":"marker-value\\u0000"}}',
    '{"type":"authorization_code","query":"marker-value',
  ]) {
    const err = await sql(
      `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
       values ($1, $2, $3, now() + interval '1 min', now(), now())`,
      [randomUUID(), "U".repeat(43), value],
    ).then(
      () => assert.fail("the unreadable value was stored"),
      (e) => e,
    );
    assert.equal(err.code, "P0001", err.message);
    assert.ok(!`${err.message} ${err.detail} ${err.where}`.includes("marker-value"));
  }
});

test("R12c one learner's revocation removes only that learner's code", opt, async () => {
  const a = await learner();
  const b = await learner(a.clientId);
  for (const u of [a, b]) await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
  // Each puts the other's id into an extra parameter of the stored code.
  const codeA = await newCode(a, OFFLINE_SCOPE, { other: b.userId });
  const codeB = await newCode(b, OFFLINE_SCOPE, { other: a.userId });
  const id = randomUUID();
  await sql(
    `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
     values ($1, $1, $2, now() + interval '1 hour', now(), now())`,
    [id, `unrelated ${a.userId} ${a.clientId}`],
  );
  const others = async () =>
    (await sql(`select * from verification where identifier <> $1 order by id`, [codeA.id])).rows;
  const before = await others();
  await revoke(a);
  assert.deepEqual(await grantRows(codeA.id), NO_ROWS, "no orphan code remains");
  assert.deepEqual(await others(), before, "only the revoked learner's code is removed");
  const resA = await exchange(a, codeA);
  assert.notEqual(resA.status, 200);
  assert.equal(resA.json?.access_token, undefined);
  const resB = await exchange(b, codeB);
  assert.equal(resB.status, 200, resB.text);
});

const CODE_INSERT = /insert into "verification"/i;

test("R12d authorize held before the code insert, then a narrower consent: no code", opt, async () => {
  const u = await learner();
  await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
  const codes = await codeRows();
  const res = await hold.held(
    CODE_INSERT,
    () => rawAuthorize(u),
    async () => {
      await revoke(u);
      await consent(u, [SCOPE]);
    },
  );
  assert.equal(res.code, null);
  assert.equal(res.status, 500);
  assert.equal(res.text, "");
  assert.deepEqual(await codeRows(), codes, "no code is stored");
  assert.deepEqual(await grantsOf(u.userId), []);
});

test("R12e exchange without offline_access held before the access insert: no token", opt, async () => {
  for (const [name, action] of [ACTIONS[0], ACTIONS[3]]) {
    const u = await learner();
    const c = await newCode(u, SCOPE);
    const res = await hold.held(
      ACCESS_INSERT,
      () => exchange(u, c),
      () => action(u),
    );
    assert.equal(res.status, 500, `${name}: ${res.text}`);
    assert.equal(res.text, "", name);
    assert.deepEqual(await grantRows(c.id), NO_ROWS, name);
  }
});

test(
  "R12f residual, documented not fixed: a held authorize stores a code under a later covering consent",
  opt,
  async () => {
    // The known residual of requirements.md: an authorize request that passed its
    // consent check before a revocation still stores a code when a covering
    // consent exists again at insert time. This asserts today's outcome so that a
    // change of behaviour is noticed. It is an open G1b blocker.
    const u = await learner();
    await flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);
    const res = await hold.held(
      CODE_INSERT,
      () => rawAuthorize(u),
      async () => {
        await revoke(u);
        await consent(u, ALL);
      },
    );
    assert.equal(res.status, 302);
    assert.ok(res.code, "the residual: a code is issued");
    assert.deepEqual(await grantRows(sha256(res.code)), { access: 0, refresh: 0, grant: 1, code: 1 });
  },
);
