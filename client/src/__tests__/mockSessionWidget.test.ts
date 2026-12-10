/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
// Plain JavaScript outside the client project: the shapes are those of the A7 server, not redeclared here.
// @ts-expect-error TS7016: no declaration file for a .mjs file
import { memoryMock } from "../../../tests/session-app/mock-memory.mjs";
// @ts-expect-error TS7016
import { courseM, mockBankOf, mockCourse } from "../../../tests/helpers/mock-fixture.mjs";
// @ts-expect-error TS7016
import { cleanBanks } from "../../../tests/helpers/session-fixture.mjs";
import { expectedOverlap, mostQuestionsRepeat } from "../exam/mockSession";
import {
  button,
  buttons,
  choose,
  deliverResult,
  fromHost,
  heading,
  mount,
  page,
  radios,
  status,
  teardown,
  viewHtml,
  type Loose,
} from "./helpers/sessionViewHost";

// Issue #711 (A8a, task 2): the mock screens of view 2.0.0, in jsdom, against the pure policy of the A7 server
// (tests/session-app/mock-memory.mjs). Synthetic questions only (D3). What this file does not prove is listed in
// tests/session-app/CONFORMANCE.md: nothing here goes through an MCP route, the A8a harness (task 4) or a database.
const VIEW = viewHtml("session-widget-2.0.0.html");
const ANSWERABLE = "ai.mctl.academy/answerable";
const MOCK_MODE = "mock_exam";
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const bankM = mockBankOf([courseM()]);
// 12 questions in two domains: a results review of two pages.
const bankN = mockBankOf([
  mockCourse(
    "course-n",
    [
      { need: 6, bank: 7 },
      { need: 6, bank: 7 },
    ],
    { timeLimitMinutes: 20 },
  ),
]);
afterAll(() => cleanBanks());

const fresh = (bank: unknown = bankM) => memoryMock({ bank });
type Mock = ReturnType<typeof fresh>;

/** The view mounted on a mock that was started by the model: the host delivers the snapshot, Continue reads it. */
async function started(mock: Mock = fresh(), caps?: object) {
  mock.tool("academy_start_session", { courseId: "course-m", idempotencyKey: key(1), mode: "mock_exam" });
  const host = await mount(VIEW, caps);
  deliverResult(mock.delivered());
  return { mock, host };
}
const key = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Continue (a read of the session by the card itself), so that the card is live. */
async function live(mock: Mock = fresh(), caps?: object) {
  const ctx = await started(mock, caps);
  button("Continue")!.click();
  await ctx.host.settle((n: string, a: Loose) => ctx.mock.tool(n, a));
  return ctx;
}
const run = async (ctx: { mock: Mock; host: { settle: (t: any) => Promise<void> } }, label: string) => {
  const b = button(label);
  if (!b) throw new Error(`no button ${label}; page: ${page()}`);
  b.click();
  await ctx.host.settle((n: string, a: Loose) => ctx.mock.tool(n, a));
};
const toolCalls = (ctx: { host: { calls: () => any[] } }) => ctx.host.calls().map((m) => m.params);
const optionIds = () => radios().map((r) => r.value);
const fn = (code: string, extra: object = {}) => ({
  isError: true,
  structuredContent: { error: { code }, ...extra },
  _meta: { [ANSWERABLE]: true },
});

beforeEach(() => {
  vi.useRealTimers();
});
afterEach(() => {
  delete (window as any).matchMedia;
  teardown();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the entry screen (design: Entry; the view side of T6)", () => {
  async function entry(bank: unknown, courseId: string, caps?: object) {
    const mock = fresh(bank);
    const host = await mount(VIEW, caps);
    fromHost({
      method: "ui/notifications/tool-result",
      params: {
        ...fn("not_found"),
        _meta: { [ANSWERABLE]: true, "ai.mctl.academy/course": { id: courseId } },
      },
    });
    await flushPromises();
    return { mock, host };
  }

  it("reads the availability once, shows the facts and needs a second activation to start", async () => {
    const ctx = await entry(bankM, "course-m");
    expect(buttons().map((b) => b.textContent)).toEqual(["Start practice", "Mock exam"]);
    await run(ctx, "Mock exam");
    expect(toolCalls(ctx)).toEqual([{ name: "academy_course", arguments: { courseId: "course-m" } }]);
    expect(heading()).toBe("Mock exam: Course course-m");
    expect(page()).toContain("not an official or proctored exam");
    expect(page()).toContain("7 questions, 10 minutes.");
    expect(page()).toContain("The course has 15 eligible questions.");
    // One activation shows the confirmation and calls nothing; the second one starts.
    button("Start mock exam")!.click();
    expect(ctx.host.calls()).toHaveLength(1);
    expect(page()).toContain("10 minute timer starts at once and cannot be paused");
    button("Not now")!.click();
    expect(button("Start mock exam")).toBeDefined();
    button("Start mock exam")!.click();
    await run(ctx, "Yes, start the exam");
    const start = toolCalls(ctx)[1];
    expect(start.name).toBe("academy_start_session");
    expect(Object.keys(start.arguments).sort()).toEqual(["courseId", "idempotencyKey", "mode"]);
    expect(start.arguments).toMatchObject({ courseId: "course-m", mode: "mock_exam" });
    expect(start.arguments.idempotencyKey).toMatch(UUID_V4);
    expect(heading()).toBe("Question 1 of 7");
  });

  it("an unavailable course shows its deficits and offers no start", async () => {
    // domain-2 holds one question where the mock needs two.
    const short = mockBankOf([
      mockCourse("course-s", [
        { need: 2, bank: 3 },
        { need: 2, bank: 1 },
      ]),
    ]);
    const ctx = await entry(short, "course-s");
    await run(ctx, "Mock exam");
    expect(page()).toContain("A mock exam is not available for this course yet.");
    expect(page()).toContain("Domain 2: needs 2, has 1.");
    expect(button("Start mock exam")).toBeUndefined();
    expect(buttons().some((b) => /start/i.test(b.textContent!))).toBe(false);
    expect(ctx.host.calls()).toHaveLength(1);
  });

  it("a quota that does not add up is unavailable too, with no deficit listed", async () => {
    const odd = mockBankOf([mockCourse("course-q", [{ need: 2, bank: 3 }], { questionCount: 5 })]);
    const ctx = await entry(odd, "course-q");
    await run(ctx, "Mock exam");
    expect(page()).toContain("A mock exam is not available for this course yet.");
    expect(buttons().some((b) => /start/i.test(b.textContent!))).toBe(false);
  });

  it("unknown availability is never shown as available: absent, malformed or self-contradicting", async () => {
    const good = fresh().tool("academy_course", { courseId: "course-m" }).structuredContent.mockAvailability;
    const bad: unknown[] = [
      undefined,
      null,
      "yes",
      { ...good, available: "true" },
      { ...good, questionCount: -1 },
      { ...good, deficits: undefined },
      { ...good, available: true, deficits: [{ domainId: "domain-1", need: 3, eligible: 1 }] },
      { ...good, available: false, reason: null, deficits: [] },
      { ...good, questionCount: 0 },
      { ...good, domains: [{ domainId: "domain-1" }] },
    ];
    for (const mockAvailability of bad) {
      const ctx = await entry(bankM, "course-m");
      const original = ctx.mock.tool;
      void original;
      await ctx.host.settle(() => null).catch(() => undefined);
      button("Mock exam")!.click();
      await ctx.host.settle(() => ({ structuredContent: { id: "course-m", mockAvailability } }));
      expect(page(), JSON.stringify(mockAvailability)).toContain(
        "could not read whether a mock exam is available",
      );
      expect(buttons().some((b) => /start/i.test(b.textContent!))).toBe(false);
      teardown();
    }
  });

  it("without serverTools there is no mock button; without openLinks no link", async () => {
    const ctx = await entry(bankM, "course-m", {});
    expect(buttons()).toHaveLength(0);
    expect(page()).toContain("open Academy in your browser");
    expect(ctx.host.calls()).toHaveLength(0);
  });
});

