import "./helpers/client-dist-fixture.mjs";
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { bootLoadedAllowlistFixture } from "./helpers/pilot-allowlist-fixture.mjs";
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import {
  REFUSAL_REASONS,
  allowsPracticeScopes,
  matchesRegisteredRedirect,
  practiceRefusalReason,
  practiceScopePlugin,
  refusalEntry,
  storedTokenId,
} from "../server/academy/practice-gate.mjs";
import { formatLogLine } from "../server/academy/runtime-report.mjs";
import { readPilotConfig, DAY } from "../server/academy/pilot-config.mjs";
import { REVIEWER_EMAIL, REVIEWER_ID } from "../server/academy/reviewer.mjs";
import { hashPassword } from "better-auth/crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPilotAllowlist } from "../server/academy/session/content-gate.mjs";
import { PILOT_COURSE } from "../shared/mcp-pilot-allowlist.mjs";

// T5 (issue #746, Amendment 3 of A4): no practice scope at any of the four hook points (authorize, consent and
// continue, code exchange, refresh) for another user, another client, or the pilot pair outside its phase. Such a
// request fails as a whole with invalid_scope and changes no consent row. Unit cases on the decision, then the real
// provider on a throwaway database with the latch on and a pilot configured.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_PRACTICE_SCOPES = "on";
// The pilot pair of the real-provider cases: a fixed user id and the ChatGPT client id. The window opened today and W is
// tomorrow. Every real-provider case runs on a pinned clock (Date only), never on the real one, so a run that crosses
// UTC midnight decides nothing differently: READ_PHASE (inside the window, before W) unless it needs the write phase
// (WRITE_PHASE) or the time after the window (past start(D) + 30 days). T1 pins the boundaries themselves in
// tests/pilot-config.test.mjs.
const PILOT_ID = randomUUID();
const TODAY = new Date().toISOString().slice(0, 10);
const START = Date.parse(`${TODAY}T00:00:00.000Z`);
const READ_PHASE = START + 12 * 3_600_000;
const WRITE_PHASE = START + DAY + 3_600_000;
const WINDOW_END = START + 30 * DAY;
const AFTER_WINDOW = WINDOW_END + 3_600_000;
const CHATGPT = "https://chatgpt.com/oauth/client.json";
process.env.ACADEMY_MCP_PILOT_START = TODAY;
process.env.ACADEMY_MCP_PILOT_WRITE_FROM = new Date(START + DAY).toISOString().slice(0, 10);
process.env.ACADEMY_MCP_PILOT_USER = PILOT_ID;
process.env.ACADEMY_MCP_PILOT_CLIENT = CHATGPT;
process.env.ACADEMY_MCP_SESSION_READ = "on";
process.env.ACADEMY_MCP_SESSION_WRITE = "on";
process.env.ACADEMY_SESSIONS = "on";
delete process.env.ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK;
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
// GitHub sign-in with only GitHub's three endpoints faked (as tests/github-signin.test.mjs does): the sign-in callback
// is where the provider resumes an authorization with the session it has just made.
process.env.GITHUB_CLIENT_ID = "gate-github-client";
process.env.GITHUB_CLIENT_SECRET = "gate-github-secret";
// The directory reviewer's email sign-in (#855), the other sign-in path that ends in the provider's resume.
process.env.ACADEMY_REVIEWER_LOGIN = "on";
/** @type {Map<string, { id: number, login: string, email: string }>} code or access token -> identity */
const githubGrants = new Map();
const realFetch = globalThis.fetch;
globalThis.fetch = /** @type {typeof fetch} */ (
  async (input, init = {}) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://github.com/login/oauth/access_token") {
      const code = new URLSearchParams(String(init.body ?? "")).get("code") ?? "";
      const who = githubGrants.get(code);
      if (!who) return Response.json({ error: "bad_verification_code" });
      githubGrants.delete(code);
      const accessToken = `gho_${randomUUID()}`;
      githubGrants.set(accessToken, who);
      return Response.json({
        access_token: accessToken,
        token_type: "bearer",
        scope: "read:user,user:email",
      });
    }
    if (url === "https://api.github.com/user" || url === "https://api.github.com/user/emails") {
      const bearer = new Headers(init.headers).get("authorization")?.replace(/^Bearer /i, "") ?? "";
      const who = githubGrants.get(bearer);
      if (!who) return Response.json({ message: "Bad credentials" }, { status: 401 });
      return Response.json(
        url.endsWith("/emails")
          ? [{ email: who.email, primary: true, verified: true }]
          : { id: who.id, login: who.login, name: who.login, email: null, avatar_url: null },
      );
    }
    return realFetch(input, init);
  }
);

// The read phase needs the question list `loaded` (R26): boot this process on a fixture list before server/auth.mjs
// builds the scope gate.
bootLoadedAllowlistFixture();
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
const { auth, authPool, readPracticeScopeConfig } = authModule;
const { app } = await import("../server/app.mjs");
const { authedUser, oauthResourceSeeded } = await import("./helpers/auth-test-helper.mjs");

