import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { ref } from "vue";
import MockView from "../MockView.vue";
import { resetMemoryFallback, setProgressOwner, setSyncEnabled } from "../../services/progressStore";
import { getItem, resetStorage, setItem } from "../../services/storage";
import { CAPABILITY_READ_TIMEOUT_MS } from "../../services/webPracticeCapability";
import { readSignInOptions, resetSignInOptions } from "../../services/signInOptions";
import { saveSession } from "../../exam/persistence";
import { startSession, submitSession } from "../../exam/session";
import type { Question } from "../../exam/types";
import { useRouterLinkStub } from "../../test-utils/routerLinkStub";
import { createMockStandIn, standInFetch, type MockStandIn } from "../../test-utils/mockSessionStandIn";

// Issue #710 (A7), PR2b: which mock a learner gets. A guest, and a learner on a server without the mock
// sessions, get the client mock (its HTML and calls are pinned by mockFlagOff.test.ts against the base
// revision); a learner on a server with them gets the server-backed mock; a read of the capability that fails
// is an error with a retry, never "off" (A6-D5), except for the browser that remembers "off".

useRouterLinkStub();

vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRoute: () => ({ params: {}, query: {} }),
}));
vi.mock("../../services/courseStore", () => ({
  useCourseStore: () => ({
    setCourse: vi.fn().mockReturnValue(true),
    currentCourseId: ref("agentic-ai-builder"),
  }),
}));
vi.mock("../../services/contentBundle", () => ({ questionsForCourse: () => [], allQuestions: [] }));

let standIn: MockStandIn;
let options: () => Response | Promise<Response>;
let wrapper: VueWrapper | null = null;

beforeEach(() => {
  resetMemoryFallback();
  resetStorage();
  resetSignInOptions();
  sessionStorage.clear();
  setProgressOwner("user-1");
  setSyncEnabled(true);
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  standIn = createMockStandIn();
  options = () => Response.json({ zitadel: null, webMockSessions: true });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) =>
      url === "/api/sign-in-options" ? options() : standInFetch(standIn)(url, init),
    ),
  );
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  setSyncEnabled(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mountView = (signedIn: boolean) => {
  const user = ref(signedIn ? { id: "user-1", name: "A", email: "a@example.test" } : null);
  wrapper = mount(MockView, { global: { provide: { currentUser: user, syncVersion: ref(0) } } });
  return wrapper;
};
const $ = (id: string) => wrapper!.find(`[data-testid="${id}"]`);
const optionReads = () =>
  (fetch as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === "/api/sign-in-options").length;
const sessionCalls = () => standIn.state.calls.length;

describe("which mock", () => {
  it("a guest gets the client mock and makes no read of the capability and no call of a session route", async () => {
    mountView(false);
    await flushPromises();
    expect($("mock-start").exists()).toBe(true);
    expect(wrapper!.text()).toContain("A repeat mock exam may include questions you have already seen");
    expect(wrapper!.text()).not.toContain("resumes on any device");
    expect(optionReads()).toBe(0);
    expect(sessionCalls()).toBe(0);
  });

  it("a signed-in learner on a server without the mock sessions gets the client mock, after one read of the options", async () => {
    options = () => Response.json({ zitadel: null });
    mountView(true);
    await vi.waitFor(() => expect($("mock-start").exists()).toBe(true));
    expect(wrapper!.text()).toContain("A repeat mock exam may include questions you have already seen");
    expect(wrapper!.text()).not.toContain("resumes on any device");
    expect(optionReads()).toBe(1);
    expect(sessionCalls()).toBe(0);
    expect(getItem("academy.web-mock-capability.v1")).toBe("off");
  });

  it("a signed-in learner on a server with the mock sessions gets the server-backed mock", async () => {
    mountView(true);
    await vi.waitFor(() => expect($("mock-start-button").exists()).toBe(true));
    expect(wrapper!.text()).toContain("An exam in progress resumes on any device where you sign in.");
    expect(optionReads()).toBe(1);
    expect(standIn.state.calls.map((c) => c.path)).toContain(
      "/api/practice-sessions/mock-availability?courseId=agentic-ai-builder",
    );
    expect(getItem("academy.web-mock-capability.v1")).toBe("on");
  });

  it("uses the body the nav already read in this page load: no request of its own, no loading state", async () => {
    await readSignInOptions();
    const before = optionReads();
    mountView(true);
    // The first render is already the server-backed screen's loading, never the "checking" state.
    expect($("mock-capability-loading").exists()).toBe(false);
    await vi.waitFor(() => expect($("mock-start-button").exists()).toBe(true));
    expect(optionReads()).toBe(before);
  });

  it("nothing interactive is rendered before the read returns, and the client mock is not the first screen", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    options = async () => {
      await gate;
      return Response.json({ zitadel: null, webMockSessions: true });
    };
    mountView(true);
    await flushPromises();
    expect($("mock-capability-loading").exists()).toBe(true);
    expect($("mock-start").exists()).toBe(false);
    release();
    await vi.waitFor(() => expect($("mock-start-button").exists()).toBe(true));
  });
});

