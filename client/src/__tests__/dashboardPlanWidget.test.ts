import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { calculateProgressStats, studyPlan, type StudyPlanStep } from "../../../shared/progress.mjs";

// The dashboard view with the study plan, ui://academy/dashboard/1.1.0 (#712).
// Two things are checked here: for a host that sends no plan it behaves as 1.0.0
// does, and a plan it is sent is drawn whole or not at all. The behaviour the two
// versions share is described case by case in dashboardWidget.test.ts.
//
// The view the tool links with the plan since, ui://academy/dashboard/1.1.1, is
// 1.0.2 with the same plan section: without a plan it renders and sends exactly
// what 1.0.2 does, and the plan cases below run against both 1.1.0 and 1.1.1.
const load = (file: string) => readFileSync(resolve(process.cwd(), `../server/academy/${file}`), "utf8");
const EARLIER = { html: load("dashboard-widget.html"), version: "1.0.0" };
const PLANNED = { html: load("dashboard-plan-widget.html"), version: "1.1.0" };
const COMPACT = { html: load("dashboard-compact-widget.html"), version: "1.0.2" };
const PLANNED_COMPACT = { html: load("dashboard-plan-compact-widget.html"), version: "1.1.1" };

type Message = {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: {
    name?: string;
    arguments?: Record<string, unknown>;
    url?: string;
    appInfo?: { name: string; version: string };
  };
  result?: unknown;
};

const FAILED = "Progress could not be read. The service may be busy, or this app may need to be reconnected.";
const NOT_FOUND = "That course was not found.";
const UNREADABLE = "The study plan could not be read.";
const BASIS = "From attempts saved to your account. It can differ from the numbers on your device.";
const COURSE = "ai.mctl.academy/course";
const ADVICE = "ai.mctl.academy/recommendation";
const PLAN = "ai.mctl.academy/plan";

// domain-1 has a mistake, domain-2 an unanswered question, domain-4 is solved
// and domain-3 is in the course without a published question.
const bank = [
  { id: "q1", domain: "domain-1" },
  { id: "q2", domain: "domain-1" },
  { id: "q3", domain: "domain-2" },
  { id: "q4", domain: "domain-2" },
  { id: "q5", domain: "domain-4" },
];
const titles = { "domain-1": "<i>Access</i>", "domain-2": "Delivery", "domain-4": "Operations" };
const weights = new Map([
  ["domain-1", 10],
  ["domain-2", 40],
]);
const courseDomains = [{ id: "domain-1" }, { id: "domain-2" }, { id: "domain-3" }, { id: "domain-4" }];
const attempt = (questionId: string, correct: boolean) => ({
  questionId,
  correct,
  attemptedAt: "2026-01-01T00:00:00Z",
});
const log = [attempt("q1", true), attempt("q2", false), attempt("q3", true), attempt("q5", true)];
const stats = () => ({
  ...calculateProgressStats(bank, log, titles),
  scope: "server_recorded_attempts",
});
const allSolved = () => ({
  ...calculateProgressStats(
    bank,
    bank.map((q) => attempt(q.id, true)),
    titles,
  ),
  scope: "server_recorded_attempts",
});
const plan = () => studyPlan(stats().domainProgress, weights, courseDomains);

const progress = (
  id: string | null = "course-one",
  {
    title = "<b>One</b>",
    advice = { domainId: "domain-2" } as object | null,
    data = stats() as object,
    meta = {} as Record<string, unknown>,
  } = {},
) => ({
  content: [{ type: "text", text: "{}" }],
  structuredContent: data,
  _meta: { ...(id ? { [COURSE]: { id, title } } : {}), ...(advice ? { [ADVICE]: advice } : {}), ...meta },
});
const planned = (steps: unknown = plan(), id: string | null = "course-one") =>
  progress(id, { meta: { [PLAN]: { steps } } });
const toolError = (code: string) => ({ isError: true, structuredContent: { error: { code } } });

