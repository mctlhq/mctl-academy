import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// #661: with ACADEMY_MCP_AUTH off, no request pays for the fence.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
delete process.env.ACADEMY_MCP_AUTH;
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = () => {};

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { auth, authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

test(
  "flag off: no capture query, no fence plugin, no verification hook",
  { skip: db.skip ?? false },
  async () => {
    const seen = [];
    const original = authPool.query;
    authPool.query = /** @type {any} */ (
      function (/** @type {any[]} */ ...args) {
        seen.push(String(args[0]));
        return original.apply(this, /** @type {any} */ (args));
      }
    );
    try {
      const res = await app.request("/api/auth/sign-in/social", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:8080" },
        body: JSON.stringify({ provider: "github", callbackURL: "/" }),
      });
      assert.equal(res.status, 200);
      await app.request("/api/auth/callback/github?code=x&state=y");
      await app.request("/api/auth/oauth2/authorize?client_id=x");
    } finally {
      authPool.query = original;
    }
    assert.deepEqual(
      seen.filter((q) => q.includes("pg_current_snapshot")),
      [],
    );
    const { options } = await auth.$context;
    assert.equal(options.databaseHooks?.verification, undefined);
    assert.ok(!options.plugins?.some((p) => p.id === "academy-oauth-fence"));
  },
);
