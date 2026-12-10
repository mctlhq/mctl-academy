import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// ACADEMY_MCP_DCR=on together with the practice latch (ACADEMY_PRACTICE_SCOPES=on): a dynamic client is never the
// pilot's (its id is no CIMD URL), so it can neither register nor be granted a practice scope.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_MCP_DCR = "on";
process.env.ACADEMY_PRACTICE_SCOPES = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = () => {};

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { OFFLINE_SCOPE, SCOPE, makeFlow, pkce } = await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false, timeout: 60_000 };
const flow = makeFlow({ app, authPool });
const PORTAL = "https://mcp.mctl.ai/servers-callback";

async function register(extra = {}) {
  const res = await app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": flow.nextIp() },
    body: JSON.stringify({ redirect_uris: [PORTAL], token_endpoint_auth_method: "none", ...extra }),
  });
  return { status: res.status, json: await res.json() };
}

test("a dynamic client gets the baseline scopes and no practice scope", opt, async () => {
  const asked = await register({ scope: `${SCOPE} academy:practice.read` });
  assert.deepEqual([asked.status, asked.json.error], [400, "invalid_scope"]);

  const r = await register();
  assert.equal(r.status, 201, JSON.stringify(r.json));
  const u = await authedUser({ githubLogin: "dcr-practice" });
  const ask = (/** @type {string | undefined} */ scope) =>
    flow.authorize(u.cookie, r.json.client_id, {
      redirect_uri: PORTAL,
      scope,
      code_challenge: pkce().challenge,
      code_challenge_method: "S256",
    });
  for (const scope of ["academy:practice.read", `${SCOPE} academy:practice.write`]) {
    const a = await ask(scope);
    assert.equal(a.params.get("error"), "invalid_scope", a.loc ?? JSON.stringify(a.json));
  }
  // No scope named: the consent page asks for the baseline, not for what the client is registered with.
  const a = await ask(undefined);
  assert.ok(a.loc?.includes("/oauth/consent"), a.loc ?? JSON.stringify(a.json));
  assert.deepEqual(a.params.get("scope")?.split(" ").sort(), OFFLINE_SCOPE.split(" ").sort());
});
