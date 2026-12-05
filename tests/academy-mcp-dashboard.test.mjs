import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { captureWire, FLAG_OFF_FIXTURE } from "./helpers/mcp-dashboard-wire.mjs";

// The personal dashboard view (issue #706). The first test pins, byte for byte,
// what both endpoints answer without it: the fixture was generated before the
// dashboard code existed.
const FLAG_OFF = JSON.parse(readFileSync(FLAG_OFF_FIXTURE, "utf8"));

test("without the dashboard flag both endpoints answer the pinned bytes", async () => {
  assert.deepEqual(await captureWire(), FLAG_OFF);
});
