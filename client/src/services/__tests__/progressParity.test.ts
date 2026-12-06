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
import { recommendDomain, studyPlan } from "../../../../shared/progress.mjs";

const stats = () => calculateProgressStats(fixture.scope, getStoredAttempts(), fixture.domainTitles);
const recommended = (progress: ReturnType<typeof stats>, weights: Record<string, number>) =>
  recommendDomain(progress.domainProgress, new Map(Object.entries(weights)))?.domainId ?? null;
const openMistakes = (progress: ReturnType<typeof stats>) =>
  Object.fromEntries(
    progress.domainProgress.map((d) => [d.domainId, d.attemptedQuestions - d.correctQuestions]),
  );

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
    expect(recommended(stats(), fixture.domainWeights)).toBe(fixture.expectedRecommendation);
    expect(openMistakes(stats())).toEqual(fixture.expectedOpenMistakes);
  });

  it("recommends the same domain on a tie, by weight and then by id", async () => {
    const tie = fixture.tie;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ attempts: tie.apiAttempts }), { status: 200 })),
    );
    setSyncEnabled(true);
    expect(await syncFromServer()).toBe("synced");
    const progress = calculateProgressStats(tie.scope, getStoredAttempts(), tie.domainTitles);
    expect(progress).toEqual(tie.expected);
    expect(openMistakes(progress)).toEqual(tie.expectedOpenMistakes);
    for (const { domainWeights, expectedRecommendation } of tie.weightCases) {
      expect(recommended(progress, domainWeights)).toBe(expectedRecommendation);
    }
  });

  it("plans the same steps as the server test over the same fixture", async () => {
    const cases = [
      fixture,
      ...fixture.tie.weightCases.map((w) => ({ ...fixture.tie, ...w })),
      fixture.emptyDomain,
    ];
    expect(cases).toHaveLength(4);
    for (const c of cases) {
      resetMemoryFallback();
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(JSON.stringify({ attempts: c.apiAttempts }), { status: 200 })),
      );
      setSyncEnabled(true);
      expect(await syncFromServer()).toBe("synced");
      const progress = calculateProgressStats(c.scope, getStoredAttempts(), c.domainTitles);
      // As StudyPlanSection calls it: the course's domains with their weights.
      const domains = Object.entries(c.domainWeights as Record<string, number>);
      const plan = studyPlan(
        progress.domainProgress,
        new Map(domains),
        domains.map(([id]) => ({ id })),
      );
      expect(JSON.stringify(plan)).toBe(JSON.stringify(c.expectedPlan));
      setSyncEnabled(false);
    }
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
