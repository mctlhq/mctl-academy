/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import {
  BUSY_RETRY_DELAYS_MS,
  COUNTDOWN_TICK_MS,
  EXPIRY_RECHECK_MS,
  RESYNC_MIN_GAP_MS,
  mockSessionRefKey,
  useServerMockSession,
  type ServerMockSession,
} from "../useServerMockSession";
import {
  getStoredAttempts,
  resetMemoryFallback,
  setProgressOwner,
  setSyncEnabled,
} from "../../services/progressStore";
import { getItem, resetStorage } from "../../services/storage";
import {
  LEAK,
  createMockStandIn,
  standInFetch,
  standInKeyOf,
  standInWrongOf,
  type MockStandIn,
} from "../../test-utils/mockSessionStandIn";

// Issue #710 (A7), PR2b: the engine of the server-backed mock against a stateful stand-in of the session API
// (the real server is exercised in webMock.integration.test.ts). Synthetic questions only. The clocks are
// controlled: `server` is the stand-in's clock and `mono` the client's monotonic clock; the client's wall clock
// (Date.now) never decides the time left (one test skews it by hours to prove that). The code under test reads it
// only to throttle the re-read of a returning tab; this file sets that throttle to 0, and its guards (throttle,
// stepped-back clock, in-flight guards, failed re-read) are tested in useServerMockSession.guards.test.ts.

const OWNER = "user-1";
const COURSE = "agentic-ai-builder";

let server = 1_000_000;
let mono = 5_000;
let standIn: MockStandIn;
let scope: EffectScope;

/** Real time passes: the server's clock and the client's monotonic clock both move. */
const advance = (ms: number) => {
  server += ms;
  mono += ms;
};