describe("a read of the capability that cannot be trusted is an error with a retry, never 'off'", () => {
  it.each([
    ["fails", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["answers 503", () => new Response("{}", { status: 503 })],
    ["answers a body that is not an object", () => new Response("[]", { status: 200 })],
    ["answers JSON that is not JSON", () => new Response("<html>", { status: 200 })],
    ["answers a value that is not true", () => Response.json({ webMockSessions: "yes" })],
    ["answers false", () => Response.json({ webMockSessions: false })],
  ])("when it %s", async (_name, answer) => {
    options = answer as () => Response;
    mountView(true);
    await vi.waitFor(() => expect($("mock-capability-error").exists()).toBe(true));
    expect($("mock-start").exists()).toBe(false);
    expect(sessionCalls()).toBe(0);
    // The retry asks again, and a good answer opens the server-backed mock.
    options = () => Response.json({ zitadel: null, webMockSessions: true });
    await $("mock-capability-retry").trigger("click");
    await vi.waitFor(() => expect($("mock-start-button").exists()).toBe(true));
  });

  it("when it never answers, it is a failed read after the time bound", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    options = () => new Promise<Response>(() => {});
    mountView(true);
    await vi.advanceTimersByTimeAsync(CAPABILITY_READ_TIMEOUT_MS + 1);
    await flushPromises();
    expect($("mock-capability-error").exists()).toBe(true);
    expect($("mock-start").exists()).toBe(false);
  });

  it("a remembered 'on' is never used in place of a read", async () => {
    setItem("academy.web-mock-capability.v1", "on");
    options = () => Promise.reject(new TypeError("Failed to fetch"));
    mountView(true);
    await vi.waitFor(() => expect($("mock-capability-error").exists()).toBe(true));
    expect(sessionCalls()).toBe(0);
  });

  it("a browser that last read 'off' shows the client mock after the read failed (a deployment with the mock off does not depend on it)", async () => {
    setItem("academy.web-mock-capability.v1", "off");
    options = () => Promise.reject(new TypeError("Failed to fetch"));
    mountView(true);
    await vi.waitFor(() => expect($("mock-start").exists()).toBe(true));
    expect(wrapper!.text()).toContain("A repeat mock exam may include questions you have already seen");
    expect(wrapper!.text()).not.toContain("resumes on any device");
    expect(sessionCalls()).toBe(0);
  });
});

