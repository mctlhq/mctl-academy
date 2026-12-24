import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import ServerMockFlow from "../ServerMockFlow.vue";
import { BUSY_RETRY_DELAYS_MS, COUNTDOWN_TICK_MS, EXPIRY_RECHECK_MS } from "../../useServerMockSession";
import {
  getStoredAttempts,
  resetMemoryFallback,
  setProgressOwner,
  setSyncEnabled,
} from "../../../services/progressStore";
import { resetStorage } from "../../../services/storage";
import { useRouterLinkStub } from "../../../test-utils/routerLinkStub";
import {
  LEAK,
  createMockStandIn,
  standInFetch,
  standInKeyOf,
  standInWrongOf,
  type MockStandIn,
} from "../../../test-utils/mockSessionStandIn";

// Issue #710 (A7), PR2b: the screens of the server-backed mock, mounted as a learner sees them, against the
// stand-in of the session API. Synthetic questions only.

useRouterLinkStub();

const questions = vi.hoisted(() => {
  const domains: Record<string, number> = { "domain-1": 6, "domain-2": 5, "domain-3": 4 };
  return Object.entries(domains).flatMap(([domain, n]) =>
    Array.from({ length: n }, (_, i) => ({
      id: `q-${domain}-${String(i).padStart(2, "0")}`,
      course_id: "agentic-ai-builder",
      domain,
      objective: `${domain}/alpha`,
      objectiveTitle: "Alpha",
      stem: "unused",
      options: [],
    })),
  );
});
vi.mock("../../../services/contentBundle", () => ({
  questionsForCourse: () => questions,
  allQuestions: questions,
}));

