import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixture = readFileSync(path.join(repoRoot, "tests/fixtures/auth-options-fingerprint.json"), "utf8");

// The fixed environment scripts/gen-auth-fixtures.mjs generates the fixture in.
const FIXED = {
  PATH: process.env.PATH,
  NODE_ENV: "test",
  PUBLIC_BASE_URL: "http://localhost:8080",
  BETTER_AUTH_URL: "http://localhost:8080",
  BETTER_AUTH_SECRET: "synthetic-fixture-value-not-a-real-one",
  DATABASE_URL: process.env.DATABASE_URL ?? "postgresql://postgres:postgres@localhost:5432/mctl_academy_ci",
};

function fingerprint(extra) {
  const r = spawnSync(process.execPath, ["tests/helpers/print-auth-fingerprint.mjs"], {
    cwd: repoRoot,
    env: { ...FIXED, ...extra },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

test("T7 the committed fixture holds no secret-looking value", () => {
  assert.doesNotMatch(fixture, /synthetic-fixture-value/);
});

const cases = [
  ["unset", {}],
  ["On", { ACADEMY_MCP_AUTH: "On" }],
  ["true", { ACADEMY_MCP_AUTH: "true" }],
  ["valid on", { ACADEMY_MCP_AUTH: "on", ACADEMY_MCP: "on" }],
];
for (const [name, env] of cases) {
  test(`T7 betterAuth options fingerprint equals base with flag ${name}`, () => {
    assert.equal(fingerprint(env), fixture);
  });
}
