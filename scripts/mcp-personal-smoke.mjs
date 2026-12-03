#!/usr/bin/env node
/**
 * Synthetic smoke for the personal MCP endpoint (/mcp/me). Read-only: it reads a
 * synthetic learner's progress and writes nothing.
 *
 *   node scripts/mcp-personal-smoke.mjs <base-url> --expect off     # baseline, no credentials
 *   node scripts/mcp-personal-smoke.mjs <base-url> --expect on      # challenge + metadata
 *   ACADEMY_ME_TOKEN=... node scripts/mcp-personal-smoke.mjs <base-url> --expect on --authed
 *   node scripts/mcp-personal-smoke.mjs <base-url> --expect on --authed --token-file <path>
 *
 * The access token comes from the environment or a 0600 token file written by
 * scripts/mcp-personal-login.mjs (never argv, never printed).
 * Use a synthetic account's token. Exit 0 only when every check passes.
 * See docs/mcp-personal-pilot.md.
 */
import {
  checkAuthenticated,
  checkUnauthenticated,
  discoverCourse,
  report,
} from "./lib/mcp-personal-pilot.mjs";
import { readTokenFile } from "./lib/mcp-personal-login.mjs";

const args = process.argv.slice(2);
const base = args.find((a) => /^https?:\/\//.test(a));
const expect = args[args.indexOf("--expect") + 1];
const authed = args.includes("--authed");
if (!base || !["on", "off"].includes(expect)) {
  console.error("usage: mcp-personal-smoke.mjs <base-url> --expect on|off [--authed]");
  process.exit(1);
}
const checks = await checkUnauthenticated({ base, expect: /** @type {"on" | "off"} */ (expect) });
if (authed) {
  const fileFlag = args.indexOf("--token-file");
  let token = process.env.ACADEMY_ME_TOKEN;
  if (fileFlag !== -1) {
    try {
      token = readTokenFile(args[fileFlag + 1]).accessToken;
    } catch (err) {
      console.error(`FAIL token file: ${err instanceof Error ? err.message : "unreadable"}`);
      process.exit(1);
    }
  }
  if (expect !== "on" || !token) {
    console.error("--authed needs --expect on and ACADEMY_ME_TOKEN in the environment or --token-file");
    process.exit(1);
  }
  const courseId = await discoverCourse({ base });
  checks.push({
    name: "a course id is discoverable from the public catalog",
    ok: typeof courseId === "string",
    detail: String(courseId),
  });
  if (courseId) checks.push(...(await checkAuthenticated({ base, token, courseId })));
}
process.exit(report(checks) ? 0 : 2);
