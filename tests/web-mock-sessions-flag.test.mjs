import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { AUTH_STATES, SIGN_IN_OPTIONS_FIXTURE, booted } from "./helpers/study-plan-pins.mjs";

// T16 of issue #710, PR2a (A7): the switch ACADEMY_MOCK_SESSIONS. The client learns it from an explicit server
// boolean on GET /api/sign-in-options, as it learns the web practice switch: `webMockSessions: true` when the flag
// is exactly "on" AND the session routes are mounted (ACADEMY_SESSIONS exactly "on"), absent otherwise. Every
// other state, and every request a learner can make with the flag off, answers the bytes of main a2a953c: the
// sign-in options from tests/fixtures/sign-in-options-flag-off.json, and the practice routes, every mock refusal,
// the sixth route and the MCP tools from tests/fixtures/mock-flag-off-capture.json (recorded from that commit by
// tests/helpers/print-mock-flag-off-capture.mjs). Each state is a booted process: the flags are read at import.
const PIN = JSON.parse(readFileSync(SIGN_IN_OPTIONS_FIXTURE, "utf8"));
const GOLDEN = JSON.parse(
  readFileSync(new URL("./fixtures/mock-flag-off-capture.json", import.meta.url), "utf8"),
);
const NOT_ON = [undefined, "true", "ON", "1", "off", " on", ""];
const flag = (name, value) => (value === undefined ? {} : { [name]: value });
const options = (env) => booted("print-sign-in-options-sessions.mjs", "SIGN_IN_OPTIONS_JSON=", env);
const capture = (env) =>
  booted("print-mock-flag-off-capture.mjs", "MOCK_FLAG_OFF_JSON=", { ACADEMY_MCP: "on", ...env });
const SESSIONS = { ACADEMY_SESSIONS: "on" };
const MOCK = { ACADEMY_MOCK_SESSIONS: "on" };

describe("GET /api/sign-in-options and ACADEMY_MOCK_SESSIONS", () => {
  for (const [state, env] of Object.entries(AUTH_STATES)) {
    for (const value of NOT_ON) {
      test(`${state}, sessions on, flag ${JSON.stringify(value)}: the pinned bytes`, () => {
        assert.deepEqual(
          options({ ...env, ...SESSIONS, ...flag("ACADEMY_MOCK_SESSIONS", value) }),
          PIN[state],
        );
      });
    }

    test(`${state}, flag on but ACADEMY_SESSIONS not on: the pinned bytes, the routes are not mounted`, () => {
      assert.deepEqual(options({ ...env, ...MOCK }), PIN[state]);
      for (const sessions of ["true", "off", "ON", ""]) {
        assert.deepEqual(options({ ...env, ...MOCK, ACADEMY_SESSIONS: sessions }), PIN[state], sessions);
      }
    });

    test(`${state}, flag and sessions on: the boolean, uncached, and nothing else of the body moves`, () => {
      const answer = options({ ...env, ...SESSIONS, ...MOCK });
      assert.equal(answer.status, 200);
      assert.equal(answer.headers["content-type"], "application/json");
      assert.equal(answer.headers["cache-control"], "no-store");
      assert.deepEqual(JSON.parse(answer.body), { ...JSON.parse(PIN[state].body), webMockSessions: true });
    });

    test(`${state}, flag, sessions, the web practice flag and the study plan flag: every boolean, each its own`, () => {
      const answer = options({
        ...env,
        ...SESSIONS,
        ...MOCK,
        ACADEMY_WEB_PRACTICE_SESSIONS: "on",
        ACADEMY_STUDY_PLAN_WEB: "on",
      });
      assert.deepEqual(JSON.parse(answer.body), {
        ...JSON.parse(PIN[state].body),
        studyPlan: true,
        webPracticeSessions: true,
        webMockSessions: true,
      });
    });
  }

  test("the web practice flag alone keeps its own answer (no webMockSessions key)", () => {
    const answer = options({ ...SESSIONS, ACADEMY_WEB_PRACTICE_SESSIONS: "on" });
    assert.deepEqual(JSON.parse(answer.body), { zitadel: null, webPracticeSessions: true });
  });

  test("the mock flag does not need the web practice flag: it carries on its own", () => {
    assert.deepEqual(JSON.parse(options({ ...SESSIONS, ...MOCK }).body), {
      zitadel: null,
      webMockSessions: true,
    });
  });
});

describe("with the mock flag off, every route and tool answers main's bytes", () => {
  for (const value of NOT_ON) {
    test(`ACADEMY_MOCK_SESSIONS ${JSON.stringify(value)} and ACADEMY_MCP_MOCK_AVAILABILITY ${JSON.stringify(value)}: the practice routes, the mock refusals, the sixth route and the MCP tools`, () => {
      const env = {
        ACADEMY_SESSIONS: "on",
        ...flag("ACADEMY_MOCK_SESSIONS", value),
        ...flag("ACADEMY_MCP_MOCK_AVAILABILITY", value),
      };
      assert.deepEqual(capture(env), GOLDEN);
    });
  }

  test("a mixed state (one flag a typo, the other unset) is main too", () => {
    assert.deepEqual(capture({ ACADEMY_SESSIONS: "on", ACADEMY_MOCK_SESSIONS: "true" }), GOLDEN);
    assert.deepEqual(capture({ ACADEMY_SESSIONS: "on", ACADEMY_MCP_MOCK_AVAILABILITY: "yes" }), GOLDEN);
  });

  test("flag on without ACADEMY_SESSIONS: ignored, the sessions routes stay unmounted", () => {
    const base = capture({});
    assert.deepEqual(capture({ ACADEMY_MOCK_SESSIONS: "on" }), base);
  });

  test("the check can fail: with the flag on the same requests no longer answer main's bytes", () => {
    const on = capture({ ACADEMY_SESSIONS: "on", ACADEMY_MOCK_SESSIONS: "on" });
    assert.equal(on.length, GOLDEN.length);
    const by = (rows, name) => rows.find((r) => r.name === name);
    // The sixth route exists: a 404 of the catch-all becomes the availability of a real course.
    assert.equal(by(GOLDEN, "mock-availability").status, 404);
    assert.equal(by(on, "mock-availability").status, 200);
    // A mock start is served, not refused.
    assert.equal(by(GOLDEN, "start mock").body, '{"error":"mode_not_available"}');
    assert.notEqual(by(on, "start mock").body, '{"error":"mode_not_available"}');
    // The mock-only actions are valid in shape now: they no longer say invalid_input.
    assert.equal(by(GOLDEN, "submit clear").status, 400);
    assert.notEqual(by(on, "submit clear").body, '{"error":"invalid_input"}');
    // What is not about a mock is main's: the practice reads, the 401, the 403 and the MCP tools.
    for (const name of [
      "start, no session",
      "start, cross origin",
      "get by course",
      "mcp tools/list",
      "mcp academy_catalog",
    ]) {
      assert.deepEqual(by(on, name), by(GOLDEN, name), name);
    }
  });
});