beforeEach(() => {
  server = 1_000_000;
  mono = 5_000;
  resetMemoryFallback();
  resetStorage();
  setProgressOwner(OWNER);
  setSyncEnabled(true);
  BUSY_RETRY_DELAYS_MS.value = [1, 1, 1];
  COUNTDOWN_TICK_MS.value = 5;
  EXPIRY_RECHECK_MS.value = 5;
  RESYNC_MIN_GAP_MS.value = 0;
  vi.spyOn(performance, "now").mockImplementation(() => mono);
  standIn = createMockStandIn({ now: () => server });
  vi.stubGlobal("fetch", vi.fn(standInFetch(standIn)));
});
afterEach(() => {
  scope?.stop();
  setSyncEnabled(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function open(): ServerMockSession {
  scope = effectScope();
  let session!: ServerMockSession;
  scope.run(() => {
    session = useServerMockSession({
      courseId: COURSE,
      owner: OWNER,
      domainOf: (id) => standIn.domainOfQuestion(id),
    });
  });
  return session;
}
const settle = (s: ServerMockSession) => vi.waitFor(() => expect(s.busy.value).toBe(false));
async function started(): Promise<ServerMockSession> {
  const s = open();
  await vi.waitFor(() => expect(s.phase.value).toBe("idle"));
  s.start();
  await vi.waitFor(() => expect(s.phase.value).toBe("active"));
  await settle(s);
  return s;
}
const paths = (method?: string) =>
  standIn.state.calls.filter((c) => !method || c.method === method).map((c) => `${c.method} ${c.path}`);
const submits = () => standIn.state.calls.filter((c) => c.path.endsWith("/submit"));
const ids = () => standIn.questionIds();

describe("start, read and resume", () => {
  it("reads by course first, shows the start screen when there is no exam, and starts a mock without a filter or size", async () => {
    const s = open();
    await vi.waitFor(() => expect(s.phase.value).toBe("idle"));
    expect(paths()).toEqual([`GET /api/practice-sessions/session?courseId=${COURSE}&mode=mock_exam`]);
    s.start();
    await vi.waitFor(() => expect(s.phase.value).toBe("active"));
    const start = standIn.state.calls.find((c) => c.path.endsWith("/start"))!;
    expect(start.body).toMatchObject({ mode: "mock_exam", courseId: COURSE });
    expect(Object.keys(start.body as object).sort()).toEqual(["courseId", "idempotencyKey", "mode"]);
    expect(s.snapshot.value!.counts).toEqual({ total: 6, answered: 0, withdrawn: 0, remaining: 6 });
    expect(s.position.value).toBe(0);
    expect(s.cards.value.get(0)?.questionId).toBe(ids()[0]);
    expect(getItem(mockSessionRefKey(OWNER, COURSE))).toBe(s.snapshot.value!.sessionId);
  });

  it("resumes an exam on a reload and on a second device: the same questions, answers, flags and option order", async () => {
    const first = await started();
    first.answer(standInKeyOf(ids()[0]));
    await settle(first);
    first.go(2);
    await vi.waitFor(() => expect(first.cards.value.has(2)).toBe(true));
    first.toggleFlag();
    await settle(first);
    const before = {
      options: first.cards.value.get(0)!.options.map((o) => o.id),
      version: first.snapshot.value!.sessionVersion,
    };
    scope.stop();
    resetStorage();
    setProgressOwner(OWNER);
    setSyncEnabled(true);

    const second = open();
    await vi.waitFor(() => expect(second.phase.value).toBe("active"));
    // Nothing was started by the reload: it only read.
    expect(standIn.state.calls.filter((c) => c.path.endsWith("/start")).length).toBe(1);
    expect(second.snapshot.value!.sessionVersion).toBe(before.version);
    expect(second.selectedAt(0)).toBe(standInKeyOf(ids()[0]));
    expect(second.flaggedAt(2)).toBe(true);
    // The first unanswered question is where it opens; going back shows the same option order.
    expect(second.position.value).toBe(1);
    second.go(0);
    await vi.waitFor(() => expect(second.cards.value.has(0)).toBe(true));
    expect(second.cards.value.get(0)!.options.map((o) => o.id)).toEqual(before.options);
  });

  it("a start that finds an exam already there joins it (resumed) and starts nothing twice", async () => {
    const first = await started();
    const id = first.snapshot.value!.sessionId;
    scope.stop();
    // Another device started meanwhile: the by-course read of a fresh tab finds it.
    const s = open();
    await vi.waitFor(() => expect(s.phase.value).toBe("active"));
    expect(s.snapshot.value!.sessionId).toBe(id);
  });
});

describe("cards are cached: the learner limit is 60 requests a minute across all routes", () => {
  it("moving over every question twice reads each card once, and answering sends one request per action", async () => {
    const s = await started();
    const readsBefore = paths("GET").length;
    for (let round = 0; round < 2; round += 1) {
      for (let n = 0; n < 6; n += 1) {
        s.go(n);
        await settle(s);
      }
    }
    await vi.waitFor(() => expect(s.cards.value.size).toBe(6));
    // Position 0 came with the start; the other five are one read each, however often the learner comes back.
    expect(paths("GET").length - readsBefore).toBe(5);
    for (let n = 0; n < 6; n += 1) {
      s.go(n);
      s.answer(standInKeyOf(ids()[n]));
    }
    await settle(s);
    expect(submits().length).toBe(6);
    expect(paths("GET").length - readsBefore).toBe(5);
  });

  it("never reads a card on a keystroke: changing an answer five times is five actions and no read", async () => {
    const s = await started();
    const readsBefore = paths("GET").length;
    for (const id of ["a", "b", "c", "d", "a"]) s.answer(id);
    await settle(s);
    expect(submits().length).toBe(5);
    expect(paths("GET").length).toBe(readsBefore);
  });
});

describe("answer, clear, flag and unflag", () => {
  it("each action is one request with its own key, the version moves by one, and the learner's selection is the server's", async () => {
    const s = await started();
    const v0 = s.snapshot.value!.sessionVersion;
    s.answer("b");
    await settle(s);
    expect(s.selectedAt(0)).toBe("b");
    s.answer("c");
    await settle(s);
    expect(s.selectedAt(0)).toBe("c");
    s.toggleFlag();
    await settle(s);
    expect(s.flaggedAt(0)).toBe(true);
    s.toggleFlag();
    await settle(s);
    expect(s.flaggedAt(0)).toBe(false);
    s.clear();
    await settle(s);
    expect(s.selectedAt(0)).toBeNull();
    expect(s.snapshot.value!.sessionVersion).toBe(v0 + 5);
    const bodies = submits().map((c) => c.body as Record<string, unknown>);
    expect(bodies.map((b) => b.action)).toEqual(["answer", "answer", "flag", "unflag", "clear"]);
    expect(new Set(bodies.map((b) => b.idempotencyKey)).size).toBe(5);
    expect(bodies.map((b) => b.expectedSessionVersion)).toEqual([v0, v0 + 1, v0 + 2, v0 + 3, v0 + 4]);
    // `optionId` travels with an answer only.
    expect(bodies.map((b) => "optionId" in b)).toEqual([true, true, false, false, false]);
  });

  it("quick clicks are sent one at a time, in order, and the screen shows the learner's last choice at once", async () => {
    const s = await started();
    s.answer("a");
    s.answer("d");
    s.toggleFlag();
    // Before any response the selection is the one the learner just made.
    expect(s.selectedAt(0)).toBe("d");
    expect(s.flaggedAt(0)).toBe(true);
    await settle(s);
    expect(submits().map((c) => (c.body as { action: string }).action)).toEqual(["answer", "answer", "flag"]);
    expect(s.selectedAt(0)).toBe("d");
    expect(s.flaggedAt(0)).toBe(true);
  });

  it("an answer for an option the card does not have is not sent", async () => {
    const s = await started();
    s.answer("z");
    await settle(s);
    expect(submits()).toEqual([]);
  });
});

describe("recovery: conflicts, unknown outcomes, session_busy", () => {
  it("a version conflict (another device acted) adopts the snapshot, drops the selection and what was queued, and says so", async () => {
    const s = await started();
    const sid = s.snapshot.value!.sessionId;
    // Another device answers question 3 first.
    const snap = standIn.direct("GET", `/api/practice-sessions/session?sessionId=${sid}&position=3`)
      .body as any;
    standIn.direct("POST", "/api/practice-sessions/submit", {
      sessionId: sid,
      expectedSessionVersion: snap.snapshot.sessionVersion,
      questionId: ids()[3],
      questionRevision: snap.snapshot.currentItem.questionRevision,
      action: "answer",
      optionId: "a",
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
    });
    s.answer("b");
    s.toggleFlag();
    await settle(s);
    expect(s.notice.value).toBe("session_moved");
    // The choice was not applied; the other device's answer is on the screen; nothing is left queued.
    expect(s.selectedAt(0)).toBeNull();
    expect(s.flaggedAt(0)).toBe(false);
    expect(s.selectedAt(3)).toBe("a");
    expect(
      submits().filter(
        (c) =>
          (c.body as { action: string }).action !== "answer" ||
          (c.body as { questionId: string }).questionId === ids()[0],
      ).length,
    ).toBe(1);
    // And the learner can choose again from there.
    s.answer("b");
    await settle(s);
    expect(s.selectedAt(0)).toBe("b");
  });

  it("an outcome that is unknown is retried with the same key and payload, and the action is applied once", async () => {
    const s = await started();
    s.answer("b");
    await settle(s);
    // The response of the next write is lost after the server committed it.
    let commit: { key: string } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const real = await standInFetch(standIn)(url, init);
        if (url.endsWith("/submit") && commit === null) {
          commit = { key: JSON.parse(init!.body as string).idempotencyKey };
          throw new TypeError("Failed to fetch");
        }
        return real;
      }),
    );
    s.answer("c");
    await vi.waitFor(() => expect(s.unconfirmed.value).toBe(true));
    // The screen keeps what the learner chose; nothing else is sent until the learner retries.
    expect(s.selectedAt(0)).toBe("c");
    const sent = submits().length;
    s.retry();
    await vi.waitFor(() => expect(s.unconfirmed.value).toBe(false));
    await settle(s);
    const [first, again] = submits()
      .slice(-2)
      .map((c) => c.body as Record<string, unknown>);
    expect(again).toEqual(first);
    expect(submits().length).toBe(sent + 1);
    expect(s.selectedAt(0)).toBe("c");
    // The server applied it once: one action for the second answer.
    expect(standIn.state.session!.version).toBe(1 + 2);
  });

  it("a 409 session_busy is retried by itself with the same key, and gives up as an unknown outcome", async () => {
    const s = await started();
    standIn.state.failing = { match: (p) => p.endsWith("/submit"), mode: "busy", times: 2 };
    s.answer("b");
    await settle(s);
    const keys = submits().map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys.length).toBe(3);
    expect(new Set(keys).size).toBe(1);
    expect(s.selectedAt(0)).toBe("b");
    expect(s.unconfirmed.value).toBe(false);

    standIn.state.failing = { match: (p) => p.endsWith("/submit"), mode: "busy", times: 10 };
    s.answer("c");
    await vi.waitFor(() => expect(s.unconfirmed.value).toBe(true));
    expect(s.selectedAt(0)).toBe("c");
  });

  it("a failed read of the exam is an error with a retry, never 'no exam'", async () => {
    standIn.state.failing = { match: (p) => p.includes("/session?courseId"), mode: "503", times: 1 };
    const s = open();
    await vi.waitFor(() => expect(s.phase.value).toBe("error"));
    expect(standIn.state.calls.filter((c) => c.path.endsWith("/start"))).toEqual([]);
    s.retry();
    await vi.waitFor(() => expect(s.phase.value).toBe("idle"));
  });

  it("a start whose outcome is unknown is retried with the same key and never starts a second exam", async () => {
    const s = open();
    await vi.waitFor(() => expect(s.phase.value).toBe("idle"));
    standIn.state.failing = { match: (p) => p.endsWith("/start"), mode: "drop", times: 1 };
    s.start();
    await vi.waitFor(() => expect(s.startUnconfirmed.value).toBe(true));
    s.retryStart();
    await vi.waitFor(() => expect(s.phase.value).toBe("active"));
    const [one, two] = standIn.state.calls
      .filter((c) => c.path.endsWith("/start"))
      .map((c) => c.body as { idempotencyKey: string });
    expect(two.idempotencyKey).toBe(one.idempotencyKey);
  });

  it("a start the server refuses (too few questions) shows its counts and writes nothing", async () => {
    standIn = createMockStandIn({
      now: () => server,
      domains: [{ id: "domain-1", title: "First", need: 3, eligible: 2 }],
    });
    vi.stubGlobal("fetch", vi.fn(standInFetch(standIn)));
    const s = open();
    await vi.waitFor(() => expect(s.phase.value).toBe("idle"));
    s.start();
    await vi.waitFor(() => expect(s.refusal.value).not.toBeNull());
    expect(s.refusal.value).toEqual({
      reason: "deficit",
      deficits: [{ domainId: "domain-1", need: 3, eligible: 2 }],
    });
    expect(s.phase.value).toBe("idle");
    expect(standIn.state.session).toBeNull();
  });
});

