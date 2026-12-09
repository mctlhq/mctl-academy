import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { booted } from "./helpers/study-plan-pins.mjs";

// T14, the per-account web practice switch (issue #746, R27): GET /api/sign-in-options reports
// `webPracticeSessions: true`, with Cache-Control: no-store, only to a signed-in user whose Academy user id is on
// ACADEMY_WEB_PRACTICE_SESSIONS_USERS, and only while the session routes are mounted. Every other answer equals the
// baseline (status, every header, the body text) captured from a boot with every value unset. With the list valid and
// the session lookup throwing, the answer is 503, never the baseline body.
//
// The list is read at import, so every case is a booted process (tests/helpers/print-web-practice-pilot.mjs). The
// users and sessions live in a throwaway database; without one this file skips locally and throws under CI
// (createThrowawayDb), so CI cannot pass it by skipping.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.BETTER_AUTH_SECRET ??= "web-practice-pilot-test-secret";

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false };

const SESSIONS = { ACADEMY_SESSIONS: "on" };
const USERS = "ACADEMY_WEB_PRACTICE_SESSIONS_USERS";
const GARBAGE = "better-auth.session_token=garbage.garbage";

/** @type {{ listed: string[], unlisted: string } | undefined} */
let cookies;
async function users() {
  if (!cookies) {
    // Fixed ids, so that the lists below can name them before boot. The GitHub login of an unlisted user is the
    // listed id, so that a login match would show.
    const a = await authedUser({ githubLogin: "pilot-a", userId: "a" });
    const b = await authedUser({ githubLogin: "pilot-b", userId: "b" });
    const other = await authedUser({ githubLogin: "a" });
    cookies = { listed: [a.cookie, b.cookie], unlisted: other.cookie };
  }
  return cookies;
}

/**
 * GET /api/sign-in-options of a process booted with `env`, once per cookie.
 *
 * @param {Record<string, string>} env
 * @param {Array<string | null>} probe
 * @param {{ throwing?: boolean }} [o]
 * @returns {{ answers: Array<{ status: number, headers: Record<string, string>, body: string }>, reads: number }}
 */
function boot(env, probe, o = {}) {
  return booted("print-web-practice-pilot.mjs", "WEB_PILOT_PROBE_JSON=", {
    DATABASE_URL: /** @type {string} */ (db.url),
    BETTER_AUTH_SECRET: /** @type {string} */ (process.env.BETTER_AUTH_SECRET),
    WEB_PILOT_PROBE_COOKIES: JSON.stringify(probe),
    ...(o.throwing ? { WEB_PILOT_PROBE_GET_SESSION: "throw" } : {}),
    ...env,
  });
}

/** Every visitor, in a fixed order: signed out, the two listed users, an unlisted user, a garbage cookie. */
async function everyone() {
  const c = await users();
  return [null, ...c.listed, c.unlisted, GARBAGE];
}

/** The baseline: every value unset. One answer, the same to every visitor. */
let baselineAnswer;
async function baseline() {
  if (!baselineAnswer) {
    const { answers, reads } = boot({}, await everyone());
    assert.equal(reads, 0);
    for (const a of answers) assert.deepEqual(a, answers[0], "the baseline does not depend on who asks");
    assert.equal(answers[0].status, 200);
    baselineAnswer = answers[0];
  }
  return baselineAnswer;
}

test(
  "sessions on, list unset, empty or malformed: the baseline to everyone, and no session is read",
  opt,
  async () => {
    const base = await baseline();
    const probe = await everyone();
    // `a` and `b` are the listed users' ids: a malformed list that names them is still no one, never part of the list.
    for (const value of [undefined, "", "*", "a,*", "a,,b", " a", "a ", "a b", "a,b,"]) {
      const env = value === undefined ? SESSIONS : { ...SESSIONS, [USERS]: value };
      // The lookup throws: a read would answer 503, so the baseline here also proves that nothing was read.
      const { answers, reads } = boot(env, probe, { throwing: true });
      assert.equal(reads, 0, JSON.stringify(value));
      for (const a of answers) assert.deepEqual(a, base, JSON.stringify(value));
    }
  },
);

test("sessions off with a valid list: the baseline to everyone, and no session is read", opt, async () => {
  const base = await baseline();
  const { answers, reads } = boot({ [USERS]: "a,b" }, await everyone(), { throwing: true });
  assert.equal(reads, 0);
  for (const a of answers) assert.deepEqual(a, base);
});

test("a valid list and a throwing session lookup: 503, uncached, never the baseline body", opt, async () => {
  const base = await baseline();
  const probe = await everyone();
  const { answers, reads } = boot({ ...SESSIONS, [USERS]: "a,b" }, probe, { throwing: true });
  assert.equal(reads, probe.length);
  for (const a of answers) {
    assert.equal(a.status, 503);
    assert.equal(a.headers["cache-control"], "no-store");
    assert.equal(a.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(a.body), { error: "temporarily_unavailable" });
    assert.notEqual(a.body, base.body);
  }
});

test(
  "a valid list: listed users are told, uncached; unlisted, signed out and garbage get the baseline",
  opt,
  async () => {
    const base = await baseline();
    const c = await users();
    const probe = [...c.listed, c.unlisted, null, GARBAGE];
    const { answers, reads } = boot({ ...SESSIONS, [USERS]: "a,b" }, probe);
    assert.equal(reads, probe.length);
    for (const a of answers.slice(0, 2)) {
      assert.equal(a.status, 200);
      assert.equal(a.headers["cache-control"], "no-store");
      assert.deepEqual(JSON.parse(a.body), { ...JSON.parse(base.body), webPracticeSessions: true });
      assert.deepEqual(
        Object.keys(a.headers).filter((h) => h !== "cache-control" && h !== "content-length"),
        Object.keys(base.headers).filter((h) => h !== "content-length"),
        "the listed answer adds Cache-Control and nothing else",
      );
    }
    for (const a of answers.slice(2)) assert.deepEqual(a, base);
  },
);
