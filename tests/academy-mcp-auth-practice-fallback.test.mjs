import "./helpers/client-dist-fixture.mjs";
import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { bootLoadedAllowlistFixture } from "./helpers/pilot-allowlist-fixture.mjs";
import { practiceFallbackFromEnv, storedTokenId } from "../server/academy/practice-gate.mjs";
import { DAY } from "../server/academy/pilot-config.mjs";

// T7 (issue #746, R16): the consent-request fallback. With ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK exactly `on`, an
// authorize of the pilot pair gains academy:practice.read inside the window, and academy:practice.write only once
// the stored consent holds the read scope and the write phase is effective. Nobody else gains anything. With the flag
// off nothing is added (tests/academy-mcp-auth-practice-gate.test.mjs boots that way). Every real-provider case runs
// on a pinned clock (Date only), never the real one, so a run that crosses UTC midnight decides nothing differently:
// READ_PHASE (today, before W), WRITE_PHASE, or past the window.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
const PILOT_ID = randomUUID();
const TODAY = new Date().toISOString().slice(0, 10);
const START = Date.parse(`${TODAY}T00:00:00.000Z`);
const TOMORROW = new Date(START + DAY).toISOString().slice(0, 10);
const CHATGPT = "https://chatgpt.com/oauth/client.json";
Object.assign(process.env, {
  ACADEMY_MCP: "on",
  ACADEMY_MCP_AUTH: "on",
  ACADEMY_PRACTICE_SCOPES: "on",
  ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK: "on",
  // Today is the read phase; the write phase starts tomorrow.
  ACADEMY_MCP_PILOT_START: TODAY,
  ACADEMY_MCP_PILOT_WRITE_FROM: TOMORROW,
  ACADEMY_MCP_PILOT_USER: PILOT_ID,
  ACADEMY_MCP_PILOT_CLIENT: CHATGPT,
  ACADEMY_MCP_SESSION_READ: "on",
  ACADEMY_MCP_SESSION_WRITE: "on",
  ACADEMY_SESSIONS: "on",
  PUBLIC_BASE_URL: "http://localhost:8080",
  BETTER_AUTH_URL: "http://localhost:8080",
  ACADEMY_MCP_GENERATED_DIR: writeGeneratedFixture(),
});

// The read phase needs the question list `loaded` (R26): boot this process on a fixture list before server/auth.mjs
// builds the scope gate.
bootLoadedAllowlistFixture();
const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser, oauthResourceSeeded } = await import("./helpers/auth-test-helper.mjs");

