import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { createPracticeScopeGate } from "../server/academy/practice-gate.mjs";
import { readPilotConfig } from "../server/academy/pilot-config.mjs";

// Who may obtain a practice scope (issue #746, PR 2b). Unit cases on the gate, then the real
// provider on a throwaway database with the latch on and a pilot configured.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_PRACTICE_SCOPES = "on";
// The pilot pair of the real-provider cases: a fixed user id and the ChatGPT client id, the window opened today (the
// clock is real here; T1 pins the boundaries in tests/pilot-config.test.mjs).
const PILOT_ID = randomUUID();
const TODAY = new Date().toISOString().slice(0, 10);
const CHATGPT = "https://chatgpt.com/oauth/client.json";
process.env.ACADEMY_MCP_PILOT_START = TODAY;
process.env.ACADEMY_MCP_PILOT_WRITE_FROM = TODAY;
process.env.ACADEMY_MCP_PILOT_USER = PILOT_ID;
process.env.ACADEMY_MCP_PILOT_CLIENT = CHATGPT;
process.env.ACADEMY_MCP_SESSION_READ = "on";
process.env.ACADEMY_MCP_SESSION_WRITE = "on";
process.env.ACADEMY_SESSIONS = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
// The boot lines of the latched gate (R7), captured while server/auth.mjs builds it.
const bootWarnings = [];
const realWarn = console.warn;
console.warn = (...args) => {
  bootWarnings.push(args.join(" "));
  realWarn(...args);
};
let authModule;
try {
  authModule = await import("../server/auth.mjs");
} finally {
  console.warn = realWarn;
}
const { authPool, buildPracticeScopeGate } = authModule;
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false };

// ------------------------------------------------------------------------- pilot

const NOW = new Date("2027-01-12T12:00:00Z");
const base = {
  ACADEMY_MCP_PILOT_START: "2027-01-04",
  ACADEMY_MCP_PILOT_WRITE_FROM: "2027-01-10",
  ACADEMY_MCP_PILOT_USER: "u1",
  ACADEMY_MCP_PILOT_CLIENT: CHATGPT,
};

// ------------------------------------------------------------------------- gate

function gateFor(user, env = base, now = NOW) {
  return createPracticeScopeGate({
    getUser: async () => user,
    pilot: readPilotConfig(env),
    flags: { read: true, write: true },
    now: () => now,
  });
}
const authorizeReq = (scope, client = CHATGPT) =>
  new Request(
    `http://localhost:8080/api/auth/oauth2/authorize?${new URLSearchParams({ scope, client_id: client })}`,
  );
const consentReq = (scope, accept = true, client = CHATGPT) =>
  new Request("http://localhost:8080/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      accept,
      oauth_query: new URLSearchParams({ scope, client_id: client }).toString(),
    }),
  });
const owner = { id: "u1" };
const stranger = { id: "u2" };
// A login equal to the pilot's id, or any login at all, is not an id: matching is by user id only.
const namesake = { id: "u3", githubLogin: "u1" };

test("gate: a request with no practice scope, or another path, is never looked at", async () => {
  const gate = gateFor(null);
  assert.equal(await gate(authorizeReq("academy:progress.read offline_access"), "/oauth2/authorize"), null);
  assert.equal(await gate(authorizeReq("academy:practice.read"), "/oauth2/token"), null);
  assert.equal(await gate(consentReq("academy:progress.read"), "/oauth2/consent"), null);
  assert.equal(
    await gate(
      new Request("http://localhost:8080/api/auth/oauth2/consent", { method: "POST", body: "{" }),
      "/oauth2/consent",
    ),
    null,
  );
});

