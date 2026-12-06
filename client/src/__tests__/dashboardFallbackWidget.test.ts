import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { calculateProgressStats } from "../../../shared/progress.mjs";

// The dashboard view ui://academy/dashboard/1.0.1, the one academy_get_progress
// links without the study plan. A host may declare serverTools and openLinks and
// then answer neither request; 1.0.1 stops waiting for it. Two things are
// checked here: for a host that answers, it renders and sends what 1.0.0 does,
// and for one that does not, it says what the learner can do instead. The
// behaviour the two versions share is described case by case in
// dashboardWidget.test.ts.
//
// The view the tool links since, ui://academy/dashboard/1.0.2, is 1.0.1 with
// the actions of a course right under its headline: a host may show the card
// at a fixed height and cut off its end (Grok on Android). It sends what 1.0.1
// sends and shows the same nodes; the 1.0.1 cases below run against both.
const load = (file: string) => readFileSync(resolve(process.cwd(), `../server/academy/${file}`), "utf8");
const EARLIER = { html: load("dashboard-widget.html"), version: "1.0.0" };
const FALLBACK = { html: load("dashboard-fallback-widget.html"), version: "1.0.1" };
const COMPACT = { html: load("dashboard-compact-widget.html"), version: "1.0.2" };
// 1.0.2 with the study plan: the same timeouts, so the cases below run against it too.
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
const NOT_RUN = "The assistant has not answered. Ask it to show your progress in ";
const UNLISTED = "The assistant has not answered. Ask it to list the courses.";
const COURSE = "ai.mctl.academy/course";
const ADVICE = "ai.mctl.academy/recommendation";
const DASHBOARD = "https://academy.mctl.ai/dashboard?course=course-one";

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
  _meta: { ...(id ? { [COURSE]: { id, title } } : {}), ...(advice ? { [ADVICE]: advice } : {}) },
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
let mounted = FALLBACK;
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

const heading = () => document.querySelector("#view h1")?.textContent;
const page = () => document.getElementById("view")!.textContent!;
const status = () => document.getElementById("status")!.textContent;
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("#view button"));
const named = (b: HTMLButtonElement) => b.getAttribute("aria-label") ?? b.textContent!;
const button = (label: string) => buttons().find((candidate) => named(candidate) === label);
const press = async (label: string) => {
  const b = button(label);
  expect(b, `${label} in ${buttons().map(named).join(" | ")}`).toBeDefined();
  b!.click();
  await flush();
};
const calls = () => sent.filter((m) => m.method === "tools/call");
const links = () => sent.filter((m) => m.method === "ui/open-link");
const answer = async (message: Message, result: object) => {
  fromHost({ id: message.id, result });
  await flush();
};
const decline = async (message: Message) => {
  fromHost({ id: message.id, error: { code: -32000, message: "no" } });
  await flush();
};
const teardown = () => fromHost({ id: 999, method: "ui/resource-teardown", params: {} });
/** The addresses the card shows as text. */
const addresses = () => Array.from(document.querySelectorAll("#view .address")).map((a) => a.textContent);
const expectNoNumbers = () => {
  expect(page()).not.toMatch(/\d+%/);
  expect(page()).not.toMatch(/\d+\/\d+/);
};

async function onCourse(hostCapabilities?: object) {
  vi.useFakeTimers();
  await boot(hostCapabilities);
  input("course-one");
  deliver(progress());
}

function unmount() {
  teardown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
  mounted = FALLBACK;
}

afterEach(unmount);

// ---------------------------------------------------------------------------
// A host that answers: the same card and the same messages as 1.0.0.

type Snap = () => void;

/** What one version shows and sends at every point the scenario looks. */
async function trace(version: typeof FALLBACK, scenario: (snap: Snap) => Promise<void>) {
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
  ["not_found", () => deliver(toolError("not_found"))],
  ["another course than asked", () => deliver(progress("course-two"))],
  ["a cancelled call", () => fromHost({ method: "ui/notifications/tool-cancelled", params: {} })],
];

