// #666: better-auth's sign-out swallows a failed session delete and answers
// 200 with the row still there. The handler must leave no session behind.
import { test } from "node:test";
import assert from "node:assert/strict";
import { app } from "../server/app.mjs";
import { authPool } from "../server/auth.mjs";
import { authedCookie } from "./helpers/auth-test-helper.mjs";

const signOut = (cookie) =>
  app.request("/api/auth/sign-out", {
    method: "POST",
    headers: { Cookie: cookie, Origin: "http://localhost", "Content-Type": "application/json" },
    body: "{}",
  });
const sessionOf = async (cookie) =>
  (await app.request("/api/auth/get-session", { headers: { Cookie: cookie } })).json();

/** Makes the first `n` session deletes made through the pool's clients or pool.query deadlock. */
async function withDeadlocks(n, fn) {
  const realConnect = authPool.connect.bind(authPool);
  let left = n;
  const trip = (sql) => {
    if (left > 0 && /delete from "session"/i.test(typeof sql === "string" ? sql : (sql?.text ?? ""))) {
      left -= 1;
      throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    }
  };
  const wrap = (c) => {
    const q = c.query.bind(c);
    // pg-pool's own pool.query calls the client in callback style: deliver the
    // fault the way pg would (callback), not as a synchronous throw.
    c.query = (sql, ...rest) => {
      try {
        trip(sql);
      } catch (err) {
        const cb = rest.at(-1);
        if (typeof cb === "function") return void cb(err);
        return Promise.reject(err);
      }
      return q(sql, ...rest);
    };
    return c;
  };
  // @ts-ignore: both pg call styles are forwarded
  authPool.connect = (...a) =>
    typeof a[0] === "function"
      ? realConnect((err, c, done) => a[0](err, c && wrap(c), done))
      : realConnect().then(wrap);
  try {
    await fn();
    return n - left;
  } finally {
    authPool.connect = realConnect;
  }
}

test("a sign-out whose session delete deadlocks inside better-auth still removes the session", async () => {
  const cookie = await authedCookie({ githubLogin: `dl-so-${Date.now()}` });
  let status;
  const tripped = await withDeadlocks(1, async () => (status = (await signOut(cookie)).status));
  assert.equal(tripped, 1, "the injected deadlock was hit");
  assert.equal(status, 200);
  assert.equal(await sessionOf(cookie), null);
});

test("a sign-out answers 200 and leaves no row in the ordinary case", async () => {
  const cookie = await authedCookie({ githubLogin: `dl-sp-${Date.now()}` });
  assert.equal((await signOut(cookie)).status, 200);
  assert.equal(await sessionOf(cookie), null);
});

test("sign-out without a session changes nothing and does not fail", async () => {
  assert.equal((await signOut("better-auth.session_token=nope")).status, 200);
});

test("a deadlock in the cleanup delete itself is repeated once and succeeds", async () => {
  const cookie = await authedCookie({ githubLogin: `dl-sc-${Date.now()}` });
  let status;
  const tripped = await withDeadlocks(2, async () => (status = (await signOut(cookie)).status));
  assert.equal(tripped, 2, "better-auth's delete and the first cleanup attempt");
  assert.equal(status, 200);
  assert.equal(await sessionOf(cookie), null);
});

test("a cleanup that fails twice answers 500, keeps the cookie and leaves the session retryable", async () => {
  const cookie = await authedCookie({ githubLogin: `dl-sf-${Date.now()}` });
  /** @type {Response | undefined} */
  let res;
  const tripped = await withDeadlocks(3, async () => (res = await signOut(cookie)));
  assert.equal(tripped, 3);
  assert.ok(res);
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "sign_out_failed" });
  assert.equal(res.headers.get("set-cookie"), null, "the cookie is not cleared while the session exists");
  assert.notEqual(await sessionOf(cookie), null);
  assert.equal((await signOut(cookie)).status, 200, "a later sign-out succeeds");
  assert.equal(await sessionOf(cookie), null);
});

test("a rejected sign-out (cross-origin) deletes nothing", async () => {
  const cookie = await authedCookie({ githubLogin: `dl-sx-${Date.now()}` });
  const res = await app.request("/api/auth/sign-out", {
    method: "POST",
    headers: { Cookie: cookie, Origin: "https://attacker.example", "Content-Type": "application/json" },
    body: "{}",
  });
  assert.ok(!res.ok);
  assert.notEqual(await sessionOf(cookie), null);
});