test("gate: the pilot user id and client id pass; others get invalid_scope; a signed-out authorize goes on to the sign-in", async () => {
  for (const scope of [
    "academy:practice.read",
    "academy:progress.read academy:practice.read academy:practice.write",
  ]) {
    assert.equal(await gateFor(owner)(authorizeReq(scope), "/oauth2/authorize"), null, scope);
    assert.equal(await gateFor(owner)(consentReq(scope), "/oauth2/consent"), null, scope);
    for (const refused of [
      await gateFor(stranger)(authorizeReq(scope), "/oauth2/authorize"),
      await gateFor(stranger)(consentReq(scope), "/oauth2/consent"),
      await gateFor(namesake)(authorizeReq(scope), "/oauth2/authorize"),
      await gateFor(owner)(authorizeReq(scope, "https://chatgpt.com/oauth/other.json"), "/oauth2/authorize"),
      await gateFor(owner)(authorizeReq(scope, "an-operator-client"), "/oauth2/authorize"),
      await gateFor(owner)(
        authorizeReq(scope, "https://claude.ai/oauth/x-client-metadata"),
        "/oauth2/authorize",
      ),
    ]) {
      assert.equal(refused.status, 400);
      assert.equal((await refused.json()).error, "invalid_scope");
    }
  }
  assert.equal(await gateFor(null)(authorizeReq("academy:practice.read"), "/oauth2/authorize"), null);
  assert.equal((await gateFor(null)(consentReq("academy:practice.read"), "/oauth2/consent")).status, 400);
  const broken = createPracticeScopeGate({
    getUser: async () => {
      throw new Error("db down");
    },
    pilot: readPilotConfig(base),
    flags: { read: true, write: true },
    now: () => NOW,
  });
  assert.equal(
    (await broken(consentReq("academy:practice.read"), "/oauth2/consent")).status,
    400,
    "unreadable is a refusal",
  );
});

test("gate: a repeated scope or client_id is refused on both requests, whatever the first value says", async () => {
  const dupScope = (extra) =>
    new Request(
      `http://localhost:8080/api/auth/oauth2/authorize?scope=academy:progress.read&scope=${extra}&client_id=${encodeURIComponent(CHATGPT)}`,
    );
  const dupClient = new Request(
    `http://localhost:8080/api/auth/oauth2/authorize?scope=academy:practice.read&client_id=${encodeURIComponent(CHATGPT)}&client_id=other`,
  );
  const consentDup = new Request("http://localhost:8080/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      accept: true,
      oauth_query: `scope=academy:progress.read&scope=academy:practice.write&client_id=${encodeURIComponent(CHATGPT)}`,
    }),
  });
  for (const user of [owner, stranger]) {
    assert.equal((await gateFor(user)(dupScope("academy:practice.write"), "/oauth2/authorize")).status, 400);
    assert.equal((await gateFor(user)(dupClient, "/oauth2/authorize")).status, 400);
    assert.equal((await gateFor(user)(consentDup, "/oauth2/consent")).status, 400);
  }
});

test("gate: declining always goes through, and the window and W are enforced per scope", async () => {
  assert.equal(await gateFor(stranger)(consentReq("academy:practice.write", false), "/oauth2/consent"), null);
  const beforeWrite = new Date("2027-01-09T23:59:59.999Z");
  assert.equal(
    await gateFor(owner, base, beforeWrite)(authorizeReq("academy:practice.read"), "/oauth2/authorize"),
    null,
  );
  const w = await gateFor(
    owner,
    base,
    beforeWrite,
  )(authorizeReq("academy:practice.write"), "/oauth2/authorize");
  assert.equal(w.status, 400);
  const late = await gateFor(
    owner,
    base,
    new Date("2027-02-03T00:00:00Z"),
  )(authorizeReq("academy:practice.read"), "/oauth2/authorize");
  assert.equal(late.status, 400);
});

// --------------------------------------------------------------- the real provider

const BASE = "http://localhost:8080";
const RESOURCE = `${BASE}/mcp/me`;
const REDIRECT = "http://127.0.0.1:9/cb";
const ALL = "academy:progress.read academy:practice.read academy:practice.write";

