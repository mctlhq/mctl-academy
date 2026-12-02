import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// #672: the Promtail rules and the release runbook read `oauth_fence_outcome`.
// The fence's own refusal (no stamp could be captured, so a consent write would
// be rejected by the database) must reach that line through handleAuthRequest,
// not only through the unit-tested logFenceOutcome.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");

after(async () => {
  await authPool?.end().catch(() => {});
  await db.drop();
});

test("a consent request with no capturable stamp answers 503 and logs oauth_fence_outcome", async (t) => {
  if (db.skip) return t.skip(db.skip);
  const lines = [];
  const realLog = console.log;
  const realError = console.error;
  const realQuery = authPool.query;
  console.log = (line) => lines.push(String(line));
  console.error = () => {};
  // Only the stamp capture fails; every other statement is the real one.
  authPool.query = /** @type {any} */ (
    (/** @type {any} */ text, /** @type {any[]} */ ...rest) =>
      typeof text === "string" && text.includes("pg_current_snapshot")
        ? Promise.reject(Object.assign(new Error("down"), { code: "57P01" }))
        : /** @type {any} */ (realQuery).call(authPool, text, ...rest)
  );
  let res;
  try {
    res = await app.request("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8080" },
      body: JSON.stringify({ accept: true }),
    });
  } finally {
    authPool.query = realQuery;
    console.log = realLog;
    console.error = realError;
  }
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: "temporarily_unavailable" });
  const hits = lines
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((e) => e?.msg === "oauth_fence_outcome");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].path, "/oauth2/consent");
  assert.equal(hits[0].outcome, "refused");
  assert.equal(hits[0].status, 503);
});
