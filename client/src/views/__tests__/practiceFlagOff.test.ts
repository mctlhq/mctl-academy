import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import PracticeView from "../PracticeView.vue";
import { resetMemoryFallback, setProgressOwner, setSyncEnabled } from "../../services/progressStore";
import { resetStorage, setItem } from "../../services/storage";
import { resetSignInOptions } from "../../services/signInOptions";
import { useRouterLinkStub } from "../../test-utils/routerLinkStub";

// T8 of issue #709 (A6): with the web session flag off the practice screen and every network call are those of
// the base revision. The snapshots below were written from main (4ea76b1), before PracticeView or
// PracticeContent knew about sessions: the rendered HTML after each step and the list of network calls of a
// guest and of a signed-in learner. They are the meaning of "identical to main".
//
// The one thing a signed-in learner's screen adds is the read of the capability (GET /api/sign-in-options,
// design.md "Rollout and rollback"). It is counted separately and asserted exactly; a guest makes no such
// read. No call to a session route is ever made while the flag is off.

useRouterLinkStub();

const questions = vi.hoisted(() =>
  ["q-1", "q-2", "q-3"].map((id) => ({
    id,
    course_id: "agentic-ai-builder",
    domain: "domain-1",
    objective: "domain-1/api-authentication",
    objectiveTitle: "Authentication",
    stem: `Stem for ${id}`,
    options: [
      { id: "a", text: "Option A", correct: false, explanation: "Why A is wrong, in detail." },
      { id: "b", text: "Option B", correct: true, explanation: "Why B is right, in detail." },
      { id: "c", text: "Option C", correct: false, explanation: "Why C is wrong, in detail." },
      { id: "d", text: "Option D", correct: false, explanation: "Why D is wrong, in detail." },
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

/** Mounts the real view and the real card, answers once, advances, answers again, skips. */
async function walk(signedIn: boolean, capabilityFails = false) {
  const calls = installFetch(capabilityFails);
  seedRandom();
  if (signedIn) {
    setProgressOwner("user-1");
    setSyncEnabled(true);
  }
  const user = ref(signedIn ? { id: "user-1", name: "A", email: "a@example.test" } : null);
  const wrapper = mount(PracticeView, { global: { provide: { currentUser: user, syncVersion: ref(0) } } });
  await flushPromises();
  const html: string[] = [wrapper.html()];
  const option = async (label: string) => {
    await wrapper
      .findAll(".options button")
      .find((b) => b.text().includes(label))!
      .trigger("click");
    await flushPromises();
  };
  await option("Option B");
  html.push(wrapper.html());
  await wrapper.find(".practice-actions .next").trigger("click");
  await flushPromises();
  html.push(wrapper.html());
  await option("Option A");
  await option("Option B");
  html.push(wrapper.html());
  await wrapper.find(".practice-actions .next").trigger("click");
  await flushPromises();
  await wrapper.find(".practice-actions .next").trigger("click");
  await flushPromises();
  html.push(wrapper.html());
  wrapper.unmount();
  return { html, calls };
}

describe("T8: the practice screen with the web session flag off equals the base revision", () => {
  beforeEach(() => {
    resetMemoryFallback();
    resetStorage();
    resetSignInOptions();
  });
  afterEach(() => {
    setSyncEnabled(false);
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

  it("a failed capability read does not take the flag-off screen down once this browser has read 'off'", async () => {
    const reference = await walk(true);
    // Same browser, next page load: the read of the options fails. The screen, step by step, is the same.
    resetSignInOptions();
    resetMemoryFallback();
    resetStorage();
    setItem("academy.web-practice-capability.v1", "off");
    const offline = await walk(true, true);
    expect(offline.html).toEqual(reference.html);
    expect(offline.calls.filter((c) => c !== CAPABILITY_READ)).toEqual(
      reference.calls.filter((c) => c !== CAPABILITY_READ),
    );
    expect(offline.calls.filter((c) => c.includes("/api/practice-sessions"))).toEqual([]);
  });
});
