// Boots the server's app in this process and prints, as one marked line, the flags the OAuth scope gate was built with
// (null without the latch). Started by tests/mcp-pilot-allowlist.test.mjs in the environment it is given, to read the
// boot's own `[boot] allowlist: <state>` line and the gate's read flag together.
const { practiceScopeFlags } = await import("../../server/auth.mjs");
await import("../../server/app.mjs");
process.stdout.write(`\nGATE ${JSON.stringify(practiceScopeFlags)}\n`);
process.exit(0);
