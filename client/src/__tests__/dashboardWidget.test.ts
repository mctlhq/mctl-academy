import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { calculateProgressStats } from "../../../shared/progress.mjs";

const html = readFileSync(resolve(process.cwd(), "../server/academy/dashboard-widget.html"), "utf8");

type Message = {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown>; url?: string };
  result?: unknown;
};

const FAILED = "Progress could not be read. The service may be busy, or this app may need to be reconnected.";
const NOT_FOUND = "That course was not found.";
const COURSE = "ai.mctl.academy/course";
const ADVICE = "ai.mctl.academy/recommendation";

const bank = [
  { id: "q1", domain: "domain-1" },
  { id: "q2", domain: "domain-1" },
  { id: "q3", domain: "domain-1" },
  { id: "q4", domain: "domain-2" },
];
const titles = { "domain-1": "<i>Access</i>", "domain-2": "Delivery" };
const attempt = (questionId: string, correct: boolean) => ({
  questionId,
  correct,
  attemptedAt: "2026-01-01T00:00:00Z",
});
/** 4 questions, 3 attempted, 1 correct: 25% solved, 1 unseen, 2 open mistakes. */
const stats = () => ({
  ...calculateProgressStats(bank, [attempt("q1", true), attempt("q2", false), attempt("q4", false)], titles),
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

const progress = (
  id: string | null = "course-one",
  { title = "<b>One</b>", advice = { domainId: "domain-2" } as object | null, data = stats() as object } = {},
) => ({
  content: [{ type: "text", text: "{}" }],
  structuredContent: data,
  ...(id || advice
    ? { _meta: { ...(id ? { [COURSE]: { id, title } } : {}), ...(advice ? { [ADVICE]: advice } : {}) } }
    : {}),
});
const toolError = (code: string) => ({ isError: true, structuredContent: { error: { code } } });

const entry = (id: string, title: string, available = true) => ({
  id,
  title,
  available,
  publishedQuestionCount: available ? 4 : 0,
});
const catalog = {
  structuredContent: {
    courses: [
      entry("course-one", "<b>One</b>"),
      entry("course-two", "Two"),
      entry("course-soon", "Soon", false),
      entry("course-three", "Three"),
    ],
  },
};
const many = (n: number) => ({
  structuredContent: { courses: Array.from({ length: n }, (_, i) => entry(`c-${i + 1}`, `Course ${i + 1}`)) },
});

const fromHost = (data: object, source: unknown = window.parent) =>
  window.dispatchEvent(
    new MessageEvent("message", { data: { jsonrpc: "2.0", ...data }, source: source as Window }),
  );
const input = (courseId: string) =>
  fromHost({ method: "ui/notifications/tool-input", params: { arguments: { courseId } } });
const deliver = (result: unknown) => fromHost({ method: "ui/notifications/tool-result", params: result });

function start() {
  const sent: Message[] = [];
  vi.spyOn(window, "postMessage").mockImplementation(((m: Message) => void sent.push(m)) as never);
  const doc = new DOMParser().parseFromString(html, "text/html");
  const script = doc.querySelector("script")!.textContent!;
  doc.querySelector("script")!.remove();
  document.body.replaceChildren(...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)));
  new Function(script)();
  return sent;
}

async function boot(hostCapabilities: object = { serverTools: {}, openLinks: {} }) {
  const sent = start();
  fromHost({ id: sent[0].id, result: { hostCapabilities, hostContext: { theme: "dark" } } });
  await flush();
  return sent;
}

/** Like flushPromises, also under fake timers. */
async function flush() {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await flushPromises();
}

const view = () => document.getElementById("view")!;
const heading = () => document.querySelector("#view h1")?.textContent;
const page = () => view().textContent!;
const status = () => document.getElementById("status")!.textContent;
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("#view button"));
const labels = () => buttons().map((b) => b.getAttribute("aria-label") ?? b.textContent);
const button = (label: string) =>
  buttons().find((b) => (b.getAttribute("aria-label") ?? b.textContent) === label);
