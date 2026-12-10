import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { ref } from "vue";
import PracticeView from "../PracticeView.vue";
import {
  getStoredAttempts,
  resetMemoryFallback,
  saveRawAttempts,
  setProgressOwner,
  setSyncEnabled,
} from "../../services/progressStore";
import { resetStorage, setItem } from "../../services/storage";
import { readSignInOptions, resetSignInOptions } from "../../services/signInOptions";
import {
  CAPABILITY_READ_TIMEOUT_MS,
  lastKnownWebPracticeCapability,
} from "../../services/webPracticeCapability";
import { useRouterLinkStub } from "../../test-utils/routerLinkStub";

// The practice screen with the web practice sessions ON (issue #709, A6), over a scripted server: the screen the
// learner sees (DOM, buttons, keys) and every request it sends. The real server is exercised by
// practice/__tests__/webSessions.integration.test.ts; here the answers are scripted so that failures, the
// replace notice and the end of a session can be shown exactly. Synthetic questions only.

useRouterLinkStub();

const query = vi.hoisted(() => ({ value: {} as Record<string, string> }));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRoute: () => ({ params: {}, query: query.value }),
}));
vi.mock("../../services/courseStore", () => ({
  useCourseStore: () => ({
    setCourse: vi.fn().mockReturnValue(true),
    currentCourseId: ref("agentic-ai-builder"),
  }),
}));
const bank = vi.hoisted(() => [
  {
    id: "q-legacy-1",
    course_id: "agentic-ai-builder",
    domain: "domain-1",
    objective: "domain-1/o",
    objectiveTitle: "Objective",
    stem: "Legacy stem",
    options: ["a", "b", "c", "d"].map((id) => ({
      id,
      text: `Legacy ${id}`,
      correct: id === "b",
      explanation: "why",
    })),
  },
]);
vi.mock("../../services/contentBundle", () => ({
  questionsForCourse: () => bank,
  allQuestions: bank,
}));

const SESSION = "11111111-1111-4111-8111-111111111111";
const card = (position: number) => ({
  position,
  questionId: `q-syn-${position}`,
  questionRevision: `rev-${position}`,
  domainTitle: "Synthetic domain",
  stem: `Synthetic stem ${position}`,
  // The server's order for this session, not the bank's.
  options: ["c", "a", "d", "b"].map((id) => ({ id, text: `Option ${id.toUpperCase()} of ${position}` })),
});
function snapshot(over: Record<string, unknown> = {}, position = 0, answered = position) {
  return {
    sessionId: SESSION,
    mode: "practice",
    courseId: "agentic-ai-builder",
    domainId: null,
    filter: "remaining",
    status: "active",
    sessionVersion: 1 + answered,
    expiresAt: "2026-12-31T00:00:00.000Z",
    counts: { total: 3, answered, correct: answered, skipped: 0, withdrawn: 0, remaining: 3 - answered },
    currentItem: card(position),
    ...over,
  };
}
const finishedSnapshot = (reason = "completed") =>
  snapshot({ status: "finished", finishedReason: reason, currentItem: null }, 0, 3);
const feedback = (position: number, optionId: string, correct: boolean) => ({
  position,
  questionId: `q-syn-${position}`,
  stem: `Synthetic stem ${position}`,
  options: ["c", "a", "d", "b"].map((id) => ({
    id,
    text: `Option ${id.toUpperCase()} of ${position}`,
    explanation: `Why ${id.toUpperCase()} of ${position}, in detail.`,
  })),
  selectedOptionId: optionId,
  correct,
  correctOptionId: "a",
  sources: [],
  attemptedAt: `2026-12-07T10:0${position}:00.000Z`,
});