let server = 1_000_000;
let mono = 5_000;
let standIn: MockStandIn;
let wrapper: VueWrapper | null = null;
const OWNER = "user-1";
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
  vi.spyOn(performance, "now").mockImplementation(() => mono);
  vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  install(createMockStandIn({ now: () => server }));
});
afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = "";
  setSyncEnabled(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function install(s: MockStandIn) {
  standIn = s;
  vi.stubGlobal("fetch", vi.fn(standInFetch(standIn)));
}
const mountFlow = () => {
  wrapper = mount(ServerMockFlow, {
    props: { courseId: "agentic-ai-builder", owner: OWNER },
    attachTo: document.body,
  });
  return wrapper;
};
const $ = (id: string) => wrapper!.find(`[data-testid="${id}"]`);
const button = (label: string) => wrapper!.findAll("button").find((b) => b.text() === label)!;
async function toStart() {
  mountFlow();
  await vi.waitFor(() => expect($("mock-start").exists()).toBe(true));
}
async function toExam() {
  await toStart();
  await $("mock-start-button").trigger("click");
  await vi.waitFor(() => expect($("mock-exam").exists()).toBe(true));
  await vi.waitFor(() => expect(wrapper!.find(".mock-exam-stem").exists()).toBe(true));
}
const reads = (needle: string) => standIn.state.calls.filter((c) => c.path.includes(needle));
const pick = async (optionId: string) => {
  const input = wrapper!.find(`input[type="radio"][value="${optionId}"]`);
  await input.setValue();
  await flushPromises();
};

describe("the start screen: availability from the server", () => {
  it("shows the server's counts, the bank size, the repeat disclosure and the not-proctored copy, and reads nothing else", async () => {
    // 3 + 2 + 1 questions out of banks of 3, 2 and 2: two mocks are expected to share most of a mock.
    install(
      createMockStandIn({
        now: () => server,
        domains: [
          { id: "domain-1", title: "First domain", need: 3, eligible: 3 },
          { id: "domain-2", title: "Second domain", need: 2, eligible: 2 },
          { id: "domain-3", title: "Third domain", need: 1, eligible: 2 },
        ],
      }),
    );
    await toStart();
    expect($("bank-size").text()).toBe("7 questions");
    expect($("mock-repeat-note").text()).toMatch(/Most questions repeat/);
    expect($("mock-repeat-note").text()).toMatch(/about 6 of 6 questions/);
    expect($("mock-not-proctored").text()).toMatch(
      /not proctored, not an official exam and not a prediction/,
    );
    expect(wrapper!.text()).toContain("Questions per domain");
    expect(wrapper!.text()).toContain("First domain");
    expect(wrapper!.text()).toContain("30 minutes");
    // One read of availability, one read of the exam by course; nothing is started and no attempt is posted.
    expect(reads("mock-availability")).toHaveLength(1);
    expect(reads("/start")).toEqual([]);
    expect(reads("/api/attempts")).toEqual([]);
  });

  it("does not say most questions repeat when two mocks are not expected to share most of one", async () => {
    await toStart();
    expect($("bank-size").text()).toBe("15 questions");
    expect($("mock-repeat-note").exists()).toBe(false);
    expect($("mock-not-proctored").exists()).toBe(true);
  });

  it("a course that asks not to disclose its bank size shows neither the size nor the repeat note", async () => {
    install(
      createMockStandIn({
        now: () => server,
        discloseBankSize: false,
        domains: [
          { id: "domain-1", title: "First domain", need: 3, eligible: 3 },
          { id: "domain-2", title: "Second domain", need: 2, eligible: 2 },
          { id: "domain-3", title: "Third domain", need: 1, eligible: 2 },
        ],
      }),
    );
    await toStart();
    // The repeat note would be shown (the same fixture says so in the first test); the course asked not to.
    expect($("bank-size").exists()).toBe(false);
    expect($("mock-repeat-note").exists()).toBe(false);
    expect($("mock-not-proctored").exists()).toBe(true);
    expect($("mock-start-button").exists()).toBe(true);
  });

  it("a course whose quotas do not add up says it is being corrected, not that questions are missing", async () => {
    install(createMockStandIn({ now: () => server, quotaMismatch: true }));
    await toStart();
    expect($("not-enough-content").text()).toContain("is being corrected");
    expect($("not-enough-content").text()).not.toContain("do not have enough published questions");
    expect($("mock-start-button").exists()).toBe(false);
  });

  it("a course with too few questions shows the server's deficits and offers practice, not a start", async () => {
    install(
      createMockStandIn({
        now: () => server,
        domains: [
          { id: "domain-1", title: "First domain", need: 3, eligible: 6 },
          { id: "domain-2", title: "Second domain", need: 4, eligible: 1 },
        ],
      }),
    );
    await toStart();
    expect($("not-enough-content").exists()).toBe(true);
    expect($("mock-start-button").exists()).toBe(false);
    expect(wrapper!.text()).toContain("Second domain: 1 available, 4 needed");
    expect(wrapper!.text()).not.toContain("First domain: ");
    expect(wrapper!.find('a[href="/practice"]').exists()).toBe(true);
    expect(wrapper!.text()).not.toMatch(/A timed run with this course's question mix/);
    expect($("mock-unavailable-lede").exists()).toBe(true);
    expect(wrapper!.text()).toContain("Target questions per domain");
    expect($("mock-target-note").exists()).toBe(true);
    expect(wrapper!.text()).not.toContain("How the mock exam works");
    expect($("bank-size").exists()).toBe(false);
  });

  it("a failed read of the availability is an error with a retry: never 'not available', never a start button", async () => {
    standIn.state.failing = { match: (p) => p.includes("mock-availability"), mode: "503", times: 1 };
    mountFlow();
    await vi.waitFor(() => expect($("mock-start-error").exists()).toBe(true));
    expect(wrapper!.text()).not.toContain("not available");
    expect($("mock-start-button").exists()).toBe(false);
    await $("mock-availability-retry").trigger("click");
    await vi.waitFor(() => expect($("mock-start").exists()).toBe(true));
    expect($("mock-start-button").exists()).toBe(true);
    expect(reads("/start")).toEqual([]);
  });

  it("a malformed availability answer is an error too", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) =>
        url.includes("mock-availability")
          ? new Response(JSON.stringify({ available: true }), { status: 200 })
          : standInFetch(standIn)(url, init),
      ),
    );
    mountFlow();
    await vi.waitFor(() => expect($("mock-start-error").exists()).toBe(true));
  });
});

