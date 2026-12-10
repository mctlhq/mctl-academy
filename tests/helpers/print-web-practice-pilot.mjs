// Prints what GET /api/sign-in-options answers, in the environment it is started in, to each cookie of
// WEB_PILOT_PROBE_COOKIES (a JSON array; null is a request without a cookie), and how many session reads the route made.
// With WEB_PILOT_PROBE_GET_SESSION=throw every session read throws, as a database outage does; otherwise the real
// better-auth lookup runs against DATABASE_URL. server/app.mjs reads its flags at import, so each flag state needs a
// process of its own. Prefix of the printed line: "WEB_PILOT_PROBE_JSON=". The printed object also carries `logs`, every
// console.log/info/warn/error line of the process up to the probe, with its level, so that a test can read the boot lines.
import "./client-dist-fixture.mjs";
import { writeGeneratedFixture } from "./academy-generated-fixture.mjs";

// Installed before server/app.mjs is imported, so its boot lines are caught.
/** @type {Array<{ level: string, line: string }>} */
const logs = [];
for (const level of /** @type {const} */ (["log", "info", "warn", "error"])) {
  const original = console[level];
  console[level] = (/** @type {unknown[]} */ ...args) => {
    logs.push({ level, line: args.map(String).join(" ") });
    original(...args);
  };
}

if (process.env.ACADEMY_SESSIONS === "on") process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
const { auth } = await import("../../server/auth.mjs");
const { app } = await import("../../server/app.mjs");

let reads = 0;
const real = auth.api.getSession;
// The route calls auth.api.getSession at request time, so replacing it after the import is what the route sees.
auth.api.getSession = /** @type {typeof real} */ (
  async (/** @type {Parameters<typeof real>} */ ...args) => {
    reads += 1;
    if (process.env.WEB_PILOT_PROBE_GET_SESSION === "throw") throw new Error("session store unavailable");
    return real(...args);
  }
);

/** @type {Array<string | null>} */
const cookies = JSON.parse(process.env.WEB_PILOT_PROBE_COOKIES ?? "[null]");
const answers = [];
for (const cookie of cookies) {
  const res = await app.request("/api/sign-in-options", cookie ? { headers: { cookie } } : undefined);
  answers.push({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() });
}
process.stdout.write(`\nWEB_PILOT_PROBE_JSON=${JSON.stringify({ answers, reads, logs })}\n`);
process.exit(0);