describe("the question screen: radio, Clear, Flag, Previous, Next, navigator, timer", () => {
  it("shows the stored selection, and choosing alone writes nothing (arrow keys never save)", async () => {
    const ctx = await live();
    const calls0 = ctx.host.calls().length;
    expect(heading()).toBe("Question 1 of 7");
    expect(page()).toContain("Domain 1 · Answered 0 of 7, flagged 0.");
    expect(radios()).toHaveLength(4);
    expect(radios().every((r) => !r.checked)).toBe(true);
    const [first] = optionIds();
    choose(first);
    choose(optionIds()[1]);
    expect(ctx.host.calls()).toHaveLength(calls0);
    expect(button("Save answer")!.disabled).toBe(false);
    await run(ctx, "Save answer");
    const save = toolCalls(ctx).at(-1);
    expect(save.name).toBe("academy_submit_answer");
    expect(save.arguments).toMatchObject({ action: "answer", optionId: optionIds()[1] });
    expect(Object.keys(save.arguments).sort()).toEqual(
      [
        "action",
        "expectedSessionVersion",
        "idempotencyKey",
        "optionId",
        "questionId",
        "questionRevision",
        "sessionId",
      ].sort(),
    );
    // The stored selection comes back from the snapshot, not from the card's memory.
    expect(radios().find((r) => r.checked)!.value).toBe(optionIds()[1]);
    expect(page()).toContain("Answered 1 of 7");
    expect(status()).toBe("Answer saved.");
    // The saved choice is the stored one: nothing to save, and Clear is on.
    expect(button("Save answer")!.disabled).toBe(true);
    expect(button("Clear")!.disabled).toBe(false);
  });

  it("Clear and Flag are their own calls; Flag toggles on the server's state", async () => {
    const ctx = await live();
    choose(optionIds()[0]);
    await run(ctx, "Save answer");
    await run(ctx, "Clear");
    expect(toolCalls(ctx).at(-1).arguments.action).toBe("clear");
    expect(toolCalls(ctx).at(-1).arguments.optionId).toBeUndefined();
    expect(radios().some((r) => r.checked)).toBe(false);
    expect(button("Clear")!.disabled).toBe(true);
    await run(ctx, "Flag");
    expect(toolCalls(ctx).at(-1).arguments.action).toBe("flag");
    expect(page()).toContain("flagged 1.");
    expect(button("Flag")).toBeUndefined();
    await run(ctx, "Remove flag");
    expect(toolCalls(ctx).at(-1).arguments.action).toBe("unflag");
    expect(page()).toContain("flagged 0.");
  });

  it("Next and Previous: one get with the position for an unread question, no call for one already read", async () => {
    const ctx = await live();
    const base = ctx.host.calls().length;
    expect(button("Previous")!.disabled).toBe(true);
    await run(ctx, "Next");
    expect(heading()).toBe("Question 2 of 7");
    expect(toolCalls(ctx).slice(base)).toEqual([
      { name: "academy_get_session", arguments: { sessionId: expect.any(String), position: 1 } },
    ]);
    await run(ctx, "Previous");
    expect(heading()).toBe("Question 1 of 7");
    expect(ctx.host.calls()).toHaveLength(base + 1);
    await run(ctx, "Next");
    expect(heading()).toBe("Question 2 of 7");
    expect(ctx.host.calls()).toHaveLength(base + 1);
  });

  it("the navigator names every question's state and jumps; a flag and an answer are shown", async () => {
    const ctx = await live();
    choose(optionIds()[0]);
    await run(ctx, "Save answer");
    await run(ctx, "Flag");
    const nav = Array.from(document.querySelectorAll<HTMLButtonElement>("details .actions button"));
    expect(nav).toHaveLength(7);
    expect(nav[0].getAttribute("aria-label")).toBe("Question 1, answered, flagged");
    expect(nav[0].getAttribute("aria-current")).toBe("step");
    expect(nav[1].getAttribute("aria-label")).toBe("Question 2, not answered");
    nav[4].click();
    await ctx.host.settle((n: string, a: Loose) => ctx.mock.tool(n, a));
    expect(heading()).toBe("Question 5 of 7");
    expect(toolCalls(ctx).at(-1).arguments.position).toBe(4);
  });

  it("the navigator is open on a wide screen and closed on a narrow one (320 px)", async () => {
    // jsdom has no matchMedia: the view asks for the 620 px query of the web mock's navigator.
    const media = (matches: boolean) =>
      Object.defineProperty(window, "matchMedia", {
        configurable: true,
        value: (q: string) => ({ matches: matches && q === "(max-width: 620px)", media: q }),
      });
    media(false);
    await live();
    expect(document.querySelector("details")!.open).toBe(true);
    teardown();
    media(true);
    await live();
    expect(document.querySelector("details")!.open).toBe(false);
  });

  it("the timer is derived: the server's remaining time at the read, less what this view has seen pass", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "setInterval", "clearInterval", "clearTimeout", "performance"],
    });
    const ctx = await live();
    expect(document.getElementById("timer")!.textContent).toBe("10:00");
    await vi.advanceTimersByTimeAsync(90_000);
    expect(document.getElementById("timer")!.textContent).toBe("8:30");
    // The device's wall clock is never consulted: a clock set a day ahead changes nothing.
    vi.setSystemTime(Date.now() + 86_400_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(document.getElementById("timer")!.textContent).toBe("8:29");
    // Every response resets it from the server's numbers.
    choose(optionIds()[0]);
    await run(ctx, "Save answer");
    expect(document.getElementById("timer")!.textContent).toBe("10:00");
  });

  it("at zero it announces and offers Show result; nothing is called by itself", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "setInterval", "clearInterval", "clearTimeout", "performance"],
    });
    const ctx = await live();
    const base = ctx.host.calls().length;
    expect(document.getElementById("over")!.hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(540_000);
    expect(status()).toBe("Session read.");
    await vi.advanceTimersByTimeAsync(61_000);
    expect(document.getElementById("timer")!.textContent).toBe("0:00");
    expect(document.getElementById("over")!.hidden).toBe(false);
    expect(status()).toBe("Time is over. Choose Show result.");
    expect(ctx.host.calls()).toHaveLength(base);
  });

  it("a delivered (not yet read) mock is read-only: no radio, no timer, no navigator; Continue reads it", async () => {
    const { host } = await started();
    expect(radios()).toHaveLength(0);
    expect(page()).toContain("STEM");
    expect(document.getElementById("timer")).toBeNull();
    expect(document.querySelector("details")).toBeNull();
    expect(page()).toContain("This view may be out of date");
    expect(host.calls()).toHaveLength(0);
  });

  it("an item that was withdrawn has no text and no radio; its neighbours still work", async () => {
    const mock = fresh();
    mock.tool("academy_start_session", { courseId: "course-m", idempotencyKey: key(1), mode: "mock_exam" });
    mock.patchItem(1, { questionRevision: "e".repeat(64) });
    const host = await mount(VIEW);
    deliverResult(mock.delivered());
    button("Continue")!.click();
    await host.settle((n: string, a: Loose) => mock.tool(n, a));
    await run({ mock, host }, "Next");
    expect(heading()).toBe("Question 2 of 7");
    expect(page()).toContain("This question is no longer available.");
    expect(radios()).toHaveLength(0);
    expect(page()).not.toContain("STEM");
    const nav = Array.from(document.querySelectorAll<HTMLButtonElement>("details .actions button"));
    expect(nav[1].getAttribute("aria-label")).toBe("Question 2, no longer available");
    // The call count: reading position 1 was local (no card exists); the item is never fetched.
    expect(host.calls().filter((m) => m.params.arguments.position === 1)).toHaveLength(0);
  });
});