describe("the exam", () => {
  it("shows the first question, the server's timer, the navigator, and sends nothing per keystroke", async () => {
    await toExam();
    expect(wrapper!.find(".mock-exam-stem").text()).toContain("Synthetic stem of q-domain-1-00");
    expect($("timer").text()).toContain("30:00");
    expect(wrapper!.findAll(".mock-exam-nav-item")).toHaveLength(6);
    expect(wrapper!.findAll('input[type="radio"]')).toHaveLength(4);
    await pick("b");
    await pick("c");
    await vi.waitFor(() => expect(reads("/submit")).toHaveLength(2));
    expect(reads("/api/attempts")).toEqual([]);
    expect(wrapper!.find('input[value="c"]').element).toHaveProperty("checked", true);
    expect(wrapper!.find(".mock-exam-nav-item.current").classes()).toContain("answered");
    expect(wrapper!.find(".mock-exam-answered").text()).toBe("1 answered");
  });

  it("Next reads the next card once; coming back to a card reads nothing", async () => {
    await toExam();
    await button("Next").trigger("click");
    await vi.waitFor(() => expect(wrapper!.find(".mock-exam-stem").text()).toContain("q-domain-1-01"));
    const readsAfterNext = reads("/session").length;
    await button("Previous").trigger("click");
    await button("Next").trigger("click");
    await flushPromises();
    expect(wrapper!.find(".mock-exam-stem").text()).toContain("q-domain-1-01");
    expect(reads("/session").length).toBe(readsAfterNext);
  });

  it("flags and unflags, and clears an answer", async () => {
    await toExam();
    await $("mock-flag").trigger("click");
    await vi.waitFor(() => expect($("mock-flag").text()).toBe("Remove flag"));
    expect(wrapper!.find(".mock-exam-nav-item.current").classes()).toContain("flagged");
    await $("mock-flag").trigger("click");
    await vi.waitFor(() => expect($("mock-flag").text()).toBe("Flag for review"));
    expect($("mock-clear").exists()).toBe(false);
    await pick("a");
    await vi.waitFor(() => expect($("mock-clear").exists()).toBe(true));
    await $("mock-clear").trigger("click");
    await vi.waitFor(() => expect($("mock-clear").exists()).toBe(false));
    expect(wrapper!.find('input[value="a"]').element).toHaveProperty("checked", false);
    expect(reads("/submit").map((c) => (c.body as { action: string }).action)).toEqual([
      "flag",
      "unflag",
      "answer",
      "clear",
    ]);
  });

  it("a reload resumes the same question state; the second device sees the same answers and flags", async () => {
    await toExam();
    await pick("c");
    await $("mock-flag").trigger("click");
    await vi.waitFor(() => expect(reads("/submit")).toHaveLength(2));
    await flushPromises();
    wrapper!.unmount();
    // The first unanswered question is where a resumed exam opens; question 1 keeps its answer and flag.
    mountFlow();
    await vi.waitFor(() => expect($("mock-exam").exists()).toBe(true));
    await vi.waitFor(() => expect(wrapper!.find(".mock-exam-stem").exists()).toBe(true));
    expect(wrapper!.find(".mock-exam-stem").text()).toContain("q-domain-1-01");
    expect(wrapper!.findAll(".mock-exam-nav-item")[0].classes()).toEqual(
      expect.arrayContaining(["answered", "flagged"]),
    );
    expect(reads("/start")).toHaveLength(1);
    // The resumed exam did not read the availability: there is nothing to start.
    expect(reads("mock-availability")).toHaveLength(1);
  });

  it("a question that changed after it was answered says its answer still counts; an unanswered one says it will not", async () => {
    await toExam();
    await pick(standInKeyOf("q-domain-1-00"));
    await vi.waitFor(() => expect(reads("/submit")).toHaveLength(1));
    standIn.revise("q-domain-1-00");
    standIn.revise("q-domain-1-01");
    wrapper!.unmount();
    mountFlow();
    await vi.waitFor(() => expect($("mock-exam").exists()).toBe(true));
    await vi.waitFor(() => expect(wrapper!.find(".mock-exam-stem").exists()).toBe(true));
    // A resumed exam opens on the first question that can be answered (the third); the second is withdrawn.
    expect(wrapper!.find(".mock-exam-stem").text()).toContain("q-domain-1-02");
    await wrapper!.findAll(".mock-exam-nav-item")[1].trigger("click");
    await vi.waitFor(() => expect($("mock-withdrawn").exists()).toBe(true));
    expect($("mock-withdrawn").text()).toContain("will not count towards your result");
    expect($("mock-changed").exists()).toBe(false);
    await wrapper!.findAll(".mock-exam-nav-item")[0].trigger("click");
    await vi.waitFor(() => expect($("mock-changed").exists()).toBe(true));
    expect($("mock-changed").text()).toContain("Your answer is kept and still counts");
    expect($("mock-changed").text()).not.toContain("will not count");
    expect($("mock-withdrawn").exists()).toBe(false);
    // Nothing can be done with a question that cannot be shown.
    expect($("mock-clear").exists()).toBe(false);
    expect($("mock-flag").attributes("disabled")).toBeDefined();
  });

  it("an exam in which no question can be shown opens on the position that says so, not on 'Loading'", async () => {
    await toExam();
    await pick(standInKeyOf("q-domain-1-00"));
    await vi.waitFor(() => expect(reads("/submit")).toHaveLength(1));
    for (const id of standIn.questionIds()) standIn.revise(id);
    wrapper!.unmount();
    mountFlow();
    await vi.waitFor(() => expect($("mock-changed").exists()).toBe(true));
    expect($("mock-card-loading").exists()).toBe(false);
  });

  it("T4 of the DOM: with a server that sends keys, explanations and counts, none of it reaches the screen before the end", async () => {
    install(createMockStandIn({ now: () => server, poison: true }));
    await toExam();
    await pick(standInKeyOf("q-domain-1-00"));
    await button("Next").trigger("click");
    await vi.waitFor(() => expect(wrapper!.find(".mock-exam-stem").text()).toContain("q-domain-1-01"));
    await pick(standInWrongOf("q-domain-1-01"));
    await vi.waitFor(() => expect(reads("/submit")).toHaveLength(2));
    await flushPromises();
    const html = wrapper!.html();
    expect(html).not.toContain(LEAK);
    expect(html).not.toMatch(/\bcorrect\b/i);
    expect(html).not.toMatch(/explanation|answerKey|score/i);
    expect(wrapper!.find(".correct, .incorrect, [data-correct]").exists()).toBe(false);
    // The header says how many were answered, not how many were right.
    expect(wrapper!.find(".mock-exam-answered").text()).toBe("2 answered");
  });

  it("submitting with questions left asks first, counts them, and goes to the results from the server", async () => {
    await toExam();
    await pick(standInKeyOf("q-domain-1-00"));
    await button("Submit exam").trigger("click");
    expect(document.body.querySelector('[data-testid="submit-confirm"]')).not.toBeNull();
    expect(document.body.textContent).toMatch(/1 of 6 answered; 5 questions are still unanswered/);
    document.body.querySelector<HTMLButtonElement>(".confirm-submit")!.click();
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));
    expect($("score").text()).toContain("1 / 6 correct");
  });

  it("a notice says when the exam moved on elsewhere, and the learner's change was not applied", async () => {
    await toExam();
    const sid = standIn.state.session!.id;
    standIn.direct("POST", "/api/practice-sessions/submit", {
      sessionId: sid,
      expectedSessionVersion: standIn.state.session!.version,
      questionId: "q-domain-2-00",
      questionRevision: "rev-q-domain-2-00",
      action: "answer",
      optionId: "a",
      idempotencyKey: "33333333-3333-4333-8333-333333333333",
    });
    await pick("b");
    await vi.waitFor(() => expect($("mock-notice").exists()).toBe(true));
    expect($("mock-notice").text()).toMatch(/moved on in another tab or on another device/);
    expect(wrapper!.find('input[value="b"]').element).toHaveProperty("checked", false);
  });

  it("a lost response shows 'we could not confirm', keeps the choice, and the retry sends the same request", async () => {
    await toExam();
    let lost = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        const real = await standInFetch(standIn)(url, init);
        if (url.endsWith("/submit") && !lost) {
          lost = true;
          throw new TypeError("Failed to fetch");
        }
        return real;
      }),
    );
    await pick("d");
    await vi.waitFor(() => expect($("mock-unconfirmed").exists()).toBe(true));
    expect(wrapper!.find('input[value="d"]').element).toHaveProperty("checked", true);
    await $("mock-retry").trigger("click");
    await vi.waitFor(() => expect($("mock-unconfirmed").exists()).toBe(false));
    const [first, again] = reads("/submit")
      .slice(-2)
      .map((c) => c.body);
    expect(again).toEqual(first);
  });
});