// A JSON body as the screen sent it; the tests read named fields of it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ScriptBody = any;
type Script = (call: {
  method: string;
  url: string;
  body: ScriptBody;
}) => Response | Promise<Response> | undefined;
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Harness {
  calls: Array<{ method: string; url: string; body: ScriptBody }>;
  script: { current: Script };
  /** While set, the answer to GET /api/sign-in-options is held back until it resolves. */
  capabilityGate: { current: Promise<void> | null };
}
type CapabilityAnswer = Record<string, unknown> | "fail" | "reject" | "array" | "null" | "text";
function installFetch(flag: CapabilityAnswer = { webPracticeSessions: true }): Harness {
  const harness: Harness = {
    calls: [],
    script: { current: () => undefined },
    capabilityGate: { current: null },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = {
        method: init?.method ?? "GET",
        url,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      harness.calls.push(call);
      if (url === "/api/sign-in-options") {
        if (harness.capabilityGate.current) await harness.capabilityGate.current;
        if (flag === "reject") throw new TypeError("Failed to fetch");
        if (flag === "fail") return json(500, { error: "x" });
        if (flag === "array") return json(200, []);
        if (flag === "null") return json(200, null);
        if (flag === "text") return new Response("not json", { status: 200 });
        return json(200, { zitadel: null, ...flag });
      }
      if (url.startsWith("/api/votes/")) return json(200, { score: 0, userValue: 0 });
      if (url === "/api/attempts") return json(200, { attempts: [] });
      return (await harness.script.current(call)) ?? json(500, { error: "unscripted" });
    }),
  );
  return harness;
}

const calls = (h: Harness, test: (c: Harness["calls"][number]) => boolean) => h.calls.filter(test);
const sessionRoute = (c: { url: string }) => c.url.startsWith("/api/practice-sessions");
const posted = (h: Harness) => calls(h, (c) => c.method === "POST" && c.url === "/api/attempts");

const mounted: VueWrapper[] = [];
function mountView(signedIn = true): VueWrapper {
  const user = ref(signedIn ? { id: "user-1", name: "A", email: "a@example.test" } : null);
  const w = mount(PracticeView, { global: { provide: { currentUser: user, syncVersion: ref(0) } } });
  mounted.push(w);
  return w;
}
// What one page load has read of the options is module state: every test is a new page load.
beforeEach(() => {
  resetSignInOptions();
});
// A screen left mounted keeps its window key listener: unmount after every test.
afterEach(() => {
  for (const w of mounted.splice(0)) w.unmount();
});
const button = (w: VueWrapper, label: RegExp | string) =>
  w.findAll("button").find((b) => (typeof label === "string" ? b.text() === label : label.test(b.text())))!;
const option = (w: VueWrapper, label: string) =>
  w.findAll(".options button").find((b) => b.text().includes(label))!;
const testId = (w: VueWrapper, id: string) => w.find(`[data-testid="${id}"]`);

/** The usual script: no active session, a start that makes one, answers that are right at option A. */
function normalScript(h: Harness) {
  let position = 0;
  h.script.current = ({ method, url, body }) => {
    if (url.startsWith("/api/practice-sessions/session")) return json(404, { error: "not_found" });
    if (url === "/api/practice-sessions/start") return json(200, { snapshot: snapshot(), resumed: false });
    if (url === "/api/practice-sessions/submit" && method === "POST") {
      const at = position++;
      if (body.action === "skip") {
        return json(200, {
          feedback: { position: at, questionId: `q-syn-${at}`, status: "skipped" },
          snapshot: snapshot(
            { counts: { total: 3, answered: 0, correct: 0, skipped: 1, withdrawn: 0, remaining: 2 } },
            at + 1,
            0,
          ),
          replayed: false,
        });
      }
      const correct = body.optionId === "a";
      const last = at === 2;
      return json(200, {
        feedback: feedback(at, body.optionId, correct),
        snapshot: last ? finishedSnapshot() : snapshot({}, at + 1, at + 1),
        replayed: false,
      });
    }
    return undefined;
  };
}