describe("finish, results and the end states", () => {
  const answerSome = async (ctx: Awaited<ReturnType<typeof live>>) => {
    choose(optionIds()[0]);
    await run(ctx, "Save answer");
    await run(ctx, "Flag");
  };

  it("the finish screen counts unanswered and flagged, goes to the first unanswered, and confirms inline", async () => {
    const ctx = await live();
    await answerSome(ctx);
    await run(ctx, "Finish exam");
    expect(heading()).toBe("Finish the mock exam");
    expect(page()).toContain("Not answered: 6. Flagged: 1.");
    const base = ctx.host.calls().length;
    await run(ctx, "Go to first unanswered");
    expect(heading()).toBe("Question 2 of 7");
    expect(ctx.host.calls().length).toBe(base + 1);
    await run(ctx, "Finish exam");
    // First activation: only the confirmation, no call. Second: the finish call.
    const before = ctx.host.calls().length;
    button("Finish exam")!.click();
    expect(ctx.host.calls()).toHaveLength(before);
    expect(page()).toContain("Finish now?");
    button("Keep working")!.click();
    expect(button("Yes, finish the exam")).toBeUndefined();
    button("Finish exam")!.click();
    await run(ctx, "Yes, finish the exam");
    expect(toolCalls(ctx).at(-1).name).toBe("academy_finish_session");
    expect(heading()).toBe("Mock exam finished");
    expect(button("Show results")).toBeDefined();
  });

  it("results: the score, the stated total, withdrawn apart, the weakest domain and the domains", async () => {
    const ctx = await live();
    // Right answers in domain-1 (the key of a course-m question is written out by the fixture rule), wrong elsewhere.
    const rows = ctx.mock.rows().items as any[];
    const keys = rows.map((i) => {
      const q = (bankM as any).getQuestion(i.questionId).question;
      return q.options.find((o: any) => o.correct).id as string;
    });
    // Answer positions 0 and 1 right, 3 wrong, leave the rest.
    const submit = async (position: number, optionId: string) => {
      for (let guard = 0; guard < 10 && !heading()!.startsWith(`Question ${position + 1} `); guard += 1) {
        await run(ctx, "Next");
      }
      choose(optionId);
      await run(ctx, "Save answer");
    };
    await submit(0, keys[0]);
    await submit(1, keys[1]);
    await submit(
      3,
      ["a", "b", "c", "d"].find((o) => o !== keys[3])!,
    );
    await run(ctx, "Finish exam");
    await run(ctx, "Finish exam");
    await run(ctx, "Yes, finish the exam");
    await run(ctx, "Show results");
    expect(toolCalls(ctx).at(-1)).toMatchObject({ name: "academy_session_results" });
    expect(toolCalls(ctx).at(-1).arguments).toMatchObject({ cursor: 0, limit: 10 });
    expect(page()).toContain("Score: 2 of 7.");
    expect(page()).toContain("Correct 2, not correct 1, not answered 4, total 7.");
    expect(page()).toContain("Domain 1: 2 of 3 correct, not correct 0, not answered 1.");
    expect(page()).toContain("Domain 2: 0 of 2 correct, not correct 1, not answered 1.");
    expect(page()).toContain("Domain 3: 0 of 2 correct, not correct 0, not answered 2.");
    // Lowest share: domain 2 and domain 3 both 0; the first listed wins the tie.
    expect(page()).toContain("Weakest domain: Domain 2 (0 of 2).");
    // The review is on the page that came with the summary: 7 items, no second page.
    expect(page()).toContain("Question 1: correct");
    expect(page()).toContain("Question 4: not correct");
    expect(page()).toContain("Question 5: not answered");
    expect(button("More results")).toBeUndefined();
    expect(page()).not.toContain("EXPLAIN");
  });

  it("the review is paged ten at a time, one call per click", async () => {
    const mock = fresh(bankN);
    mock.tool("academy_start_session", { courseId: "course-n", idempotencyKey: key(1), mode: "mock_exam" });
    const host = await mount(VIEW);
    deliverResult(mock.delivered());
    button("Continue")!.click();
    await host.settle((n: string, a: Loose) => mock.tool(n, a));
    const ctx = { mock, host };
    await run(ctx, "Finish exam");
    await run(ctx, "Finish exam");
    await run(ctx, "Yes, finish the exam");
    const base = host.calls().length;
    await run(ctx, "Show results");
    expect(host.calls()).toHaveLength(base + 1);
    expect(document.querySelectorAll("#view li").length).toBeGreaterThanOrEqual(10);
    expect(page()).toContain("Question 10:");
    expect(page()).not.toContain("Question 11:");
    await run(ctx, "More results");
    expect(host.calls()).toHaveLength(base + 2);
    expect(host.calls().at(-1)!.params.arguments).toMatchObject({ cursor: 10, limit: 10 });
    expect(page()).toContain("Question 12:");
    expect(button("More results")).toBeUndefined();
    expect(page()).toContain("Score: 0 of 12.");
  });

  it("a mock past its deadline that nobody finalized shows no score and says to open the web", async () => {
    const ctx = await live();
    choose(optionIds()[0]);
    await run(ctx, "Save answer");
    ctx.mock.advance(11 * 60_000);
    // The learner presses Show result (nothing happens by itself): the read reports finished and expired.
    const base = ctx.host.calls().length;
    vi.useFakeTimers({
      toFake: ["setTimeout", "setInterval", "clearInterval", "clearTimeout", "performance"],
    });
    document.getElementById("over")!.hidden = false;
    vi.useRealTimers();
    await run(ctx, "Show result");
    expect(ctx.host.calls()).toHaveLength(base + 1);
    expect(heading()).toBe("Time is over");
    expect(page()).toContain("Open Academy in the web to record the result.");
    expect(page()).toContain("shows no score");
    expect(page()).not.toMatch(/Score|Correct|correct/);
    expect(button("Show results")).toBeUndefined();
    expect(button("Open the mock exam in Academy")).toBeDefined();
    // The server has finalized nothing, and the card never calls results for it.
    expect((ctx.mock.rows().session as any).status).toBe("active");
    expect(ctx.host.calls().some((m) => m.params.name === "academy_session_results")).toBe(false);
  });

  it("the link to the web exists only with openLinks", async () => {
    const ctx = await live(fresh(), { serverTools: {} });
    ctx.mock.advance(11 * 60_000);
    await run(ctx, "Show result");
    expect(page()).toContain("open Academy in your browser");
    expect(button("Open the mock exam in Academy")).toBeUndefined();
  });

  it("a replaced mock (A6) is a finished mock with its own title; results are still the learner's", async () => {
    const ctx = await live();
    const snap = ctx.mock.snapshot();
    ctx.mock.tool("academy_finish_session", {
      sessionId: snap.sessionId,
      expectedSessionVersion: snap.sessionVersion,
    });
    const finished = ctx.mock.snapshot();
    fromHost({
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: { snapshot: { ...finished, finishedReason: "replaced" } },
        _meta: { [ANSWERABLE]: true },
      },
    });
    // The learner has acted (Continue): a delivered result is an echo and the card keeps its own state.
    expect(heading()).toBe("Question 1 of 7");
    const mock = fresh();
    mock.tool("academy_start_session", { courseId: "course-m", idempotencyKey: key(1), mode: "mock_exam" });
    const s = mock.snapshot();
    mock.tool("academy_finish_session", { sessionId: s.sessionId, expectedSessionVersion: s.sessionVersion });
    teardown();
    const host = await mount(VIEW);
    deliverResult({
      structuredContent: { snapshot: { ...mock.snapshot(), finishedReason: "replaced" } },
      _meta: { [ANSWERABLE]: true },
    });
    expect(heading()).toBe("Mock exam replaced");
    expect(host.calls()).toHaveLength(0);
  });

  it("a session that is foreign or erased (not_found) clears every question and says so", async () => {
    const ctx = await live();
    choose(optionIds()[0]);
    const stem = document.querySelector("legend")!.textContent!;
    await ctx.host.settle(() => null);
    button("Save answer")!.click();
    await ctx.host.settle(() => fn("not_found"));
    expect(heading()).toBe("Practice");
    expect(page()).toContain("That mock exam no longer exists.");
    expect(page()).not.toContain(stem);
    expect(radios()).toHaveLength(0);
    expect(document.querySelector("details")).toBeNull();
  });
});

