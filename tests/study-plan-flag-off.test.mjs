import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DASHBOARD_APP_URI,
  DASHBOARD_COMPACT_APP_URI,
  DASHBOARD_FALLBACK_APP_URI,
  isStudyPlanEnabled,
  RECOMMENDATION_META_KEY,
} from "../server/academy/dashboard-widget.mjs";
import { FLAG_OFF_FIXTURE } from "./helpers/mcp-dashboard-wire.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import {
  AUTH_STATES,
  NEXT_DASHBOARD_URI,
  SIGN_IN_OPTIONS_FIXTURE,
  WIRE_FIXTURE,
  bootable,
  bootedWire,
  captureStudyPlanWire,
  signInOptions,
} from "./helpers/study-plan-pins.mjs";

// The study plan (#712) sits behind two default-off flags. The pins below were
// generated from main at f623f6d, before either variable was read anywhere, so
// they are what "identical to main" means for a server on which a flag is not
// exactly "on".
//
// Every flag value below goes into the environment of a process that boots
// server/app.mjs, so it reaches the answers the way it does in a deployment,
// through whichever module reads the variable. Setting it around a capture of
// routers mounted in this process would prove nothing: those take their flags
// as arguments.
const WIRE = JSON.parse(readFileSync(WIRE_FIXTURE, "utf8"));
const SIGN_IN_OPTIONS = JSON.parse(readFileSync(SIGN_IN_OPTIONS_FIXTURE, "utf8"));
const NOT_ON = [undefined, "true", "ON", "1", "off", " on"];
const flag = (name, value) => (value === undefined ? {} : { [name]: value });
/** The state the card flag requires. */
const DASHBOARD = { ACADEMY_MCP_DASHBOARD: "on" };
/**
 * Boots without /mcp/me, which the card flag also requires. `undefined` removes
 * a variable bootedWire would otherwise set.
 */
const UNMOUNTED = {
  "ACADEMY_MCP_AUTH=off": { ACADEMY_MCP_AUTH: "off" },
  "ACADEMY_MCP_AUTH unset": { ACADEMY_MCP_AUTH: undefined },
  "neither MCP flag": { ACADEMY_MCP: undefined, ACADEMY_MCP_AUTH: undefined },
};

// The booted application verifies a real token, so its learner needs a
// database: a throwaway one, synthetic rows only.
const db = await createThrowawayDb();
if (db.url) await migrateMain(db.url);
after(() => db.drop());
const withDb = { skip: db.skip ?? false };

