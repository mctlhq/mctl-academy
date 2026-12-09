import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { createPracticeScopeGate } from "../server/academy/practice-gate.mjs";
import { readPracticeEligibility, termEnd } from "../server/academy/practice-eligibility.mjs";

// Who may obtain a practice scope (issue #746, PR 2b). Unit cases on the eligibility and the gate, then the real
// provider on a throwaway database with the latch on and a pilot configured.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_PRACTICE_SCOPES = "on";
process.env.ACADEMY_MCP_PRACTICE_PILOT_LOGIN = "Gate-Pilot";
process.env.ACADEMY_MCP_PRACTICE_PILOT_CLIENTS = "*";
process.env.ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL = "2099-12-31";
process.env.ACADEMY_MCP_PRACTICE_WRITE_UNTIL = "2099-12-30";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false };

// ------------------------------------------------------------------ eligibility

const NOW = new Date("2026-12-10T12:00:00Z");
const base = {
  ACADEMY_MCP_PRACTICE_PILOT_LOGIN: "owner",
  ACADEMY_MCP_PRACTICE_PILOT_CLIENTS: "chatgpt",
  ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL: "2027-01-08",
  ACADEMY_MCP_PRACTICE_WRITE_UNTIL: "2027-01-08",
};
const CHATGPT = "https://chatgpt.com/oauth/client.json";

test("terms: the end of the named day UTC, and nothing unreadable counts", () => {
  assert.equal(termEnd("2027-01-08").toISOString(), "2027-01-09T00:00:00.000Z");
  for (const bad of [undefined, "", "2027-1-8", "2027-02-30", "2027-01-08T00:00:00Z", "tomorrow", " "]) {
    assert.equal(termEnd(bad), null, String(bad));
  }
  const e = readPracticeEligibility(base);
  assert.equal(e.mayRead(new Date("2027-01-08T23:59:59Z")), true);
  assert.equal(e.mayRead(new Date("2027-01-09T00:00:00Z")), false);
  assert.equal(
    readPracticeEligibility({ ...base, ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL: "soon" }).mayRead(NOW),
    false,
  );
  assert.equal(
    readPracticeEligibility({ ...base, ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL: undefined }).mayRead(NOW),
    false,
  );
});

test("write needs its own term and the read term", () => {
  const e = readPracticeEligibility({ ...base, ACADEMY_MCP_PRACTICE_WRITE_UNTIL: "2026-12-09" });
  assert.equal(e.mayRead(NOW), true);
  assert.equal(e.mayWrite(NOW), false);
  const noRead = readPracticeEligibility({ ...base, ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL: "2026-12-09" });
  assert.equal(noRead.mayWrite(NOW), false, "a write term never outlives the read term");
  assert.equal(
    readPracticeEligibility({ ...base, ACADEMY_MCP_PRACTICE_WRITE_UNTIL: undefined }).mayWrite(NOW),
    false,
  );
});

test("pairs: account by login, client by keyword to its origin, `*` widens, nothing configured is nobody", () => {
  const e = readPracticeEligibility(base);
  const owner = { id: "u1", githubLogin: "Owner" };
  assert.equal(e.pairEligible(owner, CHATGPT), true);
  assert.equal(e.pairEligible({ id: "u2", githubLogin: "other" }, CHATGPT), false);
  assert.equal(e.pairEligible(owner, "https://claude.ai/oauth/x-client-metadata"), false);
  assert.equal(e.pairEligible(owner, "http://chatgpt.com/oauth/client.json"), false, "https only");
  assert.equal(e.pairEligible(owner, "https://chatgpt.com.evil.example/oauth/client.json"), false);
  assert.equal(e.pairEligible(owner, "an-operator-client"), false);
  assert.equal(e.pairEligible(owner, undefined), false);
  const both = readPracticeEligibility({
    ...base,
    ACADEMY_MCP_PRACTICE_PILOT_CLIENTS: "ChatGPT, claude, nonsense",
  });
  assert.equal(both.pairEligible(owner, "https://claude.ai/oauth/x-client-metadata"), true);
  const anyClient = readPracticeEligibility({ ...base, ACADEMY_MCP_PRACTICE_PILOT_CLIENTS: "*" });
  assert.equal(anyClient.pairEligible(owner, "an-operator-client"), true);
  const everyone = readPracticeEligibility({ ...base, ACADEMY_MCP_PRACTICE_PILOT_LOGIN: "*" });
  assert.equal(everyone.pairEligible({ id: "u9", githubLogin: "x" }, CHATGPT), true);
  const none = readPracticeEligibility({});
  assert.equal(none.configured, false);
  assert.equal(none.pairEligible(owner, CHATGPT), false);
});