const SCENARIOS: [string, (snap: Snap) => Promise<void>][] = [
  [
    "a delivered course and its links, each opened by the host",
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
        await answer(sent.at(-1)!, {});
        snap();
      }
      await vi.advanceTimersByTimeAsync(60_000);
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
    "a host that never completes the handshake",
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
      await boot();
      input("course-one");
      deliver(progress());
      await press("All courses");
      await answer(calls()[0], many(13));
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
    },
  ],
  ...originating.map(([name, send]): [string, (snap: Snap) => Promise<void>] => [
    `${name} of the originating call`,
    async (snap) => {
      await boot();
      input("course-one");
      send();
      snap();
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

describe("dashboard view 1.0.1 with a host that answers", () => {
  it.each(SCENARIOS)("renders and sends what 1.0.0 does: %s", async (_, scenario) => {
    const before = await trace(EARLIER, scenario);
    const after = await trace(FALLBACK, scenario);
    expect(before.at(-1)!.sent.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Opening an Academy page.

// ---------------------------------------------------------------------------
// 1.0.2: the actions of a course first.

/** The frame with the children of each element in a fixed order: what is shown, not where. */
function unordered(frame: { theme: string; body: string; sent: Message[] }) {
  const doc = new DOMParser().parseFromString(frame.body, "text/html");
  const sort = (node: Element) => {
    const children = Array.from(node.children);
    children.forEach(sort);
    children.sort((a, b) => a.outerHTML.localeCompare(b.outerHTML));
    node.replaceChildren(...children);
  };
  sort(doc.body);
  return { ...frame, body: doc.body.innerHTML };
}

describe("dashboard view 1.0.2", () => {
  it.each(SCENARIOS)("shows the nodes and sends what 1.0.1 does: %s", async (_, scenario) => {
    const before = await trace(FALLBACK, scenario);
    const after = await trace(COMPACT, scenario);
    expect(before.at(-1)!.sent.length).toBeGreaterThan(0);
    expect(after.map(unordered)).toEqual(before.map(unordered));
  });

  it("puts the actions of a course right under the headline", async () => {
    const order = () =>
      Array.from(document.querySelectorAll("#view > *")).map(
        (n) => n.tagName.toLowerCase() + (n.className ? "." + n.className : ""),
      );
    mounted = COMPACT;
    await onCourse();
    expect(order()).toEqual([
      "h1",
      "div.headline",
      "div.actions",
      "dl",
      "ul",
      "div.next",
      "p.muted",
      "p.muted",
    ]);
    expect(
      Array.from(document.querySelectorAll("#view > .actions button")).map((b) => b.textContent),
    ).toEqual(["Refresh", "All courses", "Open progress in Academy", "Review mistakes in Academy"]);
    unmount();
    mounted = FALLBACK;
    await onCourse();
    expect(order().at(-1)).toBe("div.actions");
  });
});

describe.each([FALLBACK, COMPACT, PLANNED_COMPACT])("dashboard view $version: ui/open-link", (version) => {
  beforeEach(() => {
    mounted = version;
  });

  it("shows the address as text when the host never answers, and ignores a late answer", async () => {
    await onCourse();
    await press("Open progress in Academy");
    expect(links().at(-1)).toMatchObject({ params: { url: DASHBOARD } });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(addresses()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(addresses()).toEqual(["Open " + DASHBOARD]);
    // The address is text the learner can select, and the button stays.
    expect(document.querySelector("#view .address")!.tagName).toBe("SPAN");
    expect(mounted.html).toMatch(/\.address \{[^}]*\buser-select: text;/);
    expect(button("Open progress in Academy")).toBeDefined();
    const before = document.body.innerHTML;
    await answer(links().at(-1)!, { isError: true });
    await answer(links().at(-1)!, {});
    expect(document.body.innerHTML).toBe(before);
    // Asking again adds no second copy.
    await press("Open progress in Academy");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(addresses()).toEqual(["Open " + DASHBOARD]);
    expect(calls()).toHaveLength(0);
  });

  it("changes nothing when the host opens the page", async () => {
    await onCourse();
    const before = document.body.innerHTML;
    await press("Open progress in Academy");
    await answer(links().at(-1)!, {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(addresses()).toEqual([]);
    expect(document.body.innerHTML).toBe(before);
  });

  it("shows the address when the host refuses, with isError or a JSON-RPC error", async () => {
    await onCourse();
    await press("Review mistakes in Academy");
    await answer(links().at(-1)!, { isError: true });
    expect(addresses()).toEqual(["Open https://academy.mctl.ai/mistakes?course=course-one"]);
    await press("Practise this domain");
    await decline(links().at(-1)!);
    expect(addresses()).toContain("Open https://academy.mctl.ai/practice?course=course-one&domain=domain-2");
    expect(addresses()).toHaveLength(2);
  });

  it("shows nothing after teardown", async () => {
    await onCourse();
    await press("Open progress in Academy");
    teardown();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(addresses()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Calling a tool.

describe.each([FALLBACK, COMPACT, PLANNED_COMPACT])("dashboard view $version: tools/call", (version) => {
  beforeEach(() => {
    mounted = version;
  });

  it("asks the learner to ask the assistant when the host never runs a refresh", async () => {
    await onCourse();
    await press("Refresh");
    await vi.advanceTimersByTimeAsync(9_999);
    expect(status()).toBe("Loading…");
    await vi.advanceTimersByTimeAsync(1);
    expect(heading()).toBe(NOT_RUN + "<b>One</b>.");
    expectNoNumbers();
    // A late answer is not drawn.
    await answer(calls()[0], progress());
    expect(heading()).toBe(NOT_RUN + "<b>One</b>.");
    expect(calls()).toHaveLength(1);
  });

  it("names the listed course, and says the catalogue was not run", async () => {
    await onCourse();
    await press("All courses");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(heading()).toBe(UNLISTED);
    await press("Try again");
    await answer(calls()[1], catalog);
    await press("View progress: Two");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(heading()).toBe(NOT_RUN + "Two.");
    await press("All courses");
    expect(page()).toContain("No answer from the assistant");
    await press("Read progress for all 2 available courses");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page()).toContain(NOT_RUN + "<b>One</b>.");
    expect(calls()).toHaveLength(4);
  });

  it("keeps the earlier failure text for a refused or failed call", async () => {
    await onCourse();
    await press("Refresh");
    await decline(calls()[0]);
    expect(heading()).toBe(FAILED);
    await press("Try again");
    await answer(calls()[1], toolError("progress_unavailable"));
    expect(heading()).toBe(FAILED);
    await press("Try again");
    await answer(calls()[2], { structuredContent: { totalCorrect: "x" } });
    expect(heading()).toBe(FAILED);
    await press("All courses");
    await decline(calls()[3]);
    expect(heading()).toBe(FAILED);
    expectNoNumbers();
  });
});
