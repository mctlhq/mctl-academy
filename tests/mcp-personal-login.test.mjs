import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// The pilot login helper (scripts/lib/mcp-personal-login.mjs): the loopback callback
// server, the token file, and a whole PKCE login against the real app on a throwaway
// database, with this test playing the browser. No cookie or token leaves the process.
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
const { authedUser, oauthResourceSeeded } = await import("./helpers/auth-test-helper.mjs");
const { BASE, RESOURCE, OFFLINE_SCOPE, makeFlow } = await import("./helpers/mcp-oauth-flow.mjs");
const login = await import("../scripts/lib/mcp-personal-login.mjs");
const kit = await import("../scripts/lib/mcp-personal-pilot.mjs");

const tmp = mkdtempSync(join(tmpdir(), "academy-login-"));
after(async () => {
  rmSync(tmp, { recursive: true, force: true });
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false };
const flow = makeFlow({ app, authPool });

let ip = 0;
const inproc = /** @type {typeof fetch} */ (
  (url, init = {}) => {
    const u = new URL(String(url));
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", `198.51.100.${(ip++ % 250) + 1}`);
    return app.request(u.pathname + u.search, { ...init, headers });
  }
);

test("callback server: loopback only, state checked, first valid callback wins, errors are fixed codes", async () => {
  const s = login.startCallbackServer({ port: 0, path: "/callback", state: "good-state", timeoutMs: 5000 });
  const port = await s.listening;
  const url = (p, q) => `http://127.0.0.1:${port}${p}?${q}`;
  assert.equal((await fetch(url("/elsewhere", "state=good-state&code=c1"))).status, 404);
  assert.equal((await fetch(url("/callback", "state=bad&code=c1"))).status, 400);
  assert.equal((await fetch(url("/callback", "state=good-state"))).status, 400);
  const ok = await fetch(url("/callback", "state=good-state&code=the-code"));
  assert.equal(ok.status, 200);
  assert.ok(!(await ok.text()).includes("the-code"), "the page never echoes the code");
  assert.deepEqual(await s.result, { code: "the-code" });
});

test("callback server: a provider error or a timeout rejects with a fixed code", async () => {
  const a = login.startCallbackServer({ port: 0, path: "/callback", state: "st", timeoutMs: 5000 });
  const port = await a.listening;
  await fetch(
    `http://127.0.0.1:${port}/callback?state=st&error=access_denied&error_description=secret-looking`,
  );
  await assert.rejects(a.result, (/** @type {Error} */ e) => e.message === "authorization_refused");
  const b = login.startCallbackServer({ port: 0, path: "/callback", state: "st", timeoutMs: 30 });
  await b.listening;
  await assert.rejects(b.result, (/** @type {Error} */ e) => e.message === "login_timeout");
});

test("token file: 0600 in a 0700 directory, refuses open permissions and symlinks, rotation replaces it", () => {
  const dir = join(tmp, "cfg");
  const file = join(dir, "t.json");
  const t = { base: "http://x", clientId: "c", accessToken: "a1", refreshToken: "r1", expiresAt: 1 };
  login.writeTokenFile(file, t);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.deepEqual(login.readTokenFile(file), t);
  login.writeTokenFile(file, { ...t, refreshToken: "r2" });
  assert.equal(login.readTokenFile(file).refreshToken, "r2");
  chmodSync(file, 0o644);
  assert.throws(() => login.readTokenFile(file), /permissions_too_open/);
  chmodSync(file, 0o600);
  const link = join(dir, "link.json");
  symlinkSync(file, link);
  assert.throws(() => login.readTokenFile(link), /symlink/);
  assert.throws(() => login.writeTokenFile(link, t), /symlink/);
  writeFileSync(join(dir, "bad.json"), "{}", { mode: 0o600 });
  assert.throws(() => login.readTokenFile(join(dir, "bad.json")), /malformed/);
  assert.ok(!existsSync(`${file}.${process.pid}.tmp`));
});

test("token file: a directory that others can access is refused, nothing is written", () => {
  const open = join(tmp, "open-dir");
  mkdirSync(open, { mode: 0o755 });
  chmodSync(open, 0o755);
  const t = { base: "http://x", clientId: "c", accessToken: "a", refreshToken: "r", expiresAt: 1 };
  assert.throws(() => login.writeTokenFile(join(open, "t.json"), t), /token_dir_permissions_too_open/);
  assert.ok(!existsSync(join(open, "t.json")));
});

test("soak: a failing token persist is counted, not hidden, and does not fail the run", async () => {
  const refreshes = [];
  const f = /** @type {typeof fetch} */ (
    async (url) => {
      if (String(url).endsWith("/api/auth/oauth2/token")) {
        refreshes.push(1);
        return new Response(JSON.stringify({ access_token: "a2", refresh_token: "r2", expires_in: 900 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent: { ok: true } } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }
  );
  const r = await kit.soak({
    base: "http://x",
    fetch: f,
    clientId: "c",
    refreshToken: "r1",
    courseId: "course-one",
    durationMs: 1,
    intervalMs: 1,
    sleep: async () => {},
    onRotate: () => {
      throw new Error("disk full");
    },
  });
  assert.equal(refreshes.length, 1);
  assert.equal(r.persistFailures, 1);
  assert.equal(r.refreshFailures, 0);
});

test(
  "a whole PKCE login against the real provider, then the authenticated smoke and a rotating refresh",
  opt,
  async () => {
    const u = await authedUser({ githubLogin: "login-pilot" });
    const clientId = "login-pilot-client";
    // A real helper run picks its own state; here the state is fixed so the test can be the browser.
    const state = "login-state-123";
    const server = login.startCallbackServer({ port: 0, path: "/callback", state, timeoutMs: 10000 });
    const port = await server.listening;
    const redirectUri = `http://127.0.0.1:${port}/callback`;
    await oauthResourceSeeded();
    await authPool.query(
      `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent",
       "requirePKCE", scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt")
     values ($1, $1, $2, 'none', false, true, $3, '["authorization_code","refresh_token"]', '["code"]', now(), now())`,
      [clientId, JSON.stringify([redirectUri]), JSON.stringify(OFFLINE_SCOPE.split(" "))],
    );
    await authPool.query(
      `insert into "oauthClientResource" (id, "clientId", "resourceId", "createdAt") values ($1, $2, $3, now())`,
      [`cr-${clientId}`, clientId, RESOURCE],
    );

    const { verifier, challenge } = login.makePkce();
    const authorizeUrl = new URL(
      login.buildAuthorizeUrl({ base: BASE, clientId, redirectUri, challenge, state }),
    );
    assert.equal(authorizeUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorizeUrl.searchParams.get("resource"), RESOURCE);
    assert.equal(authorizeUrl.searchParams.get("scope"), login.LOGIN_SCOPE);
    assert.ok(!authorizeUrl.search.includes(verifier), "the verifier is never in the URL");

    // The browser: sign in (cookie), consent, then the redirect to the loopback callback.
    const a = await flow.authorizeWithConsent(u.cookie, clientId, {
      redirect_uri: redirectUri,
      scope: login.LOGIN_SCOPE,
      state,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    assert.ok(a.loc?.startsWith(redirectUri), a.loc);
    await fetch(a.loc);
    const { code } = await server.result;

    const t = await login.exchangeCode({ base: BASE, fetch: inproc, clientId, redirectUri, code, verifier });
    assert.ok(t.refreshToken, "offline_access yields a refresh token");

    const file = join(tmp, "pilot", "tokens.json");
    login.writeTokenFile(file, {
      base: BASE,
      clientId,
      accessToken: t.accessToken,
      refreshToken: t.refreshToken,
      expiresAt: Date.now() + t.expiresInMs,
    });
    const stored = login.readTokenFile(file);
    const courseId = await kit.discoverCourse({ base: BASE, fetch: inproc });
    const checks = await kit.checkAuthenticated({
      base: BASE,
      fetch: inproc,
      token: stored.accessToken,
      courseId,
    });
    assert.deepEqual(
      checks.filter((c) => !c.ok),
      [],
    );

    // Soak with the stored refresh token: the rotated pair is handed to onRotate, the old one is dead.
    const rotated = [];
    const r = await kit.soak({
      base: BASE,
      fetch: inproc,
      clientId,
      refreshToken: stored.refreshToken,
      courseId,
      durationMs: 1,
      intervalMs: 1,
      sleep: async () => {},
      onRotate: (x) => rotated.push(x),
    });
    assert.equal(r.refreshFailures, 0);
    assert.equal(rotated.length, 1);
    assert.notEqual(rotated[0].refreshToken, stored.refreshToken);
    const reuse = await kit.refreshAccess({
      base: BASE,
      fetch: inproc,
      clientId,
      refreshToken: stored.refreshToken,
    });
    assert.equal(reuse.ok, false, "the pre-rotation refresh token no longer works");
    // Replaying the code is refused with a fixed code (the provider also revokes what it issued).
    await assert.rejects(
      login.exchangeCode({ base: BASE, fetch: inproc, clientId, redirectUri, code, verifier }),
      (/** @type {Error} */ e) => /^token_exchange_failed_4\d\d$/.test(e.message),
      "a code is single use, and the error is a fixed code",
    );
  },
);
