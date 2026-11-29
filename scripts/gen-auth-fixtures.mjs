// Regenerates tests/fixtures/auth-options-fingerprint.json and
// tests/fixtures/app-routes*.json from a fixed synthetic environment.
// Run on the base sources before any change to the guarded behaviour:
//   node scripts/gen-auth-fixtures.mjs
// The route fixtures need DATABASE_URL (the app boots its database); pass
// --skip-routes to regenerate the fingerprint only.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixed = {
  PATH: process.env.PATH,
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:8080",
  BETTER_AUTH_URL: "http://localhost:8080",
  BETTER_AUTH_SECRET: "synthetic-fixture-value-not-a-real-one",
  DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/mctl_academy_ci",
};

function run(script, extra) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd: root, env: { ...fixed, ...extra } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) =>
      code === 0 ? resolve(out) : reject(new Error(`${script} failed: ${err.slice(-2000)}`)),
    );
  });
}

const routes = (out) => {
  const line = out.split("\n").find((l) => l.startsWith("ROUTES_JSON="));
  if (!line) throw new Error("no ROUTES_JSON line in output");
  return JSON.stringify(JSON.parse(line.slice("ROUTES_JSON=".length)), null, 2) + "\n";
};

const fixture = (name) => path.join(root, "tests/fixtures", name);

writeFileSync(
  fixture("auth-options-fingerprint.json"),
  await run("tests/helpers/print-auth-fingerprint.mjs", {}),
);
writeFileSync(
  fixture("auth-options-fingerprint-mcp-auth-on.json"),
  await run("tests/helpers/print-auth-fingerprint.mjs", { ACADEMY_MCP_AUTH: "on", ACADEMY_MCP: "on" }),
);
writeFileSync(
  fixture("oauth-provider-endpoints.json"),
  await run("tests/helpers/print-oauth-endpoints.mjs", { ACADEMY_MCP_AUTH: "on", ACADEMY_MCP: "on" }),
);
if (!process.argv.includes("--skip-routes")) {
  writeFileSync(fixture("app-routes.json"), routes(await run("tests/helpers/print-app-routes.mjs", {})));
  writeFileSync(
    fixture("app-routes-mcp-on.json"),
    routes(await run("tests/helpers/print-app-routes.mjs", { ACADEMY_MCP: "on" })),
  );
}