const entry = (id: string, title: string, available = true) => ({
  id,
  title,
  available,
  publishedQuestionCount: available ? 5 : 0,
});
const catalog = {
  structuredContent: {
    courses: [entry("course-one", "<b>One</b>"), entry("course-two", "Two"), entry("soon", "Soon", false)],
  },
};
const many = (n: number) => ({
  structuredContent: { courses: Array.from({ length: n }, (_, i) => entry(`c-${i + 1}`, `Course ${i + 1}`)) },
});

const fromHost = (data: object) =>
  window.dispatchEvent(
    new MessageEvent("message", { data: { jsonrpc: "2.0", ...data }, source: window.parent as Window }),
  );
const input = (courseId: string) =>
  fromHost({ method: "ui/notifications/tool-input", params: { arguments: { courseId } } });
const deliver = (result: unknown) => fromHost({ method: "ui/notifications/tool-result", params: result });

/** The version `start` mounts, and what it has sent to the host. */
let mounted = PLANNED;
let sent: Message[] = [];

function start() {
  const messages: Message[] = [];
  sent = messages;
  vi.spyOn(window, "postMessage").mockImplementation(((m: Message) => void messages.push(m)) as never);
  const doc = new DOMParser().parseFromString(mounted.html, "text/html");
  const script = doc.querySelector("script")!.textContent!;
  doc.querySelector("script")!.remove();
  document.body.replaceChildren(...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)));
  new Function(script)();
}

/** Like flushPromises, also under fake timers. */
async function flush() {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await flushPromises();
}

const handshake = async (hostCapabilities: object = { serverTools: {}, openLinks: {} }) => {
  fromHost({ id: sent[0].id, result: { hostCapabilities, hostContext: { theme: "dark" } } });
  await flush();
};

async function boot(hostCapabilities?: object) {
  start();
  await handshake(hostCapabilities);
}

const view = () => document.getElementById("view")!;
const heading = () => document.querySelector("#view h1")?.textContent;
const page = () => view().textContent!;
const buttons = (within = "#view") =>
  Array.from(document.querySelectorAll<HTMLButtonElement>(`${within} button`));
const named = (b: HTMLButtonElement) => b.getAttribute("aria-label") ?? b.textContent!;
const press = async (label: string) => {
  const b = buttons().find((candidate) => named(candidate) === label);
  expect(b, `${label} in ${buttons().map(named).join(" | ")}`).toBeDefined();
  b!.click();
  await flush();
};
const calls = () => sent.filter((m) => m.method === "tools/call");
const answer = async (message: Message, result: object) => {
  fromHost({ id: message.id, result });
  await flush();
};
const decline = async (message: Message) => {
  fromHost({ id: message.id, error: { code: -32000, message: "no" } });
  await flush();
};
const teardown = () => fromHost({ id: 999, method: "ui/resource-teardown", params: {} });

const section = () => document.querySelector("#view .plan");
/** Every step of the drawn plan, in the order drawn. */
const drawn = () =>
  Array.from(document.querySelectorAll("#view .plan ol > li")).map((li) => ({
    title: li.querySelector("h3")!.textContent,
    figures: li.querySelector("h3 + span")?.textContent ?? null,
    advice: Array.from(li.querySelectorAll(":scope > p")).map((p) => p.textContent),
    links: Array.from(li.querySelectorAll("button")).map((b) => [b.textContent, named(b)]),
  }));

async function onList(listing: object = catalog, origin: object = progress()) {
  await boot();
  input("course-one");
  deliver(origin);
  await press("All courses");
  await answer(calls().at(-1)!, listing);
}

function unmount() {
  teardown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
  mounted = PLANNED;
}

afterEach(unmount);

// ---------------------------------------------------------------------------
// Without a plan: the same card and the same messages as 1.0.0.

type Snap = () => void;