const press = async (label: string) => {
  const b = button(label);
  expect(b, `${label} in ${labels().join(" | ")}`).toBeDefined();
  b!.click();
  await flush();
};
const calls = (sent: Message[]) => sent.filter((m) => m.method === "tools/call");
const asked = (sent: Message[]) => calls(sent).map((m) => m.params!.arguments!.courseId ?? m.params!.name);
const answer = async (message: Message, result: object) => {
  fromHost({ id: message.id, result });
  await flush();
};
const decline = async (message: Message) => {
  fromHost({ id: message.id, error: { code: -32000, message: "no" } });
  await flush();
};
/** The text of one course in the list. */
const item = (title: string) =>
  Array.from(document.querySelectorAll("#view li")).find(
    (li) => li.querySelector("h2")?.textContent === title,
  )!.textContent!;
const teardown = () => fromHost({ id: 999, method: "ui/resource-teardown", params: {} });
/** No figure of any course anywhere in the card. */
const expectNoNumbers = () => {
  expect(page()).not.toMatch(/\d+%/);
  expect(page()).not.toMatch(/\d+\/\d+/);
  expect(page()).not.toMatch(/open mistake|Not answered|Recommended next|All published questions solved/i);
};

/** Boot on course one, open the list, return it. */
async function onList(listing: object = catalog, origin: object = progress()) {
  const sent = await boot();
  input("course-one");
  deliver(origin);
  await press("All courses");
  await answer(calls(sent).at(-1)!, listing);
  return sent;
}