describe("unreadable mock results are unreadable, never a card (the controls of T2 on the view side)", () => {
  const readable = () =>
    fresh().tool("academy_start_session", {
      courseId: "course-m",
      idempotencyKey: key(1),
      mode: "mock_exam",
    });
  const unreadable = (mutate: (s: any) => void) => {
    const m = fresh();
    const r: any = m.tool("academy_start_session", {
      courseId: "course-m",
      idempotencyKey: key(1),
      mode: "mock_exam",
    });
    const snap = structuredClone(r.structuredContent.snapshot);
    mutate(snap);
    return snap;
  };

  it("refuses an active snapshot that carries a correct count or a skipped count", async () => {
    for (const mutate of [
      (s: any) => (s.counts.correct = 0),
      (s: any) => (s.counts.skipped = 0),
      (s: any) => (s.items[0].correct = true),
    ]) {
      const host = await mount(VIEW);
      const snap = unreadable(mutate);
      deliverResult({ structuredContent: { snapshot: snap }, _meta: { [ANSWERABLE]: true } });
      // An item-level `correct` is an unknown field the reader never draws; the counts are refused outright.
      // T13 (A8a task 5 (c)): an unreadable mock says so in mock words. Control (scratch copy of the view): (c)
      // reverted, the unreadable-snapshot wording of fromDelivered fixed to "practice session".
      if (snap.counts.correct !== undefined || snap.counts.skipped !== undefined) {
        expect(heading()).toBe("The mock exam could not be read.");
        expect(radios()).toHaveLength(0);
      } else {
        expect(page()).not.toMatch(/correct/i);
      }
      void host;
      teardown();
    }
  });

  it("refuses a practice-shaped snapshot that says mock_exam, and every shape that is not exactly the contract", async () => {
    const cases: Array<(s: any) => void> = [
      (s) => (s.counts = { total: 7, answered: 0, correct: 0, skipped: 0, withdrawn: 0, remaining: 7 }),
      (s) => delete s.items,
      (s) => (s.items = s.items.slice(1)),
      (s) => (s.items[2].position = 5),
      (s) => (s.items[0].selectedOptionId = "a"),
      (s) => (s.currentItem.selectedOptionId = "a"),
      (s) => (s.currentItem.flagged = true),
      (s) => (s.currentItem.position = 99),
      (s) => (s.currentItem.options = [s.currentItem.options[0]]),
      (s) => delete s.serverNow,
      (s) => (s.expiresAt = "not a date"),
      (s) => (s.status = "paused"),
      (s) => (s.status = "finished"),
      (s) => (s.items[s.currentItem.position].withdrawn = true),
    ];
    for (const mutate of cases) {
      await mount(VIEW);
      deliverResult({ structuredContent: { snapshot: unreadable(mutate) }, _meta: { [ANSWERABLE]: true } });
      expect(heading(), String(mutate)).toBe("The mock exam could not be read.");
      expect(radios()).toHaveLength(0);
      teardown();
    }
    void readable;
  });
});

