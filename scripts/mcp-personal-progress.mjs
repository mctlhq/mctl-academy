#!/usr/bin/env node
/**
 * Prints what `academy_get_progress` returns for the synthetic pilot account, for the
 * web/MCP parity check (compare it with the Progress page of the same account). The
 * answer is counts for the caller's own server-recorded attempts; it carries no
 * identity, token or question id. The token comes from a 0600 token file (never argv).
 *
 *   node scripts/mcp-personal-progress.mjs <base-url> --token-file <path> [--course <id>]
 */
import { discoverCourse, rpc } from "./lib/mcp-personal-pilot.mjs";
import { readTokenFile } from "./lib/mcp-personal-login.mjs";

const args = process.argv.slice(2);
const base = args.find((a) => /^https?:\/\//.test(a));
const opt = (flag) => {
  const i = args.indexOf(flag);
  return i === -1 ? undefined : args[i + 1];
};
const file = opt("--token-file");
if (!base || !file) {
  console.error("usage: mcp-personal-progress.mjs <base-url> --token-file <path> [--course <id>]");
  process.exit(1);
}
let token;
try {
  token = readTokenFile(file).accessToken;
} catch (err) {
  console.error(`FAIL token file: ${err instanceof Error ? err.message : "unreadable"}`);
  process.exit(1);
}
const courseId = opt("--course") ?? (await discoverCourse({ base }));
if (!courseId) {
  console.error("FAIL no course id");
  process.exit(2);
}
const r = await rpc({
  base,
  token,
  method: "tools/call",
  params: { name: "academy_get_progress", arguments: { courseId } },
});
const out = r.json?.result;
if (r.status !== 200 || !out || out.isError) {
  console.error(`FAIL status ${r.status}`);
  process.exit(2);
}
console.log(JSON.stringify({ courseId, progress: out.structuredContent }, null, 2));