describe("an in-progress client mock at the time of the switch finishes on the old path", () => {
  const oldQuestion: Question = {
    id: "old-q-1",
    domain: "domain-1",
    objective: "domain-1/alpha",
    stem: "OLD-CLIENT-MOCK-STEM",
    options: ["a", "b", "c", "d"].map((id) => ({
      id: id as "a",
      text: `Old option ${id}`,
      correct: id === "a",
      explanation: "unused",
    })),
  };
  const inProgress = () => startSession([oldQuestion], 30, Date.now());

  it("a learner with a client mock in progress in this browser session gets it back, and nothing is started on the server", async () => {
    saveSession("agentic-ai-builder", inProgress());
    mountView(true);
    await vi.waitFor(() => expect(wrapper!.text()).toContain("OLD-CLIENT-MOCK-STEM"));
    expect($("mock-start-button").exists()).toBe(false);
    expect(sessionCalls()).toBe(0);
    // The old mock is still where it was: it was neither dropped nor finished by the switch.
    expect(sessionStorage.length).toBe(1);
  });

  it("finishing the old client mock and starting over hands the learner to the server-backed mock: no new client-scored mock", async () => {
    saveSession("agentic-ai-builder", inProgress());
    mountView(true);
    await vi.waitFor(() => expect(wrapper!.text()).toContain("OLD-CLIENT-MOCK-STEM"));
    await wrapper!.find('input[type="radio"]').setValue(true);
    await flushPromises();
    const click = async (label: RegExp) => {
      const button = wrapper!.findAll("button").find((b) => label.test(b.text()));
      expect(button, String(label)).toBeTruthy();
      await button!.trigger("click");
      await flushPromises();
    };
    await click(/Submit exam/);
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));
    // The old flow's own one write (the answer it scored on the device) and no session route.
    const oldWrites = standIn.state.postedAttempts.length;
    expect(standIn.state.calls.map((c) => c.path)).toEqual(["/api/attempts"]);
    await wrapper!.find(".mock-restart").trigger("click");
    // The server-backed start screen, in this same visit; the client start screen is not shown again.
    await vi.waitFor(() => expect($("mock-start-button").exists()).toBe(true));
    expect(wrapper!.text()).not.toContain("OLD-CLIENT-MOCK-STEM");
    expect(wrapper!.text()).toContain("resumes on any device");
    // The old results were cleared by the start over, so a reload is the server-backed screen as well.
    expect(sessionStorage.length).toBe(0);
    // Starting here is a server session: nothing is written per answer to /api/attempts.
    await $("mock-start-button").trigger("click");
    await vi.waitFor(() => expect(standIn.state.calls.some((c) => c.path.endsWith("/start"))).toBe(true));
    expect(standIn.state.postedAttempts).toHaveLength(oldWrites);
  });

  it("with the capability off, starting over after the old client mock is the client start screen, as before", async () => {
    options = () => Response.json({ zitadel: null });
    saveSession("agentic-ai-builder", inProgress());
    mountView(true);
    await vi.waitFor(() => expect(wrapper!.text()).toContain("OLD-CLIENT-MOCK-STEM"));
    await wrapper!.find('input[type="radio"]').setValue(true);
    await flushPromises();
    await wrapper!
      .findAll("button")
      .find((b) => /Submit exam/.test(b.text()))!
      .trigger("click");
    await flushPromises();
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));
    await wrapper!.find(".mock-restart").trigger("click");
    await vi.waitFor(() => expect($("mock-start").exists()).toBe(true));
    expect($("mock-start-button").exists()).toBe(false);
    expect(standIn.state.calls.map((c) => c.path)).toEqual(["/api/attempts"]);
  });

  it("a finished client mock does not hold the learner on the old path: the server-backed start screen", async () => {
    const started = inProgress();
    saveSession("agentic-ai-builder", submitSession(started, Date.now()));
    mountView(true);
    await vi.waitFor(() => expect($("mock-start-button").exists()).toBe(true));
    expect(wrapper!.text()).not.toContain("OLD-CLIENT-MOCK-STEM");
    expect(sessionCalls()).toBeGreaterThan(0);
  });

  it("a client mock of another course, or of another account, does not hold this course on the old path", async () => {
    saveSession("some-other-course", inProgress());
    setProgressOwner("user-2");
    saveSession("agentic-ai-builder", inProgress());
    setProgressOwner("user-1");
    mountView(true);
    await vi.waitFor(() => expect($("mock-start-button").exists()).toBe(true));
    expect(wrapper!.text()).not.toContain("OLD-CLIENT-MOCK-STEM");
  });
});