describe("MCP wire", () => {
  // The capture the pin was written from. No flag takes part in it.
  test("the routers, mounted with the dashboard on, answer the pinned bytes", async () => {
    assert.deepEqual(await captureStudyPlanWire(), WIRE);
  });

  // And with every value that is not "on" put through the reader of the flag.
  for (const value of NOT_ON) {
    test(`the routers, with ACADEMY_MCP_STUDY_PLAN=${JSON.stringify(value)} as its reader sees it: the pinned bytes`, async () => {
      const plan = isStudyPlanEnabled(flag("ACADEMY_MCP_STUDY_PLAN", value));
      assert.deepEqual(await captureStudyPlanWire({ plan }), WIRE);
    });
  }

  for (const value of NOT_ON) {
    test(
      `booted with the dashboard and ACADEMY_MCP_STUDY_PLAN=${JSON.stringify(value)}: both endpoints answer the pinned bytes`,
      withDb,
      () => {
        const env = { DATABASE_URL: db.url, ...DASHBOARD, ...flag("ACADEMY_MCP_STUDY_PLAN", value) };
        assert.deepEqual(bootedWire(env), bootable(WIRE));
      },
    );
  }

  test(
    "booted with the dashboard and ACADEMY_STUDY_PLAN_WEB=on, the web flag: no answer changes",
    withDb,
    () => {
      const env = { DATABASE_URL: db.url, ...DASHBOARD, ACADEMY_STUDY_PLAN_WEB: "on" };
      assert.deepEqual(bootedWire(env), bootable(WIRE));
    },
  );

  // Without the dashboard view the card flag has nothing to act on, so the
  // application answers what it did before the dashboard existed. These are
  // other bytes than above from the same kind of boot: what a boot is compared
  // with follows its environment.
  test(
    "booted with ACADEMY_MCP_STUDY_PLAN=on and no dashboard: the bytes pinned before the dashboard",
    withDb,
    () => {
      const earlier = bootable(JSON.parse(readFileSync(FLAG_OFF_FIXTURE, "utf8")));
      // The earlier pin has no read of the next view; it is an error either way.
      const nextView = Object.entries(bootable(WIRE)).filter(([key]) => !Object.hasOwn(earlier, key));
      assert.equal(nextView.length, 4);
      const expected = { ...earlier, ...Object.fromEntries(nextView) };
      assert.notDeepEqual(expected, bootable(WIRE));
      assert.deepEqual(bootedWire({ DATABASE_URL: db.url, ACADEMY_MCP_STUDY_PLAN: "on" }), expected);
    },
  );

  // Where /mcp/me is not mounted, no value of the card flag changes an answer,
  // "on" included. With ACADEMY_MCP on, the anonymous endpoint also answers the
  // pinned bytes.
  for (const [state, unmounted] of Object.entries(UNMOUNTED)) {
    test(
      `booted without /mcp/me (${state}): no value of ACADEMY_MCP_STUDY_PLAN changes an answer`,
      withDb,
      () => {
        const env = { DATABASE_URL: db.url, ...DASHBOARD, ...unmounted };
        const without = bootedWire(env);
        const anonymousMounted = !Object.hasOwn(unmounted, "ACADEMY_MCP");
        assert.deepEqual(Object.keys(without), Object.keys(bootable(WIRE)));
        for (const [key, answer] of Object.entries(without)) {
          if (key.includes(" /mcp/me ") || !anonymousMounted) assert.equal(answer.status, 404, key);
          else assert.deepEqual(answer, WIRE[key], key);
        }
        for (const value of ["true", "on"]) {
          assert.deepEqual(bootedWire({ ...env, ...flag("ACADEMY_MCP_STUDY_PLAN", value) }), without, value);
        }
      },
    );
  }

  // The pin cannot be regenerated into something else: it is the dashboard-on
  // capture, it serves no next view version and its results carry no plan.
  test("the pin is the dashboard-on capture with no next view and no plan", () => {
    const appended = Object.keys(WIRE).filter((key) => key.endsWith(` resources/read ${NEXT_DASHBOARD_URI}`));
    // Two eras, each: /mcp with ACADEMY_MCP_APPS unset and on, then /mcp/me.
    assert.equal(appended.length, 6);
    for (const key of appended) {
      const body = JSON.parse(WIRE[key].body);
      assert.ok(body.error, key);
      assert.equal(body.result, undefined, key);
    }
    // Appended after everything else: no earlier key moved.
    assert.deepEqual(
      Object.keys(WIRE).filter((key) => !appended.includes(key)),
      Object.keys(JSON.parse(readFileSync(FLAG_OFF_FIXTURE, "utf8"))),
    );

    // Read from the part a booted application is compared on, so that part
    // holds every answer the card flag is to change: the view link of the
    // tool, the resource list, the read of the next view and the plan of a
    // progress result.
    const seen = { list: 0, resources: 0, nextView: 0, progress: 0 };
    for (const [key, { body }] of Object.entries(bootable(WIRE))) {
      if (!key.includes(" /mcp/me ")) continue;
      const { result } = JSON.parse(body);
      if (key.endsWith(" tools/list")) {
        seen.list += 1;
        assert.equal(result.tools[2].name, "academy_get_progress");
        assert.deepEqual(result.tools[2]._meta, { ui: { resourceUri: DASHBOARD_COMPACT_APP_URI } });
      } else if (key.endsWith(" resources/list")) {
        seen.resources += 1;
        assert.deepEqual(
          result.resources.slice(1).map((r) => r.uri),
          [DASHBOARD_APP_URI, DASHBOARD_FALLBACK_APP_URI, DASHBOARD_COMPACT_APP_URI],
        );
      } else if (appended.includes(key)) {
        seen.nextView += 1;
      } else if (result?._meta?.["ai.mctl.academy/course"]) {
        seen.progress += 1;
        // The modern era adds the protocol's own serverInfo key.
        assert.deepEqual(
          Object.keys(result._meta).filter((name) => name.startsWith("ai.mctl.academy/")),
          ["ai.mctl.academy/course", RECOMMENDATION_META_KEY],
          key,
        );
      }
    }
    assert.deepEqual(seen, { list: 2, resources: 2, nextView: 2, progress: 4 });
  });
});

describe("GET /api/sign-in-options", () => {
  for (const [state, env] of Object.entries(AUTH_STATES)) {
    for (const value of NOT_ON) {
      test(`${state}, ACADEMY_STUDY_PLAN_WEB=${JSON.stringify(value)}: the pinned status, headers and body`, () => {
        assert.deepEqual(
          signInOptions({ ...env, ...flag("ACADEMY_STUDY_PLAN_WEB", value) }),
          SIGN_IN_OPTIONS[state],
        );
      });
    }

    test(`${state}, ACADEMY_MCP_STUDY_PLAN=on, the flag of the card: the pinned answer`, () => {
      const card = { ACADEMY_MCP_DASHBOARD: "on", ACADEMY_MCP_STUDY_PLAN: "on" };
      assert.deepEqual(signInOptions({ ...env, ...card }), SIGN_IN_OPTIONS[state]);
    });
  }

  test("the pin is a 200 JSON answer with no Cache-Control and today's two bodies", () => {
    assert.deepEqual(Object.keys(SIGN_IN_OPTIONS), Object.keys(AUTH_STATES));
    for (const [state, pin] of Object.entries(SIGN_IN_OPTIONS)) {
      assert.equal(pin.status, 200, state);
      assert.equal(pin.headers["content-type"], "application/json", state);
      assert.ok(!Object.keys(pin.headers).includes("cache-control"), state);
    }
    assert.equal(SIGN_IN_OPTIONS["ACADEMY_MCP_AUTH unset"].body, JSON.stringify({ zitadel: null }));
    assert.equal(
      SIGN_IN_OPTIONS["ACADEMY_MCP_AUTH=on"].body,
      JSON.stringify({ zitadel: null, connectedApps: true }),
    );
  });
});
