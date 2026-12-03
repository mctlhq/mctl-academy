#!/usr/bin/env node
/**
 * One-time login of the synthetic pilot account, run by that account's owner on their own
 * machine. No cookie and no token ever goes through argv, stdout or a chat:
 *
 *   node scripts/mcp-personal-login.mjs <base-url> --client-id <id> [--port 8765] [--token-file <path>]
 *
 * It prints one URL; open it in a browser, sign in to Academy with the synthetic GitHub
 * account and accept the consent page. The code is received on http://127.0.0.1:<port>,
 * exchanged with PKCE, and the tokens are written to the token file (mode 0600, default
 * ~/.config/academy-pilot/<client-id>.json). Then:
 *
 *   node scripts/mcp-personal-smoke.mjs <base-url> --expect on --authed --token-file <path>
 *   node scripts/mcp-personal-soak.mjs  <base-url> --token-file <path>
 *
 * The redirect URI must be registered on the client exactly: http://127.0.0.1:<port>/callback.
 * See docs/mcp-pilot-operator-runbook.md.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildAuthorizeUrl,
  exchangeCode,
  makePkce,
  startCallbackServer,
  writeTokenFile,
} from "./lib/mcp-personal-login.mjs";
import { randomBytes } from "node:crypto";

const args = process.argv.slice(2);
const base = args.find((a) => /^https?:\/\//.test(a));
const opt = (flag, dflt) => {
  const i = args.indexOf(flag);
  return i === -1 ? dflt : args[i + 1];
};
const clientId = opt("--client-id");
const port = Number(opt("--port", "8765"));
const file = opt(
  "--token-file",
  clientId ? join(homedir(), ".config", "academy-pilot", `${clientId}.json`) : undefined,
);
if (!base || !clientId || !Number.isInteger(port) || port < 1 || port > 65535 || !file) {
  console.error("usage: mcp-personal-login.mjs <base-url> --client-id <id> [--port N] [--token-file path]");
  process.exit(1);
}
const redirectUri = `http://127.0.0.1:${port}/callback`;
const { verifier, challenge } = makePkce();
const state = randomBytes(16).toString("base64url");
const server = startCallbackServer({ port, path: "/callback", state });
try {
  await server.listening;
} catch {
  console.error("FAIL could not listen on 127.0.0.1 (is the port in use?)");
  process.exit(2);
}
console.log("Open this URL in your browser, sign in with the synthetic account and accept the consent page:");
console.log(buildAuthorizeUrl({ base, clientId, redirectUri, challenge, state }));
console.log(`Waiting on ${redirectUri} (5 minutes) ...`);
try {
  const { code } = await server.result;
  const t = await exchangeCode({ base, clientId, redirectUri, code, verifier });
  writeTokenFile(file, {
    base,
    clientId,
    accessToken: t.accessToken,
    refreshToken: t.refreshToken,
    expiresAt: Date.now() + t.expiresInMs,
  });
  console.log(
    JSON.stringify({
      ok: true,
      tokenFile: file,
      refreshToken: t.refreshToken !== null,
      expiresInS: t.expiresInMs / 1000,
    }),
  );
} catch (err) {
  console.error(`FAIL ${err instanceof Error ? err.message : "login_failed"}`);
  process.exit(2);
}
