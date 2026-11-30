// The client half of the web/MCP parity check: the real syncFromServer over
// the committed GET /api/attempts body must give the same statistics the
// server test asserts for academy_get_progress on the same rows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "../../../../tests/fixtures/progress-parity.json";
import {
  calculateProgressStats,
  getStoredAttempts,
  recordAttempt,
  resetMemoryFallback,
  setSyncEnabled,
  syncFromServer,
} from "../progressStore";

const stats = () => calculateProgressStats(fixture.scope, getStoredAttempts(), fixture.domainTitles);

describe("web and MCP progress parity", () => {
  const requests: string[] = [];

  beforeEach(() => {
    resetMemoryFallback();
    requests.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        requests.push(init?.method ?? "GET");
        return new Response(JSON.stringify({ attempts: fixture.apiAttempts }), { status: 200 });
      }),
    );
  });

  afterEach(() => {
    setSyncEnabled(false);
    vi.unstubAllGlobals();
  });

  it("matches after a real sync of a device that holds only server rows", async () => {
    setSyncEnabled(true);
    expect(await syncFromServer()).toBe("synced");
    expect(getStoredAttempts()).toHaveLength(fixture.apiAttempts.length);
    expect(requests).toEqual(["GET"]);
    expect(stats()).toEqual(fixture.expected);
  });

  it("differs only because of a local-only row, which never reaches the server data", async () => {
    // A pre-#208 style row (no optionId) is never sent.
    recordAttempt("q-fixture0000003", "domain-2", true);
    setSyncEnabled(true);
    expect(await syncFromServer()).toBe("synced");
    expect(requests).toEqual(["GET"]);
    expect(stats().totalAttempted).toBe(fixture.expected.totalAttempted + 1);
  });
});
