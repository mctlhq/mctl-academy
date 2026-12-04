// The library's rate limits are keyed by CF-Connecting-IP, not X-Forwarded-For
// (which behind the proxy is the Cloudflare edge and shared by unrelated
// users). The limiter is production-only, so the test switches it on in the
// live context.
import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";
const opt = { skip: db.skip ?? false };

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { auth, authPool } = await import("../server/auth.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const EDGE = "198.51.100.10";

async function signIn(clientIp) {
  const res = await auth.handler(
    new Request("http://localhost:8080/api/auth/sign-in/social", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:8080",
        "x-forwarded-for": EDGE,
        "cf-connecting-ip": clientIp,
      },
      body: JSON.stringify({ provider: "github" }),
    }),
  );
  return res.status;
}

test("users behind one edge address do not share a sign-in bucket", opt, async () => {
  const ctx = await auth.$context;
  const was = ctx.rateLimit.enabled;
  ctx.rateLimit.enabled = true;
  try {
    // The library allows three sign-in calls per address in ten seconds.
    for (let i = 1; i <= 6; i += 1) assert.notEqual(await signIn(`203.0.113.${i}`), 429, `user ${i}`);
    for (let i = 0; i < 3; i += 1) assert.notEqual(await signIn("203.0.113.200"), 429, `call ${i}`);
    assert.equal(await signIn("203.0.113.200"), 429, "one address is still limited");
  } finally {
    ctx.rateLimit.enabled = was;
  }
});
