import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// The pilot kit (scripts/lib/mcp-personal-pilot.mjs) against the real app on a
// throwaway database, with the real provider minting the tokens. Green on a
// converged deployment AND red on deliberate faults (a revoked grant, a wrong
// token), so the smoke and the soak can fail.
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
const { BASE, OFFLINE_SCOPE, makeFlow } = await import("./helpers/mcp-oauth-flow.mjs");
const kit = await import("../scripts/lib/mcp-personal-pilot.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });

let ip = 0;
/** The kit's fetch, served by the app in-process (a fresh address keeps limiters apart). */
const f = /** @type {typeof fetch} */ (
  (url, init = {}) => {
    const u = new URL(String(url));
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", `198.51.100.${(ip++ % 250) + 1}`);
    return app.request(u.pathname + u.search, { ...init, headers });
  }
);

async function learner(label, scope = OFFLINE_SCOPE) {
  const u = await authedUser({ githubLogin: label });
  const clientId = `${label}-client`;
  await flow.createClient(clientId);
  const t = await flow.fullFlow(u.cookie, clientId, scope);
  return {
    ...u,
    clientId,
    token: t.access_token,
    refresh: t.refresh_token,
    expiresIn: (t.expires_in ?? 900) * 1000,
  };
}

test("unauthenticated smoke (flag on) passes on a converged deployment", opt, async () => {
  const checks = await kit.checkUnauthenticated({ base: BASE, fetch: f, expect: "on" });
  assert.deepEqual(
    checks.filter((c) => !c.ok),
    [],
  );
  assert.ok(checks.length >= 6);
});

test("the flag-off baseline FAILS against a flag-on deployment", opt, async () => {
  const checks = await kit.checkUnauthenticated({ base: BASE, fetch: f, expect: "off" });
  assert.ok(
    checks.some((c) => !c.ok),
    "an exposed personal surface must be red",
  );
});

test("an unreachable server fails every personal check", async () => {
  const dead = /** @type {any} */ (async () => Promise.reject(new Error("ECONNREFUSED")));
  const checks = await kit.checkUnauthenticated({ base: BASE, fetch: dead, expect: "on" });
  assert.ok(
    checks.every((c) => !c.ok),
    JSON.stringify(checks),
  );
  assert.equal(
    kit.report([], () => {}),
    false,
    "no checks is not a pass",
  );
});

test("authenticated smoke passes for a synthetic learner", opt, async () => {
  const u = await learner("kit-auth");
  const courseId = await kit.discoverCourse({ base: BASE, fetch: f });
  assert.equal(typeof courseId, "string");
  const checks = await kit.checkAuthenticated({ base: BASE, fetch: f, token: u.token, courseId });
  assert.deepEqual(
    checks.filter((c) => !c.ok),
    [],
  );
});

test("authenticated smoke fails with a wrong token and after revocation", opt, async () => {
  const courseId = await kit.discoverCourse({ base: BASE, fetch: f });
  const wrong = await kit.checkAuthenticated({ base: BASE, fetch: f, token: "garbage", courseId });
  assert.ok(wrong.some((c) => !c.ok));
  const u = await learner("kit-revoked");
  await authPool.query(`delete from "oauthConsent" where "userId" = $1`, [u.userId]);
  const revoked = await kit.checkAuthenticated({ base: BASE, fetch: f, token: u.token, courseId });
  assert.ok(
    revoked.some((c) => !c.ok),
    "a revoked grant must turn the smoke red",
  );
});

test("soak with refresh and rotation passes; the old refresh token dies", opt, async () => {
  const u = await learner("kit-soak");
  const courseId = await kit.discoverCourse({ base: BASE, fetch: f });
  let clock = 0;
  const r = await kit.soak({
    base: BASE,
    fetch: f,
    clientId: u.clientId,
    refreshToken: u.refresh,
    courseId,
    durationMs: 3_000_000,
    intervalMs: 600_000,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  });
  assert.equal(r.pass, true, JSON.stringify(r));
  assert.ok(r.inRunRefreshes >= 1 && r.refreshes >= 2 && r.calls === 5 && r.ok === 5);
  assert.ok(!JSON.stringify(r).includes(u.refresh), "no secret in the result");
  const old = await kit.refreshAccess({
    base: BASE,
    fetch: f,
    clientId: u.clientId,
    refreshToken: u.refresh,
  });
  assert.equal(old.ok, false, "a rotated refresh token is not reusable");
});

test("soak fails when the grant is revoked mid-run", opt, async () => {
  const u = await learner("kit-soak-revoked");
  const courseId = await kit.discoverCourse({ base: BASE, fetch: f });
  let clock = 0;
  let ticks = 0;
  const r = await kit.soak({
    base: BASE,
    fetch: f,
    clientId: u.clientId,
    refreshToken: u.refresh,
    courseId,
    durationMs: 3_000_000,
    intervalMs: 600_000,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      if (++ticks === 2) await authPool.query(`delete from "oauthConsent" where "userId" = $1`, [u.userId]);
    },
  });
  assert.equal(r.pass, false, JSON.stringify(r));
  assert.ok(r.refreshFailures > 0 || Object.keys(r.failures).length > 0);
});

test("soak with no calls or an unreachable server is a fail, not a pass", async () => {
  const dead = /** @type {any} */ (async () => Promise.reject(new Error("down")));
  let clock = 0;
  const r = await kit.soak({
    base: BASE,
    fetch: dead,
    clientId: "c",
    refreshToken: "r",
    courseId: "x",
    durationMs: 100,
    intervalMs: 50,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
  });
  assert.equal(r.pass, false);
});
