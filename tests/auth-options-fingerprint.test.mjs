import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { REDACTED, fingerprintAuthOptions } from "./helpers/auth-options-fingerprint.mjs";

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

test("T7 redaction hides strings under secret-looking keys, not settings", () => {
  const print = (options) => JSON.parse(fingerprintAuthOptions(options));
  assert.equal(print({ account: { encryptOAuthTokens: true } }).account.encryptOAuthTokens, true);
  assert.equal(print({ account: { encryptOAuthTokens: false } }).account.encryptOAuthTokens, false);
  assert.deepEqual(
    print({
      secret: "s",
      secrets: [{ version: 1, value: "s" }],
      emailAndPassword: { enabled: true, a: ["s"] },
    }),
    {
      secret: REDACTED,
      secrets: [{ value: REDACTED, version: 1 }],
      emailAndPassword: { a: [REDACTED], enabled: true },
    },
  );
});

const cases = [
  ["unset", {}],
  ["On", { ACADEMY_MCP_AUTH: "On" }],
  ["true", { ACADEMY_MCP_AUTH: "true" }],
];
for (const [name, env] of cases) {
  test(`T7 betterAuth options fingerprint equals base with flag ${name}`, () => {
    assert.equal(fingerprint(env), fixture);
  });
}

const onFixture = readFileSync(
  path.join(repoRoot, "tests/fixtures/auth-options-fingerprint-mcp-auth-on.json"),
  "utf8",
);

test("T12 valid on equals the flag-on fixture", () => {
  assert.equal(fingerprint({ ACADEMY_MCP_AUTH: "on", ACADEMY_MCP: "on" }), onFixture);
  assert.doesNotMatch(onFixture, /synthetic-fixture-value/);
});

test("T12 flag-on fixture differs from base only by the appended oauth-provider and resource plugins", () => {
  const base = JSON.parse(fixture);
  const on = JSON.parse(onFixture);
  assert.deepEqual(on.plugins, [
    ...base.plugins,
    "plugin:oauth-provider",
    "plugin:academy-mcp-resource",
    "plugin:academy-mcp-dcr",
    "plugin:academy-oauth-fence",
    "plugin:academy-token-refusal-log",
  ]);
  const { verification, ...hooks } = on.databaseHooks;
  assert.deepEqual(verification, { create: { before: "fn:before" } });
  assert.deepEqual({ ...on, plugins: null, databaseHooks: hooks }, { ...base, plugins: null });
});

const ZITADEL = {
  ZITADEL_ISSUER: "https://zitadel.example",
  ZITADEL_CLIENT_ID: "synthetic-client",
  ZITADEL_CLIENT_SECRET: "synthetic-fixture-value-not-a-real-one",
};

test("T12 with ZITADEL configured the seam's plugins follow generic-oauth", () => {
  const offText = fingerprint(ZITADEL);
  const onText = fingerprint({ ...ZITADEL, ACADEMY_MCP_AUTH: "on", ACADEMY_MCP: "on" });
  assert.doesNotMatch(offText + onText, /synthetic-fixture-value/);
  const off = JSON.parse(offText);
  const on = JSON.parse(onText);
  assert.deepEqual(off.plugins, ["plugin:generic-oauth"]);
  assert.deepEqual(on.plugins, [
    "plugin:generic-oauth",
    "plugin:oauth-provider",
    "plugin:academy-mcp-resource",
    "plugin:academy-mcp-dcr",
    "plugin:academy-oauth-fence",
    "plugin:academy-token-refusal-log",
  ]);
  const { verification, ...hooks } = on.databaseHooks;
  assert.deepEqual(verification, { create: { before: "fn:before" } });
  assert.deepEqual({ ...on, plugins: null, databaseHooks: hooks }, { ...off, plugins: null });
});