describe("the practice screen with the web practice sessions on", () => {
  let harness: Harness;
  beforeEach(() => {
    query.value = {};
    resetMemoryFallback();
    resetStorage();
    setProgressOwner("user-1");
    setSyncEnabled(true);
    harness = installFetch();
  });
  afterEach(() => {
    setSyncEnabled(false);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("reads the capability, reads the session by course, starts a remaining session of 50 and shows the server's card in the server's order", async () => {
    normalScript(harness);
    const w = mountView();
    await flushPromises();

    expect(harness.calls[0]).toMatchObject({ method: "GET", url: "/api/sign-in-options" });
    const sessionCalls = calls(harness, sessionRoute);
    expect(sessionCalls[0].url).toBe(
      "/api/practice-sessions/session?courseId=agentic-ai-builder&mode=practice",
    );
    expect(sessionCalls[1]).toMatchObject({ method: "POST", url: "/api/practice-sessions/start" });
    expect(sessionCalls[1].body).toMatchObject({
      courseId: "agentic-ai-builder",
      filter: "remaining",
      size: 50,
    });
    expect(sessionCalls[1].body.replace).toBeUndefined();
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
    expect(w.findAll(".options button").map((b) => b.text().replace(/^\d/, ""))).toEqual([
      "Option C of 0",
      "Option A of 0",
      "Option D of 0",
      "Option B of 0",
    ]);
    expect(w.find(".progress").text()).toBe("Question 1 of 3");
    // Nothing of the answer is on the screen before one is given.
    expect(w.text()).not.toContain("Why A of 0");
  });

  it("answers through the session: the server's feedback is shown, the answer reaches the device log, and nothing is posted to /api/attempts", async () => {
    normalScript(harness);
    const w = mountView();
    await flushPromises();

    await option(w, "Option C of 0").trigger("click");
    await flushPromises();
    const submit = calls(harness, (c) => c.url === "/api/practice-sessions/submit");
    expect(submit).toHaveLength(1);
    expect(submit[0].body).toMatchObject({
      sessionId: SESSION,
      expectedSessionVersion: 1,
      questionId: "q-syn-0",
      questionRevision: "rev-0",
      action: "answer",
      optionId: "c",
    });
    expect(submit[0].body.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/);
    expect(w.text()).toContain("Incorrect");
    expect(w.text()).toContain("Why C of 0, in detail.");
    expect(w.find('[data-testid="correct-answer-tag"]').exists()).toBe(true);
    // Opening another option afterwards is local: no request.
    await option(w, "Option A of 0").trigger("click");
    expect(w.text()).toContain("Why A of 0, in detail.");
    expect(calls(harness, (c) => c.url === "/api/practice-sessions/submit")).toHaveLength(1);

    expect(posted(harness)).toEqual([]);
    expect(getStoredAttempts()).toEqual([
      expect.objectContaining({
        questionId: "q-syn-0",
        correct: false,
        optionId: "c",
        synced: true,
        attemptedAt: "2026-12-07T10:00:00.000Z",
      }),
    ]);

    await w.find(".practice-actions .next").trigger("click");
    await flushPromises();
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 1");
    expect(w.find(".progress").text()).toBe("Question 2 of 3");
  });

  describe("the device log marks an older-clock row superseded only for a first response (replayed:false)", () => {
    // A synced row of q-syn-0 stamped LATER than the server's attemptedAt of this answer can only come from a
    // device clock ahead of the server's. A first response marks it superseded so it does not hide the answer;
    // the replay of an answer given earlier must not, or a late replay could hide a newer answer.
    const LATER = "2026-12-07T12:00:00.000Z";
    async function answerWith(replayed: boolean) {
      normalScript(harness);
      const base = harness.script.current;
      harness.script.current = (call) => {
        const r = base(call);
        if (call.url !== "/api/practice-sessions/submit") return r;
        return Promise.resolve(r).then(async (res) => {
          const body = await res!.json();
          return json(200, { ...body, replayed });
        });
      };
      const w = mountView();
      await flushPromises();
      // A synced row of the same question from the old path, stamped by a clock hours ahead.
      saveRawAttempts([
        {
          questionId: "q-syn-0",
          domain: "d",
          correct: true,
          attemptedAt: LATER,
          optionId: "a",
          synced: true,
        },
      ]);
      await option(w, "Option C of 0").trigger("click");
      await flushPromises();
      return getStoredAttempts().filter((a) => a.superseded === true);
    }

    it("a first response supersedes it", async () => {
      expect((await answerWith(false)).map((a) => a.attemptedAt)).toEqual([LATER]);
    });

    it("a replay does not", async () => {
      expect(await answerWith(true)).toEqual([]);
    });
  });

  it("works from the keyboard: 1 to 4 answer, N goes on, S skips", async () => {
    normalScript(harness);
    const w = mountView();
    await flushPromises();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "2" }));
    await flushPromises();
    // Key 2 is the second option of the server's order: A.
    expect(calls(harness, (c) => c.url === "/api/practice-sessions/submit")[0].body.optionId).toBe("a");
    expect(w.text()).toContain("Correct");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "n" }));
    await flushPromises();
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 1");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s" }));
    await flushPromises();
    expect(calls(harness, (c) => c.url === "/api/practice-sessions/submit")[1].body).toMatchObject({
      action: "skip",
    });
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 2");
    w.unmount();
  });

  it("at the end of a session: the summary, then 'start next' is a plain remaining start of 50", async () => {
    normalScript(harness);
    const w = mountView();
    await flushPromises();
    for (let i = 0; i < 3; i++) {
      await option(w, "Option A of").trigger("click");
      await flushPromises();
      await w.find(".practice-actions .next").trigger("click");
      await flushPromises();
    }
    expect(testId(w, "session-terminal").exists()).toBe(true);
    expect(w.text()).toContain("Session complete");
    expect(w.text()).toContain("3 / 3 correct on first try");
    expect(button(w, "Start next 50")).toBeTruthy();

    // Nothing remains: the start answers no_eligible_questions, and the screen says so.
    harness.script.current = ({ url }) =>
      url === "/api/practice-sessions/start" ? json(409, { error: "no_eligible_questions" }) : undefined;
    await button(w, "Start next 50").trigger("click");
    await flushPromises();
    const start = calls(harness, (c) => c.url === "/api/practice-sessions/start").at(-1)!;
    expect(start.body).toMatchObject({ filter: "remaining", size: 50 });
    expect(start.body.replace).toBeUndefined();
    expect(testId(w, "session-empty").exists()).toBe(true);
    expect(w.text()).toContain("No questions are waiting in this selection.");
    expect(w.find(".options").exists()).toBe(false);
    expect(posted(harness)).toEqual([]);
  });

  it("a conflict replaces the screen with the returned snapshot and says what happened", async () => {
    normalScript(harness);
    const w = mountView();
    await flushPromises();
    harness.script.current = ({ url }) =>
      url === "/api/practice-sessions/submit"
        ? json(409, { error: "version_conflict", snapshot: snapshot({}, 2, 2) })
        : undefined;
    await option(w, "Option A of 0").trigger("click");
    await flushPromises();
    expect(testId(w, "session-notice").text()).toContain("moved on in another tab");
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 2");
    expect(w.findAll(".feedback")).toHaveLength(0);
    // Nothing is resent: only the one refused submit went out.
    expect(calls(harness, (c) => c.url === "/api/practice-sessions/submit")).toHaveLength(1);
    expect(posted(harness)).toEqual([]);
  });
});

