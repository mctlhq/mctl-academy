// Boots the server's app in this process and prints, as one marked line, the flags the OAuth scope gate was built with
// (null without the latch). Started by tests/mcp-pilot-allowlist.test.mjs in the environment it is given, to read the
// boot's own `[boot] allowlist: <state>` line and the gate's read flag together. An optional argument is a list file to
// boot on instead of the repository's: the first caller of bootPilotAllowlist decides the list of the process.
import { bootPilotAllowlist } from "../../server/academy/session/content-gate.mjs";

if (process.argv[2]) bootPilotAllowlist({ file: process.argv[2] });
const { practiceScopeFlags } = await import("../../server/auth.mjs");
await import("../../server/app.mjs");
process.stdout.write(`\nGATE ${JSON.stringify(practiceScopeFlags)}\n`);
process.exit(0);