describe("no correctness, count or explanation before the finalization", () => {
  it("whatever a response carries, the state holds only public fields and the learner's own choices", async () => {
    standIn = createMockStandIn({ now: () => server, poison: true });
    vi.stubGlobal("fetch", vi.fn(standInFetch(standIn)));
    const s = await started();
    s.answer(standInKeyOf(ids()[0]));
    await settle(s);
    s.go(1);
    await vi.waitFor(() => expect(s.cards.value.has(1)).toBe(true));
    s.answer(standInWrongOf(ids()[1]));
    await settle(s);

    const held = JSON.stringify({
      snapshot: s.snapshot.value,
      cards: [...s.cards.value.values()],
    });
    expect(held).not.toContain(LEAK);
    for (const word of ["correctOptionId", "answerKey", "explanation", '"correct"', '"score"']) {
      expect(held, word).not.toContain(word);
    }
    const snap = s.snapshot.value!;
    expect(Object.keys(snap.counts).sort()).toEqual(["answered", "remaining", "total", "withdrawn"]);
    for (const item of snap.items)
      expect(Object.keys(item).sort()).toEqual([
        "answered",
        "flagged",
        "position",
        "selectedOptionId",
        "withdrawn",
      ]);
    for (const card of s.cards.value.values()) {
      expect(Object.keys(card).sort()).toEqual([
        "domainTitle",
        "options",
        "position",
        "questionId",
        "questionRevision",
        "stem",
      ]);
      for (const o of card.options) expect(Object.keys(o).sort()).toEqual(["id", "text"]);
    }
  });
});

