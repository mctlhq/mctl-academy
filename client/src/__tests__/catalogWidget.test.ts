import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// Every served version of the view: 1.1.0 is 1.0.0 restyled, so the same
// messages must give the same card and the same requests in both.
const VERSIONS = [
  ["1.0.0", "catalog-widget.html"],
  ["1.1.0", "catalog-branded-widget.html"],
] as const;
const readView = (file: string) => readFileSync(resolve(process.cwd(), "../server/academy", file), "utf8");
let html = "";

type Message = { jsonrpc: string; id?: number; method?: string; params?: unknown; result?: unknown };

const BUSY = "The request did not go through. The service may be busy: wait a minute, then try again.";
const entry = (id: string, title: string, available = true) => ({
  id,
  title,
  summary: `About ${title}`,
  available,
  publishedQuestionCount: available ? 3 : 0,
});
const catalog = { courses: [entry("course-one", "<b>One</b>"), entry("course-two", "Two", false)] };
const detail = {
  ...entry("course-one", "<b>One</b>"),
  domains: [{ id: "domain-1", title: "<i>Access</i>", weight: 60, publishedQuestionCount: 3 }],
  mock: { questionCount: 30, timeLimitMinutes: 60 },
};

const fromHost = (data: object, source: unknown = window.parent) =>
  window.dispatchEvent(
    new MessageEvent("message", { data: { jsonrpc: "2.0", ...data }, source: source as Window }),
  );

const deliver = (structuredContent: unknown, extra: object = {}) =>
  fromHost({ method: "ui/notifications/tool-result", params: { structuredContent, ...extra } });

async function boot(hostCapabilities: object = { serverTools: {}, openLinks: {} }) {
  const sent: Message[] = [];
  vi.spyOn(window, "postMessage").mockImplementation(((m: Message) => void sent.push(m)) as never);
  const doc = new DOMParser().parseFromString(html, "text/html");
  const script = doc.querySelector("script")!.textContent!;
  doc.querySelector("script")!.remove();
  document.body.replaceChildren(...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)));
  new Function(script)();
  fromHost({ id: sent[0].id, result: { hostCapabilities, hostContext: { theme: "dark" } } });
  await flushPromises();
  return sent;
}

const heading = () => document.querySelector("#view h1")?.textContent;
const page = () => document.getElementById("view")!.textContent!;
const status = () => document.getElementById("status")!.textContent;
const button = (label: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("#view button")).find(
    (b) => (b.getAttribute("aria-label") ?? b.textContent) === label,
  );
const calls = (sent: Message[]) => sent.filter((m) => m.method === "tools/call");
const answer = async (message: Message, result: object) => {
  fromHost({ id: message.id, result });
  await flushPromises();
};
const teardown = () => fromHost({ id: 999, method: "ui/resource-teardown", params: {} });

