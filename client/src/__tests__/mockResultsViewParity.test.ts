/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mount as mountWeb } from "@vue/test-utils";
import ServerMockResultsScreen from "../exam/components/ServerMockResultsScreen.vue";
import { weakestDomain } from "../exam/weakestDomain";
import { useRouterLinkStub } from "../test-utils/routerLinkStub";
// @ts-expect-error TS7016: no declaration file for a .mjs file (plain JavaScript outside the client project)
import { memoryMock } from "../../../tests/session-app/mock-memory.mjs";
// @ts-expect-error TS7016
import { courseM, mockBankOf } from "../../../tests/helpers/mock-fixture.mjs";
// @ts-expect-error TS7016
import { cleanBanks } from "../../../tests/helpers/session-fixture.mjs";
import { deliverResult, heading, mount, page, teardown, viewHtml } from "./helpers/sessionViewHost";

// Issue #711 (A8a, task 3): the weakest domain and the results numbers are ONE rule, client/src/exam/weakestDomain.ts,
// used by the web results screens. The card is a self-contained document and cannot import it, so it carries a copy
// of the rule; this file is what keeps the copy honest. The same domain fixtures run through (1) the shared
// function, (2) the web screen of the server mock (ServerMockResultsScreen, which calls the function) and (3) the
// view's reader and renderer, and the three must agree on every number: the totals, the weakest domain with its
// share, the domains, the withdrawn count apart, and that an unanswered question is never folded into incorrect.
useRouterLinkStub();
vi.mock("../services/courseCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/courseCatalog")>()),
  domainTitlesFor: () => ({}),
}));

const VIEW = viewHtml("session-widget-2.0.0.html");
const bank = mockBankOf([courseM()]);
afterAll(() => cleanBanks());
afterEach(() => {
  teardown();
  vi.restoreAllMocks();
});

interface Row {
  domainId: string;
  title: string | null;
  correct: number;
  incorrect: number;
  unanswered: number;
  withdrawn: number;
}
const row = (
  n: number,
  correct: number,
  incorrect: number,
  unanswered: number,
  withdrawn = 0,
  title?: string | null,
): Row => ({
  domainId: `domain-${n}`,
  title: title === undefined ? `Domain ${n}` : title,
  correct,
  incorrect,
  unanswered,
  withdrawn,
});

/** The A7 summary of a finished mock with these domains: `total` is correct + incorrect + unanswered. */
function summaryOf(rows: Row[], sessionId: string) {
  const domains = rows.map((r) => ({ ...r, total: r.correct + r.incorrect + r.unanswered }));
  const sum = (k: "correct" | "incorrect" | "unanswered" | "withdrawn" | "total") =>
    domains.reduce((n, d) => n + d[k], 0);
  return {
    sessionId,
    mode: "mock_exam",
    courseId: "course-m",
    domainId: null,
    filter: "all",
    status: "finished",
    finishedReason: "ended_by_learner",
    sessionVersion: 3,
    expiresAt: "2026-12-10T12:10:00.000Z",
    serverNow: "2026-12-10T12:05:00.000Z",
    counts: {
      total: sum("total") + sum("withdrawn"),
      answered: sum("correct") + sum("incorrect"),
      correct: sum("correct"),
      withdrawn: sum("withdrawn"),
      remaining: sum("unanswered"),
    },
    finishedAt: "2026-12-10T12:05:00.000Z",
    score: { correct: sum("correct"), denominator: sum("total") },
    domains,
  };
}

/** What the shared function says, in the terms both screens print. */
const byRule = (rows: Row[]) => {
  const d = weakestDomain(
    rows.map((r) => ({
      id: r.domainId,
      title: r.title ?? r.domainId,
      correct: r.correct,
      total: r.correct + r.incorrect + r.unanswered,
    })),
  );
  return d ? { id: d.id, title: d.title, correct: d.correct, total: d.total } : null;
};