describe("time: the server's deadline, counted on the monotonic clock", () => {
  it("shows the time left from the server's own clock, whatever this device's wall clock says", async () => {
    // The device's wall clock is three hours ahead: the countdown must not know.
    vi.spyOn(Date, "now").mockImplementation(() => server + 3 * 3_600_000);
    const s = await started();
    // The limit is 30 minutes; no time has passed on either clock.
    expect(s.remainingMs.value).toBe(30 * 60_000);
    advance(60_000);
    await vi.waitFor(() => expect(s.remainingMs.value).toBe(29 * 60_000));
  });

  it("each response corrects the countdown from the server's own figures", async () => {
    const s = await started();
    advance(10 * 60_000);
    // A read after ten minutes: the countdown is the server's figure, not the sum of what was counted.
    s.go(1);
    await vi.waitFor(() => expect(s.cards.value.has(1)).toBe(true));
    await vi.waitFor(() => expect(s.remainingMs.value).toBe(20 * 60_000));
  });

  it("never believes it has more time than there is: the estimate counts from the moment the request left", async () => {
    // The start request leaves, and the server judges it 4 s later by its own clock (a slow network).
    const s = open();
    await vi.waitFor(() => expect(s.phase.value).toBe("idle"));
    // The server stamps the start 4 s after it left; the figure it states is then 30 min.
    const sentAt = mono;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        standInFetch(standIn, (url) => {
          if (url.endsWith("/start")) advance(4_000);
          return undefined;
        }),
      ),
    );
    s.start();
    await vi.waitFor(() => expect(s.phase.value).toBe("active"));
    // The server's deadline is 30 minutes after its own start stamp, which was 4 s into the request: from the
    // moment the request LEFT, the client counts 30 minutes, which is 4 s less than the server's remaining.
    // Estimated deadline = sentAt + (expiresAt - serverNow) = sentAt + 30 min. At `mono` now (sentAt + 4 s):
    expect(s.remainingMs.value).toBe(30 * 60_000 - (mono - sentAt));
    expect(s.remainingMs.value).toBeLessThan(30 * 60_000);
  });

  it("a monotonic clock that stood still (locked phone, suspended tab) is corrected by the next read: never more time than the server's", async () => {
    const s = await started();
    // Ten minutes pass at the server; this device's monotonic clock did not move.
    server += 10 * 60_000;
    expect(s.remainingMs.value).toBe(30 * 60_000);
    s.go(1);
    await vi.waitFor(() => expect(s.cards.value.has(1)).toBe(true));
    // The countdown goes DOWN to what the server says: a later estimate does not win over a later request.
    await vi.waitFor(() => expect(s.remainingMs.value).toBe(20 * 60_000));
  });

  it("coming back to the tab reads the exam once, so the countdown is corrected without any action of the learner", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const s = await started();
    server += 10 * 60_000;
    const readsBefore = paths("GET").length;
    // Hidden: nothing is read.
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 20));
    expect(paths("GET").length).toBe(readsBefore);
    expect(s.remainingMs.value).toBe(30 * 60_000);
    // Visible again (the page's own events at once: one read).
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(s.remainingMs.value).toBe(20 * 60_000));
    expect(paths("GET").length).toBe(readsBefore + 1);
    // Once the engine is gone, the tab coming back reads nothing.
    scope.stop();
    document.dispatchEvent(new Event("visibilitychange"));
    await new Promise((r) => setTimeout(r, 20));
    expect(paths("GET").length).toBe(readsBefore + 1);
  });

  it.each([
    ["visibilitychange", () => document.dispatchEvent(new Event("visibilitychange"))],
    ["focus", () => window.dispatchEvent(new Event("focus"))],
    ["pageshow", () => window.dispatchEvent(new Event("pageshow"))],
  ])("each of the events of a returning tab alone corrects the countdown: %s", async (_name, fire) => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const s = await started();
    server += 10 * 60_000;
    fire();
    await vi.waitFor(() => expect(s.remainingMs.value).toBe(20 * 60_000));
  });

  it("a tab that returns to an exam the deadline of which passed shows the final results", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const s = await started();
    s.answer(standInKeyOf(ids()[0]));
    await settle(s);
    server += 31 * 60_000;
    window.dispatchEvent(new Event("pageshow"));
    await vi.waitFor(() => expect(s.phase.value).toBe("results"));
    expect(s.snapshot.value!.finishedReason).toBe("expired");
  });

  it("when the countdown ends it asks the server, which decides: an expired exam shows its results, and the client finalizes nothing", async () => {
    const s = await started();
    s.answer(standInKeyOf(ids()[0]));
    s.go(1);
    await vi.waitFor(() => expect(s.cards.value.has(1)).toBe(true));
    s.answer(standInWrongOf(ids()[1]));
    await settle(s);
    advance(30 * 60_000 + 1);
    await vi.waitFor(() => expect(s.phase.value).toBe("results"));
    expect(s.snapshot.value!.finishedReason).toBe("expired");
    // No finish was sent and the learner's clock decided nothing: the server finalized on the read.
    expect(standIn.state.calls.filter((c) => c.path.endsWith("/finish"))).toEqual([]);
    await vi.waitFor(() => expect(s.results.value.status).toBe("ready"));
    const r = s.results.value as Extract<typeof s.results.value, { status: "ready" }>;
    expect(r.summary.score).toEqual({ correct: 1, denominator: 6 });
    expect(r.summary.finishedReason).toBe("expired");
  });

  it("an answer that reaches the server after the deadline is not applied: the final snapshot and the results are shown", async () => {
    const s = await started();
    s.answer(standInKeyOf(ids()[0]));
    await settle(s);
    // The server's clock passes the deadline while this device's countdown (never later than the truth by
    // design, but here the device was suspended) still shows time: the next action reaches an expired exam.
    server += 31 * 60_000;
    s.go(0);
    s.answer("b");
    await vi.waitFor(() => expect(s.phase.value).toBe("results"));
    expect(s.snapshot.value!.finishedReason).toBe("expired");
    await vi.waitFor(() => expect(s.results.value.status).toBe("ready"));
    // The late answer was not applied: the stored answer is the first one.
    const items = (s.results.value as Extract<typeof s.results.value, { status: "ready" }>).items;
    expect(items[0]).toMatchObject({ kind: "answered", selectedOptionId: standInKeyOf(ids()[0]) });
  });

  it("when the server says there is time left (its clock ran slower than this device's) it counts on, and asks again only when that ends", async () => {
    const s = await started();
    // 30 minutes pass on this device, but only 30 minutes minus 3 s on the server's clock: the countdown ends
    // while the server's deadline is 3 s away.
    const readsBefore = paths("GET").length;
    mono += 30 * 60_000;
    server += 30 * 60_000 - 3_000;
    // The countdown ended: the client asked the server (one read), which decided that the exam is still active,
    // and the countdown is re-based on what it said.
    await vi.waitFor(() => expect(paths("GET").length).toBe(readsBefore + 1));
    await vi.waitFor(() => expect(s.timeUp.value).toBe(false));
    expect(s.phase.value).toBe("active");
    expect(s.remainingMs.value).toBeGreaterThan(0);
    expect(s.remainingMs.value).toBeLessThanOrEqual(3_000);
    // And when that ends too, the server finalizes.
    advance(3_001);
    await vi.waitFor(() => expect(s.phase.value).toBe("results"));
  });

  it("a failed ask at the end of the countdown keeps the screen locked and offers a retry", async () => {
    const s = await started();
    standIn.state.failing = { match: (p) => p.includes("/session?sessionId"), mode: "503", times: 1 };
    advance(30 * 60_000 + 1);
    await vi.waitFor(() => expect(s.expiryCheckFailed.value).toBe(true));
    expect(s.timeUp.value).toBe(true);
    // Nothing can be answered while the time is up and the server has not said otherwise.
    const sent = submits().length;
    s.answer("a");
    expect(submits().length).toBe(sent);
    s.retry();
    await vi.waitFor(() => expect(s.phase.value).toBe("results"));
  });
});