describe("T2: the key cannot be recovered before the exam is finalized", () => {
  const MARKERS = ["EXPLAIN", "EXCERPT", "SRC-TITLE"];
  const keyOf = (mock: Mock, position: number) => {
    const item = (mock.rows().items as any[])[position];
    const q = (bankM as any).getQuestion(item.questionId).question;
    return {
      right: q.options.find((o: any) => o.correct).id as string,
      wrong: q.options.find((o: any) => !o.correct).id as string,
    };
  };
  const uuids = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

  /** Everything a learner or a watching host can see in one run: the DOM after each step and each message crossing. */
  async function observe(pick: "right" | "wrong") {
    const mock = fresh();
    const seen: string[] = [];
    const received: string[] = [];
    const record = () =>
      seen.push(
        [
          page(),
          status(),
          ...Array.from(document.querySelectorAll("#view *")).flatMap((e) =>
            Array.from(e.attributes)
              .filter((a) => a.name !== "value" && a.name !== "for" && a.name !== "id" && a.name !== "name")
              .map((a) => `${a.name}=${a.value}`),
          ),
          // Which radio is checked is the learner's own choice, not a verdict: only how many is compared.
          `checked radios: ${radios().filter((r) => r.checked).length} of ${radios().length}`,
          ...buttons().map((b) => `${b.textContent}:${b.disabled}`),
        ].join("\n"),
      );
    const tool = (n: string, a: Loose) => {
      const r = mock.tool(n, a);
      received.push(JSON.stringify(r));
      return r;
    };
    mock.tool("academy_start_session", { courseId: "course-m", idempotencyKey: key(1), mode: "mock_exam" });
    const host = await mount(VIEW);
    deliverResult(mock.delivered());
    record();
    button("Continue")!.click();
    await host.settle(tool);
    record();
    for (let position = 0; position < 3; position += 1) {
      if (position > 0) {
        button("Next")!.click();
        await host.settle(tool);
      }
      choose(keyOf(mock, position)[pick]);
      button("Save answer")!.click();
      await host.settle(tool);
      record();
    }
    const sent = host.sent.map(
      (m) => `${m.method ?? "response"}:${JSON.stringify(Object.keys(m.params?.arguments ?? {}).sort())}`,
    );
    return { mock, seen, received, sent };
  }

  it("a right and a wrong answer look identical to the learner and to the host until the exam is finalized", async () => {
    const right = await observe("right");
    teardown();
    const wrong = await observe("wrong");
    expect(right.seen).toEqual(wrong.seen);
    expect(right.sent).toEqual(wrong.sent);
    // What the server hands back differs only in the stored option id and the ids of the session: no verdict.
    const strip = (xs: string[]) =>
      xs.map((x) =>
        x.replace(uuids, "ID").replace(/(\\*")(selectedOptionId|optionId)\1:\1[^"\\]*\1/g, "$2=X"),
      );
    expect(strip(right.received)).toEqual(strip(wrong.received));
  });

  it("no key, no explanation and no source text reaches the DOM or any message while the exam is active", async () => {
    const { seen, received, sent } = await observe("right");
    for (const text of [...seen, ...received, ...sent]) {
      for (const marker of MARKERS) expect(text).not.toContain(marker);
      expect(text).not.toMatch(/"correct"|"skipped"|"verdict"/);
    }
  });

  it("the control that matters: a server that leaks the key on the counts is refused, not drawn", async () => {
    const mock = fresh();
    mock.tool("academy_start_session", { courseId: "course-m", idempotencyKey: key(1), mode: "mock_exam" });
    const snap = structuredClone(mock.snapshot());
    snap.counts.correct = 3;
    await mount(VIEW);
    deliverResult({ structuredContent: { snapshot: snap }, _meta: { [ANSWERABLE]: true } });
    expect(heading()).toBe("The mock exam could not be read.");
    expect(page()).not.toContain("3");
  });

  it("an item that carries its own verdict is never drawn", async () => {
    const mock = fresh();
    mock.tool("academy_start_session", { courseId: "course-m", idempotencyKey: key(1), mode: "mock_exam" });
    const snap = structuredClone(mock.snapshot());
    snap.currentItem.options[0].correct = true;
    snap.currentItem.explanation = "EXPLAIN leaked";
    snap.items[0].correct = true;
    await mount(VIEW);
    deliverResult({ structuredContent: { snapshot: snap }, _meta: { [ANSWERABLE]: true } });
    const text = page() + document.getElementById("view")!.innerHTML;
    expect(text).not.toContain("EXPLAIN leaked");
    expect(text).not.toMatch(/correct/i);
  });
});

// The review of d24a97a (two reviewers, P2 items): each test below was run with its control removed and went red; the
// mutation is named in the test.
describe("review fixes: the repeat disclosure, the selection, the timer, withdrawn items and the summary guards", () => {
  const fakeTimers = () =>
    vi.useFakeTimers({
      toFake: ["setTimeout", "setInterval", "clearInterval", "clearTimeout", "performance"],
    });

  /** The entry screen of a course whose availability is exactly `avail` (the public course read, overridden). */
  async function entryWith(avail: object) {
    const host = await mount(VIEW);
    fromHost({
      method: "ui/notifications/tool-result",
      params: {
        ...fn("not_found"),
        _meta: { [ANSWERABLE]: true, "ai.mctl.academy/course": { id: "course-r" } },
      },
    });
    await flushPromises();
    button("Mock exam")!.click();
    await host.settle(() => ({ structuredContent: { id: "course-r", mockAvailability: avail } }));
    return host;
  }
  const availability = (need: number, eligible: number, questionCount: number, discloseBankSize = true) => ({
    available: true,
    reason: null,
    questionCount,
    timeLimitMinutes: 10,
    bankSize: eligible,
    discloseBankSize,
    deficits: [],
    domains: [{ domainId: "domain-1", title: "Domain 1", need, eligible }],
  });

  it("A7-D7: the entry screen says that questions repeat, with the web copy, when the bank size is disclosed", async () => {
    // Mutation: the repeat paragraph removed from mockEntryNodes.
    // 6 needed from 7 eligible, 6 questions: two mocks share about 36/7 = 5 of 6.
    const host = await entryWith(availability(6, 7, 6));
    expect(page()).toContain(
      "Most questions repeat from one mock exam to the next: two mock exams of this course share about 5 of 6 questions on average.",
    );
    expect(host.calls()).toHaveLength(1);
  });

  it("the repeat note follows mostQuestionsRepeat of the web client over high, boundary and low overlap, and the bank-size switch", async () => {
    // Mutation: the threshold `lap * 2 > questionCount` made `>=` (the boundary row), `discloseBankSize` dropped
    // from the condition (the last row), or the overlap formula changed (the high and low rows).
    const rows: Array<[number, number, number, boolean, boolean]> = [
      // need, eligible, questionCount, discloseBankSize, expected
      [10, 12, 10, true, true],
      [6, 7, 6, true, true],
      [2, 2, 4, true, false],
      [2, 2, 3, true, true],
      [3, 20, 3, true, false],
      [10, 12, 10, false, false],
    ];
    for (const [need, eligible, count, disclose, expected] of rows) {
      const a = availability(need, eligible, count, disclose);
      if (disclose) expect(mostQuestionsRepeat(a), JSON.stringify(a)).toBe(expected);
      await entryWith(a);
      expect(page().includes("Most questions repeat"), JSON.stringify(a)).toBe(expected);
      if (expected)
        expect(page()).toContain(`share about ${Math.round(expectedOverlap(a.domains))} of ${count}`);
      expect(page()).toContain("not an official or proctored exam");
      teardown();
    }
  });

  it("a choice that was not saved does not follow the learner to another question", async () => {
    // Mutation: `S.selected = null` removed from goTo.
    const ctx = await live();
    await run(ctx, "Next");
    expect(heading()).toBe("Question 2 of 7");
    choose(optionIds()[1]);
    expect(button("Save answer")!.disabled).toBe(false);
    const base = ctx.host.calls().length;
    await run(ctx, "Previous");
    expect(heading()).toBe("Question 1 of 7");
    expect(ctx.host.calls()).toHaveLength(base);
    expect(radios().some((r) => r.checked)).toBe(false);
    expect(button("Save answer")!.disabled).toBe(true);
  });

  it("every response resets the timer from the server's numbers, not from the full limit", async () => {
    // Mutation: the remaining time replaced by a constant 600000 ms (a view that ignores serverNow).
    fakeTimers();
    const ctx = await live();
    expect(document.getElementById("timer")!.textContent).toBe("10:00");
    ctx.mock.advance(180_000);
    choose(optionIds()[0]);
    await run(ctx, "Save answer");
    expect(document.getElementById("timer")!.textContent).toBe("7:00");
    // And a plain read: the server says 5 minutes are left.
    ctx.mock.advance(120_000);
    await run(ctx, "Next");
    expect(document.getElementById("timer")!.textContent).toBe("5:00");
  });

  describe("an item withdrawn after it was read", () => {
    const withdrawSecond = async () => {
      const ctx = await live();
      await run(ctx, "Next");
      expect(page()).toContain("STEM");
      expect(radios()).toHaveLength(4);
      await run(ctx, "Previous");
      // The bank changes under the session: the stored revision of position 1 no longer matches.
      ctx.mock.patchItem(1, { questionRevision: "e".repeat(64) });
      return ctx;
    };

    it("drops the cached text at once: no stem and no radio of the withdrawn question", async () => {
      // Mutation: the withdrawn-cache drop in adopt() (`for (const i of snap.items) if (i.withdrawn) S.cache.delete`).
      const ctx = await withdrawSecond();
      choose(optionIds()[0]);
      await run(ctx, "Save answer");
      const base = ctx.host.calls().length;
      await run(ctx, "Next");
      expect(heading()).toBe("Question 2 of 7");
      expect(page()).toContain("This question is no longer available.");
      expect(radios()).toHaveLength(0);
      expect(page()).not.toContain("STEM");
      expect(ctx.host.calls()).toHaveLength(base);
    });

    it("is not counted as unanswered and is not offered by Go to first unanswered", async () => {
      // Mutation: `&& !i.withdrawn` removed from finishNodes.
      const ctx = await withdrawSecond();
      choose(optionIds()[0]);
      await run(ctx, "Save answer");
      await run(ctx, "Finish exam");
      expect(page()).toContain("Not answered: 5. Flagged: 0. No longer available: 1.");
      await run(ctx, "Go to first unanswered");
      expect(heading()).toBe("Question 3 of 7");
    });
  });

  describe("a summary that does not add up is unreadable, never a score", () => {
    async function resultsOf(mutate: (summary: any) => void) {
      const ctx = await live();
      await run(ctx, "Finish exam");
      await run(ctx, "Finish exam");
      await run(ctx, "Yes, finish the exam");
      button("Show results")!.click();
      await ctx.host.settle((n: string, a: Loose) => {
        const r: any = ctx.mock.tool(n, a);
        if (n === "academy_session_results") mutate(r.structuredContent.summary);
        return r;
      });
      return ctx;
    }
    const refused = () => {
      expect(page()).not.toMatch(/Score|Weakest domain|Domain 1:/);
      expect(page()).toContain("That could not be read");
      expect(button("Show results")).toBeDefined();
    };

    it("control: the unmodified summary is drawn", async () => {
      await resultsOf(() => undefined);
      expect(page()).toContain("Score: 0 of 7.");
    });
    it("a score of null together with domains", async () => {
      // Mutation: `s.domains === undefined ? s : null` made `s`.
      await resultsOf((s) => (s.score = null));
      refused();
    });
    it("a domain whose total is not correct plus incorrect plus unanswered", async () => {
      // Mutation: `x.total === x.correct + x.incorrect + x.unanswered` removed from `one`.
      // The score and the sums of totals stay consistent: only this domain's own arithmetic is wrong.
      await resultsOf((s) => (s.domains[0].incorrect += 1));
      refused();
    });
    it("domains whose correct counts do not add up to the score", async () => {
      // Mutation: `add("correct") === sc.correct` removed.
      await resultsOf((s) => (s.score.correct += 1));
      refused();
    });
    it("domains whose totals do not add up to the denominator of the score", async () => {
      // Mutation: `add("total") === sc.denominator` removed.
      await resultsOf((s) => (s.score.denominator += 1));
      refused();
    });
  });
});

