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
  saveRawAttempts,
  setProgressOwner,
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

  it("differs only because of local-only rows, which never become server data", async () => {
    const posted: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        // The server accepts nothing from this device in this scenario.
        if (init?.method === "POST") {
          posted.push(JSON.parse(String(init.body)).questionId);
          return new Response("{}", { status: 503 });
        }
        return new Response(JSON.stringify({ attempts: fixture.apiAttempts }), { status: 200 });
      }),
    );
    // A guest answer, adopted into the account at sign-in.
    recordAttempt("q-local-guest", "domain-2", true, "a");
    setProgressOwner("parity-user");
    const now = new Date().toISOString();
    const local = (questionId: string) => ({
      questionId,
      domain: "domain-1",
      correct: true,
      attemptedAt: now,
    });
    saveRawAttempts([
      ...getStoredAttempts(),
      // Recorded before #208: no optionId.
      local("q-fixture0000003"),
      // Refused by the server for good.
      { ...local("q-fixture0000002"), optionId: "a", serverRejected: true },
      // Answered offline, not yet sent.
      { ...local("q-fixture0000001"), correct: false, optionId: "b" },
    ]);

    setSyncEnabled(true);
    expect(await syncFromServer()).toBe("failed");
    expect(posted.sort()).toEqual(["q-fixture0000001", "q-local-guest"]);
    // The device now shows its own answers, not the server's: three attempted
    // and two correct, against two and one in the shared expectation.
    expect([stats().totalAttempted, stats().totalCorrect]).toEqual([3, 2]);
    expect([fixture.expected.totalAttempted, fixture.expected.totalCorrect]).toEqual([2, 1]);
  });
});