afterEach(() => {
  teardown();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(VERSIONS)("catalogue view %s", (_version, file) => {
  beforeAll(() => {
    html = readView(file);
  });

  it("performs the MCP Apps handshake", async () => {
    const sent = await boot();
    expect(sent[0]).toMatchObject({ method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    expect(sent[1]).toMatchObject({ method: "ui/notifications/initialized" });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("draws the catalogue, titles as text, without taking focus", async () => {
    await boot();
    deliver(catalog);
    expect(heading()).toBe("Practice courses");
    expect(page()).toContain("<b>One</b>");
    expect(page()).toContain("3 published questions");
    expect(page()).toContain("Coming soon");
    expect(document.querySelector("#view b")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("opens a course and goes back inside the card, with tool calls only", async () => {
    const sent = await boot();
    deliver(catalog);
    button("View course: <b>One</b>")!.click();
    expect(calls(sent)).toHaveLength(1);
    expect(calls(sent)[0].params).toEqual({ name: "academy_course", arguments: { courseId: "course-one" } });
    expect(button("View course: Two")!.disabled).toBe(true);
    await answer(calls(sent)[0], { structuredContent: detail });
    expect(heading()).toBe("<b>One</b>");
    expect(page()).toContain("<i>Access</i>");
    expect(page()).toContain("Weight 60%");
    expect(page()).toContain("Mock exam: 30 questions, 60 minutes.");
    expect(document.querySelector("#view i")).toBeNull();
    expect(document.activeElement).toBe(document.querySelector("#view h1"));
    button("All courses")!.click();
    expect(heading()).toBe("Practice courses");
    expect(calls(sent)).toHaveLength(1);
    expect(sent.some((m) => m.method === "ui/message")).toBe(false);
  });

  it("fetches the catalogue for a card that started on a course", async () => {
    const sent = await boot();
    deliver(detail);
    button("All courses")!.click();
    expect(calls(sent)[0].params).toEqual({ name: "academy_catalog", arguments: {} });
    await answer(calls(sent)[0], { structuredContent: catalog });
    expect(heading()).toBe("Practice courses");
  });

  it("offers no navigation when the host cannot call tools", async () => {
    await boot({});
    deliver(catalog);
    expect(document.querySelectorAll("#view button")).toHaveLength(0);
    expect(page()).toContain("Ask the assistant about a course");
    deliver(detail);
    expect(button("All courses")!).toBeDefined();
    teardown();
    await boot({});
    deliver(detail);
    expect(document.querySelectorAll("#view button")).toHaveLength(0);
  });

  it("shows a failed call as an error with retry and a way back", async () => {
    const sent = await boot();
    deliver(catalog);
    button("View course: <b>One</b>")!.click();
    fromHost({ id: calls(sent)[0].id, error: { code: -32000, message: "no" } });
    await flushPromises();
    expect(heading()).toBe(BUSY);
    button("Try again")!.click();
    await answer(calls(sent)[1], { isError: true, structuredContent: { error: { code: "not_found" } } });
    expect(heading()).toBe("That course was not found.");
    button("All courses")!.click();
    expect(heading()).toBe("Practice courses");
  });

  it("gives up on a call the host never answers", async () => {
    const sent = await boot();
    deliver(catalog);
    vi.useFakeTimers();
    button("View course: <b>One</b>")!.click();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(heading()).toBe(BUSY);
    await answer(calls(sent)[0], { structuredContent: detail });
    expect(heading()).toBe(BUSY);
  });

  it("never shows an unreadable result as an empty or partial catalogue", async () => {
    await boot();
    for (const bad of [
      undefined,
      {},
      { courses: "none" },
      { courses: [catalog.courses[0], { id: "course-two" }] },
      { courses: [{ ...catalog.courses[0], publishedQuestionCount: undefined }] },
      { courses: [{ ...catalog.courses[0], id: "../x" }] },
      { ...detail, domains: [{}] },
      { ...detail, mock: undefined },
    ]) {
      deliver(catalog);
      deliver(bad);
      expect(heading()).toBe("Courses could not be read.");
      expect(page()).not.toContain("published question");
    }
  });

  it("renders a later result only until the learner has navigated", async () => {
    const sent = await boot();
    deliver(detail);
    deliver(catalog);
    expect(heading()).toBe("Practice courses");
    button("View course: Two")!.click();
    // A host echoing the view's own call must not move or unfocus the card.
    deliver({ ...detail, title: "Echo" });
    fromHost({ method: "ui/notifications/tool-cancelled", params: {} });
    expect(heading()).toBe("Practice courses");
    await answer(calls(sent)[0], { structuredContent: { ...detail, id: "course-two", title: "Two" } });
    expect(heading()).toBe("Two");
    expect(document.activeElement).toBe(document.querySelector("#view h1"));
    deliver(catalog);
    expect(heading()).toBe("Two");
  });

  it("asks for a course once and then reuses it", async () => {
    const sent = await boot();
    deliver(catalog);
    button("View course: <b>One</b>")!.click();
    await answer(calls(sent)[0], { structuredContent: detail });
    button("All courses")!.click();
    button("View course: <b>One</b>")!.click();
    expect(heading()).toBe("<b>One</b>");
    expect(calls(sent)).toHaveLength(1);
  });

  it("shows a cancelled call as an error", async () => {
    await boot();
    fromHost({ method: "ui/notifications/tool-cancelled", params: {} });
    expect(heading()).toBe("The request was cancelled.");
  });

  it("ignores an answer that arrives after teardown", async () => {
    const sent = await boot();
    deliver(catalog);
    button("View course: <b>One</b>")!.click();
    teardown();
    await answer(calls(sent)[0], { structuredContent: detail });
    expect(heading()).toBe("Practice courses");
  });

  it("offers to load the courses when no result is delivered", async () => {
    vi.useFakeTimers();
    const sent = await boot();
    expect(button("Show courses")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    button("Show courses")!.click();
    expect(calls(sent)[0].params).toEqual({ name: "academy_catalog", arguments: {} });
    await answer(calls(sent)[0], { structuredContent: catalog });
    expect(heading()).toBe("Practice courses");
    teardown();
    const silent = await boot({});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(button("Show courses")).toBeUndefined();
    expect(calls(silent)).toHaveLength(0);
  });

  it("says so when the host never completes the handshake", async () => {
    vi.useFakeTimers();
    vi.spyOn(window, "postMessage").mockImplementation((() => {}) as never);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const script = doc.querySelector("script")!.textContent!;
    doc.querySelector("script")!.remove();
    document.body.replaceChildren(
      ...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)),
    );
    new Function(script)();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(status()).toContain("could not connect");
    expect(document.querySelectorAll("button")).toHaveLength(0);
  });

  it("announces status politely and uses native controls with headings", async () => {
    await boot();
    deliver(catalog);
    const live = document.getElementById("status")!;
    expect([live.getAttribute("role"), live.getAttribute("aria-live")]).toEqual(["status", "polite"]);
    expect(document.querySelectorAll("#view h1")).toHaveLength(1);
    expect(document.querySelectorAll("#view li h2")).toHaveLength(2);
    for (const b of document.querySelectorAll("#view button")) expect(b.getAttribute("type")).toBe("button");
  });

  it("rebuilds from the delivered result after a remount", async () => {
    await boot();
    deliver(detail);
    teardown();
    deliver(catalog);
    expect(heading()).toBe("<b>One</b>");
    await boot();
    expect(heading()).toBeUndefined();
    expect(status()).toBe("Waiting for the courses…");
    deliver(catalog);
    expect(heading()).toBe("Practice courses");
  });

  it("ignores messages that do not come from the host", async () => {
    await boot();
    fromHost({ method: "ui/notifications/tool-result", params: { structuredContent: catalog } }, null);
    expect(heading()).toBeUndefined();
  });

  it("asks the host to open only the Academy pages", async () => {
    const sent = await boot();
    deliver(detail);
    button("Open in Academy")!.click();
    expect(sent.at(-1)).toMatchObject({
      method: "ui/open-link",
      params: { url: "https://academy.mctl.ai/courses/course-one" },
    });
    teardown();
    await boot({ serverTools: {} });
    deliver(detail);
    expect(button("Open in Academy")).toBeUndefined();
  });

  it.each([
    ["isError", { result: { isError: true } }],
    ["a JSON-RPC error", { error: { code: -32000, message: "blocked" } }],
  ])("shows the address when the host refuses the link with %s", async (_, answer) => {
    const sent = await boot();
    deliver(detail);
    const link = button("Open in Academy")!;
    link.click();
    fromHost({ id: sent.at(-1)!.id, ...answer });
    await new Promise((resolve) => setTimeout(resolve));
    expect(link.textContent).toBe("Open https://academy.mctl.ai/courses/course-one");
  });

  it("follows a theme change and reports its size to the host", async () => {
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
    deliver(catalog);
    notify();
    expect(sent.some((m) => m.method === "ui/notifications/size-changed")).toBe(true);
    fromHost({ method: "ui/notifications/host-context-changed", params: { theme: "light" } });
    expect(document.documentElement.dataset.theme).toBe("light");
    vi.unstubAllGlobals();
  });

  it("recovers when the host answers the handshake late", async () => {
    vi.useFakeTimers();
    const sent: Message[] = [];
    vi.spyOn(window, "postMessage").mockImplementation(((m: Message) => void sent.push(m)) as never);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const script = doc.querySelector("script")!.textContent!;
    doc.querySelector("script")!.remove();
    document.body.replaceChildren(
      ...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)),
    );
    new Function(script)();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(status()).toContain("could not connect");
    fromHost({ id: sent[0].id, result: { hostCapabilities: { serverTools: {} } } });
    await vi.advanceTimersByTimeAsync(0);
    deliver(catalog);
    expect(heading()).toBe("Practice courses");
    expect(status()).toBe("");
  });

  const start = () => {
    vi.useFakeTimers();
    const sent: Message[] = [];
    vi.spyOn(window, "postMessage").mockImplementation(((m: Message) => void sent.push(m)) as never);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const script = doc.querySelector("script")!.textContent!;
    doc.querySelector("script")!.remove();
    document.body.replaceChildren(
      ...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)),
    );
    new Function(script)();
    return sent;
  };

  it("stops waiting when no result comes and the host offers no tool calls", async () => {
    const sent = start();
    fromHost({ id: sent[0].id, result: { hostCapabilities: {} } });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(status()).toContain("No courses were received");
    expect(document.querySelector("button")).toBeNull();
  });
});