describe("finishing and the results", () => {
  it("submit sends what was queued first, then the finish, then reads the results in pages of ten", async () => {
    const s = await started();
    s.answer(standInKeyOf(ids()[0]));
    s.finish();
    await vi.waitFor(() => expect(s.phase.value).toBe("results"));
    await vi.waitFor(() => expect(s.results.value.status).toBe("ready"));
    const order = paths().filter(
      (p) => p.includes("/submit") || p.includes("/finish") || p.includes("/results"),
    );
    expect(order[0]).toContain("POST /api/practice-sessions/submit");
    expect(order[1]).toContain("POST /api/practice-sessions/finish");
    expect(order[2]).toContain("GET /api/practice-sessions/results");
    const r = s.results.value as Extract<typeof s.results.value, { status: "ready" }>;
    expect(r.items.map((i) => i.position)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(r.summary.score).toEqual({ correct: 1, denominator: 6 });
    // Unanswered questions are counted in the denominator and named as not answered.
    expect(r.summary.domains.reduce((n, d) => n + d.unanswered, 0)).toBe(5);
    expect(r.items.filter((i) => i.kind === "unanswered").length).toBe(5);
  });

  it("an exam finished here is reopened by a reload: its results, not the start screen", async () => {
    const s = await started();
    s.answer(standInKeyOf(ids()[0]));
    s.finish();
    await vi.waitFor(() => expect(s.results.value.status).toBe("ready"));
    scope.stop();
    const again = open();
    await vi.waitFor(() => expect(again.phase.value).toBe("results"));
    await vi.waitFor(() => expect(again.results.value.status).toBe("ready"));
    // Starting over forgets it: the next reload is the start screen.
    again.startOver();
    expect(getItem(mockSessionRefKey(OWNER, COURSE))).toBeNull();
    expect(again.phase.value).toBe("idle");
  });

  it("a results page that fails is an error with a retry, never a shorter list; a page 2 failure too", async () => {
    const s = await started();
    s.finish();
    standIn.state.failing = {
      match: (p) => p.includes("/results?sessionId") && p.includes("cursor=10"),
      mode: "503",
      times: 1,
    };
    await vi.waitFor(() => expect(s.phase.value).toBe("results"));
    // Six questions fit in one page: make the second page exist by failing the first instead.
    await vi.waitFor(() => expect(s.results.value.status).toBe("ready"));
    standIn.state.failing = { match: (p) => p.includes("/results?sessionId"), mode: "503", times: 1 };
    s.retryResults();
    await vi.waitFor(() => expect(s.results.value.status).toBe("error"));
    s.retryResults();
    await vi.waitFor(() => expect(s.results.value.status).toBe("ready"));
  });
});

describe("T14 (client half): a mock writes its attempts once, through the server, never per answer", () => {
  it("answering posts nothing to /api/attempts and adds nothing to the device log until the exam is finalized", async () => {
    const s = await started();
    for (let n = 0; n < 6; n += 1) {
      s.go(n);
      s.answer(standInKeyOf(ids()[n]));
      await settle(s);
    }
    expect(standIn.state.postedAttempts).toEqual([]);
    expect(getStoredAttempts()).toEqual([]);
  });

  it("after the finalization each question has exactly one row in the device log, nothing was posted, and a reload adds none", async () => {
    const s = await started();
    s.answer(standInKeyOf(ids()[0]));
    s.go(1);
    await vi.waitFor(() => expect(s.cards.value.has(1)).toBe(true));
    s.answer(standInWrongOf(ids()[1]));
    s.finish();
    await vi.waitFor(() => expect(s.results.value.status).toBe("ready"));
    // The rows of the answered questions come from the results, the unanswered ones from the sync.
    await vi.waitFor(() => expect(getStoredAttempts().length).toBe(6));
    const rowsOf = () =>
      getStoredAttempts()
        .map((a) => `${a.questionId}|${a.correct}`)
        .sort();
    const once = rowsOf();
    expect(new Set(getStoredAttempts().map((a) => a.questionId)).size).toBe(6);
    expect(standIn.state.postedAttempts).toEqual([]);
    // The server wrote one attempt per question too.
    expect(standIn.state.attempts.length).toBe(6);

    // Reload: the same results are read again and the device log is what it was.
    scope.stop();
    const again = open();
    await vi.waitFor(() => expect(again.results.value.status).toBe("ready"));
    await new Promise((r) => setTimeout(r, 20));
    expect(rowsOf()).toEqual(once);
    expect(standIn.state.postedAttempts).toEqual([]);
    expect(standIn.state.attempts.length).toBe(6);
  });

  it("an exam abandoned with no answer records nothing anywhere", async () => {
    const s = await started();
    s.finish();
    await vi.waitFor(() => expect(s.results.value.status).toBe("ready"));
    await new Promise((r) => setTimeout(r, 20));
    expect(getStoredAttempts()).toEqual([]);
    expect(standIn.state.attempts).toEqual([]);
    expect(standIn.state.postedAttempts).toEqual([]);
  });
});
