// Prints what GET /api/sign-in-options answers in the environment it is
// started in: status, every response header and the body text, on one line
// prefixed "SIGN_IN_OPTIONS_JSON=" (the app's migrations also write to
// stdout). server/app.mjs reads its flags at import, so each flag state needs
// a process of its own. Needs DATABASE_URL, like the app.
import "./client-dist-fixture.mjs";
import { writeGeneratedFixture } from "./academy-generated-fixture.mjs";

if (process.env.ACADEMY_MCP === "on") process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
const { app } = await import("../../server/app.mjs");
const res = await app.request("/api/sign-in-options");
const answer = { status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() };
process.stdout.write(`\nSIGN_IN_OPTIONS_JSON=${JSON.stringify(answer)}\n`);
process.exit(0);