/** What one version shows and sends at every point the scenario looks. */
async function trace(version: typeof PLANNED, scenario: (snap: Snap) => Promise<void>) {
  unmount();
  mounted = version;
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-04T05:06:07Z"));
  const frames: { theme: string; body: string; sent: Message[] }[] = [];
  const snap = () => {
    const messages = sent.map((m) => {
      if (m.method !== "ui/initialize") return m;
      const appInfo = m.params!.appInfo!;
      // The one difference that is meant: each version names itself.
      expect(appInfo.version).toBe(version.version);
      return { ...m, params: { ...m.params, appInfo: { ...appInfo, version: "" } } };
    });
    frames.push(
      structuredClone({
        theme: document.documentElement.dataset.theme ?? "",
        body: document.body.innerHTML,
        sent: messages,
      }),
    );
  };
  await scenario(snap);
  snap();
  unmount();
  return frames;
}

const originating: [string, () => void][] = [
  ["a typed failure", () => deliver(toolError("progress_unavailable"))],
  ["an unauthorized result", () => deliver(toolError("unauthorized"))],
  ["not_found", () => deliver(toolError("not_found"))],
  ["another course than asked", () => deliver(progress("course-two"))],
  [
    "totals that disagree",
    () => deliver({ ...progress(), structuredContent: { ...stats(), totalUnseen: 9 } }),
  ],
  ["a cancelled call", () => fromHost({ method: "ui/notifications/tool-cancelled", params: {} })],
];

const SCENARIOS: [string, (snap: Snap) => Promise<void>][] = [
  [
    "a delivered course and its links, one refused",
    async (snap) => {
      await boot();
      input("course-one");
      deliver(progress());
      snap();
      for (const label of [
        "Practise this domain",
        "Review mistakes in Academy",
        "Open progress in Academy",
      ]) {
        await press(label);
        snap();
      }
      await answer(sent.at(-1)!, { isError: true });
    },
  ],
  [
    "a result before the handshake",
    async (snap) => {
      start();
      input("course-one");
      deliver(progress());
      snap();
      await handshake();
    },
  ],
  [
    "a host that never answers",
    async (snap) => {
      start();
      snap();
      await vi.advanceTimersByTimeAsync(10_000);
    },
  ],
  [
    "no result, then the catalogue, a course, a refresh that fails and a retry",
    async (snap) => {
      await boot();
      snap();
      await vi.advanceTimersByTimeAsync(10_000);
      snap();
      await press("All courses");
      await answer(calls()[0], catalog);
      snap();
      await press("View progress: Two");
      snap();
      await answer(calls()[1], progress(null, { advice: null }));
      snap();
      await press("Refresh");
      snap();
      await answer(calls()[2], toolError("progress_unavailable"));
      snap();
      await press("Try again");
      await answer(calls()[3], progress("course-two"));
    },
  ],
  [
    "two batch reads, one stopped by not_found and one by a declined call",
    async (snap) => {
      await onList(many(13));
      const label = "Read progress for the first 10 of 13 available courses";
      await press(label);
      for (let i = 1; i <= 3; i++) {
        snap();
        await answer(calls()[i], progress(`c-${i}`));
      }
      await answer(calls()[4], toolError("not_found"));
      snap();
      await press(label);
      await decline(calls()[5]);
    },
  ],
  [
    "a call that times out and answers late",
    async (snap) => {
      await boot();
      input("course-one");
      deliver(progress());
      await press("Refresh");
      await vi.advanceTimersByTimeAsync(30_000);
      snap();
      await answer(calls()[0], progress());
    },
  ],
  [
    "solved courses, missing advice and stripped metadata",
    async (snap) => {
      await boot();
      deliver(progress("course-one", { data: allSolved(), advice: { domainId: null } }));
      snap();
      deliver(progress("course-one", { advice: null }));
      snap();
      deliver(progress(null, { advice: null }));
      snap();
      input("course-one");
      snap();
      // A plan-shaped value under another key is not a plan.
      deliver(progress("course-one", { meta: { "ai.mctl.academy/other": { steps: plan() } } }));
    },
  ],
  ...originating.map(([name, send]): [string, (snap: Snap) => Promise<void>] => [
    `${name} of the originating call`,
    async (snap) => {
      await boot();
      input("course-one");
      send();
      snap();
      // "Try again", or what a cancelled call offers instead.
      buttons()[0].click();
      await flush();
    },
  ]),
  ...[{ openLinks: {} }, { serverTools: {} }, {}].map(
    (capabilities): [string, (snap: Snap) => Promise<void>] => [
      `a host with ${Object.keys(capabilities).join() || "no capability"}`,
      async (snap) => {
        await boot(capabilities);
        input("course-one");
        deliver(progress());
        snap();
        deliver(toolError("progress_unavailable"));
      },
    ],
  ),
  [
    "host requests, a theme change, a resize and teardown",
    async (snap) => {
      let notify = () => {};
      vi.stubGlobal(
        "ResizeObserver",
        class {
          constructor(callback: () => void) {
            notify = callback;
          }
          observe() {}
          disconnect() {}
        },
      );
      await boot();
      deliver(progress());
      notify();
      fromHost({ id: 5, method: "ping" });
      fromHost({ id: 6, method: "tools/call" });
      fromHost({ method: "ui/notifications/host-context-changed", params: { theme: "light" } });
      snap();
      teardown();
      deliver(allSolved());
    },
  ],
];

