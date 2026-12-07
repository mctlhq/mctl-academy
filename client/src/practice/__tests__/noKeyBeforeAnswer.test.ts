import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import { useServerPracticeSession, type ServerPracticeSession } from "../useServerPracticeSession";
import { resetMemoryFallback, setProgressOwner, setSyncEnabled } from "../../services/progressStore";
import { resetStorage } from "../../services/storage";

// Issue #709 (A6), stop condition of design.md: "pre-answer key in any recovery response". Whatever a response
// carries, before an answer the screen holds the stem and the options' text and nothing that says which option
// is right or why. Synthetic data only. The responses below are deliberately polluted: the server never sends
// these fields, so this is the client's own guard, on every way a card arrives (a read, a start, a conflict).

const SESSION = "11111111-1111-4111-8111-111111111111";
const LEAK = "LEAKED-KEY-OR-EXPLANATION";

const pollutedCard = (position: number) => ({
  position,
  questionId: `q-syn-${position}`,
  questionRevision: `rev-${position}`,
  domainTitle: "Synthetic domain",
  stem: `Synthetic stem ${position}`,
  correct: true,
  correctOptionId: "a",
  explanation: LEAK,
  sources: [{ title: LEAK, url: "https://example.test/x", excerpt: LEAK }],
  options: ["c", "a", "d", "b"].map((id) => ({
    id,
    text: `Option ${id} of ${position}`,
    correct: id === "a",
    explanation: LEAK,
    answer: LEAK,
  })),
});
const pollutedSnapshot = (position: number) => ({
  sessionId: SESSION,
  mode: "practice",
  courseId: "agentic-ai-builder",
  domainId: null,
  filter: "remaining",
  status: "active",
  sessionVersion: 1 + position,
  expiresAt: "2026-12-31T00:00:00.000Z",
  counts: { total: 3, answered: position, correct: 0, skipped: 0, withdrawn: 0, remaining: 3 - position },
  currentItem: pollutedCard(position),
  answerKey: LEAK,
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let scope: EffectScope;
let routes: (url: string, init?: RequestInit) => Response | undefined;
beforeEach(() => {
  resetMemoryFallback();
  resetStorage();
  setProgressOwner("user-1");
  setSyncEnabled(true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/attempts") return json(200, { attempts: [] });
      return routes(url, init) ?? json(500, { error: "unscripted" });
    }),
  );
});
afterEach(() => {
  scope?.stop();
  setSyncEnabled(false);
  vi.unstubAllGlobals();
});

function open(): ServerPracticeSession {
  scope = effectScope();
  let session!: ServerPracticeSession;
  scope.run(() => {
    session = useServerPracticeSession({
      courseId: "agentic-ai-builder",
      owner: "user-1",
      page: { filter: "remaining", domainId: null },
    });
  });
  return session;
}
const settle = (s: ServerPracticeSession) =>
  vi.waitFor(() => {
    expect(s.busy.value).toBe(false);
    expect(s.phase.value).toBe("ready");
  });

/** Nothing about the key or an explanation is held, in the card or in what the screen is handed. */
function expectNoKey(s: ServerPracticeSession) {
  const item = s.snapshot.value!.currentItem!;
  expect(Object.keys(item).sort()).toEqual(
    ["domainTitle", "options", "position", "questionId", "questionRevision", "stem"].sort(),
  );
  for (const o of item.options) expect(Object.keys(o).sort()).toEqual(["id", "text"]);
  expect(JSON.stringify(s.snapshot.value)).not.toContain(LEAK);
  const shown = s.current.value!;
  expect(shown.options.map((o) => o.correct)).toEqual([false, false, false, false]);
  expect(shown.options.map((o) => o.explanation)).toEqual(["", "", "", ""]);
  expect(shown.sources).toBeUndefined();
  expect(JSON.stringify(shown)).not.toContain(LEAK);
  expect(s.firstCorrect.value).toBeUndefined();
}

describe("no answer key or explanation before an answer", () => {
  it("a read of the session by course", async () => {
    routes = (url) =>
      url.startsWith("/api/practice-sessions/session")
        ? json(200, { snapshot: pollutedSnapshot(0) })
        : undefined;
    const s = open();
    await settle(s);
    expectNoKey(s);
  });

  it("a start", async () => {
    routes = (url) => {
      if (url.startsWith("/api/practice-sessions/session")) return json(404, { error: "not_found" });
      if (url === "/api/practice-sessions/start")
        return json(200, { snapshot: pollutedSnapshot(0), resumed: false });
      return undefined;
    };
    const s = open();
    await settle(s);
    expectNoKey(s);
  });

  it("the snapshot of a conflict, after an answer that was refused", async () => {
    routes = (url) => {
      if (url.startsWith("/api/practice-sessions/session"))
        return json(200, { snapshot: pollutedSnapshot(0) });
      if (url === "/api/practice-sessions/submit")
        return json(409, { error: "version_conflict", snapshot: pollutedSnapshot(1) });
      return undefined;
    };
    const s = open();
    await settle(s);
    s.selectOption("b");
    await vi.waitFor(() => expect(s.notice.value).toBe("session_moved"));
    await settle(s);
    expect(s.snapshot.value!.currentItem!.position).toBe(1);
    expectNoKey(s);
  });
});
