// Prints the Hono route table (method + path) of server/app.mjs for the
// environment it is started in, on one line prefixed "ROUTES_JSON=" (the
// app's migrations also write to stdout). Needs DATABASE_URL, like the app.
import "./client-dist-fixture.mjs";
import { writeGeneratedFixture } from "./academy-generated-fixture.mjs";

if (process.env.ACADEMY_MCP === "on") process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
const { app } = await import("../../server/app.mjs");
const routes = app.routes.map((r) => `${r.method} ${r.path}`);
process.stdout.write(`\nROUTES_JSON=${JSON.stringify(routes)}\n`);
process.exit(0);
