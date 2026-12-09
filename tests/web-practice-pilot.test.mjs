import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { isPilotAccount, parsePilotAccounts, pilotConfigured } from "../server/academy/pilot-accounts.mjs";

// The per-account web practice switch (issue #746, PR 4): GET /api/sign-in-options reports `webPracticeSessions` only
// to a signed-in account on ACADEMY_WEB_PRACTICE_PILOT_LOGIN. The flag is read at import, so this file boots the
// app once with the list set; the unset states are the pinned bytes of tests/web-practice-sessions-flag.test.mjs.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_SESSIONS = "on";
process.env.ACADEMY_WEB_PRACTICE_PILOT_LOGIN = "Pilot-One, pilot-two ,github:nobody,two words";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false };
const options = async (cookie) => {
  const res = await app.request("/api/sign-in-options", cookie ? { headers: { cookie } } : undefined);
  return { status: res.status, cache: res.headers.get("cache-control"), body: await res.json() };
};

test("the list parser: logins by case, `*`, ignored entries, nothing", () => {
  const list = parsePilotAccounts(" A ,b,, github:c ,d e,*");
  assert.deepEqual([...list.logins], ["a", "b"]);
  assert.equal(list.everyone, true);
  assert.equal(list.ignored, 2);
  for (const raw of [undefined, "", " , ", "github:x"]) {
    const none = parsePilotAccounts(raw);
    assert.equal(pilotConfigured(none), false, String(raw));
    assert.equal(isPilotAccount(none, { id: "u", githubLogin: "x" }), false);
  }
  const one = parsePilotAccounts("Mashkovd");
  assert.equal(isPilotAccount(one, { id: "u", githubLogin: "MASHKOVD" }), true);
  assert.equal(isPilotAccount(one, { id: "u", githubLogin: "mashkovd2" }), false);
  assert.equal(isPilotAccount(one, { id: "u", githubLogin: null }), false);
  assert.equal(isPilotAccount(one, { githubLogin: "mashkovd" }), false, "no user id, no account");
  assert.equal(isPilotAccount(parsePilotAccounts("*"), { id: "u" }), true);
  assert.equal(isPilotAccount(parsePilotAccounts("*"), null), false);
});

test(
  "a listed account is told, an unlisted one and a signed-out visitor are not; nobody is cached",
  opt,
  async () => {
    const listed = await authedUser({ githubLogin: "pilot-one" });
    const second = await authedUser({ githubLogin: "PILOT-TWO" });
    const other = await authedUser({ githubLogin: "somebody-else" });
    for (const u of [listed, second]) {
      const answer = await options(u.cookie);
      assert.equal(answer.status, 200);
      assert.equal(answer.cache, "no-store");
      assert.equal(answer.body.webPracticeSessions, true);
    }
    for (const cookie of [other.cookie, undefined, "better-auth.session_token=garbage.garbage"]) {
      const answer = await options(cookie);
      assert.equal(answer.status, 200);
      assert.equal(answer.cache, "no-store", "the answer depends on who asks");
      assert.equal(Object.hasOwn(answer.body, "webPracticeSessions"), false);
    }
  },
);
