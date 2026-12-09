// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// Own file (own process): server/app.mjs reads the flags once, at import.
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_APPS = "on";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
delete process.env.PUBLIC_BASE_URL;
const { app } = await import("../server/app.mjs");
const { CATALOG_APP_URI, CATALOG_APP_V1_URI } = await import("../server/academy/catalog-widget.mjs");

const rpc = async (method) =>
  (
    await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method }),
    })
  ).json();

test("ACADEMY_MCP_APPS=on: the application serves the view and links both tools", async () => {
  const { tools } = (await rpc("tools/list")).result;
  assert.deepEqual(
    tools.map((t) => t._meta?.ui?.resourceUri),
    [CATALOG_APP_URI, CATALOG_APP_URI],
  );
  assert.deepEqual(
    (await rpc("resources/list")).result.resources.map((r) => r.uri),
    [CATALOG_APP_V1_URI, CATALOG_APP_URI],
  );
});