afterEach(() => {
  teardown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("dashboard view: mount", () => {
  it("performs the MCP Apps handshake and calls nothing", async () => {
    const sent = await boot();
    expect(sent[0]).toMatchObject({ method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    expect(sent[1]).toMatchObject({ method: "ui/notifications/initialized" });
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(status()).toBe("Waiting for your progress…");
    input("course-one");
    deliver(progress());
    expect(calls(sent)).toHaveLength(0);
    expect(document.activeElement).toBe(document.body);
  });

  it("draws the delivered course with mistakes and the recommendation, titles as text", async () => {
    await boot();
    input("course-one");
    deliver(progress());
    expect(heading()).toBe("<b>One</b>");
    expect(page()).toContain("25%");
    expect(page()).toContain("1 of 4 questions solved correctly");
    expect(page()).toContain("Not answered1");
    expect(page()).toContain("Open mistakes2");
    expect(page()).toContain("33% (1/3)");
    expect(item("<i>Access</i>")).toContain("33% · 1/3 solved · 1 open mistake");
    expect(item("Delivery")).toContain("0% · 0/1 solved · 1 open mistake");
    expect(document.querySelector("#view .next")!.textContent).toContain("Recommended next" + "Delivery");
    expect(page()).toContain("Received by this card at ");
    expect(page()).toContain("Counts cover attempts recorded on the server. This is not exam readiness.");
    expect(document.querySelector("#view b, #view i")).toBeNull();
    expect(labels()).toEqual([
      "Practise this domain",
      "Refresh",
      "All courses",
      "Open progress in Academy",
      "Review mistakes in Academy",
    ]);
  });

  it("draws a result that arrived before the handshake finished, with its buttons", async () => {
    const sent = start();
    input("course-one");
    deliver(progress());
    expect(buttons()).toHaveLength(0);
    fromHost({ id: sent[0].id, result: { hostCapabilities: { serverTools: {} } } });
    await flush();
    expect(labels()).toEqual(["Refresh", "All courses"]);
  });

  it("offers only All courses when no result arrives, and calls nothing by itself", async () => {
    vi.useFakeTimers();
    const sent = await boot();
    expect(buttons()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(labels()).toEqual(["All courses"]);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls(sent)).toHaveLength(0);
    await press("All courses");
    expect(calls(sent)[0].params).toEqual({ name: "academy_catalog", arguments: {} });
    deliver(progress());
    await answer(calls(sent)[0], catalog);
    expect(heading()).toBe("All courses");
    expectNoNumbers();
    teardown();
    const silent = await boot({});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(buttons()).toHaveLength(0);
    expect(status()).toContain("Ask the assistant");
    expect(calls(silent)).toHaveLength(0);
  });

  it("without serverTools shows the one course and no navigation", async () => {
    await boot({ openLinks: {} });
    input("course-one");
    deliver(progress());
    expect(page()).toContain("Recommended next");
    expect(page()).toContain("1 open mistake");
    expect(labels()).toEqual([
      "Practise this domain",
      "Open progress in Academy",
      "Review mistakes in Academy",
    ]);
    teardown();
    await boot({});
    input("course-one");
    deliver(progress());
    expect(page()).toContain("Recommended next");
    expect(buttons()).toHaveLength(0);
    deliver(toolError("progress_unavailable"));
    expect(buttons()).toHaveLength(0);
  });

  it("without openLinks shows no link button", async () => {
    await boot({ serverTools: {} });
    input("course-one");
    deliver(progress());
    expect(labels()).toEqual(["Refresh", "All courses"]);
  });

  it("asks the host to open exactly the Academy pages", async () => {
    const sent = await boot();
    input("course-one");
    deliver(progress());
    for (const [label, url] of [
      ["Open progress in Academy", "https://academy.mctl.ai/dashboard?course=course-one"],
      ["Review mistakes in Academy", "https://academy.mctl.ai/mistakes?course=course-one"],
      ["Practise this domain", "https://academy.mctl.ai/practice?course=course-one&domain=domain-2"],
    ]) {
      await press(label);
      expect(sent.at(-1)).toMatchObject({ method: "ui/open-link", params: { url } });
    }
    const link = button("Open progress in Academy")!;
    link.click();
    fromHost({ id: sent.at(-1)!.id, result: { isError: true } });
    await flush();
    expect(link.textContent).toBe("Open https://academy.mctl.ai/dashboard?course=course-one");
    expect(calls(sent)).toHaveLength(0);
  });

  it("has no mistakes link without a mistake", async () => {
    await boot();
    deliver(progress("course-one", { data: allSolved(), advice: { domainId: null } }));
    expect(button("Review mistakes in Academy")).toBeUndefined();
    expect(page()).toContain("All published questions solved.");
  });

  it("claims nothing about a recommendation it was not given", async () => {
    await boot();
    for (const advice of [null, {}, { domainId: "domain-9" }, { domainId: 2 }]) {
      deliver(progress("course-one", { advice }));
      expect(heading()).toBe("<b>One</b>");
      expect(page()).not.toMatch(/Recommended next|All published questions solved/);
    }
    // Everything solved, but not told so.
    deliver(progress("course-one", { advice: null, data: allSolved() }));
    expect(page()).not.toMatch(/Recommended next|All published questions solved/);
    // Told so, but the numbers disagree.
    deliver(progress("course-one", { advice: { domainId: null } }));
    expect(page()).not.toMatch(/Recommended next|All published questions solved/);
    const empty = { ...calculateProgressStats([], []), scope: "server_recorded_attempts" };
    deliver(progress("course-one", { advice: { domainId: null }, data: empty }));
    expect(heading()).toBe("<b>One</b>");
    expect(page()).not.toMatch(/All published questions solved/);
  });

  it("with stripped _meta takes the course from the tool input", async () => {
    const sent = await boot();
    input("course-one");
    deliver(progress(null, { advice: null }));
    expect(heading()).toBe("course-one");
    expect(page()).toContain("25%");
    expect(page()).not.toContain("Recommended next");
    expect(labels()).toEqual([
      "Refresh",
      "All courses",
      "Open progress in Academy",
      "Review mistakes in Academy",
    ]);
    await press("Refresh");
    expect(calls(sent)[0].params).toEqual({
      name: "academy_get_progress",
      arguments: { courseId: "course-one" },
    });
  });

  it("takes tool input that arrives after the result", async () => {
    await boot();
    deliver(progress(null, { advice: null }));
    expect(heading()).toBe("Course progress");
    input("course-one");
    expect(heading()).toBe("course-one");
    expect(button("Refresh")).toBeDefined();
  });

  it("with neither _meta nor tool input shows numbers without a course, Refresh or links", async () => {
    await boot();
    deliver(progress(null, { advice: null }));
    expect(heading()).toBe("Course progress");
    expect(page()).toContain("25%");
    expect(labels()).toEqual(["All courses"]);
  });

  it.each([
    ["a typed failure", toolError("progress_unavailable"), FAILED],
    ["an unauthorized result", toolError("unauthorized"), FAILED],
    ["not_found", toolError("not_found"), NOT_FOUND],
    ["another course than asked", progress("course-two"), FAILED],
    ["a course id that is no slug", progress("../x"), FAILED],
  ])("shows %s of the originating call as an error with a manual retry", async (_, result, message) => {
    const sent = await boot();
    input("course-one");
    deliver(result);
    expect(heading()).toBe(message);
    expectNoNumbers();
    expect(calls(sent)).toHaveLength(0);
    await press("Try again");
    expect(asked(sent)).toEqual(["course-one"]);
  });

  it("shows a cancelled originating call as an error", async () => {
    await boot();
    fromHost({ method: "ui/notifications/tool-cancelled", params: {} });
    expect(heading()).toBe("The request was cancelled.");
  });

  it("ignores messages that do not come from the host", async () => {
    await boot();
    fromHost({ method: "ui/notifications/tool-result", params: progress() }, null);
    expect(heading()).toBeUndefined();
  });

  it("says so when the host never completes the handshake", async () => {
    vi.useFakeTimers();
    start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(status()).toContain("could not connect");
    expect(buttons()).toHaveLength(0);
  });
});

type Broken = (data: ReturnType<typeof stats>) => unknown;
const domain = (data: ReturnType<typeof stats>, patch: object, index = 0) => ({
  ...data,
  domainProgress: data.domainProgress.map((d, i) => (i === index ? { ...d, ...patch } : d)),
});
const BROKEN: [string, Broken][] = [
  ["no data", () => undefined],
  ["no scope", (d) => ({ ...d, scope: undefined })],
  ["another scope", (d) => ({ ...d, scope: "all_attempts" })],
  ...[
    "totalBankQuestions",
    "totalAttempted",
    "totalCorrect",
    "totalMistakes",
    "totalUnseen",
    "solvedPercent",
    "overallAccuracy",
  ].flatMap((key): [string, Broken][] => [
    [`missing ${key}`, (d) => ({ ...d, [key]: undefined })],
    [`negative ${key}`, (d) => ({ ...d, [key]: -1 })],
    [`text ${key}`, (d) => ({ ...d, [key]: "1" })],
  ]),
  ["totalUnseen off", (d) => ({ ...d, totalUnseen: d.totalUnseen + 1 })],
  ["a bank total off", (d) => ({ ...d, totalBankQuestions: 5, totalUnseen: 2 })],
  ["an attempted total off", (d) => ({ ...d, totalAttempted: 4, totalUnseen: 0 })],
  ["a correct total off", (d) => ({ ...d, totalCorrect: 2 })],
  ["a mistake total off", (d) => ({ ...d, totalMistakes: 1 })],
  ["no domains", (d) => ({ ...d, domainProgress: undefined })],
  ["a null domain", (d) => ({ ...d, domainProgress: [null] })],
  ["a domain without a title", (d) => domain(d, { domainTitle: undefined })],
  ["a domain id that is no slug", (d) => domain(d, { domainId: "a&b" })],
  ["a repeated domain id", (d) => domain(d, { domainId: "domain-2" })],
  ["unseenQuestions off", (d) => domain(d, { unseenQuestions: 1 }, 1)],
  ["missing unseenQuestions", (d) => domain(d, { unseenQuestions: undefined })],
  ["missing attemptedQuestions", (d) => domain(d, { attemptedQuestions: undefined })],
  ["missing solvedPercent", (d) => domain(d, { solvedPercent: undefined })],
  ["a percent over 100", (d) => domain(d, { solvedPercent: 101 })],
  [
    // Sums still agree: only the per-domain order is broken.
    "more correct than attempted",
    (d) => ({
      ...d,
      domainProgress: [
        { ...d.domainProgress[0], correctQuestions: 0 },
        { ...d.domainProgress[1], correctQuestions: 1, attemptedQuestions: 0, unseenQuestions: 1 },
      ],
      totalAttempted: 2,
      totalUnseen: 2,
      totalMistakes: 1,
    }),
  ],
  [
    // Sums still agree: only the per-domain bound is broken.
    "more attempted than published",
    (d) => ({
      ...d,
      domainProgress: [
        { ...d.domainProgress[0], totalQuestions: 1, unseenQuestions: -1 },
        { ...d.domainProgress[1], totalQuestions: 3, unseenQuestions: 2 },
      ],
    }),
  ],
];

describe("dashboard view: strict reader", () => {
  it.each(BROKEN)("shows no number for a result with %s", async (_, broken) => {
    const sent = await boot();
    input("course-one");
    deliver({ ...progress(), structuredContent: broken(stats()) });
    expect(heading()).toBe(FAILED);
    expectNoNumbers();
    // The same through an in-card call.
    await press("Try again");
    await answer(calls(sent)[0], { ...progress(), structuredContent: broken(stats()) });
    expect(heading()).toBe(FAILED);
    expectNoNumbers();
  });
});

describe("dashboard view: navigation", () => {
  it("lists every course after one catalogue call and keeps the read one", async () => {
    const sent = await onList();
    expect(asked(sent)).toEqual(["academy_catalog"]);
    expect(heading()).toBe("All courses");
    expect(document.activeElement).toBe(document.querySelector("#view h1"));
    expect(item("<b>One</b>")).toContain("25% · 1/4 solved · 2 open mistakes");
    expect(item("<b>One</b>")).toContain("Received by this card at ");
    expect(item("Two")).toContain("Not loaded");
    expect(item("Soon")).toContain("Coming soon");
    expect(labels()).toEqual([
      "Read progress for all 3 available courses",
      "View progress: <b>One</b>",
      "View progress: Two",
      "View progress: Three",
    ]);
    expect(document.querySelector("#view b")).toBeNull();
  });

  it("opens a course with one call, and a read one with none", async () => {
    const sent = await onList();
    await press("View progress: Two");
    expect(calls(sent)).toHaveLength(2);
    expect(calls(sent)[1].params).toEqual({
      name: "academy_get_progress",
      arguments: { courseId: "course-two" },
    });
    expect(buttons().every((b) => b.disabled)).toBe(true);
    expect(status()).toBe("Loading…");
    // No _meta: the call is bound to its course by the request id.
    await answer(calls(sent)[1], progress(null, { advice: null }));
    expect(heading()).toBe("Two");
    expect(document.activeElement).toBe(document.querySelector("#view h1"));
    await press("All courses");
    expect(item("Two")).toContain("25%");
    await press("View progress: Two");
    expect(heading()).toBe("Two");
    expect(calls(sent)).toHaveLength(2);
    expect(sent.some((m) => m.method === "ui/message" || m.method === "ui/update-model-context")).toBe(false);
  });

  it("refuses a result that names another course than requested", async () => {
    const sent = await onList();
    await press("View progress: Two");
    await answer(calls(sent)[1], progress("course-one"));
    expect(heading()).toBe(FAILED);
    expectNoNumbers();
  });

  it("names the batch after what it reads", async () => {
    for (const [n, label] of [
      [1, "Read progress for the 1 available course"],
      [7, "Read progress for all 7 available courses"],
      [10, "Read progress for all 10 available courses"],
      [13, "Read progress for the first 10 of 13 available courses"],
    ] as const) {
      await onList(many(n));
      expect(buttons()[0].textContent).toBe(label);
      teardown();
    }
  });

  it("reads at most ten courses, one call in flight, in catalogue order", async () => {
    const sent = await onList(many(13));
    await press("Read progress for the first 10 of 13 available courses");
    for (let i = 1; i <= 10; i++) {
      expect(calls(sent)).toHaveLength(1 + i);
      expect(status()).toBe(`Reading course ${i} of 10…`);
      expect(buttons().every((b) => b.disabled)).toBe(true);
      // A disabled button makes no second call.
      buttons()[0].click();
      expect(calls(sent)).toHaveLength(1 + i);
      await answer(calls(sent)[i], progress(`c-${i}`));
    }
    expect(asked(sent).slice(1)).toEqual(Array.from({ length: 10 }, (_, i) => `c-${i + 1}`));
    expect(status()).toBe("");
    expect(item("Course 10")).toContain("25%");
    expect(item("Course 11")).toContain("Not loaded");
    expect(buttons().every((b) => !b.disabled)).toBe(true);
    // No figure over several courses: one percentage per course read.
    expect(page().match(/25%/g)).toHaveLength(10);
    expect(page()).not.toMatch(/10\/40|20 open mistakes/);
  });

  it("clears every row and reads every available course again on a second batch", async () => {
    const sent = await onList();
    const label = "Read progress for all 3 available courses";
    await press(label);
    // The row read before the click is gone while the batch runs.
    expect(item("<b>One</b>")).toContain("Not loaded");
    expectNoNumbers();
    for (const [i, id] of ["course-one", "course-two", "course-three"].entries()) {
      await answer(calls(sent)[1 + i], progress(id));
    }
    expect(page().match(/25%/g)).toHaveLength(3);
    await press(label);
    expectNoNumbers();
    for (const [i, id] of ["course-one", "course-two", "course-three"].entries()) {
      await answer(calls(sent)[4 + i], progress(id));
    }
    expect(asked(sent).slice(1)).toEqual([
      "course-one",
      "course-two",
      "course-three",
      "course-one",
      "course-two",
      "course-three",
    ]);
  });

  it.each([
    ["a typed failure", (m: Message) => answer(m, toolError("progress_unavailable"))],
    ["an unauthorized result", (m: Message) => answer(m, toolError("unauthorized"))],
    ["a declined call", decline],
    ["an unreadable result", (m: Message) => answer(m, { structuredContent: {} })],
    ["another course", (m: Message) => answer(m, progress("course-one"))],
  ])("stops a batch at %s and drops every row", async (_, fail) => {
    const sent = await onList();
    await press("Read progress for all 3 available courses");
    await answer(calls(sent)[1], progress("course-one"));
    await fail(calls(sent)[2]);
    expect(calls(sent)).toHaveLength(3);
    expect(heading()).toBe("All courses");
    expect(page()).toContain(FAILED);
    expectNoNumbers();
    expect(item("<b>One</b>")).toContain("Not loaded");
    expect(item("Two")).toContain("Could not be read");
    expect(item("Three")).toContain("Not loaded");
  });

  it("stops a batch at not_found and marks that course only", async () => {
    const sent = await onList();
    await press("Read progress for all 3 available courses");
    await answer(calls(sent)[1], progress("course-one"));
    await answer(calls(sent)[2], toolError("not_found"));
    expect(calls(sent)).toHaveLength(3);
    expect(item("<b>One</b>")).toContain("25%");
    expect(item("Two")).toContain(NOT_FOUND);
    expect(item("Three")).toContain("Not loaded");
  });

  it.each([
    ["a typed failure", (m: Message) => answer(m, toolError("progress_unavailable")), false],
    ["a declined call", decline, false],
    ["an unreadable result", (m: Message) => answer(m, { structuredContent: {} }), false],
    ["not_found", (m: Message) => answer(m, toolError("not_found")), true],
  ])("after %s on one course keeps the other rows only for not_found", async (_, fail, keeps) => {
    const sent = await onList();
    await press("View progress: Two");
    await fail(calls(sent)[1]);
    expect(heading()).toBe(keeps ? NOT_FOUND : FAILED);
    expectNoNumbers();
    await press("All courses");
    expect(calls(sent)).toHaveLength(2);
    if (keeps) {
      expect(item("<b>One</b>")).toContain("25%");
      expect(item("Two")).toContain(NOT_FOUND);
    } else {
      expect(item("<b>One</b>")).toContain("Not loaded");
      expectNoNumbers();
    }
  });

  it("drops every row after a failed catalogue call, and retries by hand only", async () => {
    vi.useFakeTimers();
    const sent = await boot();
    input("course-one");
    deliver(progress());
    await press("All courses");
    await decline(calls(sent)[0]);
    expect(heading()).toBe(FAILED);
    expectNoNumbers();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls(sent)).toHaveLength(1);
    await press("Try again");
    await answer(calls(sent)[1], catalog);
    expect(item("<b>One</b>")).toContain("Not loaded");
    expectNoNumbers();
  });

  it.each([
    ["isError", { isError: true, structuredContent: catalog.structuredContent }],
    ["no list", { structuredContent: {} }],
    ["a bad entry", { structuredContent: { courses: [{ id: "course-one" }] } }],
  ])("never shows an unreadable catalogue (%s) as a list", async (_, result) => {
    const sent = await boot();
    deliver(progress());
    await press("All courses");
    await answer(calls(sent)[0], result);
    expect(heading()).toBe(FAILED);
  });

  it("shows no old number while refreshing, nor after the refresh failed", async () => {
    const sent = await boot();
    input("course-one");
    deliver(progress());
    await press("Refresh");
    expect(heading()).toBe("<b>One</b>");
    expect(status()).toBe("Loading…");
    expectNoNumbers();
    expect(buttons().every((b) => b.disabled)).toBe(true);
    await answer(calls(sent)[0], toolError("progress_unavailable"));
    expect(heading()).toBe(FAILED);
    expectNoNumbers();
    await press("All courses");
    await answer(calls(sent)[1], catalog);
    expectNoNumbers();
  });

  it("drops the refreshed course's row even when the refresh says not_found", async () => {
    const sent = await onList();
    await press("View progress: <b>One</b>");
    await press("Refresh");
    await answer(calls(sent)[1], toolError("not_found"));
    await press("All courses");
    expect(item("<b>One</b>")).toContain(NOT_FOUND);
    expectNoNumbers();
  });

  it("gives up on a call after 30 seconds, shows no number and ignores the late answer", async () => {
    vi.useFakeTimers();
    const sent = await boot();
    input("course-one");
    deliver(progress());
    await press("Refresh");
    await vi.advanceTimersByTimeAsync(29_999);
    expect(status()).toBe("Loading…");
    await vi.advanceTimersByTimeAsync(1);
    expect(heading()).toBe(FAILED);
    expectNoNumbers();
    await answer(calls(sent)[0], progress());
    expect(heading()).toBe(FAILED);
    expect(calls(sent)).toHaveLength(1);
  });

  it("ignores host notifications once the learner has navigated", async () => {
    const sent = await onList();
    await press("View progress: Two");
    // A host echoing the view's own call.
    input("course-two");
    deliver(progress("course-two", { title: "Echo" }));
    fromHost({ method: "ui/notifications/tool-cancelled", params: {} });
    expect(heading()).toBe("All courses");
    await answer(calls(sent)[1], progress("course-two", { title: "Two" }));
    expect(heading()).toBe("Two");
    deliver(toolError("progress_unavailable"));
    expect(heading()).toBe("Two");
  });

  it("stops calling and drawing after teardown", async () => {
    const sent = await onList();
    await press("Read progress for all 3 available courses");
    teardown();
    expect(sent.at(-1)).toMatchObject({ id: 999, result: {} });
    const before = page();
    await answer(calls(sent)[1], progress("course-one"));
    deliver(progress());
    expect(calls(sent)).toHaveLength(2);
    expect(page()).toBe(before);
  });

  it("makes no further call when an in-flight one times out after teardown", async () => {
    vi.useFakeTimers();
    const sent = await onList();
    await press("Read progress for all 3 available courses");
    teardown();
    const before = page();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls(sent)).toHaveLength(2);
    expect(page()).toBe(before);
  });

  it("starts empty after a remount", async () => {
    await onList();
    teardown();
    await boot();
    input("course-one");
    deliver(progress());
    expect(heading()).toBe("<b>One</b>");
  });

  it("answers ping, refuses unknown requests, follows the theme and reports its size", async () => {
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
    const sent = await boot();
    deliver(progress());
    notify();
    expect(sent.some((m) => m.method === "ui/notifications/size-changed")).toBe(true);
    fromHost({ id: 5, method: "ping" });
    expect(sent.at(-1)).toMatchObject({ id: 5, result: {} });
    fromHost({ id: 6, method: "tools/call" });
    expect(sent.at(-1)).toMatchObject({ id: 6, error: { code: -32601 } });
    await press("All courses");
    fromHost({ method: "ui/notifications/host-context-changed", params: { theme: "light" } });
    expect(document.documentElement.dataset.theme).toBe("light");
  });
});