/** What a learner reads off the web screen. */
function web(rows: Row[], sessionId: string) {
  const w = mountWeb(ServerMockResultsScreen, {
    props: { results: { status: "ready", summary: summaryOf(rows, sessionId) as any, items: [] } },
  });
  const n = (cls: string) => Number(w.find(`.${cls} strong`).text());
  const link = w.findAll('a[href^="/practice?domain="]')[0];
  const withdrawn = w.find('[data-testid="mock-results-withdrawn"]');
  const weakest = link
    ? {
        id: decodeURIComponent(link.attributes("href")!.split("=")[1]),
        title: link.text().replace(/^Practice\s+/, ""),
      }
    : null;
  return {
    score: w.find('[data-testid="score"]').text().replace(/\s+/g, ""),
    correct: n("count-correct"),
    incorrect: n("count-incorrect"),
    unanswered: n("count-unanswered"),
    withdrawn: withdrawn.exists() ? Number(withdrawn.text().match(/^\s*(\d+)/)![1]) : 0,
    domains: w.findAll(".mock-results-domains li").map((li) => {
      const [title, share] = li.findAll("span").map((e) => e.text());
      return `${title}|${share.replace(/\s*\/\s*/, "|")}`;
    }),
    weakest,
  };
}

/** What a learner reads off the card, after the card has been given the finished snapshot and the results call. */
async function card(rows: Row[]) {
  const mock = memoryMock({ bank });
  mock.tool("academy_start_session", {
    courseId: "course-m",
    idempotencyKey: "aaaaaaaa-0000-4000-8000-000000000001",
    mode: "mock_exam",
  });
  const snap = mock.snapshot();
  mock.tool("academy_finish_session", {
    sessionId: snap.sessionId,
    expectedSessionVersion: snap.sessionVersion,
  });
  const host = await mount(VIEW);
  deliverResult(mock.delivered());
  expect(heading()).toBe("Mock exam finished");
  const summary = summaryOf(rows, snap.sessionId);
  // The results call is answered with the fixture's summary and no review page: the numbers are what is compared.
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>("#view button")).find(
    (b) => b.textContent === "Show results",
  )!;
  button.click();
  await host.settle(() => ({ structuredContent: { summary, items: [], nextCursor: null } }));
  const text = page();
  const m = text.match(/Correct (\d+), not correct (\d+), not answered (\d+), total (\d+)\./)!;
  const gone = text.match(/No longer available, not counted: (\d+)\./);
  const weak = text.match(/Weakest domain: (.*) \((\d+) of (\d+)\)\./);
  return {
    score: text
      .match(/Score: (\d+) of (\d+)\./)!
      .slice(1)
      .join("/"),
    correct: Number(m[1]),
    incorrect: Number(m[2]),
    unanswered: Number(m[3]),
    total: Number(m[4]),
    withdrawn: gone ? Number(gone[1]) : 0,
    domains: Array.from(document.querySelectorAll("#view li")).map((li) => li.textContent!),
    weakest: weak ? { title: weak[1], correct: Number(weak[2]), total: Number(weak[3]) } : null,
    none: /No weak domain/.test(text),
  };
}

