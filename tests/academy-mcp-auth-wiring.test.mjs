import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

test("T8 test:server names every mcp-auth test file", () => {
  const script = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).scripts[
    "test:server"
  ];
  const files = readdirSync(new URL(".", import.meta.url)).filter(
    (f) => /^academy-mcp-auth.*\.test\.mjs$/.test(f) || f === "auth-options-fingerprint.test.mjs",
  );
  assert.ok(files.length >= 5);
  for (const f of files) assert.ok(script.includes(`'tests/${f}'`), f);
});