describe("time", () => {
  it("shows the server's countdown, then when it ends asks the server and shows its results; the client finalizes nothing", async () => {
    await toExam();
    await pick(standInKeyOf("q-domain-1-00"));
    advance(5 * 60_000);
    await vi.waitFor(() => expect($("timer").text()).toContain("25:00"));
    advance(25 * 60_000 + 1);
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));
    expect($("mock-results-expired").exists()).toBe(true);
    expect($("score").text()).toContain("1 / 6 correct");
    expect(reads("/finish")).toEqual([]);
  });

  it("a learner whose clock is hours off sees the server's time", async () => {
    vi.spyOn(Date, "now").mockImplementation(() => server - 5 * 3_600_000);
    await toExam();
    expect($("timer").text()).toContain("30:00");
  });
});

describe("the results", () => {
  async function finishWith(right: number, wrong: number) {
    await toExam();
    const ids = standIn.questionIds();
    let n = 0;
    for (; n < right; n += 1) await answerAt(n, standInKeyOf(ids[n]));
    for (; n < right + wrong; n += 1) await answerAt(n, standInWrongOf(ids[n]));
    await button("Submit exam").trigger("click");
    document.body.querySelector<HTMLButtonElement>(".confirm-submit")?.click();
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));
  }
  async function answerAt(n: number, optionId: string) {
    wrapper!.findAll(".mock-exam-nav-item")[n].trigger("click");
    await vi.waitFor(() =>
      expect(wrapper!.find(".mock-exam-stem").text()).toContain(standIn.questionIds()[n]),
    );
    await pick(optionId);
    await vi.waitFor(() =>
      expect(wrapper!.find(`input[value="${optionId}"]`).element).toHaveProperty("checked", true),
    );
  }

  it("shows the server's score and domains, unanswered questions in the denominator, and the weakest domain", async () => {
    // Domain 1: 3 right. Domain 2: 2 wrong. Domain 3: not answered.
    await finishWith(3, 2);
    expect($("score").text()).toContain("3 / 6 correct");
    const text = wrapper!.find(".mock-results-domains").text();
    expect(text).toMatch(/First domain\s*3 \/ 3/);
    expect(text).toMatch(/Second domain\s*0 \/ 2/);
    expect(text).toMatch(/Third domain\s*0 \/ 1/);
    expect(wrapper!.find(".mock-results-counts").text()).toMatch(
      /3\s*correct.*2\s*incorrect.*1\s*unanswered/s,
    );
    // The lowest share is 0 of 2, which appears before 0 of 1: the tie goes to the first.
    expect(wrapper!.find('a[href="/practice?domain=domain-2"]').text()).toContain("Practice Second domain");
    expect(wrapper!.find('a[href="/mistakes"]').exists()).toBe(true);
  });

  it("opens an answered question to its explanations, and says an unanswered one was not answered", async () => {
    await finishWith(1, 0);
    const answeredRow = wrapper!.findAll(".mock-results-question")[0];
    expect(answeredRow.classes()).toContain("correct");
    expect(answeredRow.text()).toContain("Synthetic stem of q-domain-1-00");
    expect(answeredRow.text()).toContain("✓ Correct answer");
    expect(answeredRow.text()).toContain("Why A: a synthetic explanation.");
    const unansweredRow = wrapper!.findAll(".mock-results-question")[1];
    expect(unansweredRow.classes()).toContain("unanswered");
    expect(unansweredRow.text()).toContain("Question 2");
    expect(unansweredRow.text()).toContain("Not answered.");
  });

  it("questions that changed: an unanswered one is withdrawn and left out of the total, an answered one still counts and is shown without its text", async () => {
    await toExam();
    const ids = standIn.questionIds();
    await answerAt(0, standInKeyOf(ids[0]));
    await answerAt(1, standInWrongOf(ids[1]));
    await answerAt(3, standInKeyOf(ids[3]));
    // Question 1 (answered) and question 3 (unanswered) are revised while the exam runs.
    standIn.revise(ids[0]);
    standIn.revise(ids[2]);
    await button("Submit exam").trigger("click");
    document.body.querySelector<HTMLButtonElement>(".confirm-submit")?.click();
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));

    // The withdrawn one is out of the stated total (6 questions, 1 withdrawn: 5) and counted apart.
    expect($("score").text()).toContain("2 / 5 correct");
    expect($("mock-results-withdrawn").text()).toContain("1 question was withdrawn");
    expect(wrapper!.find(".mock-results-counts").text()).toMatch(
      /2\s*correct.*1\s*incorrect.*2\s*unanswered/s,
    );
    expect(wrapper!.find(".mock-results-domains").text()).toMatch(/First domain\s*1 \/ 2/);

    const rows = wrapper!.findAll(".mock-results-question");
    // Answered, then changed: still counted as the learner's answer, with no text to show.
    expect(rows[0].classes()).toContain("correct");
    expect(rows[0].text()).toContain("Question 1");
    expect(rows[0].text()).toContain("Your answer still counts");
    expect(rows[0].text()).not.toContain("Synthetic stem");
    // Unanswered, then changed: not counted as unanswered, shown as no longer available.
    expect(rows[2].classes()).toContain("withdrawn");
    expect(rows[2].text()).toContain("No longer available");
    expect(rows[2].text()).toContain("is not counted");
    expect(rows[4].classes()).toContain("unanswered");
  });

  it("every question right: no weakest domain and no review link", async () => {
    await toExam();
    const ids = standIn.questionIds();
    for (let n = 0; n < ids.length; n += 1) await answerAt(n, standInKeyOf(ids[n]));
    await button("Submit exam").trigger("click");
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));
    expect($("score").text()).toContain("6 / 6 correct");
    expect(wrapper!.find('a[href^="/practice?domain="]').exists()).toBe(false);
    expect(wrapper!.find('a[href="/mistakes"]').exists()).toBe(false);
  });

  it("a failed read of the results is an error with a retry, and 'Start a new mock exam' returns to a fresh start screen", async () => {
    await toExam();
    await pick("a");
    standIn.state.failing = { match: (p) => p.includes("/results"), mode: "503", times: 1 };
    await button("Submit exam").trigger("click");
    document.body.querySelector<HTMLButtonElement>(".confirm-submit")?.click();
    await vi.waitFor(() => expect($("mock-results-error").exists()).toBe(true));
    expect($("mock-results").exists()).toBe(false);
    await $("mock-results-retry").trigger("click");
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));
    const availabilityReads = reads("mock-availability").length;
    await button("Start a new mock exam").trigger("click");
    await vi.waitFor(() => expect($("mock-start").exists()).toBe(true));
    expect(reads("mock-availability").length).toBe(availabilityReads + 1);
  });

  it("adds the attempts to the device log once, posts nothing to /api/attempts, and a reload adds none", async () => {
    await finishWith(2, 1);
    await vi.waitFor(() => expect(getStoredAttempts().length).toBe(6));
    const once = getStoredAttempts()
      .map((a) => `${a.questionId}|${a.correct}`)
      .sort();
    expect(standIn.state.postedAttempts).toEqual([]);
    wrapper!.unmount();
    mountFlow();
    await vi.waitFor(() => expect($("mock-results").exists()).toBe(true));
    await flushPromises();
    expect(
      getStoredAttempts()
        .map((a) => `${a.questionId}|${a.correct}`)
        .sort(),
    ).toEqual(once);
    expect(standIn.state.postedAttempts).toEqual([]);
  });
});

describe("other states", () => {
  it("a signed-out learner is told so and nothing is started", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "Authentication required" }), { status: 401 })),
    );
    mountFlow();
    await vi.waitFor(() => expect($("mock-signed-out").exists()).toBe(true));
  });

  it("an exam that no longer exists (history cleared elsewhere) says so", async () => {
    await toExam();
    wrapper!.unmount();
    // The server forgot it: the by-course read and the remembered id both say not found... and then it is the
    // start screen, since a remembered id for an exam that is gone is dropped and there is nothing to resume.
    standIn = createMockStandIn({ now: () => server });
    install(standIn);
    mountFlow();
    await vi.waitFor(() => expect($("mock-start").exists()).toBe(true));
  });

  it("a read of the exam that fails is an error with a retry, not the start screen", async () => {
    standIn.state.failing = { match: (p) => p.includes("/session?courseId"), mode: "503", times: 1 };
    mountFlow();
    await vi.waitFor(() => expect($("mock-error").exists()).toBe(true));
    expect($("mock-start").exists()).toBe(false);
    await $("mock-retry-load").trigger("click");
    await vi.waitFor(() => expect($("mock-start").exists()).toBe(true));
  });
});
