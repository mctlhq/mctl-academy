import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { probe, assertProbe, BASE_STATUS_MCP_ON } from "./helpers/mcp-auth-probe.mjs";

process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const lines = [];
const origWarn = console.warn;
console.warn = (...args) => {
  lines.push(args.join(" "));
  origWarn(...args);
};
const { app } = await import("../server/app.mjs");
console.warn = origWarn;

test("T6 flag on and valid: probed paths and the route table equal the flag-off ones", async () => {
  assertProbe(assert, await probe(app, BASE_STATUS_MCP_ON));
  const expected = JSON.parse(
    readFileSync(new URL("./fixtures/app-routes-mcp-on.json", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    app.routes.map((r) => `${r.method} ${r.path}`),
    expected,
  );
});

test("T6 /mcp still refuses Authorization and Cookie", async () => {
  for (const headers of [{ authorization: "Bearer x" }, { cookie: "a=b" }]) {
    const res = await app.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /credentials_not_accepted/);
  }
});

test("T6 logs exactly one [mcp-auth] line", () => {
  assert.equal(lines.filter((l) => l.startsWith("[mcp-auth]")).length, 1);
});
