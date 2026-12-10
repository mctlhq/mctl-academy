import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import MockView from "../MockView.vue";
import { resetMemoryFallback, setProgressOwner, setSyncEnabled } from "../../services/progressStore";
import { resetStorage, setItem } from "../../services/storage";
import { resetSignInOptions } from "../../services/signInOptions";
import { useRouterLinkStub } from "../../test-utils/routerLinkStub";

// T16 of issue #710 (A7): with the web mock capability off, and for a guest always, the mock screens and every
// network call are those of the base revision. The snapshots next to this file were written from the base
// commit (a2a953c plus the server half of PR2a, 44dc71b), before MockView knew about server mocks: the rendered
// HTML after each step of a whole mock and the list of network calls of a guest and of a signed-in learner.
// They are the meaning of "identical to the base". Do not regenerate them to make this test pass.
//
// The one thing a signed-in learner's screen adds is the read of the capability (GET /api/sign-in-options,
// shared with the nav). It is counted separately and asserted exactly; a guest makes no such read. No call to a
// session route is ever made while the capability is off.

useRouterLinkStub();

const questions = vi.hoisted(() =>
  [
    ["q-1", "domain-1"],
    ["q-2", "domain-1"],
    ["q-3", "domain-2"],
  ].map(([id, domain]) => ({
    id,
    course_id: "agentic-ai-builder",
    domain,
    objective: `${domain}/api-authentication`,
    objectiveTitle: "Authentication",
    stem: `Stem for ${id}`,
    options: [
      { id: "a", text: `Option A of ${id}`, correct: false, explanation: "Why A is wrong, in detail." },
      { id: "b", text: `Option B of ${id}`, correct: true, explanation: "Why B is right, in detail." },
      { id: "c", text: `Option C of ${id}`, correct: false, explanation: "Why C is wrong, in detail." },
      { id: "d", text: `Option D of ${id}`, correct: false, explanation: "Why D is wrong, in detail." },
    ],
  })),
);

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
vi.mock("../../services/contentBundle", () => ({
  questionsForCourse: () => questions,
  allQuestions: questions,
}));
vi.mock("../../services/courseCatalog", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../services/courseCatalog")>();
  const course = {
    id: "agentic-ai-builder",
    title: "Synthetic Course",
    publishedQuestionCount: 3,
    available: true,
    mock: {
      questionCount: 3,
      timeLimitMinutes: 20,
      discloseBankSize: true,
      domains: [
        { id: "domain-1", title: "First domain", weight: 60, mockQuestions: 2 },
        { id: "domain-2", title: "Second domain", weight: 40, mockQuestions: 1 },
      ],
    },
  };
  return {
    ...original,
    findCourse: (id: string | null | undefined) => (id === course.id ? course : original.findCourse(id)),
    domainTitlesFor: () => ({ "domain-1": "First domain", "domain-2": "Second domain" }),
  };
});

const CAPABILITY_READ = "GET /api/sign-in-options";

function installFetch(capabilityFails = false) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}${init?.body ? " " + init.body : ""}`);
      if (url.startsWith("/api/votes/")) return Response.json({ score: 0, userValue: 0 });
      if (url === "/api/attempts") return Response.json({ attempts: [] });
      if (url === "/api/sign-in-options") {
        if (capabilityFails) throw new TypeError("Failed to fetch");
        return Response.json({ zitadel: null });
      }
      return new Response("not found", { status: 404 });
    }),
  );
  return calls;
}

function seedRandom() {
  let seed = 7;
  vi.spyOn(Math, "random").mockImplementation(() => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  });
}

/** Mounts the real view, starts a mock, answers every question, submits and reads the results. */
async function walk(signedIn: boolean, capabilityFails = false) {
  const calls = installFetch(capabilityFails);
  seedRandom();
  if (signedIn) {
    setProgressOwner("user-1");
    setSyncEnabled(true);
  }
  const user = ref(signedIn ? { id: "user-1", name: "A", email: "a@example.test" } : null);
  const wrapper = mount(MockView, { global: { provide: { currentUser: user, syncVersion: ref(0) } } });
  await flushPromises();
  const html: string[] = [wrapper.html()];
  await wrapper
    .findAll("button")
    .find((b) => b.text() === "Start mock exam")!
    .trigger("click");
  await flushPromises();
  html.push(wrapper.html());
  const pick = async (label: string) => {
    await wrapper
      .findAll("label.mock-exam-option")
      .find((l) => l.text().includes(label))!
      .find('input[type="radio"]')
      .setValue();
    await flushPromises();
  };
  const next = async () => {
    await wrapper
      .findAll("button")
      .find((b) => b.text() === "Next")!
      .trigger("click");
    await flushPromises();
  };
  // The three questions are in the order of the seeded selection: answer the first right, the second wrong.
  const stems = () => wrapper.get(".mock-exam-stem").text();
  const first = stems();
  await pick(`Option B of ${first.slice(-3)}`);
  html.push(wrapper.html());
  await next();
  const second = stems();
  await pick(`Option A of ${second.slice(-3)}`);
  await next();
  const third = stems();
  await pick(`Option B of ${third.slice(-3)}`);
  html.push(wrapper.html());
  await wrapper
    .findAll("button")
    .find((b) => b.text() === "Submit exam")!
    .trigger("click");
  await flushPromises();
  html.push(wrapper.html());
  wrapper.unmount();
  return { html, calls };
}

describe("T16: the mock screens with the web mock capability off equal the base revision", () => {
  beforeEach(() => {
    resetMemoryFallback();
    resetStorage();
    resetSignInOptions();
    sessionStorage.clear();
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    // The clock is pinned and the countdown interval never fires, so the timer reads the same in every run.
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(new Date("2026-12-07T10:00:00.000Z"));
  });
  afterEach(() => {
    setSyncEnabled(false);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("a guest: the same HTML at every step, the same calls, no capability read, no session route", async () => {
    const { html, calls } = await walk(false);
    expect(html).toMatchSnapshot("guest html");
    expect(calls).toMatchSnapshot("guest calls");
    expect(calls.filter((c) => c.includes("/api/sign-in-options"))).toEqual([]);
    expect(calls.filter((c) => c.includes("/api/practice-sessions"))).toEqual([]);
  });

  it("a signed-in learner: the same HTML and the same calls, plus exactly one capability read", async () => {
    const { html, calls } = await walk(true);
    expect(html).toMatchSnapshot("signed-in html");
    expect(calls.filter((c) => c !== CAPABILITY_READ)).toMatchSnapshot("signed-in calls");
    expect(calls.filter((c) => c === CAPABILITY_READ)).toHaveLength(1);
    expect(calls.filter((c) => c.includes("/api/practice-sessions"))).toEqual([]);
  });

  it("a failed capability read does not take the old mock down once this browser has read 'off'", async () => {
    const reference = await walk(true);
    // Same browser, next page load: the read of the options fails. The screen, step by step, is the same.
    resetSignInOptions();
    resetMemoryFallback();
    resetStorage();
    sessionStorage.clear();
    setItem("academy.web-mock-capability.v1", "off");
    const offline = await walk(true, true);
    expect(offline.html).toEqual(reference.html);
    expect(offline.calls.filter((c) => c !== CAPABILITY_READ)).toEqual(
      reference.calls.filter((c) => c !== CAPABILITY_READ),
    );
    expect(offline.calls.filter((c) => c.includes("/api/practice-sessions"))).toEqual([]);
  });
});
