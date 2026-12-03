import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { DB_POOL } from "../server/db-pool.mjs";

// A burst of parallel requests under the role connection limit production had
// when it failed: 40 parallel /mcp/me calls exhausted the role ("too many
// connections for role") and answered 500 and progress_unavailable. The app
// connects as a non-superuser role with that limit (a superuser is exempt from
// it), so this is red with unbounded pools. The sign-ins, consents and token
// refreshes in the burst run transactions on the auth pool: one that waited for
// a second client of the same small pool would end in the connection timeout.
const ROLE_LIMIT = 10;

const db = await createThrowawayDb();
const role = `academy_burst_${randomBytes(6).toString("hex")}`;
if (db.url) {
  await migrateMain(db.url);
  const admin = new pg.Client({ connectionString: db.url });
  await admin.connect();
  await admin.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'burst' CONNECTION LIMIT ${ROLE_LIMIT}`);
  await admin.query(`GRANT USAGE, CREATE ON SCHEMA public TO "${role}"`);
  for (const kind of ["TABLES", "SEQUENCES", "FUNCTIONS"]) {
    await admin.query(`GRANT ALL ON ALL ${kind} IN SCHEMA public TO "${role}"`);
  }
  await admin.end();
  const url = new URL(db.url);
  url.username = role;
  url.password = "burst";
  process.env.DATABASE_URL = url.toString();
}
const baseUrl = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

/** @type {string[]} */
const errors = [];
for (const level of ["log", "info", "warn", "debug"]) console[level] = () => {};
console.error = (...args) => void errors.push(args.map(String).join(" "));

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { OFFLINE_SCOPE, RESOURCE, makeFlow } = await import("./helpers/mcp-oauth-flow.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  if (!baseUrl) return;
  await db.drop();
  const admin = new pg.Client({ connectionString: new URL("/postgres", baseUrl).toString() });
  await admin.connect();
  await admin.query(`DROP ROLE IF EXISTS "${role}"`);
  await admin.end();
});

test("the two pools fit the role limit of one process", () => {
  assert.ok(DB_POOL.app + DB_POOL.auth <= ROLE_LIMIT);
  assert.equal(authPool.options.max, DB_POOL.auth);
  assert.ok(DB_POOL.connectionTimeoutMillis > 0);
});

test(
  "a parallel burst under the role connection limit answers every request",
  { skip: db.skip ?? false, timeout: 120_000 },
  async () => {
    const flow = makeFlow({ app, authPool });
    let ip = 0;
    const freshIp = () => `203.0.113.${(ip++ % 250) + 1}`;
    const learners = [];
    for (let i = 0; i < 4; i++) {
      const user = await authedUser({ githubLogin: `burst${i}` });
      const clientId = `burst${i}-client`;
      await flow.createClient(clientId);
      const tokens = await flow.fullFlow(user.cookie, clientId, OFFLINE_SCOPE);
      learners.push({ ...user, clientId, tokens });
    }
    const newcomers = [];
    for (let i = 0; i < 8; i++) {
      const user = await authedUser({ githubLogin: `newcomer${i}` });
      const clientId = `newcomer${i}-client`;
      await flow.createClient(clientId);
      newcomers.push({ ...user, clientId });
    }

    const progress = async (u) => {
      const res = await app.request("/mcp/me", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "cf-connecting-ip": freshIp(),
          authorization: `Bearer ${u.tokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "academy_get_progress", arguments: { courseId: "course-one" } },
        }),
      });
      const text = await res.text();
      assert.equal(res.status, 200, text);
      assert.ok(text.includes("totalBankQuestions"), text);
    };
    const history = async (u) => {
      const res = await app.request("/api/attempts", {
        headers: { Cookie: u.cookie, "cf-connecting-ip": freshIp() },
      });
      assert.equal(res.status, 200, await res.text());
    };
    const refresh = async (u) => {
      const t = await flow.token({
        grant_type: "refresh_token",
        refresh_token: u.tokens.refresh_token,
        client_id: u.clientId,
        resource: RESOURCE,
      });
      assert.equal(t.status, 200, JSON.stringify(t.json));
    };
    const connect = (u) => flow.fullFlow(u.cookie, u.clientId, OFFLINE_SCOPE);

    errors.length = 0;
    const jobs = [];
    for (let i = 0; i < 48; i++) jobs.push(progress(learners[i % learners.length]));
    for (let i = 0; i < 16; i++) jobs.push(history(learners[i % learners.length]));
    for (const u of newcomers) jobs.push(connect(u));
    const settled = await Promise.allSettled(jobs);
    // Refresh after the reads: rotation revokes the access token they carry.
    settled.push(...(await Promise.allSettled([...learners.map(refresh), ...newcomers.map(history)])));

    const failed = settled.filter((r) => r.status === "rejected").map((r) => String(r.reason).slice(0, 300));
    assert.deepEqual(failed, []);
    assert.deepEqual(
      errors.filter((line) => /too many connections|progress_unavailable|timeout exceeded/.test(line)),
      [],
    );
  },
);