// A8a task 5 (issue #711): the view follow-ups (a) to (h). Each test names its control; T11 to T17 fail with the new
// behaviour of (a) to (g) reverted, T18 to T21 with the existing view line named mutated in a scratch copy.
describe("A8a task 5: the view follow-ups", () => {
  const RECEIPT = "ai.mctl.academy/viewReceipt";
  const OTHER = "cccccccc-0000-4000-8000-0000000000cc";

  /** The practice entry screen of course-m, as a delivered not_found with the course in `_meta`. */
  async function entryScreen() {
    const host = await mount(VIEW);
    fromHost({
      method: "ui/notifications/tool-result",
      params: {
        ...fn("not_found"),
        _meta: { [ANSWERABLE]: true, "ai.mctl.academy/course": { id: "course-m" } },
      },
    });
    await flushPromises();
    return host;
  }
  const goodAvailability = () =>
    fresh().tool("academy_course", { courseId: "course-m" }).structuredContent.mockAvailability;
  /** The mock entry screen, its course read answered by `course` (the stand-in's answer when omitted). */
  async function mockEntry(course?: object) {
    const mock = fresh();
    const host = await entryScreen();
    button("Mock exam")!.click();
    await host.settle((n: string, a: Loose) => (course ? { structuredContent: course } : mock.tool(n, a)));
    return { mock, host };
  }
  /** A finished course-m mock whose results page is answered through `edit` (the stand-in's page, then edited). */
  async function resultsVia(edit: (r: any) => void, bank: unknown = bankM) {
    const mock = fresh(bank);
    const courseId = bank === bankN ? "course-n" : "course-m";
    mock.tool("academy_start_session", { courseId, idempotencyKey: key(1), mode: "mock_exam" });
    const host = await mount(VIEW);
    deliverResult(mock.delivered());
    const ctx = { mock, host };
    await run(ctx, "Continue");
    await run(ctx, "Finish exam");
    await run(ctx, "Finish exam");
    await run(ctx, "Yes, finish the exam");
    button("Show results")!.click();
    await host.settle((n: string, a: Loose) => {
      const r: any = mock.tool(n, a);
      if (n === "academy_session_results") edit(r.structuredContent);
      return r;
    });
    return ctx;
  }
  const paragraphs = () => Array.from(document.querySelectorAll("#view p")).map((x) => x.textContent);

  it("T11 (a): a refused start with deficits shows them; a malformed refusal keeps the generic text", async () => {
    // Control: (a) reverted (typed() without the mock_unavailable branch): the deficit lines never appear.
    const refusal = (extra: object) => fn("mock_unavailable", extra);
    const cases: Array<[object, string[] | null]> = [
      [
        { deficits: [{ domainId: "domain-2", need: 2, eligible: 1 }], reason: "deficit" },
        ["domain-2: needs 2, has 1."],
      ],
      [{ deficits: [], reason: "quota_mismatch" }, []],
      [{ reason: "deficit" }, null],
      [{ deficits: "domain-2", reason: "deficit" }, null],
      [{ deficits: [{ domainId: "domain-2", need: -1, eligible: 1 }], reason: "deficit" }, null],
    ];
    for (const [extra, lines] of cases) {
      const { host } = await mockEntry();
      button("Start mock exam")!.click();
      button("Yes, start the exam")!.click();
      await host.settle(() => refusal(extra));
      const label = JSON.stringify(extra);
      expect(heading(), label).toBe("Mock exam: Course course-m");
      // A malformed refusal is the generic one: the course read stands, so its start stays (today's behaviour).
      expect(
        buttons().some((b) => /start/i.test(b.textContent!)),
        label,
      ).toBe(lines === null);
      if (lines === null) {
        expect(page(), label).toContain("The server refused this request. Nothing was recorded.");
        expect(page(), label).not.toContain("A mock exam is not available for this course yet.");
      } else {
        expect(page(), label).toContain("A mock exam is not available for this course yet.");
        expect(Array.from(document.querySelectorAll("#view li")).map((x) => x.textContent)).toEqual(lines);
        // No deficits: the sentence alone, with no empty list after it.
        expect(document.querySelector("#view ul") !== null, label).toBe(lines.length > 0);
        expect(page(), label).not.toMatch(
          /\d+ questions, \d+ minutes|eligible questions|Most questions repeat/,
        );
        // The reason code is never shown as text.
        expect(page(), label).not.toMatch(/deficit|quota_mismatch/);
      }
      expect(host.calls().map((m) => m.params.name)).toEqual(["academy_course", "academy_start_session"]);
      teardown();
    }
  });

  it("T12 (b): the entry heading shows the course title as text, and the id when the title is unusable", async () => {
    // Control: (b) reverted (the heading renders the course id again).
    const good = goodAvailability();
    const rows: Array<[unknown, string]> = [
      ["Course <b>M</b> & co", "Mock exam: Course <b>M</b> & co"],
      [undefined, "Mock exam: course-m"],
      ["", "Mock exam: course-m"],
      [42, "Mock exam: course-m"],
      [null, "Mock exam: course-m"],
    ];
    for (const [title, expected] of rows) {
      await mockEntry({ id: "course-m", title, mockAvailability: good });
      expect(heading(), String(title)).toBe(expected);
      expect(document.querySelector("#view h1 b")).toBeNull();
      expect(page()).toContain("7 questions, 10 minutes.");
      teardown();
    }
  });

  it("T13 (c): the practice wording of an unreadable delivered result is unchanged", async () => {
    // The mock half of T13 is in the T2 tests above. Control: (c) reverted (the unreadable-snapshot wording fixed
    // to "practice session"), which turns this test and the three T2 unreadable-mock tests red.
    for (const snapshot of [{ mode: "practice", sessionId: "x" }, { sessionId: "x" }, "x"]) {
      await mount(VIEW);
      deliverResult({ structuredContent: { snapshot }, _meta: { [ANSWERABLE]: true } });
      expect(heading(), JSON.stringify(snapshot)).toBe("The practice session could not be read.");
      teardown();
    }
    await mount(VIEW);
    deliverResult({
      isError: true,
      structuredContent: { error: { code: "x" }, snapshot: { mode: MOCK_MODE } },
    });
    expect(heading()).toBe("The mock exam could not be read.");
  });

  it("T14 (d): results of another session are unreadable, for a mock and for practice", async () => {
    // Control: (d) reverted (resultsSpec.ok without the sessionId check).
    await resultsVia((r) => (r.summary.sessionId = OTHER));
    expect(page()).not.toMatch(/Score|Weakest domain|Domain 1:|By domain/);
    expect(page()).toContain("That could not be read");
    expect(button("Show results")).toBeDefined();
    teardown();
    const practice = {
      sessionId: key(5),
      mode: "practice",
      courseId: "course-m",
      status: "finished",
      sessionVersion: 3,
      finishedReason: "completed",
      counts: { total: 2, answered: 2, correct: 1, skipped: 0, withdrawn: 0, remaining: 0 },
      currentItem: null,
    };
    const page1 = (sessionId: string) => ({
      structuredContent: {
        summary: {
          sessionId,
          status: "finished",
          counts: { total: 2, answered: 2, correct: 1, skipped: 0, withdrawn: 0 },
          score: { correct: 1, denominator: 2 },
        },
        items: [],
        nextCursor: null,
      },
    });
    for (const [sessionId, readable] of [
      [key(5), true],
      [OTHER, false],
    ] as Array<[string, boolean]>) {
      const host = await mount(VIEW);
      deliverResult({ structuredContent: { snapshot: practice }, _meta: { [ANSWERABLE]: true } });
      expect(heading()).toBe("Practice complete");
      button("Show results")!.click();
      await host.settle(() => page1(sessionId));
      expect(page().includes("Score: 1 of 2"), sessionId).toBe(readable);
      expect(page().includes("That could not be read"), sessionId).toBe(!readable);
      expect(button("Show results") !== undefined, sessionId).toBe(!readable);
      teardown();
    }
  });

  it("T15 (e): while a start's outcome is unknown no start control is enabled, and Retry resends the same key", async () => {
    // Control: (e) reverted (the start controls disabled only in flight, startMock without the S.unknown guard).
    const { mock, host } = await mockEntry();
    button("Start mock exam")!.click();
    button("Yes, start the exam")!.click();
    await host.settle(() => null);
    expect(page()).toContain("We could not confirm that this went through.");
    expect(button("Yes, start the exam")!.disabled).toBe(true);
    button("Yes, start the exam")!.click();
    button("Not now")!.click();
    expect(button("Start mock exam")!.disabled).toBe(true);
    button("Start mock exam")!.click();
    expect(button("Yes, start the exam")).toBeUndefined();
    const starts = () => toolCalls({ host }).filter((c) => c.name === "academy_start_session");
    expect(starts()).toHaveLength(1);
    await run({ mock, host }, "Retry");
    expect(starts()).toHaveLength(2);
    expect(starts()[1]).toEqual(starts()[0]);
    expect(heading()).toBe("Question 1 of 7");
  });

  it("T15 (e): a Reload that fails keeps the start's outcome unknown: no start control, and Retry keeps the key", async () => {
    // Control: perform() clearing S.unknown before a read again (review round 1, R1-1): the failed Reload
    // releases the start controls, and Yes sends a second start with a new key.
    const busy = { isError: true, content: [{ type: "text", text: "429 Too Many Requests" }] };
    const failures: Array<[string, unknown]> = [
      ["lost", null],
      ["busy", busy],
      ["refused", fn("invalid_request")],
    ];
    for (const [label, answer] of failures) {
      const { mock, host } = await mockEntry();
      const starts = () => toolCalls({ host }).filter((c) => c.name === "academy_start_session");
      button("Start mock exam")!.click();
      button("Yes, start the exam")!.click();
      await host.settle(() => null);
      await run({ mock: { tool: () => answer } as unknown as Mock, host }, "Reload");
      expect(toolCalls({ host }).at(-1), label).toEqual({
        name: "academy_get_session",
        arguments: { courseId: "course-m", mode: "mock_exam" },
      });
      const shown = buttons().filter((b) => /^(Start mock exam|Yes, start the exam)$/.test(b.textContent!));
      expect(shown.length, label).toBe(1);
      expect(shown[0].disabled, label).toBe(true);
      shown[0].click();
      if (button("Not now")) button("Not now")!.click();
      expect(
        buttons().filter((b) => /start/i.test(b.textContent!) && !b.disabled),
        label,
      ).toEqual([]);
      expect(button("Retry"), label).toBeDefined();
      expect(button("Reload"), label).toBeDefined();
      // The failed read leaves the start unknown, and the notice says so (review round 2, R2-spec-1). Control:
      // typed(), busy() and lost() with their refusal wording whatever S.unknown holds.
      expect(page(), label).toContain("may or may not be recorded");
      expect(page(), label).not.toMatch(/Nothing was (recorded|changed)/);
      expect(starts(), label).toHaveLength(1);
      await run({ mock, host }, "Retry");
      expect(starts(), label).toHaveLength(2);
      expect(starts()[1], label).toEqual(starts()[0]);
      expect(heading(), label).toBe("Question 1 of 7");
      teardown();
    }
  });

  it("T15 (e): startMock itself refuses while a start's outcome is unknown", async () => {
    // Control: startMock without its `|| S.unknown` guard. The rendered controls are disabled, so the test
    // re-enables the button by hand to reach the handler: a new key would be sent.
    const { mock, host } = await mockEntry();
    button("Start mock exam")!.click();
    button("Yes, start the exam")!.click();
    await host.settle(() => null);
    const yes = button("Yes, start the exam")!;
    yes.disabled = false;
    yes.click();
    await host.settle((n: string, a: Loose) => mock.tool(n, a));
    const starts = toolCalls({ host }).filter((c) => c.name === "academy_start_session");
    expect(starts).toHaveLength(1);
    expect(page()).toContain("We could not confirm that this went through.");
  });

  it("T15 (e): a lost practice start never reaches the mock entry, so Reload reads the practice session", async () => {
    // Review round 2 (R2-correctness-1, R2-scope-1). Control: "Mock exam" disabled only in flight and openMock
    // without its `!S.unknown` guard. The unknown practice start then reached the mock entry, where Retry resent it
    // and Reload read the mock: its not_found dropped the practice start, and the next start had a new key.
    const mock = fresh();
    const host = await entryScreen();
    button("Start practice")!.click();
    await host.settle(() => null);
    expect(page()).toContain("We could not confirm that this went through.");
    expect(button("Mock exam")!.disabled).toBe(true);
    button("Mock exam")!.disabled = false;
    button("Mock exam")!.click();
    await host.settle((n: string, a: Loose) => mock.tool(n, a));
    expect(toolCalls({ host }).map((c) => c.name)).toEqual(["academy_start_session"]);
    expect(heading()).toBe("Practice");
    await run({ mock: { tool: () => fn("not_found") } as unknown as Mock, host }, "Reload");
    expect(toolCalls({ host }).at(-1)).toEqual({
      name: "academy_get_session",
      arguments: { courseId: "course-m" },
    });
    expect(page()).not.toContain("No mock exam is open for this course.");
  });

  it("T17 (g): a course read of another course shows no numbers and no mock start", async () => {
    // Control: (g) reverted (courseSpec.ok without the id check).
    await mockEntry({ id: "course-x", title: "Course X", mockAvailability: goodAvailability() });
    expect(page()).not.toMatch(/\d+ questions|Course X|Mock exam:/);
    expect(button("Start mock exam")).toBeUndefined();
    expect(button("Yes, start the exam")).toBeUndefined();
    expect(page()).toContain("That could not be read");
    expect(button("Start practice")).toBeDefined();
  });

  it("T18 (h): the four mock submit actions send the receipt of the last adopted result, and none without one", async () => {
    // Control (scratch copy of the view): the `viewReceipt` assignment in submit() removed.
    const acts = async (ctx: Awaited<ReturnType<typeof live>>) => {
      choose(optionIds()[0]);
      await run(ctx, "Save answer");
      await run(ctx, "Clear");
      await run(ctx, "Flag");
      await run(ctx, "Remove flag");
      return toolCalls(ctx).filter((c) => c.name === "academy_submit_answer");
    };
    const mock = fresh();
    mock.tool("academy_start_session", { courseId: "course-m", idempotencyKey: key(1), mode: "mock_exam" });
    const host = await mount(VIEW);
    deliverResult(mock.delivered());
    let n = 0;
    const issued: string[] = [];
    const sentWith: Array<string | undefined> = [];
    const withReceipt = (name: string, args: Loose) => {
      if (name === "academy_submit_answer") sentWith.push(issued.at(-1));
      const r: any = mock.tool(name, args);
      issued.push(`receipt-${++n}`);
      return { ...r, _meta: { ...r._meta, [RECEIPT]: issued.at(-1) } };
    };
    const ctx = { mock, host: { ...host, settle: () => host.settle(withReceipt) } };
    button("Continue")!.click();
    await host.settle(withReceipt);
    const submits = await acts(ctx as any);
    expect(submits.map((c) => c.arguments.action)).toEqual(["answer", "clear", "flag", "unflag"]);
    expect(submits.map((c) => c.arguments.viewReceipt)).toEqual(sentWith);
    expect(sentWith.every((x) => typeof x === "string")).toBe(true);
    teardown();
    const plain = await live();
    const none = await acts(plain);
    expect(none).toHaveLength(4);
    for (const c of none) expect("viewReceipt" in c.arguments).toBe(false);
  });

  it("T19 (h): a session_finished answer to More results with another session's snapshot keeps no summary", async () => {
    // Control (scratch copy of the view): the sessionId comparison of `keep` in adopt() removed.
    const ctx = await resultsVia(() => undefined, bankN);
    expect(page()).toContain("Score: 0 of 12.");
    const other = fresh(bankN);
    other.tool("academy_start_session", { courseId: "course-n", idempotencyKey: key(2), mode: "mock_exam" });
    const s = other.snapshot();
    other.tool("academy_finish_session", {
      sessionId: s.sessionId,
      expectedSessionVersion: s.sessionVersion,
    });
    const finished = { ...structuredClone(other.snapshot()), sessionId: OTHER };
    button("More results")!.click();
    await ctx.host.settle(() => fn("session_finished", { snapshot: finished }));
    expect(heading()).toBe("Mock exam finished");
    expect(page()).toContain("This mock exam has ended.");
    expect(page()).not.toMatch(/Score|Weakest domain|By domain|Question \d+:/);
    expect(button("Show results")).toBeDefined();
  });

  it("T20 (h): a withdrawn item in the review draws no stem, even when the page carries one", async () => {
    // Control (scratch copy of the view): `i.status !== "withdrawn"` removed from itemLine.
    await resultsVia((r) => {
      r.items[0] = { ...r.items[0], status: "withdrawn", stem: "WITHDRAWN-STEM" };
      r.items[1] = { ...r.items[1], stem: "KEPT-STEM" };
    });
    expect(page()).toContain("Question 1: no longer available");
    expect(page()).not.toContain("WITHDRAWN-STEM");
    expect(page()).toContain("KEPT-STEM");
  });

  it("T21 (h): the two No weak domain endings, exactly", async () => {
    // Control (scratch copy of the view): the two endings in domainNodes swapped.
    await resultsVia((r) => {
      for (const d of r.summary.domains) Object.assign(d, { correct: d.total, incorrect: 0, unanswered: 0 });
      r.summary.score.correct = r.summary.score.denominator;
    });
    expect(paragraphs()).toContain("Score: 7 of 7.");
    expect(paragraphs()).toContain("No weak domain: every scored domain was fully correct.");
    teardown();
    await resultsVia((r) => {
      for (const d of r.summary.domains)
        Object.assign(d, { correct: 0, incorrect: 0, unanswered: 0, total: 0, withdrawn: 1 });
      r.summary.score = { correct: 0, denominator: 0 };
    });
    expect(paragraphs()).toContain("Score: 0 of 0.");
    expect(paragraphs()).toContain("No weak domain: nothing was scored.");
  });
});

afterAll(() => {
  document.body.replaceChildren();
});