// ------------------------------------------------------------------------- gate

function gateFor(user, env = base, now = NOW) {
  return createPracticeScopeGate({
    getUser: async () => user,
    eligibility: readPracticeEligibility(env),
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
const owner = { id: "u1", githubLogin: "owner" };
const stranger = { id: "u2", githubLogin: "stranger" };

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

test("gate: the pilot account and client pass; others get invalid_scope; a signed-out authorize goes on to the sign-in", async () => {
  for (const scope of [
    "academy:practice.read",
    "academy:progress.read academy:practice.read academy:practice.write",
  ]) {
    assert.equal(await gateFor(owner)(authorizeReq(scope), "/oauth2/authorize"), null, scope);
    assert.equal(await gateFor(owner)(consentReq(scope), "/oauth2/consent"), null, scope);
    for (const refused of [
      await gateFor(stranger)(authorizeReq(scope), "/oauth2/authorize"),
      await gateFor(stranger)(consentReq(scope), "/oauth2/consent"),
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
    eligibility: readPracticeEligibility(base),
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

test("gate: declining always goes through, and the terms are enforced per scope", async () => {
  assert.equal(await gateFor(stranger)(consentReq("academy:practice.write", false), "/oauth2/consent"), null);
  const afterWrite = new Date("2027-01-09T00:00:00Z");
  const env = {
    ...base,
    ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL: "2027-03-01",
    ACADEMY_MCP_PRACTICE_WRITE_UNTIL: "2027-01-08",
  };
  assert.equal(
    await gateFor(owner, env, afterWrite)(authorizeReq("academy:practice.read"), "/oauth2/authorize"),
    null,
  );
  const w = await gateFor(
    owner,
    env,
    afterWrite,
  )(authorizeReq("academy:practice.write"), "/oauth2/authorize");
  assert.equal(w.status, 400);
  const late = await gateFor(
    owner,
    env,
    new Date("2027-03-02T00:00:00Z"),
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
    await createClient("gate-client");
    const pilot = await authedUser({ githubLogin: "gate-pilot" });
    const other = await authedUser({ githubLogin: "gate-other" });

    const a = await authorize(pilot.cookie, "gate-client", ALL);
    assert.equal(new URL(a.loc, BASE).pathname, "/oauth/consent", `${a.status} ${a.loc}`);
    const query = new URL(a.loc, BASE).search.slice(1);
    const granted = await consent(pilot.cookie, query);
    assert.equal(granted.status, 200, JSON.stringify(granted.json));
    const rows = await authPool.query(`select scopes from "oauthConsent" where "userId" = $1`, [
      pilot.userId,
    ]);
    assert.ok(rows.rows[0].scopes.includes("academy:practice.write"));

    const refusedAuthorize = await authorize(other.cookie, "gate-client", ALL);
    assert.equal(refusedAuthorize.status, 400, refusedAuthorize.loc ?? "");
    assert.equal(refusedAuthorize.json.error, "invalid_scope");
    // The pilot's signed query, replayed by another account, is refused too, and writes no consent.
    const replay = await consent(other.cookie, query);
    assert.equal(replay.status, 400);
    assert.equal(replay.json.error, "invalid_scope");
    const none = await authPool.query(`select 1 from "oauthConsent" where "userId" = $1`, [other.userId]);
    assert.equal(none.rowCount, 0);
    // A baseline request by the other account is untouched, and so is declining.
    const baseline = await authorize(other.cookie, "gate-client", "academy:progress.read");
    assert.equal(new URL(baseline.loc, BASE).pathname, "/oauth/consent");
    const denied = await consent(other.cookie, query, false);
    assert.notEqual(denied.json.error, "invalid_scope");
  },
);

test("the provider: a repeated scope is refused before it can reach the consent page", opt, async () => {
  const other = await authedUser({ githubLogin: "gate-other-3" });
  const q = new URLSearchParams({
    response_type: "code",
    client_id: "gate-client",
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
  const r = await authorize(other.cookie, "gate-client", ALL, "/api/auth/oauth2/%61uthorize");
  assert.notEqual(new URL(r.loc ?? BASE, BASE).pathname, "/oauth/consent", `${r.status} ${r.loc}`);
  assert.ok(r.status === 400 || r.status === 404 || r.loc === null || !r.loc.includes("consent"));
});