const FIXTURES: Array<[string, Row[]]> = [
  [
    "mixed: answered right, answered wrong and unanswered",
    [row(1, 3, 1, 0), row(2, 1, 2, 1), row(3, 2, 0, 0)],
  ],
  ["unanswered is never folded into incorrect", [row(1, 0, 0, 3), row(2, 2, 0, 0)]],
  ["unanswered next to incorrect keep their own counts", [row(1, 1, 1, 2), row(2, 2, 1, 0)]],
  [
    "a domain with every question withdrawn is out of the weakest rule and of the total",
    [row(1, 0, 0, 0, 2), row(2, 1, 1, 0)],
  ],
  [
    "withdrawn items beside scored ones are counted apart",
    [row(1, 2, 0, 1, 1), row(2, 1, 1, 0, 2), row(3, 3, 0, 0)],
  ],
  ["a tie: the domain that comes first wins", [row(1, 1, 1, 0), row(2, 2, 2, 0), row(3, 1, 0, 1)]],
  ["a tie, the other way round", [row(3, 2, 2, 0), row(1, 1, 1, 0)]],
  ["a lower share beats a lower count", [row(1, 1, 1, 0), row(2, 2, 10, 0), row(3, 3, 0, 0)]],
  ["every domain perfect: no weakest domain", [row(1, 3, 0, 0), row(2, 2, 0, 0)]],
  ["nothing answered at all: the first domain at zero", [row(1, 0, 0, 3), row(2, 0, 0, 2), row(3, 0, 0, 2)]],
  ["nothing scored: no weakest domain and nothing to divide", [row(1, 0, 0, 0, 2), row(2, 0, 0, 0, 1)]],
  ["a domain whose title is unknown is named by its id", [row(1, 1, 1, 0, 0, null), row(2, 2, 0, 0)]],
];

describe("the card and the web screen show the numbers of the shared rule", () => {
  it.each(FIXTURES)("%s", async (_name, rows) => {
    const rule = byRule(rows);
    const w = web(rows, "bbbbbbbb-0000-4000-8000-0000000000aa");
    const c = await card(rows);
    // The numbers, equal on both screens.
    expect(c.score).toBe(w.score.replace("correct", ""));
    expect([c.correct, c.incorrect, c.unanswered, c.withdrawn]).toEqual([
      w.correct,
      w.incorrect,
      w.unanswered,
      w.withdrawn,
    ]);
    // The stated total is correct + incorrect + unanswered, and withdrawn is outside it.
    expect(c.total).toBe(c.correct + c.incorrect + c.unanswered);
    expect(c.total).toBe(rows.reduce((n, r) => n + r.correct + r.incorrect + r.unanswered, 0));
    expect(c.withdrawn).toBe(rows.reduce((n, r) => n + r.withdrawn, 0));
    // The weakest domain: the function, the web screen and the card name the same domain with the same share.
    if (rule === null) {
      expect(w.weakest).toBeNull();
      expect(c.weakest).toBeNull();
      expect(c.none).toBe(true);
    } else {
      expect(w.weakest).toEqual({ id: rule.id, title: rule.title });
      expect(c.weakest).toEqual({ title: rule.title, correct: rule.correct, total: rule.total });
    }
    // Every domain's share, one per line on each screen, in the same order.
    const card2 = c.domains.slice(0, rows.length).map((d) =>
      d
        .match(/^(.*): (\d+) of (\d+) correct/)!
        .slice(1)
        .join("|"),
    );
    expect(card2).toEqual(w.domains);
  });

  it("the unanswered fixture really separates the classes (the check can fail)", async () => {
    const c = await card([row(1, 0, 0, 3), row(2, 2, 0, 0)]);
    expect([c.correct, c.incorrect, c.unanswered]).toEqual([2, 0, 3]);
    const d = await (async () => {
      teardown();
      return card([row(1, 0, 3, 0), row(2, 2, 0, 0)]);
    })();
    expect([d.correct, d.incorrect, d.unanswered]).toEqual([2, 3, 0]);
    // The same share, a different class: the screens tell them apart.
    expect(c.domains[0]).not.toBe(d.domains[0]);
  });

  it("the shared function is the one the web screens call, and the card says it carries a copy", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const screen = readFileSync(
      resolve(process.cwd(), "src/exam/components/ServerMockResultsScreen.vue"),
      "utf8",
    );
    expect(screen).toContain('import { weakestDomain } from "../weakestDomain";');
    expect(screen).toContain("weakestDomain(domains.value)");
    const guest = readFileSync(resolve(process.cwd(), "src/exam/components/MockResultsScreen.vue"), "utf8");
    expect(guest).toContain('import { weakestDomain } from "../weakestDomain";');
    expect(VIEW).toContain("client/src/exam/weakestDomain.ts");
  });
});
