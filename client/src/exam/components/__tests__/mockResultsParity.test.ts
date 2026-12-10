/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import MockResultsScreen from "../MockResultsScreen.vue";
import ServerMockResultsScreen from "../ServerMockResultsScreen.vue";
import { answerQuestion, startSession, submitSession } from "../../session";
import { readResultsPage } from "../../mockSession";
import type { Question } from "../../types";
import { useRouterLinkStub } from "../../../test-utils/routerLinkStub";
import { createMockStandIn, standInKeyOf, standInWrongOf } from "../../../test-utils/mockSessionStandIn";

// T13 (client half) of issue #710 (A7): the old guest mock and the server mock show the same results for the same
// answers. The guest screen scores in the browser; the server screen shows the server's summary. For every
// pattern of right, wrong and skipped questions over the same three domains (3, 2 and 1 questions) both
// screens must agree on the score, the counts, each domain's share and the weakest-domain link.

useRouterLinkStub();
vi.mock("../../../services/courseCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../services/courseCatalog")>()),
  domainTitlesFor: () => ({}),
}));

type Outcome = "r" | "w" | "-";
const DOMAINS = [
  { id: "domain-1", n: 3 },
  { id: "domain-2", n: 2 },
  { id: "domain-3", n: 1 },
];
const ids = DOMAINS.flatMap((d) =>
  Array.from({ length: d.n }, (_, i) => `q-${d.id}-${String(i).padStart(2, "0")}`),
);

function guestScreen(pattern: Outcome[]) {
  const questions: Question[] = ids.map((id) => ({
    id,
    domain: id.split("-").slice(1, 3).join("-"),
    objective: "o",
    stem: `Stem ${id}`,
    options: (["a", "b", "c", "d"] as const).map((o) => ({
      id: o,
      text: `${o} ${id}`,
      correct: o === standInKeyOf(id),
      explanation: "e",
    })),
  }));
  let s = startSession(questions, 30, 0);
  ids.forEach((id, i) => {
    if (pattern[i] === "r") s = answerQuestion(s, id, standInKeyOf(id));
    if (pattern[i] === "w") s = answerQuestion(s, id, standInWrongOf(id));
  });
  return mount(MockResultsScreen, { props: { session: submitSession(s, 1) } });
}

function serverScreen(pattern: Outcome[]) {
  const standIn = createMockStandIn();
  const start = standIn.handle("POST", "/api/practice-sessions/start", {
    mode: "mock_exam",
    courseId: "agentic-ai-builder",
    idempotencyKey: "11111111-1111-4111-8111-111111111111",
  }).body as any;
  const sid = start.snapshot.sessionId as string;
  let version = start.snapshot.sessionVersion as number;
  ids.forEach((id, i) => {
    if (pattern[i] === "-") return;
    const card = (
      standIn.handle("GET", `/api/practice-sessions/session?sessionId=${sid}&position=${i}`).body as any
    ).snapshot.currentItem;
    standIn.handle("POST", "/api/practice-sessions/submit", {
      sessionId: sid,
      expectedSessionVersion: version,
      questionId: id,
      questionRevision: card.questionRevision,
      action: "answer",
      optionId: pattern[i] === "r" ? standInKeyOf(id) : standInWrongOf(id),
      idempotencyKey: `44444444-4444-4444-8444-${String(i).padStart(12, "0")}`,
    });
    version += 1;
  });
  standIn.handle("POST", "/api/practice-sessions/finish", {
    sessionId: sid,
    expectedSessionVersion: version,
  });
  const page = readResultsPage(
    standIn.handle("GET", `/api/practice-sessions/results?sessionId=${sid}&cursor=0&limit=10`).body,
  )!;
  return mount(ServerMockResultsScreen, {
    props: { results: { status: "ready", summary: page.summary, items: page.items } },
  });
}

/** What a learner reads off the screen, with the titles (which differ by design) taken out. */
function readOff(w: ReturnType<typeof mount>) {
  return {
    score: w.find('[data-testid="score"]').text(),
    counts: w.findAll(".mock-results-counts li").map((li) => li.text().replace(/\s+/g, " ")),
    domains: w.findAll(".mock-results-domains .domain-score").map((e) => e.text().replace(/\s+/g, "")),
    weakest: w.findAll('a[href^="/practice?domain="]')[0]?.attributes("href") ?? null,
    review: w.find('a[href="/mistakes"]').exists(),
  };
}

const PATTERNS: [string, Outcome[]][] = [
  ["all right", ["r", "r", "r", "r", "r", "r"]],
  ["all wrong", ["w", "w", "w", "w", "w", "w"]],
  ["nothing answered", ["-", "-", "-", "-", "-", "-"]],
  ["mixed", ["r", "w", "-", "r", "w", "r"]],
  ["a tie at zero between the last two domains (0 of 2 and 0 of 1)", ["r", "r", "r", "w", "w", "w"]],
  ["a tie at zero, the first domain wins", ["w", "w", "w", "w", "w", "r"]],
  ["unanswered counts against a domain", ["r", "r", "r", "r", "r", "-"]],
  ["the last domain is the weakest", ["r", "r", "r", "r", "r", "w"]],
];

describe("T13 (client): guest mock results equal server mock results for the same answers", () => {
  it.each(PATTERNS)("%s", (_name, pattern) => {
    const guest = readOff(guestScreen(pattern));
    const server = readOff(serverScreen(pattern));
    expect(server).toEqual(guest);
  });

  it("the patterns exercise a perfect exam, no weakest domain, and every tie rule", () => {
    expect(readOff(serverScreen(PATTERNS[0][1])).weakest).toBeNull();
    expect(readOff(serverScreen(PATTERNS[4][1])).weakest).toBe("/practice?domain=domain-2");
    expect(readOff(serverScreen(PATTERNS[5][1])).weakest).toBe("/practice?domain=domain-1");
    expect(readOff(serverScreen(PATTERNS[7][1])).weakest).toBe("/practice?domain=domain-3");
  });
});