describe("T7 (A6-D5): a failed session API is an error with a retry, never a local queue", () => {
  let harness: Harness;
  beforeEach(() => {
    query.value = {};
    resetMemoryFallback();
    resetStorage();
    setProgressOwner("user-1");
    setSyncEnabled(true);
    harness = installFetch();
  });
  afterEach(() => {
    setSyncEnabled(false);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const failures: Array<[string, () => Response | Promise<Response>]> = [
    ["a network failure", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["a 5xx", () => json(503, { error: "temporarily_unavailable" })],
    ["a body that cannot be read", () => new Response("<html>", { status: 200 })],
  ];
  for (const [label, failure] of failures) {
    it(`${label} on the first read: an error and a retry, no question, no post to /api/attempts`, async () => {
      let failing = true;
      harness.script.current = (c) => {
        if (failing && sessionRoute(c)) return failure();
        return undefined;
      };
      const w = mountView();
      await flushPromises();
      expect(testId(w, "session-error").exists()).toBe(true);
      expect(testId(w, "session-retry").exists()).toBe(true);
      // No local queue: no card, no options, no question text of any bank.
      expect(w.find(".options").exists()).toBe(false);
      expect(w.find(".stem").exists()).toBe(false);
      expect(w.find(".practice-shell").exists()).toBe(false);
      expect(w.text()).not.toContain("Session complete");
      expect(w.text()).not.toContain("Question 1 of");
      expect(posted(harness)).toEqual([]);

      failing = false;
      normalScript(harness);
      await testId(w, "session-retry").trigger("click");
      await flushPromises();
      expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
      expect(posted(harness)).toEqual([]);
    });
  }

  it("a write whose outcome is unknown keeps the screen and retries with the same key and payload", async () => {
    normalScript(harness);
    const w = mountView();
    await flushPromises();
    let lose = true;
    const inner = harness.script.current;
    harness.script.current = (c) =>
      lose && c.url === "/api/practice-sessions/submit"
        ? Promise.reject(new TypeError("Failed to fetch"))
        : inner(c);
    await option(w, "Option A of 0").trigger("click");
    await flushPromises();
    expect(testId(w, "session-unconfirmed").exists()).toBe(true);
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
    expect(w.findAll(".feedback")).toHaveLength(0);
    expect(posted(harness)).toEqual([]);

    lose = false;
    await testId(w, "session-retry").trigger("click");
    await flushPromises();
    const submits = calls(harness, (c) => c.url === "/api/practice-sessions/submit");
    expect(submits).toHaveLength(2);
    expect(submits[1].body).toEqual(submits[0].body);
    expect(testId(w, "session-unconfirmed").exists()).toBe(false);
    expect(w.text()).toContain("Correct");
  });

  it("a failed read of the capability is an error with a retry, not 'off': no session, no local queue", async () => {
    vi.unstubAllGlobals();
    harness = installFetch("fail");
    const w = mountView();
    await flushPromises();
    expect(testId(w, "practice-capability-error").exists()).toBe(true);
    expect(w.find(".options").exists()).toBe(false);
    expect(w.find(".practice-shell").exists()).toBe(false);
    expect(calls(harness, sessionRoute)).toEqual([]);
    expect(posted(harness)).toEqual([]);

    vi.unstubAllGlobals();
    harness = installFetch();
    normalScript(harness);
    await testId(w, "practice-capability-retry").trigger("click");
    await flushPromises();
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
  });

  it.each([
    ["the request itself fails (a network error)", "reject"],
    ["the body is an array", "array"],
    ["the body is null", "null"],
    ["the body is not JSON", "text"],
  ] as const)("%s: an error with a retry, never 'off'", async (_label, answer) => {
    vi.unstubAllGlobals();
    harness = installFetch(answer);
    const w = mountView();
    await flushPromises();
    expect(testId(w, "practice-capability-error").exists()).toBe(true);
    expect(w.find(".practice-shell").exists()).toBe(false);
    expect(w.find(".options").exists()).toBe(false);
    expect(calls(harness, sessionRoute)).toEqual([]);
    expect(posted(harness)).toEqual([]);
  });

  it("the nav and the practice screen share one request, and a body already read is reused", async () => {
    normalScript(harness);
    // The nav's read is in flight when the screen mounts: the screen joins it.
    const navRead = readSignInOptions();
    mountView();
    await navRead;
    await flushPromises();
    expect(calls(harness, (c) => c.url === "/api/sign-in-options")).toHaveLength(1);
    // A later visit in the same page load reuses the body: no new request.
    mountView();
    await flushPromises();
    expect(calls(harness, (c) => c.url === "/api/sign-in-options")).toHaveLength(1);
    // A manual retry asks again.
    expect((await readSignInOptions()).ok).toBe(true);
    expect(calls(harness, (c) => c.url === "/api/sign-in-options")).toHaveLength(2);
  });

  it("a failed read never turns the last answer this browser read into an error (flag-off practice survives)", async () => {
    // First page load: the server says the flag is off (absent) and the browser remembers it.
    vi.unstubAllGlobals();
    harness = installFetch({});
    let w = mountView();
    await flushPromises();
    expect(w.find(".practice-shell, .practice").exists()).toBe(true);
    w.unmount();
    mounted.length = 0;

    // Next page load: the read fails; the local practice is shown, no error, no session route.
    resetSignInOptions();
    vi.unstubAllGlobals();
    harness = installFetch("reject");
    w = mountView();
    await flushPromises();
    expect(testId(w, "practice-capability-error").exists()).toBe(false);
    expect(testId(w, "practice-capability-loading").exists()).toBe(false);
    expect(w.find(".options").exists()).toBe(true);
    expect(calls(harness, sessionRoute)).toEqual([]);
  });

  it("a remembered 'on' is not used in place of a read: a failed read is an error, and a new answer replaces the memory", async () => {
    harness = installFetch();
    normalScript(harness);
    let w = mountView();
    await flushPromises();
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
    w.unmount();
    mounted.length = 0;

    resetSignInOptions();
    vi.unstubAllGlobals();
    harness = installFetch("reject");
    normalScript(harness);
    w = mountView();
    await flushPromises();
    expect(testId(w, "practice-capability-error").exists()).toBe(true);
    expect(w.find(".practice-shell").exists()).toBe(false);
    expect(calls(harness, sessionRoute)).toEqual([]);
    expect(posted(harness)).toEqual([]);
    w.unmount();
    mounted.length = 0;

    // The server now says "off": the memory follows it, and the screen is the local practice.
    resetSignInOptions();
    vi.unstubAllGlobals();
    harness = installFetch({});
    w = mountView();
    await flushPromises();
    expect(w.find(".options").exists()).toBe(true);
    expect(posted(harness)).toEqual([]);
    expect(testId(w, "practice-capability-error").exists()).toBe(false);
    w.unmount();
    mounted.length = 0;
    resetSignInOptions();
    vi.unstubAllGlobals();
    harness = installFetch("reject");
    w = mountView();
    await flushPromises();
    expect(calls(harness, sessionRoute)).toEqual([]);
    expect(w.find(".options").exists()).toBe(true);
  });

  describe("a remembered answer is never the first screen: nothing is sent or answerable until the read has returned (A6-D5)", () => {
    /** One page load that reads `first` and remembers it, then a new page load whose read is held back. */
    async function remember(first: CapabilityAnswer) {
      vi.unstubAllGlobals();
      harness = installFetch(first);
      normalScript(harness);
      const w = mountView();
      await flushPromises();
      w.unmount();
      mounted.length = 0;
      resetSignInOptions();
      vi.unstubAllGlobals();
      harness = installFetch();
      normalScript(harness);
    }
    const held = () => {
      let release!: () => void;
      harness.capabilityGate.current = new Promise<void>((resolve) => (release = resolve));
      return release;
    };

    it("remembered 'off', the server now says on: no legacy screen while the read is pending, no post to /api/attempts, then the session screen", async () => {
      await remember({});
      const release = held();
      const w = mountView();
      await flushPromises();
      expect(testId(w, "practice-capability-loading").exists()).toBe(true);
      expect(w.find(".options").exists()).toBe(false);
      expect(w.find(".practice-shell").exists()).toBe(false);
      expect(posted(harness)).toEqual([]);
      expect(calls(harness, (c) => c.url.startsWith("/api/votes/"))).toEqual([]);
      release();
      await flushPromises();
      expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
      expect(posted(harness)).toEqual([]);
    });

    it("remembered 'on', the server now says off: no session route is called while the read is pending, then the local practice", async () => {
      await remember({ webPracticeSessions: true });
      harness.capabilityGate.current = null;
      vi.unstubAllGlobals();
      harness = installFetch({});
      const release = held();
      const w = mountView();
      await flushPromises();
      expect(testId(w, "practice-capability-loading").exists()).toBe(true);
      expect(calls(harness, sessionRoute)).toEqual([]);
      release();
      await flushPromises();
      expect(calls(harness, sessionRoute)).toEqual([]);
      expect(w.find(".options").exists()).toBe(true);
    });

    it("a remembered value that is neither 'on' nor 'off' is ignored: a failed read is an error", async () => {
      setItem("academy.web-practice-capability.v1", "maybe");
      vi.unstubAllGlobals();
      harness = installFetch("reject");
      const w = mountView();
      await flushPromises();
      expect(testId(w, "practice-capability-error").exists()).toBe(true);
      expect(w.find(".options").exists()).toBe(false);
      expect(calls(harness, sessionRoute)).toEqual([]);
    });

    it("a read the nav already made is used on the first render: no loading frame", async () => {
      vi.unstubAllGlobals();
      harness = installFetch({});
      await readSignInOptions();
      const w = mountView();
      // No flushPromises: this is the first paint.
      expect(testId(w, "practice-capability-loading").exists()).toBe(false);
      expect(w.find(".options").exists()).toBe(true);
    });
  });

  it("a read that failed in the nav is not remembered as an answer: the screen is an error, not the local practice", async () => {
    vi.unstubAllGlobals();
    harness = installFetch("fail");
    expect((await readSignInOptions()).ok).toBe(false);
    const w = mountView();
    await flushPromises();
    expect(testId(w, "practice-capability-error").exists()).toBe(true);
    expect(w.find(".options").exists()).toBe(false);
    expect(posted(harness)).toEqual([]);
    // The screen asked again (a second request after the nav's failed one): nothing failed was kept.
    expect(calls(harness, (c) => c.url === "/api/sign-in-options")).toHaveLength(2);
  });

  it("a capability that is not a boolean is an error too", async () => {
    vi.unstubAllGlobals();
    harness = installFetch({ webPracticeSessions: "yes" });
    const w = mountView();
    await flushPromises();
    expect(testId(w, "practice-capability-error").exists()).toBe(true);
    expect(calls(harness, sessionRoute)).toEqual([]);
  });

  it("a retry after a non-boolean answer asks again: the earlier body is not reused", async () => {
    vi.unstubAllGlobals();
    harness = installFetch({ webPracticeSessions: "yes" });
    const w = mountView();
    await flushPromises();
    expect(testId(w, "practice-capability-error").exists()).toBe(true);
    vi.unstubAllGlobals();
    harness = installFetch();
    normalScript(harness);
    await testId(w, "practice-capability-retry").trigger("click");
    await flushPromises();
    expect(calls(harness, (c) => c.url === "/api/sign-in-options")).toHaveLength(1);
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
  });

  it("a remembered 'off' is replaced by a later 'on': a failed read after that is an error, not the local practice", async () => {
    // Page load 1: flag off, remembered as off.
    vi.unstubAllGlobals();
    harness = installFetch({});
    let w = mountView();
    await flushPromises();
    expect(w.find(".options").exists()).toBe(true);
    w.unmount();
    mounted.length = 0;
    // Page load 2: the flag is now on; the answer replaces the memory.
    resetSignInOptions();
    vi.unstubAllGlobals();
    harness = installFetch();
    normalScript(harness);
    w = mountView();
    await flushPromises();
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
    w.unmount();
    mounted.length = 0;
    // Page load 3: the read fails. The last answer was "on", so this is an error, and nothing is posted.
    resetSignInOptions();
    vi.unstubAllGlobals();
    harness = installFetch("reject");
    normalScript(harness);
    w = mountView();
    await flushPromises();
    expect(lastKnownWebPracticeCapability()).toBe("on");
    expect(testId(w, "practice-capability-error").exists()).toBe(true);
    expect(w.find(".options").exists()).toBe(false);
    expect(calls(harness, sessionRoute)).toEqual([]);
    expect(posted(harness)).toEqual([]);
  });

  describe("a body the nav already read is the first screen (the peek path)", () => {
    it("a non-boolean answer is an error on the first paint, never the local practice, and nothing is sent", async () => {
      vi.unstubAllGlobals();
      harness = installFetch({ webPracticeSessions: "yes" });
      await readSignInOptions();
      const before = harness.calls.length;
      const w = mountView();
      // No flushPromises: this is the first paint.
      expect(testId(w, "practice-capability-error").exists()).toBe(true);
      expect(w.find(".options").exists()).toBe(false);
      await flushPromises();
      expect(harness.calls).toHaveLength(before);
      expect(posted(harness)).toEqual([]);
    });

    it.each([
      ["absent (off)", {}, "off"],
      ["true (on)", { webPracticeSessions: true }, "on"],
    ] as const)("%s is remembered for this browser", async (_label, answer, remembered) => {
      vi.unstubAllGlobals();
      harness = installFetch(answer);
      normalScript(harness);
      await readSignInOptions();
      expect(lastKnownWebPracticeCapability()).toBeNull();
      mountView();
      expect(lastKnownWebPracticeCapability()).toBe(remembered);
    });
  });

  describe("a read that never answers is a failed read (A6-D5: an unknown state is an error with a retry, not an endless wait)", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const never = () => {
      harness.capabilityGate.current = new Promise<void>(() => {});
    };

    it("a browser that remembers 'off' gets the local practice once the time is up, with no session route and no post", async () => {
      setItem("academy.web-practice-capability.v1", "off");
      vi.unstubAllGlobals();
      harness = installFetch({});
      never();
      const w = mountView();
      await flushPromises();
      expect(testId(w, "practice-capability-loading").exists()).toBe(true);
      await vi.advanceTimersByTimeAsync(CAPABILITY_READ_TIMEOUT_MS - 1);
      expect(testId(w, "practice-capability-loading").exists()).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      expect(testId(w, "practice-capability-loading").exists()).toBe(false);
      expect(w.find(".options").exists()).toBe(true);
      expect(calls(harness, sessionRoute)).toEqual([]);
      expect(posted(harness)).toEqual([]);
    });

    it("any other browser gets an error with a retry, and the retry makes a new request that is not stuck behind the first", async () => {
      vi.unstubAllGlobals();
      harness = installFetch();
      normalScript(harness);
      never();
      const w = mountView();
      await flushPromises();
      expect(testId(w, "practice-capability-loading").exists()).toBe(true);
      await vi.advanceTimersByTimeAsync(CAPABILITY_READ_TIMEOUT_MS);
      await flushPromises();
      expect(testId(w, "practice-capability-error").exists()).toBe(true);
      expect(w.find(".options").exists()).toBe(false);
      expect(calls(harness, sessionRoute)).toEqual([]);
      expect(posted(harness)).toEqual([]);
      // The server answers again: the retry is a new request, though the first one never settled.
      harness.capabilityGate.current = null;
      await testId(w, "practice-capability-retry").trigger("click");
      await flushPromises();
      expect(calls(harness, (c) => c.url === "/api/sign-in-options")).toHaveLength(2);
      expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
    });

    it("a stalled read that the nav started is bounded for the screen that joined it", async () => {
      vi.unstubAllGlobals();
      harness = installFetch();
      never();
      void readSignInOptions();
      const w = mountView();
      await flushPromises();
      await vi.advanceTimersByTimeAsync(CAPABILITY_READ_TIMEOUT_MS);
      await flushPromises();
      expect(testId(w, "practice-capability-error").exists()).toBe(true);
      expect(calls(harness, (c) => c.url === "/api/sign-in-options")).toHaveLength(1);
    });
  });
});

describe("A6-D8: another filter or domain while a session is active", () => {
  let harness: Harness;
  beforeEach(() => {
    resetMemoryFallback();
    resetStorage();
    setProgressOwner("user-1");
    setSyncEnabled(true);
    harness = installFetch();
    // The active session is a plain remaining session at its second question.
    harness.script.current = ({ url }) =>
      url.startsWith("/api/practice-sessions/session")
        ? json(200, { snapshot: snapshot({}, 1, 1) })
        : undefined;
  });
  afterEach(() => {
    query.value = {};
    setSyncEnabled(false);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ["a domain page", { domain: "domain-2" }],
    ["the 'all' filter", { mode: "all" }],
  ])(
    "%s shows the replace notice, which says the active session ends and that parallel queues are no longer kept",
    async (_label, q) => {
      query.value = q;
      const w = mountView();
      await flushPromises();
      const notice = testId(w, "session-replace");
      expect(notice.exists()).toBe(true);
      expect(notice.text()).toContain("ends the active session");
      expect(notice.text()).toContain("Parallel queues per filter and per domain are no longer kept");
      expect(notice.text()).toContain("1 of 3 answered");
      expect(w.find(".options").exists()).toBe(false);
      // Showing the notice started and ended nothing.
      expect(calls(harness, (c) => c.method === "POST" && sessionRoute(c))).toEqual([]);
    },
  );

  it("cancelling leaves the active session and its position unchanged", async () => {
    query.value = { domain: "domain-2" };
    const w = mountView();
    await flushPromises();
    await testId(w, "session-replace-cancel").trigger("click");
    await flushPromises();
    expect(testId(w, "session-replace").exists()).toBe(false);
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 1");
    expect(w.find(".progress").text()).toBe("Question 2 of 3");
    expect(calls(harness, (c) => c.method === "POST" && sessionRoute(c))).toEqual([]);
  });

  it("confirming replaces it: one start that names the active session and its version", async () => {
    query.value = { domain: "domain-2" };
    const w = mountView();
    await flushPromises();
    harness.script.current = ({ url }) =>
      url === "/api/practice-sessions/start"
        ? json(200, {
            snapshot: snapshot({ sessionId: "22222222-2222-4222-8222-222222222222", domainId: "domain-2" }),
            resumed: false,
          })
        : undefined;
    await testId(w, "session-replace-confirm").trigger("click");
    await flushPromises();
    const starts = calls(harness, (c) => c.url === "/api/practice-sessions/start");
    expect(starts).toHaveLength(1);
    expect(starts[0].body).toMatchObject({
      courseId: "agentic-ai-builder",
      filter: "remaining",
      size: 50,
      domainId: "domain-2",
      replace: { sessionId: SESSION, expectedSessionVersion: 2 },
    });
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 0");
  });

  it("the same selection as the active session is a plain resume: no notice, no start", async () => {
    const w = mountView();
    await flushPromises();
    expect(testId(w, "session-replace").exists()).toBe(false);
    expect(w.find(".practice .stem").text()).toBe("Synthetic stem 1");
    expect(calls(harness, (c) => c.url === "/api/practice-sessions/start")).toEqual([]);
  });
});

describe("guests", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  it("never read the capability and never call a session route, whatever the server says", async () => {
    resetMemoryFallback();
    resetStorage();
    query.value = {};
    const harness = installFetch();
    normalScript(harness);
    const w = mountView(false);
    await flushPromises();
    expect(w.find(".options").exists()).toBe(true);
    expect(calls(harness, (c) => c.url === "/api/sign-in-options")).toEqual([]);
    expect(calls(harness, sessionRoute)).toEqual([]);
  });
});
