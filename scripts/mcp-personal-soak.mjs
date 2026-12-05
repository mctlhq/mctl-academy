#!/usr/bin/env node
/**
 * Low-rate soak of /mcp/me with a synthetic learner (default 40 minutes, one call
 * every 10 s). Refreshes the access token with rotation before it expires, so the
 * run also exercises the refresh grant. Read-only.
 *
 *   ACADEMY_ME_CLIENT_ID=... ACADEMY_ME_REFRESH_TOKEN=... \
 *     node scripts/mcp-personal-soak.mjs <base-url> [--minutes 40] [--interval-s 10]
 *   node scripts/mcp-personal-soak.mjs <base-url> --token-file <path> [--minutes 40]
 *
 * Credentials come from the environment or a 0600 token file written by
 * scripts/mcp-personal-login.mjs, and are never printed. With --token-file the rotated
 * refresh token is written back after every refresh (one live copy, never two). Exit 0 only
 * on a pass (see `soak` in scripts/lib/mcp-personal-pilot.mjs).
 */
import { discoverCourse, soak } from "./lib/mcp-personal-pilot.mjs";
import { readTokenFile, writeTokenFile } from "./lib/mcp-personal-login.mjs";

const args = process.argv.slice(2);
const base = args.find((a) => /^https?:\/\//.test(a));
const num = (flag, dflt) => {
  const i = args.indexOf(flag);
  return i === -1 ? dflt : Number(args[i + 1]);
};
const minutes = num("--minutes", 40);
const intervalS = num("--interval-s", 10);
const tokenFileFlag = args.indexOf("--token-file");
const tokenFile = tokenFileFlag === -1 ? undefined : args[tokenFileFlag + 1];
let stored;
if (tokenFile) {
  try {
    stored = readTokenFile(tokenFile);
  } catch (err) {
    console.error(`FAIL token file: ${err instanceof Error ? err.message : "unreadable"}`);
    process.exit(1);
  }
}
const clientId = stored?.clientId ?? process.env.ACADEMY_ME_CLIENT_ID;
const refreshToken = stored?.refreshToken ?? process.env.ACADEMY_ME_REFRESH_TOKEN;
if (!base || !clientId || !refreshToken || !(minutes > 0) || !(intervalS > 0)) {
  console.error(
    "usage: mcp-personal-soak.mjs <base-url> [--minutes N] [--interval-s N]; needs ACADEMY_ME_CLIENT_ID and ACADEMY_ME_REFRESH_TOKEN",
  );
  process.exit(1);
}
const courseId = await discoverCourse({ base });
if (!courseId) {
  console.error("FAIL no course discoverable from the public catalog");
  process.exit(2);
}
const result = await soak({
  base,
  clientId,
  refreshToken,
  ...(stored && stored.expiresAt > Date.now()
    ? { accessToken: stored.accessToken, accessExpiresInMs: stored.expiresAt - Date.now() }
    : {}),
  courseId,
  durationMs: minutes * 60_000,
  intervalMs: intervalS * 1000,
  onRotate: tokenFile
    ? (t) =>
        writeTokenFile(tokenFile, {
          base,
          clientId,
          accessToken: t.accessToken,
          refreshToken: t.refreshToken,
          expiresAt: Date.now() + t.expiresInMs,
        })
    : undefined,
});
console.log(JSON.stringify({ minutes, intervalS, ...result }));
console.log(result.pass ? "PASS soak" : "FAIL soak");
process.exit(result.pass ? 0 : 2);