async function createClient(clientId) {
  await authPool.query(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent",
       "requirePKCE", scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt")
     values ($1, $1, $2, 'none', false, true, $3, '["authorization_code","refresh_token"]', '["code"]', now(), now())`,
    [clientId, JSON.stringify([REDIRECT]), JSON.stringify([...ALL.split(" "), "offline_access"])],
  );
  await authPool.query(
    `insert into "oauthClientResource" (id, "clientId", "resourceId", "createdAt") values ($1, $2, $3, now())`,
    [`cr-${clientId}`, clientId, RESOURCE],
  );
}
// One ChatGPT client and one pilot account per database, whichever provider case runs first.
let clientOnce;
const chatgptClient = () => (clientOnce ??= createClient(CHATGPT));
let pilotOnce;
const pilotUser = () => (pilotOnce ??= authedUser({ githubLogin: "gate-pilot", userId: PILOT_ID }));
function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}
async function authorize(cookie, clientId, scope, path = "/api/auth/oauth2/authorize") {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope,
    state: "st",
    resource: RESOURCE,
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  const res = await app.request(`${path}?${q}`, { headers: { Cookie: cookie } });
  const loc = res.headers.get("location");
  return { status: res.status, loc, json: loc ? {} : await res.json().catch(() => ({})) };
}
async function consent(cookie, query, accept = true) {
  const res = await app.request("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { Cookie: cookie, Origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ accept, oauth_query: query }),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

test(
  "the provider: the pilot account reaches the consent page and can grant; another account is refused on both requests",
  opt,
  async () => {
    await chatgptClient();
    const pilot = await pilotUser();
    // Another account whose GitHub login is the pilot's id: logins are never matched.
    const other = await authedUser({ githubLogin: PILOT_ID });

    const a = await authorize(pilot.cookie, CHATGPT, ALL);
    assert.equal(new URL(a.loc, BASE).pathname, "/oauth/consent", `${a.status} ${a.loc}`);
    const query = new URL(a.loc, BASE).search.slice(1);
    const granted = await consent(pilot.cookie, query);
    assert.equal(granted.status, 200, JSON.stringify(granted.json));
    const rows = await authPool.query(`select scopes from "oauthConsent" where "userId" = $1`, [
      pilot.userId,
    ]);
    assert.ok(rows.rows[0].scopes.includes("academy:practice.write"));

    const refusedAuthorize = await authorize(other.cookie, CHATGPT, ALL);
    assert.equal(refusedAuthorize.status, 400, refusedAuthorize.loc ?? "");
    assert.equal(refusedAuthorize.json.error, "invalid_scope");
    // The pilot's signed query, replayed by another account, is refused too, and writes no consent.
    const replay = await consent(other.cookie, query);
    assert.equal(replay.status, 400);
    assert.equal(replay.json.error, "invalid_scope");
    const none = await authPool.query(`select 1 from "oauthConsent" where "userId" = $1`, [other.userId]);
    assert.equal(none.rowCount, 0);
    // A baseline request by the other account is untouched, and so is declining.
    const baseline = await authorize(other.cookie, CHATGPT, "academy:progress.read");
    assert.equal(new URL(baseline.loc, BASE).pathname, "/oauth/consent");
    const denied = await consent(other.cookie, query, false);
    assert.notEqual(denied.json.error, "invalid_scope");
  },
);

test("the provider: a repeated scope is refused before it can reach the consent page", opt, async () => {
  const other = await authedUser({ githubLogin: "gate-other-3" });
  const q = new URLSearchParams({
    response_type: "code",
    client_id: CHATGPT,
    redirect_uri: REDIRECT,
    state: "st",
    resource: RESOURCE,
    code_challenge: pkce().challenge,
    code_challenge_method: "S256",
  });
  q.append("scope", "academy:progress.read");
  q.append("scope", ALL);
  const res = await app.request(`/api/auth/oauth2/authorize?${q}`, { headers: { Cookie: other.cookie } });
  assert.equal(res.status, 400, res.headers.get("location") ?? "");
  assert.equal((await res.json()).error, "invalid_scope");
});

test("the provider: a percent-encoded path does not slip past the gate", opt, async () => {
  const other = await authedUser({ githubLogin: "gate-other-2" });
  const r = await authorize(other.cookie, CHATGPT, ALL, "/api/auth/oauth2/%61uthorize");
  assert.notEqual(new URL(r.loc ?? BASE, BASE).pathname, "/oauth/consent", `${r.status} ${r.loc}`);
  assert.ok(r.status === 400 || r.status === 404 || r.loc === null || !r.loc.includes("consent"));
});

test("the boot: with the latch on, one line per pilot value, its name and state, never its value", () => {
  const lines = bootWarnings.filter((l) => l.startsWith("[boot] ACADEMY_MCP_PILOT_"));
  assert.deepEqual(lines.sort(), [
    "[boot] ACADEMY_MCP_PILOT_CLAUDE_FROM: missing",
    "[boot] ACADEMY_MCP_PILOT_CLIENT: ok",
    "[boot] ACADEMY_MCP_PILOT_START: ok",
    "[boot] ACADEMY_MCP_PILOT_USER: ok",
    "[boot] ACADEMY_MCP_PILOT_WRITE_FROM: ok",
  ]);
  for (const l of bootWarnings) {
    assert.equal(l.includes(PILOT_ID), false);
    assert.equal(l.includes(CHATGPT), false);
  }
});

test(
  "the server's wiring: flags not exactly `on`, or READ without its mounts, give the pilot pair no practice scope",
  opt,
  async () => {
    await chatgptClient();
    const pilot = await pilotUser();
    const consentRows = async () =>
      (await authPool.query(`select scopes from "oauthConsent" where "userId" = $1 order by id`, [PILOT_ID]))
        .rows;
    const request = (scope) =>
      new Request(
        `${BASE}/api/auth/oauth2/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: CHATGPT,
          redirect_uri: REDIRECT,
          scope,
          state: "st",
          resource: RESOURCE,
          code_challenge: pkce().challenge,
          code_challenge_method: "S256",
        })}`,
        { headers: { Cookie: pilot.cookie } },
      );
    const quiet = () => {};
    const READ = "academy:progress.read academy:practice.read";
    // The control: the same environment with every switch exactly `on` lets the pilot pair through.
    assert.equal(await buildPracticeScopeGate(process.env, quiet)(request(ALL), "/oauth2/authorize"), null);
    const before = await consentRows();
    /** @type {[string, string | undefined, string][]} */
    const cases = [
      ["ACADEMY_MCP_SESSION_READ", "ON", READ],
      ["ACADEMY_MCP_SESSION_READ", " on", READ],
      ["ACADEMY_MCP_SESSION_READ", "on ", READ],
      ["ACADEMY_MCP_SESSION_READ", undefined, READ],
      ["ACADEMY_SESSIONS", undefined, READ],
      ["ACADEMY_SESSIONS", "off", READ],
      ["ACADEMY_MCP_AUTH", undefined, READ],
      ["ACADEMY_MCP_SESSION_WRITE", "ON", ALL],
      ["ACADEMY_MCP_SESSION_WRITE", "on ", ALL],
      ["ACADEMY_MCP_SESSION_WRITE", undefined, ALL],
    ];
    for (const [name, value, scope] of cases) {
      const env = { ...process.env, [name]: value };
      if (value === undefined) delete env[name];
      const label = `${name}=${JSON.stringify(value)}`;
      const refused = await buildPracticeScopeGate(env, quiet)(request(scope), "/oauth2/authorize");
      assert.equal(refused?.status, 400, label);
      assert.equal((await refused.json()).error, "invalid_scope", label);
    }
    assert.deepEqual(await consentRows(), before);
  },
);
