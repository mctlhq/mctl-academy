import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AUTH_STATES, SIGN_IN_OPTIONS_FIXTURE, booted } from "./helpers/study-plan-pins.mjs";

// The capability read of the web practice switch (issue #709, A6, "Rollout and rollback"): the client learns
// ACADEMY_WEB_PRACTICE_SESSIONS from an explicit server boolean. It rides on GET /api/sign-in-options, as the
// study plan flag does: `webPracticeSessions: true` when the flag is exactly "on" AND the session routes are
// mounted (ACADEMY_SESSIONS exactly "on"), absent otherwise. Every other state answers the bytes pinned from
// main before the flag existed (tests/fixtures/sign-in-options-flag-off.json: status, every header and the
// body text). Each state is a booted process: the flag is read at import, so setting it around a capture in
// this process would prove nothing.
const PIN = JSON.parse(readFileSync(SIGN_IN_OPTIONS_FIXTURE, "utf8"));
const NOT_ON = [undefined, "true", "ON", "1", "off", " on", ""];
const flag = (name, value) => (value === undefined ? {} : { [name]: value });
const options = (env) => booted("print-sign-in-options-sessions.mjs", "SIGN_IN_OPTIONS_JSON=", env);
const SESSIONS = { ACADEMY_SESSIONS: "on" };
const WEB = { ACADEMY_WEB_PRACTICE_SESSIONS: "on" };

describe("GET /api/sign-in-options and ACADEMY_WEB_PRACTICE_SESSIONS", () => {
  for (const [state, env] of Object.entries(AUTH_STATES)) {
    for (const value of NOT_ON) {
      test(`${state}, sessions on, flag ${JSON.stringify(value)}: the pinned bytes`, () => {
        assert.deepEqual(
          options({ ...env, ...SESSIONS, ...flag("ACADEMY_WEB_PRACTICE_SESSIONS", value) }),
          PIN[state],
        );
      });
    }

    test(`${state}, flag on but ACADEMY_SESSIONS off: the pinned bytes, the routes are not mounted`, () => {
      assert.deepEqual(options({ ...env, ...WEB }), PIN[state]);
      for (const sessions of ["true", "off", "ON", ""]) {
        assert.deepEqual(options({ ...env, ...WEB, ACADEMY_SESSIONS: sessions }), PIN[state], sessions);
      }
    });

    test(`${state}, flag and sessions on: the boolean, uncached, and nothing else of the body moves`, () => {
      const answer = options({ ...env, ...SESSIONS, ...WEB });
      assert.equal(answer.status, 200);
      assert.equal(answer.headers["content-type"], "application/json");
      assert.equal(answer.headers["cache-control"], "no-store");
      assert.deepEqual(JSON.parse(answer.body), {
        ...JSON.parse(PIN[state].body),
        webPracticeSessions: true,
      });
    });

    test(`${state}, flag and sessions on with the study plan flag: both booleans`, () => {
      const answer = options({ ...env, ...SESSIONS, ...WEB, ACADEMY_STUDY_PLAN_WEB: "on" });
      assert.equal(answer.headers["cache-control"], "no-store");
      assert.deepEqual(JSON.parse(answer.body), {
        ...JSON.parse(PIN[state].body),
        studyPlan: true,
        webPracticeSessions: true,
      });
    });
  }

  test("the study plan flag alone keeps its own answer (no webPracticeSessions key)", () => {
    const answer = options({ ...SESSIONS, ACADEMY_STUDY_PLAN_WEB: "on" });
    assert.deepEqual(JSON.parse(answer.body), { zitadel: null, studyPlan: true });
  });
});