describe("dashboard view 1.1.0 without a plan", () => {
  it.each(SCENARIOS)("renders and sends what 1.0.0 does: %s", async (_, scenario) => {
    const before = await trace(EARLIER, scenario);
    const after = await trace(PLANNED, scenario);
    expect(before.at(-1)!.sent.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });
});

describe("dashboard view 1.1.1 without a plan", () => {
  it.each(SCENARIOS)("renders and sends what 1.0.2 does: %s", async (_, scenario) => {
    const before = await trace(COMPACT, scenario);
    const after = await trace(PLANNED_COMPACT, scenario);
    expect(before.at(-1)!.sent.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// With a plan.

describe.each([PLANNED, PLANNED_COMPACT])("dashboard view $version with a plan", (version) => {
  beforeEach(() => {
    mounted = version;
  });

  it("draws every step in the order given, with its counts and its advice", async () => {
    await boot();
    input("course-one");
    deliver(planned());
    expect(section()!.querySelector("h2")!.textContent).toBe("Study plan");
    expect(section()!.querySelector("h2 + p")!.textContent).toBe(BASIS);
    expect(drawn().map((s) => [s.title, s.figures, s.advice])).toEqual([
      [
        "Delivery",
        "1/2 solved · 0 open mistakes · 1 not answered",
        ["Next: practise the questions you have not answered."],
      ],
      ["<i>Access</i>", "1/2 solved · 1 open mistake · 0 not answered", ["Next: review your open mistakes."]],
      ["Operations", "1/1 solved · 0 open mistakes · 0 not answered", ["All published questions solved."]],
      // No published question: the domain id, no numbers and nothing claimed solved.
      ["domain-3", null, ["No published questions."]],
    ]);
    expect(document.querySelector("#view b, #view i")).toBeNull();
    // The order is the plan's own, not one the view works out.
    deliver(planned([...plan()].reverse()));
    expect(drawn().map((s) => s.title)).toEqual(["domain-3", "Operations", "<i>Access</i>", "Delivery"]);
    // It sits between the recommendation and the note of when the numbers came.
    const parts = Array.from(view().children);
    expect(parts.indexOf(section()!)).toBe(parts.indexOf(document.querySelector("#view .next")!) + 1);
    expect(parts[parts.indexOf(section()!) + 1].textContent).toContain("Received by this card at ");
    expect(section()!.textContent).not.toMatch(/ready|readiness|likely|predict|score|chance/i);
  });

  it("puts the actions of a course first only from 1.1.1 on", async () => {
    await boot();
    input("course-one");
    deliver(planned());
    const order = Array.from(view().children).map(
      (n) => n.tagName.toLowerCase() + (n.className ? "." + n.className : ""),
    );
    const rest = ["dl", "ul", "div.next", "section.plan", "p.muted", "p.muted"];
    expect(order).toEqual(
      version === PLANNED
        ? ["h1", "div.headline", ...rest, "div.actions"]
        : ["h1", "div.headline", "div.actions", ...rest],
    );
  });

  it("links each step with work to its page and no other step", async () => {
    await boot();
    input("course-one");
    deliver(planned());
    expect(drawn().map((s) => s.links)).toEqual([
      [["Practise this domain", "Practise this domain, step Delivery"]],
      [["Review mistakes in Academy", "Review mistakes in Academy, step <i>Access</i>"]],
      [],
      [],
    ]);
    for (const [label, url] of [
      [
        "Practise this domain, step Delivery",
        "https://academy.mctl.ai/practice?course=course-one&domain=domain-2",
      ],
      [
        "Review mistakes in Academy, step <i>Access</i>",
        "https://academy.mctl.ai/mistakes?course=course-one",
      ],
    ]) {
      await press(label);
      expect(sent.at(-1)).toMatchObject({ method: "ui/open-link", params: { url } });
    }
    expect(calls()).toHaveLength(0);
    expect(sent.some((m) => m.method === "ui/message" || m.method === "ui/update-model-context")).toBe(false);
  });

  it.each([
    ["with isError", (m: Message) => answer(m, { isError: true })],
    ["with an error", decline],
  ])("shows the address of a link the host refuses %s", async (_, refuse) => {
    await boot();
    input("course-one");
    deliver(planned());
    const link = section()!.querySelector("button")!;
    link.click();
    await refuse(sent.at(-1)!);
    const address = "Open https://academy.mctl.ai/practice?course=course-one&domain=domain-2";
    if (version === PLANNED) {
      expect(link.textContent).toBe(address);
      expect(link.getAttribute("aria-label")).toBeNull();
    } else {
      // 1.1.1: the address as selectable text next to the button, which stays.
      expect(link.textContent).toBe("Practise this domain");
      expect(link.nextElementSibling!.textContent).toBe(address);
      expect(link.nextElementSibling!.className).toBe("address");
    }
  });

  it("draws the steps without links when the host opens none or the course is unknown", async () => {
    await boot({ serverTools: {} });
    input("course-one");
    deliver(planned());
    expect(drawn()).toHaveLength(4);
    expect(buttons(".plan")).toHaveLength(0);
    unmount();
    await boot();
    deliver(planned(plan(), null));
    expect(drawn()).toHaveLength(4);
    expect(buttons(".plan")).toHaveLength(0);
  });

  it("draws a course without a published question without claiming anything solved", async () => {
    await boot();
    input("course-two");
    const empty = { ...calculateProgressStats([], []), scope: "server_recorded_attempts" };
    const steps = studyPlan(empty.domainProgress, new Map(), [{ id: "domain-1" }]);
    deliver(progress("course-two", { data: empty, advice: { domainId: null }, meta: { [PLAN]: { steps } } }));
    expect(drawn()).toEqual([
      { title: "domain-1", figures: null, advice: ["No published questions."], links: [] },
    ]);
    expect(page()).not.toMatch(/All published questions solved/);
    // No domain at all: nothing to plan and nothing to report.
    deliver(progress("course-two", { data: empty, advice: null, meta: { [PLAN]: { steps: [] } } }));
    expect(section()).toBeNull();
    expect(page()).not.toContain(UNREADABLE);
  });

  const patch = (index: number, change: Partial<Record<keyof StudyPlanStep, unknown>>) => ({
    steps: plan().map((s, i) => (i === index ? { ...s, ...change } : s)),
  });
  // Steps as plan() orders them: 0 domain-2, 1 domain-1, 2 domain-4, 3 domain-3.
  const BROKEN: [string, () => unknown][] = [
    ["no value", () => null],
    ["a string", () => "plan"],
    ["no steps", () => ({})],
    ["steps that are no list", () => ({ steps: { 0: plan()[0] } })],
    ["no step for a domain with numbers", () => ({ steps: plan().slice(1) })],
    ["an empty list", () => ({ steps: [] })],
    ["a null step", () => ({ steps: [...plan(), null] })],
    ["a repeated domain", () => ({ steps: [...plan(), plan()[3]] })],
    ["a domain id that is no slug", () => patch(3, { domainId: "a&course=x" })],
    ["a negative weight", () => patch(0, { weight: -1 })],
    ["a fractional weight", () => patch(0, { weight: 1.5 })],
    ["a weight as text", () => patch(0, { weight: "40" })],
    ["another published count", () => patch(0, { published: 3 })],
    ["another solved count", () => patch(0, { solved: 0 })],
    ["another mistake count", () => patch(1, { openMistakes: 0, next: "practice_unseen" })],
    ["another unseen count", () => patch(0, { unseen: 0 })],
    ["a work step called solved", () => patch(0, { state: "solved", next: null })],
    ["a solved step called work", () => patch(2, { state: "work" })],
    ["an empty domain called solved", () => patch(3, { state: "solved" })],
    ["numbers for a domain the result has none of", () => patch(3, { published: 1, unseen: 1 })],
    ["another next action", () => patch(0, { next: "review_mistakes" })],
    ["a missing next action", () => patch(1, { next: null })],
    ["an action on a solved step", () => patch(2, { next: "practice_unseen" })],
    ["a step without a state", () => patch(0, { state: undefined })],
  ];

  it.each(BROKEN)("says the plan is unreadable and draws no step for %s", async (_, broken) => {
    vi.useFakeTimers();
    await boot();
    input("course-one");
    deliver(progress());
    const without = view().innerHTML;
    deliver(progress("course-one", { meta: { [PLAN]: broken() } }));
    expect(section()).toBeNull();
    expect(page()).not.toContain(BASIS);
    const notes = Array.from(view().querySelectorAll(":scope > p")).filter(
      (p) => p.textContent === UNREADABLE,
    );
    expect(notes).toHaveLength(1);
    // The rest of the card is the one of a result without a plan.
    notes[0].remove();
    expect(view().innerHTML).toBe(without);
  });

  it("ignores fields of a step it does not know", async () => {
    await boot();
    input("course-one");
    deliver(progress("course-one", { meta: { [PLAN]: patch(0, { title: "Unasked" } as never) } }));
    expect(drawn()).toHaveLength(4);
    expect(page()).not.toContain("Unasked");
  });

  it("shows the plan of an in-card call only while that result is shown", async () => {
    await onList(catalog, planned());
    expect(section()).toBeNull();
    await press("View progress: Two");
    await answer(calls()[1], planned(plan(), "course-two"));
    expect(drawn()).toHaveLength(4);
    await press("Refresh");
    expect(section()).toBeNull();
    await answer(calls()[2], toolError("progress_unavailable"));
    expect(heading()).toBe(FAILED);
    expect(section()).toBeNull();
    await press("Try again");
    await answer(calls()[3], planned(plan(), "course-two"));
    expect(drawn()).toHaveLength(4);
  });

  it.each([
    ["a typed failure", "progress_unavailable", FAILED],
    ["not_found", "not_found", NOT_FOUND],
  ])("shows no plan with %s, whatever else the result holds", async (_, code, message) => {
    await boot();
    input("course-one");
    // An error result that also carries everything a card and its plan are drawn from.
    deliver({ ...planned(), isError: true, structuredContent: { ...stats(), error: { code } } });
    expect(heading()).toBe(message);
    expect(section()).toBeNull();
    expect(page()).not.toContain(BASIS);
  });
});
