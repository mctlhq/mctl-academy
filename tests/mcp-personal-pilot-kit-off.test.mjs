import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import assert from "node:assert/strict";

// The pre-activation baseline of the pilot kit: with the personal flag off, the
// personal surface does not exist and the check says so (and goes red when it does).
delete process.env.ACADEMY_MCP_AUTH;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
const { app } = await import("../server/app.mjs");
const kit = await import("../scripts/lib/mcp-personal-pilot.mjs");
const f = /** @type {typeof fetch} */ (
  (url, init) => {
    const u = new URL(String(url));
    return app.request(u.pathname + u.search, init);
  }
);

test("flag off: the baseline passes and the flag-on checks fail", async () => {
  const off = await kit.checkUnauthenticated({ base: "http://localhost:8080", fetch: f, expect: "off" });
  assert.deepEqual(
    off.filter((c) => !c.ok),
    [],
  );
  const on = await kit.checkUnauthenticated({ base: "http://localhost:8080", fetch: f, expect: "on" });
  assert.ok(on.some((c) => !c.ok));
});