after(async () => {
  mock.timers.reset();
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false, timeout: 60_000 };

// ------------------------------------------------------------------------- the decision

const NOW = new Date("2027-01-12T12:00:00Z");
const ALL_SCOPES = [
  "academy:progress.read",
  "academy:practice.read",
  "academy:practice.write",
  "offline_access",
];
const base = {
  ACADEMY_MCP_PILOT_START: "2027-01-04",
  ACADEMY_MCP_PILOT_WRITE_FROM: "2027-01-10",
  ACADEMY_MCP_PILOT_USER: "u1",
  ACADEMY_MCP_PILOT_CLIENT: CHATGPT,
};
const decide = (scope, userId, clientId = CHATGPT, now = NOW, flags = { read: true, write: true }) =>
  allowsPracticeScopes(
    { scopes: scope.split(" "), userId, clientId },
    { pilot: readPilotConfig(base), flags, now },
  );

test("decision: no practice scope always goes on; a practice scope only for the pilot user id and client id", () => {
  assert.equal(decide("academy:progress.read offline_access", "someone"), true);
  for (const scope of [
    "academy:practice.read",
    "academy:progress.read academy:practice.read academy:practice.write",
  ]) {
    assert.equal(decide(scope, "u1"), true, scope);
    assert.equal(decide(scope, "u2"), false, scope);
    // A login equal to the pilot's id is not the id: nothing but the user id is compared.
    assert.equal(decide(scope, undefined), false, scope);
    for (const client of [
      "https://chatgpt.com/oauth/other.json",
      "an-operator-client",
      "https://claude.ai/oauth/x-client-metadata",
      null,
    ]) {
      assert.equal(decide(scope, "u1", client), false, `${scope} ${client}`);
    }
  }
});

test("decision: the window and W are enforced per scope", () => {
  const beforeWrite = new Date("2027-01-09T23:59:59.999Z");
  assert.equal(decide("academy:practice.read", "u1", CHATGPT, beforeWrite), true);
  assert.equal(decide("academy:practice.write", "u1", CHATGPT, beforeWrite), false);
  assert.equal(decide("academy:practice.read", "u1", CHATGPT, new Date("2027-02-03T00:00:00Z")), false);
  assert.equal(decide("academy:practice.read", "u1", CHATGPT, NOW, { read: false, write: true }), false);
  assert.equal(decide("academy:practice.write", "u1", CHATGPT, NOW, { read: true, write: false }), false);
});

test("the hook: a session that cannot be read refuses an authorize that asks for a practice scope", async () => {
  /** @param {() => Promise<any>} getUser */
  const hook = (getUser) =>
    practiceScopePlugin({
      pilot: readPilotConfig(base),
      flags: { read: true, write: true },
      getUser,
      getIssuer: () => "http://localhost:8080/api/auth",
      now: () => NOW,
    }).hooks.before[0];
  const ctx = (scope) => ({
    path: "/oauth2/authorize",
    method: "GET",
    query: { client_id: CHATGPT, redirect_uri: "http://127.0.0.1:9/cb", scope, state: "st" },
    headers: new Headers(),
    context: {
      options: { plugins: [] },
      adapter: { findOne: async () => ({ redirectUris: ["http://127.0.0.1:9/cb"] }) },
    },
  });
  assert.equal(hook(async () => null).matcher({ path: "/oauth2/authorize" }), true);
  assert.equal(hook(async () => null).matcher({ path: "/oauth2/introspect" }), false);
  const broken = hook(async () => {
    throw new Error("db down");
  });
  await assert.rejects(
    () => broken.handler(ctx("academy:progress.read academy:practice.read")),
    (/** @type {any} */ err) => {
      const location = new Headers(err.headers).get("location") ?? "";
      assert.equal(new URL(location).searchParams.get("error"), "invalid_scope", location);
      return true;
    },
    "unreadable is a refusal, not signed out",
  );
  // A baseline request does not read the session at all.
  assert.equal(await broken.handler(ctx("academy:progress.read")), undefined);
  // Signed out: the provider sends the sign-in page; the re-run after the sign-in is judged.
  assert.equal(await hook(async () => null).handler(ctx("academy:practice.read")), undefined);
  // response_mode=fragment: the error goes in the fragment, as the provider sends its own.
  const fragment = ctx("academy:practice.read");
  fragment.query.response_mode = "fragment";
  await assert.rejects(
    () => broken.handler(fragment),
    (/** @type {any} */ err) => {
      const location = new Headers(err.headers).get("location") ?? "";
      assert.ok(location.startsWith("http://127.0.0.1:9/cb#"), location);
      const params = new URLSearchParams(location.split("#")[1]);
      assert.equal(params.get("error"), "invalid_scope", location);
      assert.equal(params.get("state"), "st", location);
      return true;
    },
  );
});

test("the hook: stored state that cannot be read is a refusal at every point, never a pass", async () => {
  const down = async () => {
    throw new Error("db down");
  };
  /** @param {{ getUser?: () => Promise<any>, fallback?: boolean }} [opts] */
  const hook = ({ getUser = async () => ({ id: "u1" }), fallback = false } = {}) =>
    practiceScopePlugin({
      pilot: readPilotConfig(base),
      flags: { read: true, write: true },
      fallback,
      getUser,
      getIssuer: () => "http://localhost:8080/api/auth",
      now: () => NOW,
    }).hooks.before[0];
  const client = { redirectUris: ["http://127.0.0.1:9/cb"] };
  /** @param {string} scope @param {(args: any) => Promise<any>} findOne */
  const authorizeCtx = (scope, findOne) => ({
    path: "/oauth2/authorize",
    method: "GET",
    query: { client_id: CHATGPT, redirect_uri: "http://127.0.0.1:9/cb", scope, state: "st" },
    headers: new Headers(),
    context: { options: { plugins: [] }, adapter: { findOne } },
  });
  const refusedTo = (/** @type {any} */ err) => {
    const location = new Headers(err.headers).get("location") ?? "";
    assert.equal(new URL(location).searchParams.get("error"), "invalid_scope", location);
    return true;
  };

  // The token point: a code or refresh token row that cannot be looked up is a 503, not "no such grant".
  for (const body of [
    { grant_type: "authorization_code", code: "some-code" },
    { grant_type: "refresh_token", refresh_token: "some-refresh-token" },
  ]) {
    await assert.rejects(
      () => {
        const tokenCtx = {
          path: "/oauth2/token",
          body,
          headers: new Headers(),
          context: { adapter: { findOne: down }, internalAdapter: { findVerificationValue: down } },
        };
        return hook().handler(tokenCtx);
      },
      (/** @type {any} */ err) => {
        assert.equal(err.statusCode, 503, body.grant_type);
        assert.equal(err.body?.error, "temporarily_unavailable", body.grant_type);
        return true;
      },
      body.grant_type,
    );
  }

  // With the fallback on, the session is read on a baseline authorize too: a throw there refuses only a request for a
  // practice scope; the baseline goes on as the provider would handle it, with nothing added.
  const sessionDown = hook({ fallback: true, getUser: down });
  assert.equal(
    await sessionDown.handler(authorizeCtx("academy:progress.read", async () => client)),
    undefined,
  );
  await assert.rejects(
    () =>
      sessionDown.handler(authorizeCtx("academy:progress.read academy:practice.read", async () => client)),
    refusedTo,
    "fallback on, a practice scope with an unreadable session",
  );

  // The consent point: an unreadable session is a refusal, though the same query goes on for the pilot.
  const consentCtx = () => ({
    path: "/oauth2/consent",
    body: {
      accept: true,
      oauth_query: new URLSearchParams({
        client_id: CHATGPT,
        redirect_uri: "http://127.0.0.1:9/cb",
        scope: "academy:progress.read academy:practice.read",
        state: "st",
      }).toString(),
    },
    headers: new Headers(),
    context: { options: { plugins: [] }, adapter: { findOne: async () => client } },
  });
  assert.equal(await hook().handler(consentCtx()), undefined, "the pilot's own session goes on");
  const refused = /** @type {any} */ (await hook({ getUser: down }).handler(consentCtx()));
  assert.equal(
    new URL(refused?.url ?? "x:").searchParams.get("error"),
    "invalid_scope",
    JSON.stringify(refused),
  );
});

// An empty or whitespace-only scope is never read as "no scope asked for", at any point. The control for each case is the
// old rule (fill only a missing `scope`, judge an empty list as no practice scope): under it `scope=` and `scope=%20`
// reached the provider unchanged, and an empty stored or requested scope passed the consent and token points for anyone.
const BASELINE = "academy:progress.read offline_access";
const PRACTICE_CLIENT = { redirectUris: ["http://127.0.0.1:9/cb"], scopes: ALL_SCOPES };
const emptyScopeHook = () =>
  practiceScopePlugin({
    pilot: readPilotConfig(base),
    flags: { read: true, write: true },
    getUser: async () => ({ id: "intruder" }),
    getIssuer: () => "http://localhost:8080/api/auth",
    now: () => NOW,
  }).hooks.before[0];
/** @param {any} client */
const emptyScopeContext = (client = PRACTICE_CLIENT) => ({
  options: { plugins: [] },
  adapter: { findOne: async () => client },
});

test("an empty scope, authorize (GET and POST): filled with the baseline exactly as a missing one", async () => {
  const hook = emptyScopeHook;
  const context = emptyScopeContext;
  for (const scope of [undefined, "", " ", "\t", "  \n "]) {
    for (const post of [false, true]) {
      const params = { client_id: CHATGPT, redirect_uri: "http://127.0.0.1:9/cb", state: "st" };
      if (scope !== undefined) params.scope = scope;
      const ctx = {
        path: "/oauth2/authorize",
        method: post ? "POST" : "GET",
        ...(post ? { body: params, query: {} } : { query: params }),
        headers: new Headers(),
        context: context(),
      };
      const result = /** @type {any} */ (await hook().handler(ctx));
      const label = `${JSON.stringify(scope)} post=${post}`;
      const sent = post ? result?.context?.body : result?.context?.query;
      assert.equal(sent?.scope, BASELINE, label);
      assert.equal(sent?.client_id, CHATGPT, label);
    }
  }
  // A scope that names something is not touched.
  const named = {
    path: "/oauth2/authorize",
    method: "GET",
    query: { client_id: CHATGPT, redirect_uri: "http://127.0.0.1:9/cb", scope: "academy:progress.read" },
    headers: new Headers(),
    context: context(),
  };
  assert.equal(await hook().handler(named), undefined);
});

test("an empty scope, consent: an empty narrowing narrows nothing, an empty query is the client's scopes", async () => {
  const hook = emptyScopeHook;
  const context = emptyScopeContext;
  const consentCtx = (scope, oauthScope = "academy:progress.read academy:practice.read", client) => ({
    path: "/oauth2/consent",
    body: {
      accept: true,
      scope,
      oauth_query: new URLSearchParams({
        client_id: CHATGPT,
        redirect_uri: "http://127.0.0.1:9/cb",
        scope: oauthScope,
        state: "st",
      }).toString(),
    },
    headers: new Headers(),
    context: context(client),
  });
  const refusedJson = (/** @type {any} */ r, label) =>
    assert.equal(
      new URL(r?.url ?? "x:").searchParams.get("error"),
      "invalid_scope",
      `${label}: ${JSON.stringify(r)}`,
    );
  for (const scope of ["", " "]) {
    refusedJson(await hook().handler(consentCtx(scope)), `consent body scope ${JSON.stringify(scope)}`);
    // An empty signed query too: judged as the client's registered scopes.
    refusedJson(await hook().handler(consentCtx(scope, " ")), `consent empty query ${JSON.stringify(scope)}`);
  }
  assert.equal(
    await hook().handler(consentCtx("academy:progress.read")),
    undefined,
    "a real narrowing goes on",
  );
  assert.equal(
    await hook().handler(consentCtx(" ", " ", { redirectUris: [], scopes: ["academy:progress.read"] })),
    undefined,
    "an empty query of a client registered with the baseline only",
  );
});

test("an empty scope, token: an empty narrowing narrows nothing, an empty stored scope is the client's", async () => {
  const hook = emptyScopeHook;
  /** @param {any} body @param {{ code?: any, refresh?: any, client?: any }} rows */
  const tokenCtx = (body, { code, refresh, client = PRACTICE_CLIENT }) => ({
    path: "/oauth2/token",
    body,
    headers: new Headers(),
    context: {
      options: { plugins: [] },
      adapter: {
        findOne: async (/** @type {any} */ args) => (args.model === "oauthRefreshToken" ? refresh : client),
      },
      internalAdapter: { findVerificationValue: async () => code },
    },
  });
  const refused = async (/** @type {any} */ ctx, label) =>
    assert.rejects(
      () => hook().handler(ctx),
      (/** @type {any} */ err) => {
        assert.equal(err.body?.error, "invalid_scope", label);
        return true;
      },
      label,
    );
  const codeRow = (scope, userId = "intruder") => ({
    value: JSON.stringify({ userId, query: { client_id: CHATGPT, scope } }),
  });
  const codeBody = { grant_type: "authorization_code", code: "c" };
  // A code stored with an empty scope is judged as the client's registered scopes, which hold the practice scopes.
  for (const scope of ["", " ", undefined]) {
    await refused(tokenCtx(codeBody, { code: codeRow(scope) }), `code scope ${JSON.stringify(scope)}`);
  }
  // The pilot pair in its phase goes on with the same code; a client registered with the baseline only goes on.
  assert.equal(await hook().handler(tokenCtx(codeBody, { code: codeRow("", "u1") })), undefined);
  assert.equal(
    await hook().handler(
      tokenCtx(codeBody, {
        code: codeRow(""),
        client: { scopes: ["academy:progress.read", "offline_access"] },
      }),
    ),
    undefined,
  );
  // A client with no registered scopes falls back to the provider's own; unreadable, to every practice scope.
  await refused(tokenCtx(codeBody, { code: codeRow(""), client: { scopes: null } }), "client without scopes");

  const refreshBody = (scope) => ({
    grant_type: "refresh_token",
    refresh_token: "r",
    ...(scope === undefined ? {} : { scope }),
  });
  const practiceRefresh = { userId: "intruder", clientId: CHATGPT, scopes: ALL_SCOPES };
  // An empty body scope narrows nothing: the stored practice scopes are judged.
  for (const scope of ["", " "]) {
    await refused(
      tokenCtx(refreshBody(scope), { refresh: practiceRefresh }),
      `refresh body ${JSON.stringify(scope)}`,
    );
  }
  // Empty stored scopes are judged as the client's registered scopes.
  for (const scopes of [[], "[]", null]) {
    await refused(
      tokenCtx(refreshBody(undefined), { refresh: { ...practiceRefresh, scopes } }),
      `refresh stored ${JSON.stringify(scopes)}`,
    );
  }
  // A narrowing that names the baseline goes on.
  assert.equal(
    await hook().handler(tokenCtx(refreshBody("academy:progress.read"), { refresh: practiceRefresh })),
    undefined,
  );
});

test("the error redirect: the provider's own redirect_uri rule, loopback ports varying only for a native client", () => {
  const registered = ["http://127.0.0.1:9/cb", "http://[::1]:9/cb", "https://app.example/cb"];
  assert.equal(matchesRegisteredRedirect(registered, "http://127.0.0.1:9/cb", true), true);
  assert.equal(matchesRegisteredRedirect(registered, "http://127.0.0.1:5555/cb", false), true);
  assert.equal(matchesRegisteredRedirect(registered, "http://127.0.0.1/cb", false), true);
  assert.equal(matchesRegisteredRedirect(registered, "http://[::1]:5555/cb", false), true);
  // A web client matches exactly; every part but the port must match; nothing but http loopback varies.
  assert.equal(matchesRegisteredRedirect(registered, "http://127.0.0.1:5555/cb", true), false);
  assert.equal(matchesRegisteredRedirect(registered, "http://127.0.0.1:5555/other", false), false);
  assert.equal(matchesRegisteredRedirect(registered, "http://localhost:9/cb", false), false);
  assert.equal(matchesRegisteredRedirect(registered, "https://127.0.0.1:9/cb", false), false);
  assert.equal(matchesRegisteredRedirect(registered, "https://app.example:444/cb", false), false);
  assert.equal(matchesRegisteredRedirect(registered, "http://127.0.0.1:5555/cb#x", false), false);
  assert.equal(matchesRegisteredRedirect(registered, "http://u:p@127.0.0.1:5555/cb", false), false);
});

// --------------------------------------------------------------- the real provider

const BASE = "http://localhost:8080";
const RESOURCE = `${BASE}/mcp/me`;
const REDIRECT = "http://127.0.0.1:9/cb";
const ALL = "academy:progress.read academy:practice.read academy:practice.write";
const OFFLINE_ALL = `${ALL} offline_access`;
const READ = "academy:progress.read academy:practice.read";
const OFFLINE_READ = `${READ} offline_access`;
const OTHER_CLIENT = "gate-operator-client";

async function createClient(clientId) {
  await oauthResourceSeeded();
  await authPool.query(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent",
       "requirePKCE", scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt")
     values ($1, $1, $2, 'none', false, true, $3, '["authorization_code","refresh_token"]', '["code"]', now(), now())`,
    [clientId, JSON.stringify([REDIRECT]), JSON.stringify(OFFLINE_ALL.split(" "))],
  );
  await authPool.query(
    `insert into "oauthClientResource" (id, "clientId", "resourceId", "createdAt") values ($1, $2, $3, now())`,
    [`cr-${clientId}`, clientId, RESOURCE],
  );
}
let clientsOnce;
const clients = () => (clientsOnce ??= Promise.all([createClient(CHATGPT), createClient(OTHER_CLIENT)]));
let pilotOnce;
const pilotUser = () => (pilotOnce ??= authedUser({ githubLogin: "gate-pilot", userId: PILOT_ID }));

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}
const authorizeParams = (clientId, scope, challenge = pkce().challenge) => {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: "st",
    resource: RESOURCE,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  if (scope !== undefined) q.set("scope", scope);
  return q;
};
const outcome = (status, loc) => {
  const url = loc ? new URL(loc, BASE) : null;
  return {
    status,
    loc,
    path: url?.pathname ?? null,
    params: url?.searchParams ?? new URLSearchParams(),
  };
};
/**
 * @param {string} cookie @param {string} clientId @param {string | undefined} scope
 * @param {{ challenge?: string, post?: boolean, path?: string, form?: URLSearchParams }} [options]
 */
async function authorize(cookie, clientId, scope, { challenge, post = false, path, form } = {}) {
  const q = form ?? authorizeParams(clientId, scope, challenge);
  const res = post
    ? await app.request(path ?? "/api/auth/oauth2/authorize", {
        method: "POST",
        headers: { Cookie: cookie, Origin: BASE, "content-type": "application/x-www-form-urlencoded" },
        body: q.toString(),
      })
    : await app.request(`${path ?? "/api/auth/oauth2/authorize"}?${q}`, { headers: { Cookie: cookie } });
  const loc = res.headers.get("location");
  const json = loc ? {} : await res.json().catch(() => ({}));
  return { ...outcome(res.status, loc ?? json.url), json };
}
async function postJson(path, cookie, body) {
  const res = await app.request(path, {
    method: "POST",
    headers: { Cookie: cookie, Origin: BASE, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { ...outcome(res.status, json.url ?? res.headers.get("location")), json };
}
const consent = (cookie, query, extra = {}) =>
  postJson("/api/auth/oauth2/consent", cookie, { accept: true, oauth_query: query, ...extra });
const resume = (cookie, query) =>
  postJson("/api/auth/oauth2/continue", cookie, { postLogin: true, oauth_query: query });
async function token(body) {
  const res = await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": "198.51.100.7" },
    body: new URLSearchParams(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})), headers: res.headers };
}
const signedQuery = (r) => new URL(r.loc, BASE).search.slice(1);
const consentRows = async () =>
  (
    await authPool.query(
      `select id, "userId", "clientId", scopes, "updatedAt" from "oauthConsent" order by id`,
    )
  ).rows;

/** The RFC 6749 4.1.2.1 refusal: back to the registered redirect_uri with error=invalid_scope, state and iss. */
function assertRefusedRedirect(r, label) {
  assert.equal(r.loc?.split("?")[0], REDIRECT, `${label}: ${r.status} ${r.loc} ${JSON.stringify(r.json)}`);
  assert.equal(r.params.get("error"), "invalid_scope", label);
  assert.equal(r.params.get("state"), "st", label);
  assert.equal(r.params.get("iss"), `${BASE}/api/auth`, label);
  assert.equal(r.params.get("code"), null, label);
}
/** Exchanges the code of a redirect for tokens. */
const exchange = (clientId, code, verifier) =>
  token({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT,
    client_id: clientId,
    code_verifier: verifier,
    resource: RESOURCE,
  });

/** @type {number | null} the instant the clock is pinned to, while a case runs */
let pinnedAt = null;
/**
 * Pins the clock (Date only) to `ms` for fn, with the rows fn reads kept alive that long. Nested, it returns the clock
 * to the outer pin afterwards, so no part of a case runs on the real clock.
 */
async function atTime(ms, fn) {
  const far = new Date(AFTER_WINDOW + 365 * DAY);
  await authPool.query(`update "session" set "expiresAt" = $1`, [far]);
  await authPool.query(`update "verification" set "expiresAt" = $1`, [far]);
  await authPool.query(`update "oauthRefreshToken" set "expiresAt" = $1 where revoked is null`, [far]);
  const outer = pinnedAt;
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date"], now: ms });
  pinnedAt = ms;
  try {
    return await fn();
  } finally {
    mock.timers.reset();
    pinnedAt = outer;
    if (outer !== null) mock.timers.enable({ apis: ["Date"], now: outer });
  }
}
const afterTheWindow = (fn) => atTime(AFTER_WINDOW, fn);
/** A real-provider case inside the window and before W, on the pinned clock. */
const inReadPhase = (/** @type {() => Promise<void>} */ fn) => () => atTime(READ_PHASE, fn);

/** The consent page's signed query for the pilot, forced with prompt=consent so that a stored consent cannot skip it. */
async function consentPageQuery(cookie, scope) {
  const form = authorizeParams(CHATGPT, scope);
  form.set("prompt", "consent");
  const r = await authorize(cookie, CHATGPT, undefined, { form });
  assert.equal(r.path, "/oauth/consent", `${r.status} ${r.loc} ${JSON.stringify(r.json)}`);
  return signedQuery(r);
}

/** The pilot's GitHub identity, linked to the pilot's user id as a real sign-in would have left it. */
let pilotGithubOnce;
const pilotGithub = () =>
  (pilotGithubOnce ??= (async () => {
    await pilotUser();
    const identity = { id: 7_460_001, login: "gate-pilot", email: "gate-pilot@users.noreply.github.com" };
    await authPool.query(
      `insert into account (id, "accountId", "providerId", "userId", "createdAt", "updatedAt")
       values ($1, $2, 'github', $3, now(), now())`,
      [`gh-${PILOT_ID}`, String(identity.id), PILOT_ID],
    );
    return identity;
  })());

/**
 * A GitHub sign-in that carries a signed authorization query, the way the sign-in page sends it: the provider resumes
 * the authorization on the callback with the session it has just made, while the request's own cookie is `cookie`.
 * @param {{ id: number, login: string, email: string }} identity @param {string} oauthQuery @param {string} [cookie]
 */
async function githubSignIn(identity, oauthQuery, cookie = "") {
  const start = await app.request("/api/auth/sign-in/social", {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ provider: "github", callbackURL: "/", oauth_query: oauthQuery }),
  });
  assert.equal(start.status, 200, await start.clone().text());
  const github = new URL((await start.json()).url);
  const code = randomUUID();
  githubGrants.set(code, identity);
  const stateCookie = start.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const res = await app.request(
    `/api/auth/callback/github?${new URLSearchParams({ code, state: github.searchParams.get("state") ?? "" })}`,
    { headers: { cookie: [cookie, stateCookie].filter(Boolean).join("; ") } },
  );
  const json = await res.json().catch(() => ({}));
  // The user of the session the sign-in made, read back from its cookie.
  const sessionToken = res.headers
    .getSetCookie()
    .find((c) => c.startsWith("better-auth.session_token="))
    ?.split(";")[0]
    .split("=")[1]
    .split(".")[0];
  const session = sessionToken
    ? (await authPool.query(`select "userId" from "session" where token = $1`, [sessionToken])).rows[0]
    : undefined;
  return { ...outcome(res.status, json.url ?? null), json, signedInAs: session?.userId ?? null };
}

test(
  "T5 authorize (GET and POST): the pilot pair reaches the consent page; another user or client is refused",
  opt,
  () =>
    atTime(WRITE_PHASE, async () => {
      await clients();
      const pilot = await pilotUser();
      const other = await authedUser({ githubLogin: PILOT_ID }); // a login equal to the pilot's id is not the id
      const before = await consentRows();
      for (const post of [false, true]) {
        const label = post ? "POST" : "GET";
        const ok = await authorize(pilot.cookie, CHATGPT, ALL, { post });
        assert.equal(
          ok.path,
          "/oauth/consent",
          `${label}: ${ok.status} ${ok.loc} ${JSON.stringify(ok.json)}`,
        );
        assert.equal(ok.params.get("scope"), ALL, label);
        assertRefusedRedirect(await authorize(other.cookie, CHATGPT, ALL, { post }), `${label} another user`);
        assertRefusedRedirect(
          await authorize(pilot.cookie, OTHER_CLIENT, ALL, { post }),
          `${label} another client`,
        );
        // The baseline is untouched for everyone.
        const baseline = await authorize(other.cookie, CHATGPT, "academy:progress.read", { post });
        assert.equal(baseline.path, "/oauth/consent", label);
      }
      // A redirect_uri the client did not register gets no redirect: a 400.
      const q = authorizeParams(CHATGPT, ALL);
      q.set("redirect_uri", "https://attacker.example/cb");
      const unregistered = await app.request(`/api/auth/oauth2/authorize?${q}`, {
        headers: { Cookie: other.cookie },
      });
      assert.equal(unregistered.status, 400);
      assert.equal((await unregistered.json()).error, "invalid_scope");
      assert.equal(unregistered.headers.get("location"), null);
      // Signed out, the request goes on to the sign-in page; what follows the sign-in is judged.
      const signedOut = await authorize("", CHATGPT, ALL);
      assert.equal(signedOut.path, "/login");
      assert.deepEqual(await consentRows(), before);
    }),
);

test(
  "T5 consent and continue: the pilot's signed query replayed by another user is refused, nothing written",
  opt,
  () =>
    atTime(WRITE_PHASE, async () => {
      await clients();
      const pilot = await pilotUser();
      const other = await authedUser({ githubLogin: "gate-other-consent" });
      const query = signedQuery(await authorize(pilot.cookie, CHATGPT, ALL));
      const before = await consentRows();

      const replay = await consent(other.cookie, query);
      assert.equal(replay.status, 200, JSON.stringify(replay.json));
      assertRefusedRedirect(replay, "consent replay");
      const resumed = await resume(other.cookie, query);
      assertRefusedRedirect(resumed, "continue replay");
      // The other two branches of /oauth2/continue re-dispatch authorize with the stored query as well.
      for (const branch of ["selected", "created"]) {
        const r = await postJson("/api/auth/oauth2/continue", other.cookie, {
          [branch]: true,
          oauth_query: query,
        });
        assertRefusedRedirect(r, `continue (${branch}) replay`);
      }
      assert.deepEqual(await consentRows(), before);

      // Narrowed on the consent page to the baseline, the same query grants the baseline only.
      const narrowed = await consent(other.cookie, query, { scope: "academy:progress.read" });
      assert.equal(narrowed.params.get("error"), null, JSON.stringify(narrowed.json));
      const rows = await authPool.query(`select scopes from "oauthConsent" where "userId" = $1`, [
        other.userId,
      ]);
      assert.deepEqual(rows.rows[0].scopes, ["academy:progress.read"]);
      // Declining always goes through, with the provider's own access_denied.
      const denied = await postJson("/api/auth/oauth2/consent", other.cookie, {
        accept: false,
        oauth_query: query,
      });
      assert.equal(denied.params.get("error"), "access_denied");

      // The pilot pair grants inside the window, through consent and through continue.
      const granted = await consent(pilot.cookie, query);
      assert.equal(granted.status, 200, JSON.stringify(granted.json));
      assert.ok(granted.params.get("code"), granted.loc);
      const signedOut = await authorize("", CHATGPT, ALL);
      const viaContinue = await resume(pilot.cookie, signedQuery(signedOut));
      assert.ok(viaContinue.params.get("code"), `${viaContinue.status} ${viaContinue.loc}`);
    }),
);

test(
  "T5 after the window: an existing practice consent issues nothing at any point",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    // Inside the window: a practice consent, a code not yet exchanged, and a refresh token. The read scope only, so that
    // after the window nothing but the window itself stands in the way (W would refuse the write scope on its own).
    const first = pkce();
    const a = await authorize(pilot.cookie, CHATGPT, OFFLINE_READ, { challenge: first.challenge });
    const granted = a.params.get("code") ? a : await consent(pilot.cookie, signedQuery(a));
    const tokens = await exchange(CHATGPT, granted.params.get("code"), first.verifier);
    assert.equal(tokens.status, 200, JSON.stringify(tokens.json));
    assert.ok(tokens.json.refresh_token);
    const pending = pkce();
    const issued = await authorize(pilot.cookie, CHATGPT, OFFLINE_READ, { challenge: pending.challenge });
    const pendingCode = issued.params.get("code");
    assert.ok(pendingCode, `covered by the consent, a code is issued at once: ${issued.loc}`);
    // The consent page shown to the pilot a minute before the window closes (a signed query lives ten minutes).
    const lateQuery = await atTime(WINDOW_END - 60_000, () => consentPageQuery(pilot.cookie, OFFLINE_READ));
    const before = await consentRows();
    const refreshRows = async () =>
      (await authPool.query(`select id, revoked from "oauthRefreshToken" order by id`)).rows;
    const refreshBefore = await refreshRows();

    // Accepted a minute after the window closed: refused by the consent point itself, before the provider writes the
    // consent row (its re-run of authorize would refuse too, but only after that write).
    await atTime(WINDOW_END + 60_000, async () => {
      assertRefusedRedirect(await consent(pilot.cookie, lateQuery), "consent by the pilot after the window");
    });
    assert.deepEqual(await consentRows(), before, "the consent row is untouched");

    await afterTheWindow(async () => {
      assertRefusedRedirect(await authorize(pilot.cookie, CHATGPT, OFFLINE_READ), "authorize GET");
      assertRefusedRedirect(
        await authorize(pilot.cookie, CHATGPT, OFFLINE_READ, { post: true }),
        "authorize POST",
      );
      // Signed out, the authorize goes on to the sign-in page; the continuation after it is judged: /oauth2/continue
      // only re-dispatches authorize with the stored query, and the authorize point refuses that re-run.
      const signedOut = await authorize("", CHATGPT, OFFLINE_READ);
      assert.equal(signedOut.path, "/login");
      assertRefusedRedirect(await resume(pilot.cookie, signedQuery(signedOut)), "continue");
      const code = await exchange(CHATGPT, pendingCode, pending.verifier);
      assert.equal(code.status, 400, JSON.stringify(code.json));
      assert.equal(code.json.error, "invalid_scope");
      assert.equal(code.headers.get("cache-control"), "no-store");
      const refresh = await token({
        grant_type: "refresh_token",
        refresh_token: tokens.json.refresh_token,
        client_id: CHATGPT,
        resource: RESOURCE,
      });
      assert.equal(refresh.status, 400, JSON.stringify(refresh.json));
      assert.equal(refresh.json.error, "invalid_scope");
      // The baseline still goes on after the window: a refresh narrowed to it, and a baseline authorize.
      const narrowed = await token({
        grant_type: "refresh_token",
        refresh_token: tokens.json.refresh_token,
        client_id: CHATGPT,
        resource: RESOURCE,
        scope: "academy:progress.read offline_access",
      });
      assert.equal(narrowed.status, 200, JSON.stringify(narrowed.json));
      assert.equal(narrowed.json.scope, "academy:progress.read offline_access");
    });
    // Nothing the refusals touched changed: the consent rows, and no refresh token rotated by them (only the narrowed
    // refresh rotated its own).
    assert.deepEqual(await consentRows(), before);
    const after = await refreshRows();
    assert.equal(
      after.filter((r) => r.revoked !== null).length,
      refreshBefore.filter((r) => r.revoked !== null).length + 1,
    );
  }),
);

test(
  "T5 code exchange and refresh carrying a practice scope for another user or client are refused",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    const other = await authedUser({ githubLogin: "gate-other-token" });
    // Baseline grants, then widened in the database the way a grant from before this check would look, consent
    // included, so that only this check stands between them and a token. Widened to the read scopes only, on the real
    // clock READ_PHASE (inside the window, before W): the pilot pair could be issued exactly this, so the write-phase rule cannot
    // be what refuses, and the user id and client id comparison is the deciding line at both token points.
    const cases = [
      { who: "another user", user: other, client: CHATGPT },
      { who: "another client", user: pilot, client: OTHER_CLIENT },
    ];
    for (const { who, user, client } of cases) {
      const p = pkce();
      const a = await authorize(user.cookie, client, "academy:progress.read offline_access", {
        challenge: p.challenge,
      });
      const g = a.params.get("code") ? a : await consent(user.cookie, signedQuery(a));
      const t = await exchange(client, g.params.get("code"), p.verifier);
      assert.equal(t.status, 200, `${who}: ${JSON.stringify(t.json)}`);
      await authPool.query(
        `update "oauthConsent" set scopes = $3::jsonb, "academyFence" = ${FENCE_SQL} where "userId" = $1 and "clientId" = $2`,
        [user.userId, client, JSON.stringify(OFFLINE_READ.split(" "))],
      );
      await authPool.query(`update "oauthRefreshToken" set scopes = $2::jsonb where token = $1`, [
        storedTokenId(t.json.refresh_token),
        JSON.stringify(OFFLINE_READ.split(" ")),
      ]);
      const p2 = pkce();
      const issued = await authorize(user.cookie, client, "academy:progress.read offline_access", {
        challenge: p2.challenge,
      });
      const code = issued.params.get("code");
      assert.ok(code, `${who}: ${issued.loc}`);
      const row = await authPool.query(`select value from "verification" where identifier = $1`, [
        storedTokenId(code),
      ]);
      const value = JSON.parse(row.rows[0].value);
      value.query.scope = OFFLINE_READ;
      await authPool.query(`update "verification" set value = $2 where identifier = $1`, [
        storedTokenId(code),
        JSON.stringify(value),
      ]);
      const before = await consentRows();
      const exchanged = await exchange(client, code, p2.verifier);
      assert.equal(exchanged.status, 400, `${who}: ${JSON.stringify(exchanged.json)}`);
      assert.equal(exchanged.json.error, "invalid_scope", who);
      const refreshed = await token({
        grant_type: "refresh_token",
        refresh_token: t.json.refresh_token,
        client_id: client,
        resource: RESOURCE,
      });
      assert.equal(refreshed.status, 400, `${who}: ${JSON.stringify(refreshed.json)}`);
      assert.equal(refreshed.json.error, "invalid_scope", who);
      assert.deepEqual(await consentRows(), before, who);
    }
  }),
);

test(
  "T5 a repeated scope or client_id is refused before it can reach the consent page",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    const other = await authedUser({ githubLogin: "gate-other-3" });
    for (const user of [pilot, other]) {
      const q = authorizeParams(CHATGPT, "academy:progress.read");
      q.append("scope", ALL);
      const res = await app.request(`/api/auth/oauth2/authorize?${q}`, { headers: { Cookie: user.cookie } });
      assert.equal(res.status, 400, res.headers.get("location") ?? "");
      assert.equal((await res.json()).error, "invalid_scope");
    }
    // A form body keeps the last value of a repeated key, for the provider and for this check alike.
    const posted = async (user, scopes) => {
      const form = authorizeParams(CHATGPT, undefined);
      for (const s of scopes) form.append("scope", s);
      return authorize(user.cookie, CHATGPT, undefined, { post: true, form });
    };
    assertRefusedRedirect(await posted(other, ["academy:progress.read", ALL]), "form, practice last");
    const last = await posted(other, [ALL, "academy:progress.read"]);
    assert.equal(last.path, "/oauth/consent", `${last.status} ${last.loc}`);
    assert.equal(last.params.get("scope"), "academy:progress.read");
  }),
);

test(
  "T5 a percent-encoded path does not slip past the gate",
  opt,
  inReadPhase(async () => {
    await clients();
    const other = await authedUser({ githubLogin: "gate-other-2" });
    // The router resolves no endpoint for it, so neither the provider nor the gate runs: a 404, not a consent page.
    const r = await authorize(other.cookie, CHATGPT, ALL, { path: "/api/auth/oauth2/%61uthorize" });
    assert.equal(r.status, 404, `${r.status} ${r.loc}`);
    assert.equal(r.loc ?? null, null);
  }),
);

test(
  "T5 a fetch-mode authorize is refused with the JSON form of the invalid_scope redirect",
  opt,
  inReadPhase(async () => {
    await clients();
    const other = await authedUser({ githubLogin: "gate-other-json" });
    const res = await app.request(`/api/auth/oauth2/authorize?${authorizeParams(CHATGPT, ALL)}`, {
      headers: { Cookie: other.cookie, "sec-fetch-mode": "cors" },
    });
    assert.equal(res.headers.get("location"), null);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.redirect, true, JSON.stringify(body));
    assertRefusedRedirect({ ...outcome(res.status, body.url), json: body }, "fetch mode");
  }),
);

test(
  "T5 a native client's loopback redirect_uri on another port gets the invalid_scope redirect as well",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    const other = await authedUser({ githubLogin: "gate-other-loopback" });
    const LOOPBACK = "http://127.0.0.1:5555/cb";
    const form = authorizeParams(CHATGPT, READ);
    form.set("redirect_uri", LOOPBACK);
    // The provider accepts the other port for this client (RFC 8252 section 7.3): the pilot pair goes on, to the
    // consent page or, with a stored consent covering it, straight to a code on that URI.
    const ok = await authorize(pilot.cookie, CHATGPT, undefined, { form });
    assert.equal(ok.params.get("error"), null, `${ok.status} ${ok.loc}`);
    assert.ok(
      ok.path === "/oauth/consent" || (ok.loc?.startsWith(`${LOOPBACK}?`) && ok.params.get("code")),
      `${ok.status} ${ok.loc}`,
    );
    const refused = await authorize(other.cookie, CHATGPT, undefined, { form });
    assert.equal(refused.loc?.split("?")[0], LOOPBACK, `${refused.status} ${refused.loc}`);
    assert.equal(refused.params.get("error"), "invalid_scope");
    assert.equal(refused.params.get("state"), "st");
    assert.equal(refused.params.get("code"), null);
    // Another path on the same host is not the registered URI: a 400, no redirect.
    form.set("redirect_uri", "http://127.0.0.1:5555/other");
    const unregistered = await authorize(other.cookie, CHATGPT, undefined, { form });
    assert.equal(unregistered.status, 400);
    assert.equal(unregistered.loc ?? null, null);
  }),
);

test(
  "T5 the authorize the provider resumes after a sign-in is judged with the session that sign-in made",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    const before = await consentRows();
    // Another user signs in, from a browser with no session and from one holding the pilot's: on the callback the
    // request's cookie is that old session or none, and only the session the sign-in made is the one to judge.
    let n = 0;
    for (const [label, cookie] of [
      ["no session cookie", ""],
      ["the pilot's session cookie", pilot.cookie],
    ]) {
      // The read scope, which the pilot's own session may have now: judged by that cookie, it would go on.
      const query = signedQuery(await authorize("", CHATGPT, READ));
      n += 1;
      const r = await githubSignIn(
        { id: 7_460_100 + n, login: `gate-signin-${n}`, email: `gate-signin-${n}@example.test` },
        query,
        cookie,
      );
      assert.ok(r.signedInAs, label);
      assert.notEqual(r.signedInAs, pilot.userId, label);
      assertRefusedRedirect(r, `sign-in as another user, ${label}`);
    }
    assert.deepEqual(await consentRows(), before);
  }),
);

test(
  "T5 the directory reviewer's email sign-in resumes no practice authorization, whatever session cookie it carries",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    // The reviewer as scripts/provision-reviewer.mjs leaves it: a verified email and a credential account.
    const password = randomBytes(24).toString("base64url");
    await authPool.query(
      `insert into "user" (id, name, email, "emailVerified") values ($1, 'Directory reviewer', $2, true)`,
      [REVIEWER_ID, REVIEWER_EMAIL],
    );
    await authPool.query(
      `insert into account (id, "accountId", "providerId", "userId", password, "updatedAt")
       values ($1, $1, 'credential', $1, $2, now())`,
      [REVIEWER_ID, await hashPassword(password)],
    );
    const before = await consentRows();
    for (const [label, cookie] of [
      ["no session cookie", ""],
      ["the pilot's session cookie", pilot.cookie],
    ]) {
      const query = signedQuery(await authorize("", CHATGPT, READ));
      const res = await app.request("/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE,
          "cf-connecting-ip": "192.0.2.46",
          ...(cookie ? { cookie } : {}),
        },
        body: JSON.stringify({ email: REVIEWER_EMAIL, password, oauth_query: query }),
      });
      const json = await res.json().catch(() => ({}));
      const sessionToken = res.headers
        .getSetCookie()
        .find((c) => c.startsWith("better-auth.session_token="))
        ?.split(";")[0]
        .split("=")[1]
        .split(".")[0];
      assert.ok(sessionToken, `${label}: ${res.status} ${JSON.stringify(json)}`);
      const signedInAs = (
        await authPool.query(`select "userId" from "session" where token = $1`, [sessionToken])
      ).rows[0]?.userId;
      assert.equal(signedInAs, REVIEWER_ID, label);
      assertRefusedRedirect({ ...outcome(res.status, json.url ?? null), json }, `reviewer sign-in, ${label}`);
    }
    assert.deepEqual(await consentRows(), before);
  }),
);

test(
  "T5 a sign-in by the pilot after the window resumes no authorization, though a consent covers it",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    // The pilot pair after the window, with a practice consent given inside it that covers the request.
    const a = await authorize(pilot.cookie, CHATGPT, OFFLINE_READ);
    if (!a.params.get("code")) await consent(pilot.cookie, signedQuery(a));
    const covered = await authorize(pilot.cookie, CHATGPT, OFFLINE_READ);
    assert.ok(covered.params.get("code"), `the consent covers it inside the window: ${covered.loc}`);
    const withConsent = await consentRows();
    await afterTheWindow(async () => {
      const query = signedQuery(await authorize("", CHATGPT, OFFLINE_READ));
      const r = await githubSignIn(await pilotGithub(), query);
      assert.equal(r.signedInAs, PILOT_ID);
      assertRefusedRedirect(r, "sign-in as the pilot after the window");
    });
    assert.deepEqual(await consentRows(), withConsent);
  }),
);

test(
  "T5 before W: the write scope is refused at every point, the read scope still goes on",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    // In the write phase: a consent, a refresh token and a pending code, all holding academy:practice.write, and the
    // consent page's signed query for it.
    const { tokens, issued, pending, query } = await atTime(WRITE_PHASE, async () => {
      const first = pkce();
      const a = await authorize(pilot.cookie, CHATGPT, OFFLINE_ALL, { challenge: first.challenge });
      const granted = a.params.get("code") ? a : await consent(pilot.cookie, signedQuery(a));
      const tokens = await exchange(CHATGPT, granted.params.get("code"), first.verifier);
      assert.equal(tokens.status, 200, JSON.stringify(tokens.json));
      assert.ok(tokens.json.scope.split(" ").includes("academy:practice.write"), tokens.json.scope);
      const pending = pkce();
      const issued = await authorize(pilot.cookie, CHATGPT, OFFLINE_ALL, { challenge: pending.challenge });
      assert.ok(issued.params.get("code"), issued.loc);
      return { tokens, issued, pending, query: await consentPageQuery(pilot.cookie, ALL) };
    });
    const before = await consentRows();

    // Inside the window, before W.
    for (const post of [false, true]) {
      assertRefusedRedirect(await authorize(pilot.cookie, CHATGPT, ALL, { post }), `authorize post=${post}`);
    }
    assertRefusedRedirect(await consent(pilot.cookie, query), "consent");
    const code = await exchange(CHATGPT, issued.params.get("code"), pending.verifier);
    assert.equal(code.status, 400, JSON.stringify(code.json));
    assert.equal(code.json.error, "invalid_scope");
    const refresh = await token({
      grant_type: "refresh_token",
      refresh_token: tokens.json.refresh_token,
      client_id: CHATGPT,
      resource: RESOURCE,
    });
    assert.equal(refresh.status, 400, JSON.stringify(refresh.json));
    assert.equal(refresh.json.error, "invalid_scope");
    assert.deepEqual(await consentRows(), before);
    // The read scope alone is inside its phase: the consent covers it, so a code is issued at once.
    const read = await authorize(pilot.cookie, CHATGPT, OFFLINE_READ);
    assert.ok(read.params.get("code"), `${read.status} ${read.loc}`);
  }),
);

test(
  "T7 with the fallback off, an authorize gains no practice scope, the pilot pair's included",
  opt,
  inReadPhase(async () => {
    await clients();
    const pilot = await pilotUser();
    // A scope-less request, as a GET query and as a POST form, is filled with the baseline: without the fill the
    // provider would go on with the client's registered scopes, the practice scopes among them.
    for (const { scope, post } of [
      { scope: "academy:progress.read", post: false },
      { scope: undefined, post: false },
      { scope: undefined, post: true },
      // Empty and whitespace-only are no scope named: the baseline, never the client's registered scopes.
      { scope: "", post: false },
      { scope: " ", post: false },
      { scope: "", post: true },
      { scope: " ", post: true },
    ]) {
      const r = await authorize(pilot.cookie, CHATGPT, scope, { post });
      // The scopes the request goes on with: those of the consent page's signed query, or those stored with a code
      // issued at once.
      const code = r.params.get("code");
      const granted = code
        ? JSON.parse(
            (
              await authPool.query(`select value from "verification" where identifier = $1`, [
                storedTokenId(code),
              ])
            ).rows[0].value,
          ).query.scope
        : r.params.get("scope");
      assert.equal(
        granted,
        scope?.trim() || "academy:progress.read offline_access",
        `${scope} post=${post}: ${r.loc}`,
      );
    }
  }),
);

test("the boot: with the latch on, one line per pilot value, its name and state, never its value", () => {
  const lines = bootWarnings.filter((l) => l.startsWith("[boot] ACADEMY_MCP_PILOT_"));
  assert.deepEqual(lines.sort(), [
    "[boot] ACADEMY_MCP_PILOT_CLAUDE_CLIENT: missing (unset or not synced)",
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
  /** @type {any} */
  const plugins = auth.options.plugins.map((p) => p.id);
  assert.ok(plugins.indexOf("academy-practice-scope") > plugins.indexOf("oauth-provider"), plugins.join(","));
});

test("the server's wiring: flags not exactly `on`, or READ without its mounts, give the pilot pair no practice scope", () => {
  const quiet = () => {};
  const READ = "academy:progress.read academy:practice.read";
  const judge = (env, scope) => {
    const { pilot, flags } = readPracticeScopeConfig(env, quiet);
    return allowsPracticeScopes(
      { scopes: scope.split(" "), userId: PILOT_ID, clientId: CHATGPT },
      { pilot, flags, now: new Date(WRITE_PHASE) },
    );
  };
  // The control: the same environment with every switch exactly `on` lets the pilot pair through.
  assert.equal(judge(process.env, ALL), true);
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
    assert.equal(judge(env, scope), false, `${name}=${JSON.stringify(value)}`);
  }
});

// R26 rows of T2 at the scope gate: the read phase needs the question list `loaded`, so with the list missing or
// invalid the pilot pair inside the window is refused `academy:practice.read` at authorize (invalid_scope), exactly
// as the server builds the gate (readPracticeScopeConfig with the boot list's state). Control: a gate that ignores
// the list state (practiceFlagsFromEnv without its `listState` condition); the missing and invalid rows then let the
// pilot pair through.
test("R26: with the question list missing or invalid, authorize gives the pilot pair no practice scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "academy-gate-list-"));
  try {
    const listFile = (/** @type {string | null} */ text) => {
      const file = join(dir, `${randomUUID()}.yaml`);
      if (text !== null) writeFileSync(file, text);
      return file;
    };
    const entry = `  - id: q-000000000000\n    disclosure: sha256:${"0".repeat(64)}\n`;
    /** @type {[string, string | null, "missing" | "invalid" | "loaded"][]} */
    const rows = [
      [
        "one entry (the control row)",
        `schema_version: 1\ncourse: ${PILOT_COURSE}\nquestions:\n${entry}`,
        "loaded",
      ],
      ["no file", null, "missing"],
      ["no entries", `schema_version: 1\ncourse: ${PILOT_COURSE}\nquestions: []\n`, "invalid"],
      ["another course", `schema_version: 1\ncourse: physical-ai\nquestions:\n${entry}`, "invalid"],
      ["unparsable", "schema_version: [1\n", "invalid"],
    ];
    for (const [label, text, state] of rows) {
      const list = loadPilotAllowlist(listFile(text));
      assert.equal(list.state, state, label);
      const config = readPracticeScopeConfig(process.env, () => {}, list);
      const hook = practiceScopePlugin({
        ...config,
        getUser: async () => ({ id: PILOT_ID }),
        getIssuer: () => "http://localhost:8080/api/auth",
        now: () => new Date(READ_PHASE),
      }).hooks.before[0];
      const ctx = {
        path: "/oauth2/authorize",
        method: "GET",
        query: {
          client_id: CHATGPT,
          redirect_uri: "http://127.0.0.1:9/cb",
          scope: "academy:progress.read academy:practice.read",
          state: "st",
        },
        headers: new Headers({ accept: "application/json" }),
        context: { options: { plugins: [] }, adapter: { findOne: async () => PRACTICE_CLIENT } },
      };
      const result = /** @type {any} */ (await hook.handler(ctx));
      if (state === "loaded") {
        assert.equal(result, undefined, `${label}: the pilot pair goes on`);
      } else {
        assert.equal(result?.redirect, true, label);
        assert.equal(new URL(result.url).searchParams.get("error"), "invalid_scope", label);
        assert.deepEqual(config.flags, { read: false, write: false }, label);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------------- the refusal log line

// Controls: drop a report() call in practice-gate.mjs (that point's rows fail), or put the user id or the redirect URI
// into refusalEntry (the secrets check fails).
test("every refusal writes one practice_scope_refused line with its point, reason and outcome, and nothing private", async () => {
  const USER = "u1-private-user-id";
  const pilot = readPilotConfig({ ...base, ACADEMY_MCP_PILOT_USER: USER });
  const SECRETS = [
    USER,
    "intruder-private-id",
    "the-code-value",
    "the-refresh-value",
    "127.0.0.1:9",
    "st-secret",
  ];
  const client = { redirectUris: ["http://127.0.0.1:9/cb"] };
  const down = async () => {
    throw new Error("db down");
  };
  /** @param {{ user?: string | null, getUser?: () => Promise<any>, flags?: any, now?: Date, config?: any }} [o] */
  const gate = ({
    user = USER,
    getUser,
    flags = { read: true, write: true },
    now = NOW,
    config = pilot,
  } = {}) => {
    /** @type {Record<string, unknown>[]} */
    const lines = [];
    const hook = practiceScopePlugin({
      pilot: config,
      flags,
      getUser: getUser ?? (async () => (user === null ? null : { id: user })),
      getIssuer: () => "http://localhost:8080/api/auth",
      now: () => now,
      log: (entry) => lines.push(entry),
    }).hooks.before[0];
    return { hook, lines };
  };
  /** @param {any} query @param {any} [findOne] */
  const authorize = (query, findOne = async () => client) => ({
    path: "/oauth2/authorize",
    method: "GET",
    query: { client_id: CHATGPT, redirect_uri: "http://127.0.0.1:9/cb", state: "st-secret", ...query },
    headers: new Headers(),
    context: { options: { plugins: [] }, adapter: { findOne } },
  });
  /** @param {string} oauthQuery @param {any} [findOne] */
  const consent = (oauthQuery, findOne = async () => client) => ({
    path: "/oauth2/consent",
    body: { accept: true, oauth_query: oauthQuery },
    headers: new Headers(),
    context: { options: { plugins: [] }, adapter: { findOne } },
  });
  const consentQuery = (/** @type {Record<string, string>} */ extra = {}) =>
    new URLSearchParams({
      client_id: CHATGPT,
      redirect_uri: "http://127.0.0.1:9/cb",
      scope: "academy:progress.read academy:practice.read",
      state: "st-secret",
      ...extra,
    }).toString();
  const refreshRow = { userId: "intruder-private-id", clientId: CHATGPT, scopes: ["academy:practice.read"] };
  /** @param {any} findOne */
  const token = (findOne) => ({
    path: "/oauth2/token",
    body: { grant_type: "refresh_token", refresh_token: "the-refresh-value" },
    headers: new Headers(),
    context: { adapter: { findOne }, internalAdapter: { findVerificationValue: findOne } },
  });
  const READ = "academy:progress.read academy:practice.read";
  const AFTER = new Date("2027-03-01T00:00:00Z");
  const BEFORE_W = new Date("2027-01-09T12:00:00Z");

  const cases = [
    // [label, gate options, ctx, expected entry (without level, msg)]
    [
      "authorize, another user",
      { user: "intruder-private-id" },
      authorize({ scope: READ }),
      {
        path: "/oauth2/authorize",
        code: "not_pilot",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "authorize, read off",
      { flags: { read: false, write: false } },
      authorize({ scope: READ }),
      {
        path: "/oauth2/authorize",
        code: "read_off",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      // A pilot value missing or invalid: every refusal says so, not outside_window.
      "authorize, pilot values invalid",
      {
        config: readPilotConfig({
          ...base,
          ACADEMY_MCP_PILOT_USER: USER,
          ACADEMY_MCP_PILOT_START: "not-a-day",
        }),
      },
      authorize({ scope: READ }),
      {
        path: "/oauth2/authorize",
        code: "pilot_invalid",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "authorize, after the window",
      { now: AFTER },
      authorize({ scope: READ }),
      {
        path: "/oauth2/authorize",
        code: "outside_window",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "authorize, write before W",
      { now: BEFORE_W },
      authorize({ scope: `${READ} academy:practice.write` }),
      {
        path: "/oauth2/authorize",
        code: "write_off",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read", "academy:practice.write"],
      },
    ],
    [
      "authorize, unregistered redirect",
      { user: "intruder-private-id" },
      authorize({ scope: READ }, async () => ({ redirectUris: ["https://elsewhere.example/cb"] })),
      {
        path: "/oauth2/authorize",
        code: "not_pilot",
        outcome: "bad_request",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "authorize, repeated scope",
      {},
      authorize({ scope: [READ, READ] }),
      { path: "/oauth2/authorize", code: "ambiguous_request", outcome: "bad_request", client: CHATGPT },
    ],
    [
      "authorize, unknown client",
      { user: "intruder-private-id" },
      authorize({ scope: READ, client_id: "some-operator-client" }),
      {
        path: "/oauth2/authorize",
        code: "not_pilot",
        outcome: "redirect",
        client: "unknown:len20",
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "authorize, session unreadable",
      { getUser: down },
      authorize({ scope: READ }),
      {
        path: "/oauth2/authorize",
        code: "session_unreadable",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "consent, another user",
      { user: "intruder-private-id" },
      consent(consentQuery()),
      {
        path: "/oauth2/consent",
        code: "not_pilot",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "consent, signed out",
      { user: null },
      consent(consentQuery()),
      {
        path: "/oauth2/consent",
        code: "signed_out",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "consent, session unreadable",
      { getUser: down },
      consent(consentQuery()),
      {
        path: "/oauth2/consent",
        code: "session_unreadable",
        outcome: "redirect",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "consent, client unreadable",
      {},
      // The first lookup (the registered scopes an empty query stands for) fails; the redirect's own lookup reads.
      consent(
        consentQuery({ scope: "" }),
        (() => {
          let calls = 0;
          return async () => {
            calls += 1;
            if (calls === 1) throw new Error("db down");
            return client;
          };
        })(),
      ),
      { path: "/oauth2/consent", code: "client_unreadable", outcome: "redirect", client: CHATGPT },
    ],
    [
      "consent, repeated client_id",
      {},
      consent(`${consentQuery()}&client_id=another`),
      { path: "/oauth2/consent", code: "ambiguous_request", outcome: "bad_request", client: "repeated" },
    ],
    [
      "token, another user's refresh token",
      {},
      token(async () => refreshRow),
      {
        path: "/oauth2/token",
        code: "not_pilot",
        outcome: "bad_request",
        client: CHATGPT,
        scopes: ["academy:practice.read"],
      },
    ],
    [
      "token, store unreadable",
      {},
      token(down),
      { path: "/oauth2/token", code: "store_unreadable", outcome: "unavailable", client: "unknown" },
    ],
    [
      // The body's client_id is the caller's unverified claim: never taken for the grant's client.
      "token, store unreadable, a client named in the body",
      {},
      {
        ...token(down),
        body: { grant_type: "refresh_token", refresh_token: "the-refresh-value", client_id: CHATGPT },
      },
      { path: "/oauth2/token", code: "store_unreadable", outcome: "unavailable", client: "unknown" },
    ],
  ];
  /**
   * How the gate answered, read from what it returned or threw: the outcome the line must name.
   * @param {() => Promise<any>} run
   */
  const answered = async (run) => {
    /** @type {any} */
    let result;
    try {
      result = await run();
    } catch (err) {
      const e = /** @type {any} */ (err);
      const location = new Headers(e?.headers).get("location");
      // A redirect is a 302 with the error in its Location; any other status carrying one is not.
      if (location && e?.statusCode !== 302) return `threw:${e?.statusCode}:location`;
      if (location) {
        const error = new URLSearchParams(
          location.includes("#") ? location.split("#")[1] : new URL(location).search,
        ).get("error");
        return error === "invalid_scope" ? "redirect" : `redirect:${error}`;
      }
      if (e?.statusCode === 400 && e?.body?.error === "invalid_scope") return "bad_request";
      if (e?.statusCode === 503 && e?.body?.error === "temporarily_unavailable") return "unavailable";
      return `threw:${e?.statusCode}:${e?.body?.error}`;
    }
    if (result?.redirect === true && new URL(result.url).searchParams.get("error") === "invalid_scope") {
      return "redirect";
    }
    return `returned:${JSON.stringify(result)}`;
  };
  for (const [label, options, ctx, expected] of /** @type {any[]} */ (cases)) {
    const { hook, lines } = gate(options);
    // The answer itself is the one the line names: a refusal that logs but goes on, or answers with another status,
    // fails here.
    assert.equal(await answered(() => hook.handler(ctx)), expected.outcome, label);
    assert.deepEqual(lines, [{ level: "warn", msg: "practice_scope_refused", ...expected }], label);
    // Every line passes the fixed-key writer, and says nothing private.
    const line = formatLogLine(lines[0]);
    for (const secret of SECRETS) assert.equal(line.includes(secret), false, `${label}: ${secret}`);
    // Nothing is lost on the way to the line either.
    assert.deepEqual(JSON.parse(line), { level: "warn", msg: "practice_scope_refused", ...expected }, label);
  }

  // A request that goes on writes nothing: the pilot's own read, a baseline request, a declined consent.
  for (const [label, ctx] of /** @type {Array<[string, any]>} */ ([
    ["the pilot's authorize", authorize({ scope: READ })],
    ["a baseline authorize", authorize({ scope: "academy:progress.read" })],
    ["the pilot's consent", consent(consentQuery())],
    [
      "a declined consent",
      { ...consent(consentQuery()), body: { accept: false, oauth_query: consentQuery() } },
    ],
  ])) {
    const { hook, lines } = gate();
    await hook.handler(ctx);
    assert.deepEqual(lines, [], label);
  }

  // A log writer that throws never changes the answer.
  const throwing = practiceScopePlugin({
    pilot,
    flags: { read: true, write: true },
    getUser: async () => ({ id: "intruder-private-id" }),
    getIssuer: () => "http://localhost:8080/api/auth",
    now: () => NOW,
    log: () => {
      throw new Error("log down");
    },
  }).hooks.before[0];
  await assert.rejects(
    () => throwing.handler(authorize({ scope: READ })),
    (/** @type {any} */ err) =>
      err.statusCode === 302 &&
      new URL(new Headers(err.headers).get("location") ?? "x:").searchParams.get("error") === "invalid_scope",
  );
});

test("the refusal reason agrees with the decision, and its entry keeps to fixed vocabularies", () => {
  const pilot = readPilotConfig(base);
  for (const scope of ["academy:progress.read", "academy:practice.read", "academy:practice.write"]) {
    for (const userId of ["u1", "u2"]) {
      for (const now of [NOW, new Date("2027-01-09T12:00:00Z"), new Date("2027-03-01T00:00:00Z")]) {
        for (const flags of [
          { read: true, write: true },
          { read: true, write: false },
          { read: false, write: false },
        ]) {
          const request = { scopes: scope.split(" "), userId, clientId: CHATGPT };
          const reason = practiceRefusalReason(request, { pilot, flags, now });
          // The expected decision is spelled out: comparing the two functions alone passes a shared regression.
          const afterWindow = now.getUTCMonth() === 2;
          const writable = flags.write && now === NOW;
          let expected = null;
          if (scope !== "academy:progress.read") {
            if (!flags.read) expected = "read_off";
            else if (afterWindow) expected = "outside_window";
            else if (userId !== "u1") expected = "not_pilot";
            else if (scope === "academy:practice.write" && !writable) expected = "write_off";
          }
          assert.equal(reason, expected, `${scope} ${userId} ${now.toISOString()} ${JSON.stringify(flags)}`);
          assert.equal(reason === null, allowsPracticeScopes(request, { pilot, flags, now }), scope);
          if (reason !== null) assert.ok(REFUSAL_REASONS.includes(reason), reason);
        }
      }
    }
  }
  const entry = refusalEntry({
    path: "/elsewhere",
    reason: "made-up",
    outcome: "bad_request",
    scopes: ["academy:practice.write", "invented:scope", "academy:practice.write"],
    clientId: "https://example.com/private-client.json",
  });
  assert.deepEqual(entry, {
    level: "warn",
    msg: "practice_scope_refused",
    path: "other",
    code: "other",
    outcome: "bad_request",
    client: "unknown-url:len39",
    scopes: ["academy:practice.write"],
  });
});
