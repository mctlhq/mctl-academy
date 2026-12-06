// The study plan list on the Progress page (#712), mounted with the page it
// lives on. The server is a double; the rows and the expected plans are the
// ones tests/fixtures/progress-parity.json holds for both surfaces.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RouterLinkStub, flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { nextTick, ref } from "vue";

const course = vi.hoisted(() => ({
  bundle: [] as { id: string; domain: string }[],
  titles: {} as Record<string, string>,
  domains: [] as { id: string; weight: number }[],
}));

vi.mock("../../services/courseStore", () => ({
  useCourseStore: () => ({ currentCourseId: ref("course-one") }),
}));
vi.mock("../../services/contentBundle", () => ({ questionsForCourse: () => course.bundle }));
vi.mock("../../services/courseCatalog", () => ({
  domainTitlesFor: () => course.titles,
  findCourse: () => ({ title: "Course One", mock: { domains: course.domains } }),
}));

import fixture from "../../../../tests/fixtures/progress-parity.json";
import type { StudyPlanStep } from "../../../../shared/progress.mjs";
import DashboardScreen from "../DashboardScreen.vue";
import {
  recordAttempt,
  resetMemoryFallback,
  saveRawAttempts,
  getStoredAttempts,
  setProgressOwner,
  setSyncEnabled,
  syncFromServer,
  syncStatus,
} from "../../services/progressStore";

interface Case {
  scope: { id: string; domain: string }[];
  domainTitles: Record<string, string>;
  apiAttempts: unknown[];
  weights: Record<string, number>;
  expectedPlan: StudyPlanStep[];
}

const main: Case = { ...fixture, weights: fixture.domainWeights, expectedPlan: asPlan(fixture.expectedPlan) };
const emptyDomain: Case = {
  ...fixture.emptyDomain,
  weights: fixture.emptyDomain.domainWeights,
  expectedPlan: asPlan(fixture.emptyDomain.expectedPlan),
};
const parityCases: [string, Case][] = [
  ["the shared rows", main],
  ["a step of each state, with a domain that has no eligible question", emptyDomain],
  ...fixture.tie.weightCases.map((w, i): [string, Case] => [
    `tie case ${i + 1}`,
    { ...fixture.tie, weights: w.domainWeights, expectedPlan: asPlan(w.expectedPlan) },
  ]),
];

function asPlan(steps: unknown): StudyPlanStep[] {
  return steps as StudyPlanStep[];
}

function useCourse(c: Case) {
  course.bundle = c.scope;
  course.titles = c.domainTitles;
  course.domains = Object.entries(c.weights).map(([id, weight]) => ({ id, weight }));
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

type Answer = () => Response | Promise<Response>;

/** The server this page talks to; a test replaces an answer to change it. */
const api = {} as { options: Answer; attempts: Answer; post: Answer; remove: Answer };
let calls: string[] = [];

/** An answer the test gives when it likes. */
function held() {
  let answer!: (res: Response) => void;
  const promise = new Promise<Response>((resolve) => (answer = resolve));
  return { answer, next: () => promise };
}

function resetServer() {
  calls = [];
  api.options = () => json({ zitadel: null, studyPlan: true });
  api.attempts = () => json({ attempts: main.apiAttempts });
  api.post = () => json({}, 201);
  api.remove = () => new Response(null, { status: 204 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (url === "/api/sign-in-options") return api.options();
      if (url !== "/api/attempts") throw new Error(`unexpected request ${method} ${url}`);
      if (method === "DELETE") return api.remove();
      return method === "POST" ? api.post() : api.attempts();
    }),
  );
}

const OPTIONS = "GET /api/sign-in-options";
const READ = "GET /api/attempts";
const DELETE = "DELETE /api/attempts";

function signIn(userId = "account-a") {
  setProgressOwner(userId);
  setSyncEnabled(true);
}

const mounted: VueWrapper[] = [];

