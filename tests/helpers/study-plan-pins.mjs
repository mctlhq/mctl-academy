/**
 * The flag-off pins of the study plan (#712): what the server answers while
 * neither ACADEMY_MCP_STUDY_PLAN (the plan on the dashboard card) nor
 * ACADEMY_STUDY_PLAN_WEB (the plan on the web Progress page) is "on".
 *
 * Both fixtures were generated from main at f623f6d, which has no study-plan
 * code and reads neither variable. The wire fixture was regenerated when the
 * tool came to link dashboard view 1.0.1 and to list it after 1.0.0, and again
 * when it came to link 1.0.2 and to list it after 1.0.1: each time only the
 * view link of tools/list and the resource list of /mcp/me changed. It was
 * regenerated again when the tools gained `annotations.title`, the only field
 * that moved.
 *
 * - tests/fixtures/mcp-study-plan-flag-off.json: the capture of
 *   mcp-dashboard-wire.mjs with ACADEMY_MCP_DASHBOARD on, the state the plan
 *   flag requires, followed by a read of the next dashboard view version on
 *   both endpoints. No server without the plan flag serves that version.
 * - tests/fixtures/sign-in-options-flag-off.json: status, every header and
 *   the body text of GET /api/sign-in-options, with ACADEMY_MCP_AUTH unset and
 *   on.
 *
 * Regenerate them only when a change is meant to alter what a server without
 * the study-plan flags answers (an SDK bump, a security header, a dashboard
 * view or tool change), and say so in that PR:
 *
 *   node tests/helpers/study-plan-pins.mjs --write
 *
 * The sign-in-options half boots server/app.mjs and needs DATABASE_URL.
 */
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDashboardEnabled } from "../../server/academy/dashboard-widget.mjs";
import { captureWire } from "./mcp-dashboard-wire.mjs";
import { isMainModule } from "../../scripts/lib/entry-point.mjs";

export const WIRE_FIXTURE = new URL("../fixtures/mcp-study-plan-flag-off.json", import.meta.url);
export const SIGN_IN_OPTIONS_FIXTURE = new URL("../fixtures/sign-in-options-flag-off.json", import.meta.url);

/** The dashboard view version with the study plan. */
export const NEXT_DASHBOARD_URI = "ui://academy/dashboard/1.1.0";

/** @type {Array<[string, object, string]>} */
const APPENDED = [["resources/read", { uri: NEXT_DASHBOARD_URI }, NEXT_DASHBOARD_URI]];

/**
 * The capture over the routers mounted with explicit dependencies. Nothing in
 * it reads a flag from the environment: a flag takes part only as the value a
 * caller puts into `personal`.
 *
 * @param {object} [personal] further mountPersonalMcp dependencies
 * @returns {ReturnType<typeof captureWire>}
 */
export function captureStudyPlanWire(personal = {}) {
  return captureWire({
    personal: { dashboard: isDashboardEnabled({ ACADEMY_MCP_DASHBOARD: "on" }), ...personal },
    appended: APPENDED,
  });
}

// One booted application is one configuration with a real verifier, reader and
// index, so it can answer like the doubles only the learner's own requests on
// /mcp/me and, with ACADEMY_MCP_APPS unset, the anonymous ones on /mcp. The
// second /mcp configuration and the failures a double plays have no
// counterpart in it.
const BOOTABLE = /^(legacy|modern) (\/mcp\/me|\/mcp apps=unset) #/;

/**
 * The part of a capture that a booted application answers too.
 *
 * @template T
 * @param {Record<string, T>} wire
 * @returns {Record<string, T>}
 */
export function bootable(wire) {
  return Object.fromEntries(Object.entries(wire).filter(([key]) => BOOTABLE.test(key)));
}

/**
 * The requests of captureStudyPlanWire sent to `app`, an application booted
 * from server/app.mjs that knows the capture's learner (print-mcp-wire.mjs).
 * Same keys and JSON-RPC ids, since it is the same capture.
 *
 * @param {import("hono").Hono} app
 * @returns {ReturnType<typeof captureWire>}
 */
export async function captureBootedWire(app) {
  return bootable(await captureWire({ mount: () => app, appended: APPENDED }));
}

/** The two states of the flag that decides the body of the route today. */
export const AUTH_STATES = {
  "ACADEMY_MCP_AUTH unset": {},
  "ACADEMY_MCP_AUTH=on": { ACADEMY_MCP: "on", ACADEMY_MCP_AUTH: "on" },
};

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
// Fixed, so that the answer depends only on the variables a caller names.
const FIXED = {
  PATH: process.env.PATH,
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:8080",
  BETTER_AUTH_URL: "http://localhost:8080",
  BETTER_AUTH_SECRET: "synthetic-fixture-value-not-a-real-one",
  DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/mctl_academy_ci",
};

/**
 * Runs tests/helpers/`script` with `env` on top of the fixed variables and
 * returns the JSON it prints after `mark`. A boot that fails or prints no
 * answer throws: an answer that could not be read is never an empty one.
 *
 * @param {string} script
 * @param {string} mark
 * @param {Record<string, string>} env
 */
export function booted(script, mark, env) {
  const r = spawnSync(process.execPath, [`tests/helpers/${script}`], {
    cwd: REPO_ROOT,
    env: { ...FIXED, ...env },
    encoding: "utf8",
    timeout: 30_000,
    // The wire holds every view several times.
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0) {
    throw new Error(`${script} exited with ${r.status ?? r.signal}: ${r.stderr.slice(-2000)}`);
  }
  const line = r.stdout.split("\n").find((l) => l.startsWith(mark));
  if (!line) throw new Error(`${script} printed no answer`);
  return JSON.parse(line.slice(mark.length));
}

/**
 * GET /api/sign-in-options of an application booted with `env` on top of the
 * fixed variables.
 *
 * @param {Record<string, string>} [env]
 * @returns {{ status: number, headers: Record<string, string>, body: string }}
 */
export function signInOptions(env = {}) {
  return booted("print-sign-in-options.mjs", "SIGN_IN_OPTIONS_JSON=", env);
}

/**
 * What an application booted with both MCP endpoints and `env` answers to the
 * bootable part of the capture. `env` names every other flag, and the
 * database: the boot writes the capture's learner to it.
 *
 * @param {Record<string, string> & { DATABASE_URL: string }} env
 * @returns {Awaited<ReturnType<typeof captureWire>>}
 */
export function bootedWire(env) {
  return booted("print-mcp-wire.mjs", "MCP_WIRE_JSON=", {
    ACADEMY_MCP: "on",
    ACADEMY_MCP_AUTH: "on",
    ...env,
  });
}

if (isMainModule(import.meta.url)) {
  if (process.argv[2] !== "--write") {
    console.error("usage: node tests/helpers/study-plan-pins.mjs --write");
    process.exit(2);
  }
  const text = (value) => JSON.stringify(value, null, 2) + "\n";
  writeFileSync(WIRE_FIXTURE, text(await captureStudyPlanWire()));
  writeFileSync(
    SIGN_IN_OPTIONS_FIXTURE,
    text(Object.fromEntries(Object.entries(AUTH_STATES).map(([name, env]) => [name, signInOptions(env)]))),
  );
}
