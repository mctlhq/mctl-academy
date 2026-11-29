import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function boot(env) {
  const base = { ...process.env, PORT: "0", NODE_ENV: "test", BETTER_AUTH_SECRET: "synthetic-boot-test" };
  for (const k of ["ACADEMY_MCP", "ACADEMY_MCP_AUTH", "PUBLIC_BASE_URL", "BETTER_AUTH_URL"]) delete base[k];
  return spawnSync(process.execPath, ["server/index.mjs"], {
    cwd: repoRoot,
    env: { ...base, ACADEMY_MCP_AUTH: "on", ...env },
    timeout: 20000,
    encoding: "utf8",
  });
}

const OK = {
  ACADEMY_MCP: "on",
  PUBLIC_BASE_URL: "http://localhost:8080",
  BETTER_AUTH_URL: "http://localhost:8080",
};

describe("T4 ACADEMY_MCP_AUTH=on refuses to boot on a misconfiguration", () => {
  /** @type {[string, Record<string, string | undefined>, RegExp][]} */
  const cases = [
    ["without ACADEMY_MCP", { ...OK, ACADEMY_MCP: undefined }, /ACADEMY_MCP_AUTH=on requires ACADEMY_MCP=on/],
    ["without PUBLIC_BASE_URL", { ...OK, PUBLIC_BASE_URL: undefined }, /requires PUBLIC_BASE_URL/],
    ["without BETTER_AUTH_URL", { ...OK, BETTER_AUTH_URL: undefined }, /requires BETTER_AUTH_URL/],
    [
      "with a cross-origin BETTER_AUTH_URL",
      { ...OK, BETTER_AUTH_URL: "http://localhost:9090" },
      /share the origin/,
    ],
    [
      "with a pathful PUBLIC_BASE_URL",
      { ...OK, PUBLIC_BASE_URL: "http://localhost:8080/app" },
      /origin with no path/,
    ],
  ];
  for (const [name, env, re] of cases) {
    test(name, () => {
      const r = boot(env);
      assert.notEqual(r.status, 0);
      assert.match(r.stderr, /\[boot\] Fatal:/);
      assert.match(r.stderr, re);
    });
  }
});