async function mountPage({ user = { id: "account-a" } as { id: string } | null } = {}) {
  const currentUser = ref(user);
  const syncVersion = ref(0);
  const wrapper = mount(DashboardScreen, {
    global: { stubs: { RouterLink: RouterLinkStub }, provide: { currentUser, syncVersion } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, currentUser, syncVersion };
}

type Page = Awaited<ReturnType<typeof mountPage>>["wrapper"];

const section = (page: Page) => page.find(".study-plan");

function steps(page: Page) {
  const links = page.findAllComponents(RouterLinkStub);
  return page.findAll(".plan-step").map((li) => ({
    domain: li.attributes("data-domain"),
    state: li.attributes("data-state"),
    title: li.find("h3").text(),
    detail: li.find(".plan-detail").text(),
    links: links.filter((l) => li.element.contains(l.element)).map((l) => l.props("to")),
  }));
}

/** What the list has to show for a plan of the fixture. */
function listed(c: Case) {
  return c.expectedPlan.map((s) => ({
    domain: s.domainId,
    state: s.state,
    title: c.domainTitles[s.domainId],
    detail:
      s.state === "no_published_questions"
        ? "No published questions in this domain yet."
        : s.state === "solved"
          ? `${s.solved}/${s.published} solved.`
          : `${s.solved}/${s.published} solved, ${s.openMistakes} open ${
              s.openMistakes === 1 ? "mistake" : "mistakes"
            }, ${s.unseen} not answered.`,
    links:
      s.state !== "work"
        ? []
        : [
            ...(s.next === "review_mistakes" ? ["/mistakes"] : []),
            { path: "/practice", query: { domain: s.domainId } },
          ],
  }));
}

async function clearHistory(page: Page) {
  await page.find(".reset-progress").trigger("click");
  await nextTick();
  document.body.querySelector<HTMLButtonElement>(".confirm-submit")!.click();
  await flushPromises();
}

beforeEach(() => {
  resetMemoryFallback();
  setSyncEnabled(false);
  useCourse(main);
  resetServer();
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  setSyncEnabled(false);
  vi.unstubAllGlobals();
});

describe("study plan on the Progress page", () => {
  for (const [name, c] of parityCases) {
    it(`lists the fixture's expected plan: ${name}`, async () => {
      useCourse(c);
      api.attempts = () => json({ attempts: c.apiAttempts });
      signIn();
      const { wrapper } = await mountPage();
      expect(steps(wrapper)).toEqual(listed(c));
      expect(calls).toEqual([OPTIONS, READ]);
    });
  }

  it("words the counts of a step, and names each link after its domain", async () => {
    useCourse(emptyDomain);
    api.attempts = () => json({ attempts: emptyDomain.apiAttempts });
    signIn();
    const { wrapper } = await mountPage();
    expect(steps(wrapper).map((s) => [s.title, s.detail])).toEqual([
      ["Second", "0/2 solved, 1 open mistake, 1 not answered."],
      ["First", "2/2 solved."],
      ["Third", "No published questions in this domain yet."],
    ]);
    expect(wrapper.findAll(".plan-actions a").map((a) => a.attributes("aria-label"))).toEqual([
      "Review mistakes (Second)",
      "Practise this domain (Second)",
    ]);
  });

  it("says what it covers, and claims no readiness, pass likelihood or official status", async () => {
    signIn();
    const { wrapper } = await mountPage();
    const text = section(wrapper).text();
    expect(section(wrapper).find("h2").text()).toBe("From attempts saved to your account");
    expect(text).toMatch(/only attempts saved to your account/);
    expect(text).toMatch(/can differ from the numbers above, which come from this device/);
    expect(text).not.toMatch(/ready|readiness|likel|\bpass|certif|official|exam/i);
    // The block that was there before the plan still recommends from the
    // device log, so it can name another domain than the plan's first step.
    expect(wrapper.find(".weakest-card strong").text()).toBe("First");
    expect(steps(wrapper)[0].title).toBe("Second");
  });

  it("is computed from the server's rows only, whatever the device holds", async () => {
    // A guest answer, adopted at sign-in.
    recordAttempt("q-fixture0000003", "domain-2", true, "a");
    signIn();
    const at = new Date().toISOString();
    const local = (questionId: string, correct: boolean) => ({
      questionId,
      domain: "domain-1",
      correct,
      attemptedAt: at,
    });
    saveRawAttempts([
      ...getStoredAttempts(),
      // Recorded before #208: no optionId.
      local("q-fixture0000001", false),
      // Refused by the server for good.
      { ...local("q-fixture0000002", true), optionId: "a", serverRejected: true },
    ]);

    const { wrapper } = await mountPage();
    expect(steps(wrapper)).toEqual(listed(main));
    // The page's own numbers do come from the device, and differ.
    expect(wrapper.find(".readiness-heading").text()).toMatch(/2\/3 questions solved/);

    // An answer given now, not yet sent, changes the page and not the plan.
    api.post = () => new Promise<Response>(() => {});
    recordAttempt("q-fixture0000001", "domain-1", true, "a");
    await flushPromises();
    expect(wrapper.find(".readiness-heading").text()).toMatch(/3\/3 questions solved/);
    expect(steps(wrapper)).toEqual(listed(main));
  });

  it("is shown when the read succeeds although the sync failed", async () => {
    signIn();
    saveRawAttempts([
      {
        questionId: "q-fixture0000003",
        domain: "domain-2",
        correct: true,
        attemptedAt: new Date().toISOString(),
        optionId: "a",
      },
    ]);
    api.post = () => json({ error: "unavailable" }, 503);
    expect(await syncFromServer()).toBe("failed");
    expect(syncStatus.value).toBe("failed");

    const { wrapper } = await mountPage();
    expect(steps(wrapper)).toEqual(listed(main));
  });
});

describe("study plan: who is asked anything", () => {
  const guests: [string, { id: string } | null, boolean][] = [
    ["a guest", null, false],
    ["no user, although sync were on", null, true],
    ["a user while sync is off", { id: "account-a" }, false],
  ];
  for (const [name, user, sync] of guests) {
    it(`asks the server nothing and shows nothing for ${name}`, async () => {
      setSyncEnabled(sync);
      const { wrapper, syncVersion } = await mountPage({ user });
      syncVersion.value += 1;
      await flushPromises();
      expect(section(wrapper).exists()).toBe(false);
      expect(calls).toEqual([]);
    });
  }

  it("asks once the learner becomes signed in on a page already open", async () => {
    const { wrapper, currentUser } = await mountPage({ user: null });
    currentUser.value = { id: "account-a" };
    signIn();
    await flushPromises();
    expect(steps(wrapper)).toEqual(listed(main));
    expect(calls).toEqual([OPTIONS, READ]);
  });

  it("reads again when the learner signs out and back in on one page, asking the options once", async () => {
    signIn();
    const { wrapper, currentUser } = await mountPage();
    currentUser.value = null;
    setProgressOwner(null);
    setSyncEnabled(false);
    await flushPromises();
    expect(section(wrapper).exists()).toBe(false);

    currentUser.value = { id: "account-a" };
    signIn();
    await flushPromises();
    expect(steps(wrapper)).toEqual(listed(main));
    expect(calls).toEqual([OPTIONS, READ, READ]);
  });

  it("reads nothing when the user goes while the options question is open", async () => {
    const options = held();
    api.options = options.next;
    signIn();
    const { wrapper, currentUser } = await mountPage();
    currentUser.value = null;
    options.answer(json({ zitadel: null, studyPlan: true }));
    await flushPromises();
    expect(section(wrapper).exists()).toBe(false);
    expect(calls).toEqual([OPTIONS]);
  });

  const notOffered: [string, Answer][] = [
    ["no studyPlan key", () => json({ zitadel: null })],
    ["connected apps only", () => json({ zitadel: null, connectedApps: true })],
    ["studyPlan false", () => json({ zitadel: null, studyPlan: false })],
    ['studyPlan "true"', () => json({ zitadel: null, studyPlan: "true" })],
    ["studyPlan 1", () => json({ zitadel: null, studyPlan: 1 })],
    ["a null body", () => json(null)],
    ["a 500 that says true", () => json({ studyPlan: true }, 500)],
    ["a body that is not JSON", () => new Response("<html></html>", { status: 200 })],
    ["a network error", () => Promise.reject(new Error("offline"))],
  ];
  for (const [name, options] of notOffered) {
    it(`shows no plan and reads no attempts for ${name}`, async () => {
      api.options = options;
      signIn();
      const { wrapper, syncVersion } = await mountPage();
      syncVersion.value += 1;
      await flushPromises();
      expect(section(wrapper).exists()).toBe(false);
      expect(calls).toEqual([OPTIONS]);

      // A clear does what it did before the plan existed: one DELETE.
      await clearHistory(wrapper);
      expect(section(wrapper).exists()).toBe(false);
      expect(calls).toEqual([OPTIONS, DELETE]);
    });
  }
});

describe("study plan: a read that failed", () => {
  const unreadable: [string, Answer][] = [
    ["a 500", () => json({ error: "Internal server error" }, 500)],
    ["a 401", () => json({ error: "Authentication required" }, 401)],
    ["a network error", () => Promise.reject(new Error("offline"))],
    ["a body that is not JSON", () => new Response("<html></html>", { status: 200 })],
    ["a body without attempts", () => json({})],
    ["an empty row", () => json({ attempts: [{}] })],
    ["one bad row among good ones", () => json({ attempts: [...main.apiAttempts, { questionId: "q-x" }] })],
  ];
  for (const [name, attempts] of unreadable) {
    it(`says the plan is unavailable, with no step and no number, for ${name}`, async () => {
      api.attempts = attempts;
      signIn();
      const { wrapper } = await mountPage();
      expect(section(wrapper).text()).toMatch(/Plan unavailable/);
      expect(wrapper.findAll(".plan-step")).toHaveLength(0);
      expect(section(wrapper).text()).not.toMatch(/\d|solved\.|not answered/);
    });
  }

  it("removes the plan shown before when a later read fails", async () => {
    signIn();
    const { wrapper, syncVersion } = await mountPage();
    expect(wrapper.findAll(".plan-step")).toHaveLength(2);
    api.attempts = () => json({}, 500);
    syncVersion.value += 1;
    await flushPromises();
    expect(wrapper.findAll(".plan-step")).toHaveLength(0);
    expect(section(wrapper).text()).toMatch(/Plan unavailable/);
  });
});

describe("study plan: when it is read", () => {
  it("reads again when a sync completes, without asking for the options again", async () => {
    signIn();
    api.attempts = () => json({ attempts: [] });
    const { wrapper, syncVersion } = await mountPage();
    expect(steps(wrapper).map((s) => s.detail)).toEqual([
      "0/2 solved, 0 open mistakes, 2 not answered.",
      "0/1 solved, 0 open mistakes, 1 not answered.",
    ]);

    api.attempts = () => json({ attempts: main.apiAttempts });
    syncVersion.value += 1;
    await flushPromises();
    expect(steps(wrapper)).toEqual(listed(main));
    expect(calls).toEqual([OPTIONS, READ, READ]);
  });

  it("keeps the newer answer when the older one arrives after it", async () => {
    const older = held();
    api.attempts = older.next;
    signIn();
    const { wrapper, syncVersion } = await mountPage();
    api.attempts = () => json({ attempts: main.apiAttempts });
    syncVersion.value += 1;
    await flushPromises();
    expect(steps(wrapper)).toEqual(listed(main));

    older.answer(json({ attempts: [] }));
    await flushPromises();
    expect(steps(wrapper)).toEqual(listed(main));
  });

  it("removes the plan when a clear starts, and reads again only after the DELETE", async () => {
    signIn();
    const { wrapper } = await mountPage();
    const deletion = held();
    api.remove = deletion.next;
    api.attempts = () => json({ attempts: [] });

    await clearHistory(wrapper);
    expect(section(wrapper).exists()).toBe(false);
    expect(calls).toEqual([OPTIONS, READ, DELETE]);

    deletion.answer(new Response(null, { status: 204 }));
    await flushPromises();
    expect(calls).toEqual([OPTIONS, READ, DELETE, READ]);
    expect(steps(wrapper).map((s) => s.detail)).toEqual([
      "0/2 solved, 0 open mistakes, 2 not answered.",
      "0/1 solved, 0 open mistakes, 1 not answered.",
    ]);
    expect(section(wrapper).text()).not.toMatch(/could not be confirmed/);
  });

  it("marks a plan after a failed DELETE, on later views too, until a clear succeeds", async () => {
    signIn();
    const first = await mountPage();
    api.remove = () => json({ error: "Internal server error" }, 500);
    await clearHistory(first.wrapper);

    const mark =
      "Clearing your history could not be confirmed on the server. This plan is computed from the attempts still saved to your account.";
    // The server kept the rows, and the plan is of them.
    expect(section(first.wrapper).find('[role="status"]').text()).toBe(mark);
    expect(steps(first.wrapper)).toEqual(listed(main));

    const later = await mountPage();
    expect(section(later.wrapper).find('[role="status"]').text()).toBe(mark);

    api.remove = () => new Response(null, { status: 204 });
    api.attempts = () => json({ attempts: [] });
    await clearHistory(later.wrapper);
    expect(section(later.wrapper).find('[role="status"]').exists()).toBe(false);
    expect(later.wrapper.findAll(".plan-step")).toHaveLength(2);
  });
});

describe("study plan: the account moves", () => {
  const moves: [string, (page: { currentUser: { value: { id: string } | null } }) => void][] = [
    ["only the log owner changes", () => setProgressOwner("account-b")],
    ["only sync is switched off", () => setSyncEnabled(false)],
    [
      "only the session user goes",
      ({ currentUser }) => {
        currentUser.value = null;
      },
    ],
    [
      "the learner signs out",
      ({ currentUser }) => {
        currentUser.value = null;
        setProgressOwner(null);
        setSyncEnabled(false);
      },
    ],
  ];

  for (const [name, move] of moves) {
    it(`removes a shown plan when ${name}`, async () => {
      signIn();
      const page = await mountPage();
      expect(section(page.wrapper).exists()).toBe(true);
      move(page);
      await flushPromises();
      expect(section(page.wrapper).exists()).toBe(false);
    });

    it(`shows nothing of a read that was open when ${name}`, async () => {
      const read = held();
      api.attempts = read.next;
      signIn();
      const page = await mountPage();
      expect(calls).toEqual([OPTIONS, READ]);
      move(page);
      read.answer(json({ attempts: main.apiAttempts }));
      await flushPromises();
      expect(section(page.wrapper).exists()).toBe(false);
    });
  }

  it("shows the next account its own plan once its sync completes", async () => {
    signIn("account-a");
    const { wrapper, currentUser, syncVersion } = await mountPage();
    expect(steps(wrapper)).toEqual(listed(main));

    currentUser.value = { id: "account-b" };
    signIn("account-b");
    await flushPromises();
    expect(section(wrapper).exists()).toBe(false);

    api.attempts = () => json({ attempts: [] });
    syncVersion.value += 1;
    await flushPromises();
    expect(steps(wrapper).map((s) => s.detail)).toEqual([
      "0/2 solved, 0 open mistakes, 2 not answered.",
      "0/1 solved, 0 open mistakes, 1 not answered.",
    ]);
  });
});