after(async () => {
  mock.timers.reset();
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false, timeout: 60_000 };

const BASE = "http://localhost:8080";
const RESOURCE = `${BASE}/mcp/me`;
const REDIRECT = "http://127.0.0.1:9/cb";
const OTHER_CLIENT = "fallback-operator-client";
const PROGRESS = "academy:progress.read";
const READ = "academy:practice.read";
const WRITE = "academy:practice.write";
const READ_PHASE = START + 12 * 3_600_000;
const WRITE_PHASE = START + DAY + 3_600_000;
const AFTER_WINDOW = START + 30 * DAY + 3_600_000;

async function createClient(clientId) {
  await oauthResourceSeeded();
  await authPool.query(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent",
       "requirePKCE", scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt")
     values ($1, $1, $2, 'none', false, true, $3, '["authorization_code","refresh_token"]', '["code"]', now(), now())`,
    [clientId, JSON.stringify([REDIRECT]), JSON.stringify([PROGRESS, READ, WRITE, "offline_access"])],
  );
  await authPool.query(
    `insert into "oauthClientResource" (id, "clientId", "resourceId", "createdAt") values ($1, $2, $3, now())`,
    [`cr-${clientId}`, clientId, RESOURCE],
  );
}
let setupOnce;
const setup = () =>
  (setupOnce ??= (async () => {
    await createClient(CHATGPT);
    await createClient(OTHER_CLIENT);
    const pilot = await authedUser({ githubLogin: "fallback-pilot", userId: PILOT_ID });
    const other = await authedUser({ githubLogin: "fallback-other" });
    // Sessions outlive every clock move below.
    await authPool.query(`update "session" set "expiresAt" = $1`, [new Date(AFTER_WINDOW + 365 * DAY)]);
    return { pilot, other };
  })());

/**
 * The authorize as the host sends it: progress only, as a GET query or (post) a POST form. Returns where it lands and
 * the scopes it carries.
 */
async function authorize(cookie, clientId = CHATGPT, { post = false, prompt = undefined } = {}) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: PROGRESS,
    state: "st",
    resource: RESOURCE,
    code_challenge: createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url"),
    code_challenge_method: "S256",
  });
  if (prompt) q.set("prompt", prompt);
  const res = post
    ? await app.request("/api/auth/oauth2/authorize", {
        method: "POST",
        headers: { Cookie: cookie, Origin: BASE, "content-type": "application/x-www-form-urlencoded" },
        body: q.toString(),
      })
    : await app.request(`/api/auth/oauth2/authorize?${q}`, { headers: { Cookie: cookie } });
  const loc =
    res.headers.get("location") ??
    (
      await res
        .clone()
        .json()
        .catch(() => ({}))
    ).url ??
    "";
  const url = new URL(loc, BASE);
  const code = url.searchParams.get("code");
  // A code carries the scopes stored with it; the consent page carries them in its signed query.
  const scope = code
    ? JSON.parse(
        (
          await authPool.query(`select value from "verification" where identifier = $1`, [
            storedTokenId(code),
          ])
        ).rows[0].value,
      ).query.scope
    : url.searchParams.get("scope");
  return { status: res.status, loc, path: url.pathname, code, scope, query: url.search.slice(1) };
}
async function consent(cookie, query, extra = {}) {
  const res = await app.request("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { Cookie: cookie, Origin: BASE, "content-type": "application/json" },
    body: JSON.stringify({ accept: true, oauth_query: query, ...extra }),
  });
  const json = await res.json();
  assert.equal(res.status, 200, JSON.stringify(json));
  return new URL(json.url, BASE);
}
const storedScopes = async (userId, clientId = CHATGPT) =>
  (
    await authPool.query(`select scopes from "oauthConsent" where "userId" = $1 and "clientId" = $2`, [
      userId,
      clientId,
    ])
  ).rows[0]?.scopes ?? null;
/** @type {number | null} */
let pinnedAt = null;
/** Pins the clock (Date only) to `ms` for fn; nested, it returns to the outer pin afterwards. */
async function at(ms, fn) {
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
const inReadPhase = (/** @type {() => Promise<void>} */ fn) => () => at(READ_PHASE, fn);

test("T7 the flag counts only as exactly `on`", () => {
  assert.equal(practiceFallbackFromEnv({ ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK: "on" }), true);
  for (const v of [undefined, "", "ON", "On", " on", "on ", "true", "1"]) {
    assert.equal(practiceFallbackFromEnv({ ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK: v }), false, String(v));
  }
});

test(
  "T7 nobody but the pilot pair gains a scope",
  opt,
  inReadPhase(async () => {
    const { pilot, other } = await setup();
    for (const { label, r } of [
      { label: "another user", r: await authorize(other.cookie) },
      { label: "another client", r: await authorize(pilot.cookie, OTHER_CLIENT) },
    ]) {
      assert.equal(r.path, "/oauth/consent", `${label}: ${r.loc}`);
      assert.equal(r.scope, PROGRESS, label);
    }
    await at(WRITE_PHASE, async () => {
      assert.equal((await authorize(other.cookie)).scope, PROGRESS);
    });
  }),
);

test("T7 practice.write only after a stored read grant and in the write phase", opt, async () => {
  const { pilot } = await setup();
  // Write phase, nothing stored yet: the read scope only.
  const first = await at(WRITE_PHASE, async () => {
    const r = await authorize(pilot.cookie);
    assert.equal(r.path, "/oauth/consent", r.loc);
    assert.equal(r.scope, `${PROGRESS} ${READ}`);
    // Granting it finishes the flow: the re-run after the consent page adds nothing more.
    const done = await consent(pilot.cookie, r.query);
    assert.ok(done.searchParams.get("code"), done.toString());
    return r;
  });
  assert.ok(first);
  assert.deepEqual(await storedScopes(PILOT_ID), [PROGRESS, READ]);

  // Read phase (today, before W): the stored read grant is not enough, the phase is not the write phase.
  await at(READ_PHASE, async () => {
    const read = await authorize(pilot.cookie);
    assert.ok(read.code, `covered by the stored consent, a code at once: ${read.loc}`);
    assert.equal(read.scope, `${PROGRESS} ${READ}`);
  });

  // Write phase with the read grant stored: the write scope is asked for, on the consent page.
  await at(WRITE_PHASE, async () => {
    const r = await authorize(pilot.cookie);
    assert.equal(r.path, "/oauth/consent", r.loc);
    assert.equal(r.scope, `${PROGRESS} ${READ} ${WRITE}`);
    const done = await consent(pilot.cookie, r.query);
    assert.ok(done.searchParams.get("code"), done.toString());
  });
  assert.deepEqual(await storedScopes(PILOT_ID), [PROGRESS, READ, WRITE]);
});

test("T7 outside the window the pilot pair gains nothing either", opt, async () => {
  const { pilot } = await setup();
  await at(AFTER_WINDOW, async () => {
    const r = await authorize(pilot.cookie);
    assert.equal(r.scope, PROGRESS, r.loc);
    assert.equal(new URL(r.loc, BASE).searchParams.get("error"), null, r.loc);
  });
});

test(
  "T7 a POST-form authorize gains the read scope as the query form does, and only for the pilot pair",
  opt,
  inReadPhase(async () => {
    const { pilot, other } = await setup();
    // Inside the window before W: the pilot pair gains the read scope whatever is stored.
    const r = await authorize(pilot.cookie, CHATGPT, { post: true });
    assert.equal(r.scope, `${PROGRESS} ${READ}`, r.loc);
    for (const { label, cookie, client } of [
      { label: "another user", cookie: other.cookie, client: CHATGPT },
      { label: "another client", cookie: pilot.cookie, client: OTHER_CLIENT },
    ]) {
      const o = await authorize(cookie, client, { post: true });
      assert.equal(o.scope, PROGRESS, `${label}: ${o.loc}`);
    }
  }),
);

test(
  "T7 a prompt=none authorize gains nothing: the pilot's silent re-authorization gets the code it would have",
  opt,
  inReadPhase(async () => {
    const { pilot } = await setup();
    // The pilot narrows the consent page (forced, so that an earlier grant cannot skip it) to the baseline, so the
    // stored consent lacks the read scope.
    const page = await authorize(pilot.cookie, CHATGPT, { prompt: "consent" });
    assert.equal(page.scope, `${PROGRESS} ${READ}`, page.loc);
    const done = await consent(pilot.cookie, page.query, { scope: PROGRESS });
    assert.ok(done.searchParams.get("code"), done.toString());
    assert.deepEqual(await storedScopes(PILOT_ID), [PROGRESS]);
    // A prompt=none request is no consent request: the fallback adds nothing, and the stored consent covers it.
    for (const post of [false, true]) {
      const silent = await authorize(pilot.cookie, CHATGPT, { post, prompt: "none" });
      assert.equal(new URL(silent.loc, BASE).searchParams.get("error"), null, `post=${post}: ${silent.loc}`);
      assert.ok(silent.code, `post=${post}: ${silent.loc}`);
      assert.equal(silent.scope, PROGRESS, `post=${post}`);
    }
    // Without prompt=none the fallback still asks for the read scope on the consent page.
    assert.equal((await authorize(pilot.cookie)).scope, `${PROGRESS} ${READ}`);
  }),
);
