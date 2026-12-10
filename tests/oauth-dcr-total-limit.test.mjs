import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// The bound on registrations from all addresses together, in a process of its own:
// the limiter is shared by every registration of the app under test.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.ACADEMY_MCP_DCR = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = () => {};

// The limiter takes Date.now when the app is built. A fixed clock keeps the test in one window on any machine.
let clock = Date.now();
Date.now = () => clock;

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { MCP_AUTH_INVARIANTS } = await import("../server/academy/mcp-auth.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const register = (ip) =>
  app.request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      redirect_uris: ["https://mcp.mctl.ai/servers-callback"],
      token_endpoint_auth_method: "none",
    }),
  });

test(
  "many addresses together stop at the shared limit",
  { skip: db.skip ?? false, timeout: 60_000 },
  async () => {
    const { registerRateMax, registerTotalRateMax, rateWindowMs } = MCP_AUTH_INVARIANTS;
    // What the per-address limit refuses does not use the shared one up.
    for (let i = 0; i < registerRateMax + 5; i++) {
      assert.equal((await register("192.0.2.1")).status, i < registerRateMax ? 201 : 429);
    }
    const statuses = [];
    for (let i = 0; i < registerTotalRateMax; i++) {
      statuses.push((await register(`203.0.113.${i + 1}`)).status);
    }
    assert.equal(statuses.filter((s) => s === 201).length, registerTotalRateMax - registerRateMax);
    assert.equal(statuses.at(-1), 429);
    const { rows } = await authPool.query(`select count(*)::int n from "oauthClient"`);
    assert.equal(rows[0].n, registerTotalRateMax);
    clock += rateWindowMs + 1;
    assert.equal((await register("203.0.113.250")).status, 201);
  },
);
