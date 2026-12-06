import { describe, expect, it } from "vitest";
import {
  MCP_CAPABILITY_ROWS,
  STALENESS_DAYS,
  capabilityFreshness,
  capabilityStatement,
  type McpCapabilityRow,
  type McpStage,
  type McpStatementState,
} from "../seo/mcpCapabilities.mjs";

// The capability record is plain .mjs shared with the server, whose suite
// (tests/mcp-capabilities.test.mjs) holds the full set of rules. This file
// proves the client half: the same module, imported through the client's
// toolchain and its strict type declarations, puts the staleness boundary on
// the same UTC day as the server does, with the clock handed in by the caller.

const row: McpCapabilityRow = {
  client: "fixture",
  surface: "Fixture (chat)",
  endpoint: "/mcp",
  capability: "text",
  result: "pass",
  clientVersion: null,
  observedAt: "2026-12-03",
  serverRelease: null,
  evidenceRef: "docs/fixture.md#fixture",
};

const metStages: McpStage[] = [
  {
    id: "anonymous",
    endpoint: "/mcp",
    criteria: [
      {
        id: "fixture",
        criterion: "fixture criterion",
        result: "met",
        observedAt: "2026-12-05",
        release: "0.1.127",
        evidenceRef: "docs/fixture.md#fixture",
      },
    ],
  },
];

describe("capability record in the client", () => {
  it("keeps a row current through day 90 and calls it not rechecked from day 91", () => {
    expect(STALENESS_DAYS).toBe(90);
    expect(capabilityFreshness(row, new Date("2027-03-03T23:59:59.999Z"))).toBe("current");
    expect(capabilityFreshness(row, new Date("2027-03-04T00:00:00.000Z"))).toBe("not_rechecked");
  });

  it("decides the statement from the injected clock and the stage, never from the row alone", () => {
    const states = (stages: McpStage[]): McpStatementState[] =>
      ["2027-03-03T23:59:59.999Z", "2027-03-04T00:00:00.000Z"].map(
        (now) => capabilityStatement(row, new Date(now), stages).state,
      );
    expect(states(metStages)).toEqual(["verified", "not_rechecked"]);
    expect(states([])).toEqual(["unverified", "not_rechecked"]);
    expect(capabilityStatement(undefined, Date.UTC(2026, 11, 10), metStages)).toEqual({
      state: "not_run",
      observedAt: null,
    });
  });

  it("refuses to answer without a clock", () => {
    const unclocked = capabilityFreshness as (row: McpCapabilityRow, now?: Date) => string;
    expect(() => unclocked(row)).toThrow(TypeError);
  });

  it("verifies nothing on a browser clock set back before the observation", () => {
    // One day behind is the slack for a run dated east of UTC; further back the age is not known.
    expect(capabilityFreshness(row, new Date("2026-12-02T00:00:00.000Z"))).toBe("current");
    expect(capabilityFreshness(row, new Date("2026-12-01T23:59:59.999Z"))).toBe("not_rechecked");
    expect(capabilityStatement(row, new Date("2001-01-01T00:00:00.000Z"), metStages).state).toBe(
      "not_rechecked",
    );
  });

  it("ships the real rows frozen", () => {
    expect(MCP_CAPABILITY_ROWS.length).toBeGreaterThan(0);
    expect(Object.isFrozen(MCP_CAPABILITY_ROWS)).toBe(true);
    expect(MCP_CAPABILITY_ROWS.every((r) => Object.isFrozen(r))).toBe(true);
  });
});
