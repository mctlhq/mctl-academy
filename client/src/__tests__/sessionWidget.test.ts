import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// The session view of issue #708 (slice A5a) lives under tests/ and is registered nowhere in the server.
// sessionWidget2Practice.test.ts runs this whole file against view 2.0.0 (issue #711, A8a): the practice card of
// 2.0.0 must behave as 1.0.0 does, so only what is 1.0.0-specific is conditional on `SESSION_VIEW_FILE`.
const viewFile = process.env.SESSION_VIEW_FILE ?? "session-widget.html";
const isV2 = viewFile === "session-widget-2.0.0.html";
// sessionWidget11.test.ts runs this whole file against view 1.1.0 (issue #746): it behaves as
// 1.0.0 does, and also reads a successful result with a null snapshot as "no practice session is open".
const isV110 = viewFile === "session-widget-1.10.0.html";
const isV19 = isV110 || viewFile === "session-widget-1.9.0.html";
const isV18 = isV19 || viewFile === "session-widget-1.8.0.html";
const isV17 = isV18 || viewFile === "session-widget-1.7.0.html";
const isV16 = isV17 || viewFile === "session-widget-1.6.0.html";
const isV15 = isV16 || viewFile === "session-widget-1.5.0.html";
const isV14 = isV15 || viewFile === "session-widget-1.4.0.html";
const isV13 = isV14 || viewFile === "session-widget-1.3.0.html";
const isV11 = isV13 || viewFile === "session-widget-1.1.0.html" || viewFile === "session-widget-1.2.0.html";
const html = readFileSync(resolve(process.cwd(), "../tests/session-app", viewFile), "utf8");

// JSON.parse is typed any: the shape of a wire message is the test's own business.
type Loose = ReturnType<typeof JSON.parse>;
type Message = {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: Loose;
  result?: unknown;
  auto?: boolean;
};

const ANSWERABLE = "ai.mctl.academy/answerable";
const SID = "11111111-1111-4111-8111-111111111111";
const REV = "ab".repeat(32);
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LIVE = { [ANSWERABLE]: true };

const item = (n = 0) => ({
  position: n,
  questionId: `q-synth000000${n}`,
  questionRevision: REV,
  domainTitle: "First <i>domain</i>",
  stem: `Which \`setting${n}\` is <b>right</b>?`,
  options: [
    { id: "c", text: "Option C" },
    { id: "a", text: "Option A with `code`" },
    { id: "d", text: "Option D" },
    { id: "b", text: "Option B" },
  ],
});
const counts = (o: object = {}) => ({
  total: 3,
  answered: 0,
  correct: 0,
  skipped: 0,
  withdrawn: 0,
  remaining: 3,
  ...o,
});
const snapshot = (o: object = {}): Loose => ({
  sessionId: SID,
  mode: "practice",
  courseId: "course-one",
  domainId: null,
  filter: "remaining",
  status: "active",
  sessionVersion: 1,
  expiresAt: "2026-12-31T00:00:00.000Z",
  counts: counts(),
  currentItem: item(0),
  ...o,
});
const finished = (o: object = {}) =>
  snapshot({
    status: "finished",
    finishedReason: "completed",
    sessionVersion: 4,
    counts: counts({ answered: 3, correct: 2, remaining: 0 }),
    currentItem: null,
    ...o,
  });
const feedback = (o: object = {}): Loose => ({
  position: 0,
  questionId: "q-synth0000000",
  stem: "Which `setting0` is <b>right</b>?",
  options: ["c", "a", "d", "b"].map((id) => ({
    id,
    text: `Option ${id}`,
    explanation: `Because ${id} <u>so</u>`,
  })),
  selectedOptionId: "a",
  correct: false,
  correctOptionId: "b",
  sources: [{ title: "Synthetic source", url: "https://example.test/x", excerpt: "Synthetic excerpt" }],
  attemptedAt: "2026-12-10T12:00:00.000Z",
  ...o,
});
const submitOk = (o: object = {}) => ({
  structuredContent: {
    feedback: feedback(),
    snapshot: snapshot({
      sessionVersion: 2,
      counts: counts({ answered: 1, remaining: 2 }),
      currentItem: item(1),
    }),
    replayed: false,
    ...o,
  },
  _meta: LIVE,
});
const typedErr = (code: string, extra: object = {}, meta: object = LIVE) => ({
  isError: true,
  structuredContent: { error: { code }, ...extra },
  _meta: meta,
});

const fromHost = (data: object, source: unknown = window.parent) =>
  window.dispatchEvent(
    new MessageEvent("message", { data: { jsonrpc: "2.0", ...data }, source: source as Window }),
  );
const deliver = (structuredContent: unknown, meta: object | null = LIVE, extra: object = {}) =>
  fromHost({
    method: "ui/notifications/tool-result",
    params: { structuredContent, ...(meta ? { _meta: meta } : {}), ...extra },
  });

async function boot(hostCapabilities: object = { serverTools: {}, openLinks: {} }) {
  const sent: Message[] = [];
  // A tool call sent outside any DOM event is the card's own: the 1.5.0 recheck. The cases count the learner's.
  vi.spyOn(window, "postMessage").mockImplementation(((m: Message) => {
    if (m.method === "tools/call" && !window.event) m.auto = true;
    sent.push(m);
  }) as never);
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
const linkLine = () => document.getElementById("link")?.textContent;
const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("#view button"));
const button = (label: string) => buttons().find((b) => b.textContent === label);
const radios = () => Array.from(document.querySelectorAll<HTMLInputElement>("#view input[type=radio]"));
const calls = (sent: Message[]) => sent.filter((m) => m.method === "tools/call" && !m.auto);
const rechecks = (sent: Message[]) => sent.filter((m) => m.method === "tools/call" && m.auto);
const answer = async (message: Message, result: object) => {
  fromHost({ id: message.id, result });
  await flushPromises();
};
const fail = async (message: Message, error: object) => {
  fromHost({ id: message.id, error });
  await flushPromises();
};
const teardown = () => fromHost({ id: 999, method: "ui/resource-teardown", params: {} });
const choose = (id: string) =>
  radios()
    .find((r) => r.value === id)!
    .click();

/** A live card: delivered, then read through Continue. */
async function liveCard(snap: Loose = snapshot()) {
  const sent = await boot();
  deliver({ snapshot: snap });
  button("Continue")!.click();
  await answer(calls(sent)[0], { structuredContent: { snapshot: snap }, _meta: LIVE });
  return sent;
}

afterEach(() => {
  teardown();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("session view: handshake and delivery", () => {
  it("performs the MCP Apps handshake and calls nothing on mount", async () => {
    const sent = await boot();
    expect(sent[0]).toMatchObject({ method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    expect(sent[1]).toMatchObject({ method: "ui/notifications/initialized" });
    expect(document.documentElement.dataset.theme).toBe("dark");
    deliver({ snapshot: snapshot() });
    expect(calls(sent)).toHaveLength(0);
  });

  it("never calls ui/message, ui/update-model-context or storage, whatever the learner does", async () => {
    const getItem = vi.spyOn(Storage.prototype, "getItem");
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], submitOk());
    button("Next")!.click();
    expect(sent.some((m) => m.method === "ui/message" || m.method === "ui/update-model-context")).toBe(false);
    expect(getItem).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(document.cookie).toBe("");
  });

  it("draws stems, options and domain as text nodes with only code spans", async () => {
    await boot();
    deliver({ snapshot: snapshot() }, {});
    expect(page()).toContain("<b>right</b>");
    expect(page()).toContain("First <i>domain</i>");
    expect(document.querySelector("#view b, #view i")).toBeNull();
    expect(Array.from(document.querySelectorAll("#view code")).map((c) => c.textContent)).toEqual([
      "setting0",
      "code",
    ]);
  });

  it("shows an unreadable delivered result as unreadable, never as a finished or empty session", async () => {
    await boot();
    const bad = [
      undefined,
      {},
      { snapshot: {} },
      { snapshot: snapshot({ counts: { total: 1 } }) },
      { snapshot: snapshot({ currentItem: null }) },
      { snapshot: finished({ currentItem: item(0) }) },
      { snapshot: snapshot({ sessionVersion: 0 }) },
      { snapshot: snapshot({ currentItem: { ...item(0), options: [item(0).options[0]] } }) },
      { snapshot: snapshot({ courseId: "../x" }) },
    ];
    for (const data of bad) {
      deliver(data);
      expect(heading()).toBe("The practice session could not be read.");
      expect(page()).not.toContain("Practice complete");
      expect(page()).not.toContain("Answered");
      expect(buttons()).toHaveLength(0);
    }
  });
});

describe("T0: the answerable flag", () => {
  const forms: Array<[string, object | null]> = [
    ["absent", {}],
    ["false", { [ANSWERABLE]: false }],
    ["a string", { [ANSWERABLE]: "true" }],
    ["a number", { [ANSWERABLE]: 1 }],
    ["stripped _meta", null],
  ];
  for (const [name, meta] of forms) {
    it(`${name}: a read-only card with no radio, Start, Skip, End or Continue`, async () => {
      const sent = await boot();
      deliver({ snapshot: snapshot() }, meta);
      expect(page()).toContain("Which setting0 is <b>right</b>?");
      expect(radios()).toHaveLength(0);
      for (const label of ["Start practice", "Skip", "End session", "Check answer", "Continue"]) {
        expect(button(label)).toBeUndefined();
      }
      expect(button("Open practice in Academy")).toBeDefined();
      deliver({ error: { code: "not_found" } }, meta, { isError: true });
      expect(button("Start practice")).toBeUndefined();
      expect(calls(sent)).toHaveLength(0);
    });
  }

  // The card with no session is the one place a write could be started, so its gate is tested with a
  // valid course in the metadata: only the flag may decide, never the course.
  for (const [name, flag] of [
    ["absent", {}],
    ["false", { [ANSWERABLE]: false }],
    ["a string", { [ANSWERABLE]: "true" }],
    ["a number", { [ANSWERABLE]: 1 }],
  ] as Array<[string, object]>) {
    it(`${name}, with a valid course: no Start, and a stale Start button starts nothing`, async () => {
      const sent = await boot();
      const course = { "ai.mctl.academy/course": { id: "course-one", title: "C" } };
      deliver({ error: { code: "not_found" } }, { ...LIVE, ...course }, { isError: true });
      const staleStart = button("Start practice")!;
      expect(staleStart).toBeDefined();
      deliver({ error: { code: "not_found" } }, { ...flag, ...course }, { isError: true });
      expect(button("Start practice")).toBeUndefined();
      expect(buttons().map((b) => b.textContent)).not.toContain("Start practice");
      // A reference taken while the card was answerable still reaches start(): the guard inside decides.
      staleStart.click();
      expect(calls(sent)).toHaveLength(0);
    });
  }

  it("exactly true: Continue, then radios; and Start on no session", async () => {
    const sent = await boot();
    deliver(
      { error: { code: "not_found" } },
      { ...LIVE, "ai.mctl.academy/course": { id: "course-one", title: "C" } },
      { isError: true },
    );
    expect(button("Start practice")).toBeDefined();
    deliver({ snapshot: snapshot() });
    expect(radios()).toHaveLength(0);
    button("Continue")!.click();
    await answer(calls(sent)[0], { structuredContent: { snapshot: snapshot() }, _meta: LIVE });
    expect(radios()).toHaveLength(4);
    expect(radios().every((r) => !r.disabled)).toBe(true);
  });

  it("a later result that drops the flag makes the card read-only again", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], {
      structuredContent: submitOk().structuredContent,
    });
    button("Next")!.click();
    expect(radios()).toHaveLength(0);
    expect(button("Skip")).toBeUndefined();
  });
});

// ChatGPT renders no view for a result with isError, so /mcp/me answers "no open session of the course" as a result
// with `snapshot: null`. Controls: drop the `none` branch of fromDelivered, or the null branch of getSpec's ok.
describe.runIf(isV11)("1.1.0: no open session, delivered or read, as a result", () => {
  const course = { "ai.mctl.academy/course": { id: "course-one", title: "C" } };

  it("a delivered null snapshot is the card with no session, and Start starts the course", async () => {
    const sent = await boot();
    deliver({ snapshot: null }, { ...LIVE, ...course });
    expect(page()).toContain("No practice session is open.");
    button("Start practice")!.click();
    await flushPromises();
    const [start] = calls(sent);
    expect(start.params.name).toBe("academy_start_session");
    expect(start.params.arguments.courseId).toBe("course-one");
  });

  it("without the answerable flag it is read-only: no Start", async () => {
    const sent = await boot();
    deliver({ snapshot: null }, course);
    expect(page()).toContain("No practice session is open.");
    expect(button("Start practice")).toBeUndefined();
    expect(calls(sent)).toHaveLength(0);
  });

  it("a Reload by course that finds no session shows the card with no session, not an unreadable one", async () => {
    const sent = await boot();
    deliver({ snapshot: null }, { ...LIVE, ...course });
    button("Start practice")!.click();
    await fail(calls(sent)[0], { code: -32603, message: "lost" });
    button("Reload")!.click();
    await flushPromises();
    const read = calls(sent)[1];
    expect(read.params.name).toBe("academy_get_session");
    expect(read.params.arguments).toEqual({ courseId: "course-one" });
    await answer(read, { structuredContent: { snapshot: null }, _meta: { ...LIVE, ...course } });
    expect(page()).toContain("No practice session is open.");
    // The live status says the read is over. Control: drop say() from getSpec's null branch.
    expect(status()).toBe("No practice session is open.");
    expect(button("Start practice")).toBeDefined();
  });

  // A get by a course outside the pilot is not_found with no course key (and no flag): the card says practice is
  // not available, not that no session is open. Control: drop the courseId test from fromDelivered's notice.
  it("a delivered not_found with no course key says practice is not available, with no Start", async () => {
    const sent = await boot();
    deliver({ error: { code: "not_found" } }, {}, { isError: true });
    expect(page()).toContain("Practice is not available for this course.");
    expect(page()).not.toContain("No practice session is open.");
    expect(button("Start practice")).toBeUndefined();
    deliver({ error: { code: "not_found" } }, course, { isError: true });
    // 1.3.0 reads an error that keeps the course key as a gone session (its own cases below).
    expect(page()).toContain(
      isV13 ? "That practice session no longer exists." : "No practice session is open.",
    );
    expect(calls(sent)).toHaveLength(0);
  });
});

// 1.3.0: since 1.1.0 a lookup by the pilot course with no session is a null snapshot, so a delivered not_found error
// that keeps the course key comes from an unknown session id: that session is gone, which is not "no session is open".
// Control: pass "No practice session is open." for every not_found in fromDelivered.
describe.runIf(isV13)("1.3.0: a delivered not_found reads by its course key", () => {
  const course = { "ai.mctl.academy/course": { id: "course-one", title: "C" } };

  it("with the course key: the session no longer exists, and Start starts the course", async () => {
    const sent = await boot();
    deliver({ error: { code: "not_found" } }, { ...LIVE, ...course }, { isError: true });
    expect(page()).toContain("That practice session no longer exists.");
    expect(page()).not.toContain("No practice session is open.");
    button("Start practice")!.click();
    await flushPromises();
    expect(calls(sent)[0].params.name).toBe("academy_start_session");
    expect(calls(sent)[0].params.arguments.courseId).toBe("course-one");
  });

  it("without it: practice is not available, with no Start; a null snapshot is still no open session", async () => {
    const sent = await boot();
    deliver({ error: { code: "not_found" } }, {}, { isError: true });
    expect(page()).toContain("Practice is not available for this course.");
    expect(button("Start practice")).toBeUndefined();
    // A null snapshot without the course key reads as 1.2.0 did. Control: let `none` win over the course key.
    deliver({ snapshot: null }, LIVE);
    expect(page()).toContain("Practice is not available for this course.");
    deliver({ snapshot: null }, { ...LIVE, ...course });
    expect(page()).toContain("No practice session is open.");
    expect(calls(sent)).toHaveLength(0);
  });

  it("while Start is in flight the card says it is starting, not that no session is open", async () => {
    const sent = await boot();
    deliver({ error: { code: "not_found" } }, { ...LIVE, ...course }, { isError: true });
    button("Start practice")!.click();
    // Control: drop WORKING[S.flight] from emptyNodes.
    expect(page()).toContain("Starting practice…");
    expect(page()).not.toContain("No practice session is open.");
    expect(calls(sent)).toHaveLength(1);
  });
});

// 1.4.0: Back on the results list. Control: drop the Back button from summaryNodes.
describe.runIf(isV14)("1.4.0: Back returns from the results list to the summary", () => {
  it("after a failed More results, Back drops its retry: no Try again, Show results starts at page 0", async () => {
    const sent = await boot();
    deliver({ snapshot: finished() });
    button("Show results")!.click();
    const summary = {
      ...finished(),
      finishedAt: "2026-12-10T12:00:00.000Z",
      score: { correct: 2, denominator: 3 },
    };
    delete (summary as { currentItem?: unknown }).currentItem;
    const items = [{ position: 0, questionId: "q-synth0000000", status: "skipped" }];
    await answer(calls(sent)[0], { structuredContent: { summary, items, nextCursor: 10 } });
    button("More results")!.click();
    await answer(calls(sent)[1], { structuredContent: { summary: { sessionId: SID }, items: [] } });
    expect(button("Try again")).toBeDefined();
    // Control: keep S.retry in hideResults.
    button("Back")!.click();
    expect(button("Try again")).toBeUndefined();
    expect(page()).not.toContain("That could not be read");
    button("Show results")!.click();
    expect(calls(sent)[2].params.arguments).toEqual({ sessionId: SID, cursor: 0, limit: 10 });
  });

  it("hides the list without a tool call, and Show results fetches it again", async () => {
    const sent = await boot();
    deliver({ snapshot: finished() });
    expect(button("Back")).toBeUndefined();
    button("Show results")!.click();
    const summary = {
      ...finished(),
      finishedAt: "2026-12-10T12:00:00.000Z",
      score: { correct: 2, denominator: 3 },
    };
    delete (summary as { currentItem?: unknown }).currentItem;
    const items = [{ position: 0, questionId: "q-synth0000000", status: "skipped" }];
    await answer(calls(sent)[0], { structuredContent: { summary, items, nextCursor: null } });
    expect(document.querySelectorAll("#view li")).toHaveLength(1);
    expect(button("Show results")).toBeUndefined();
    button("Back")!.click();
    expect(calls(sent)).toHaveLength(1);
    expect(document.querySelectorAll("#view li")).toHaveLength(0);
    expect(button("Back")).toBeUndefined();
    expect(page()).toContain("Answered 3 of 3");
    button("Show results")!.click();
    expect(calls(sent)).toHaveLength(2);
    expect(calls(sent)[1].params.arguments).toEqual({ sessionId: SID, cursor: 0, limit: 10 });
  });
});

// 1.4.0: a source is a link to its https page. Control: render every source as plain text (sourceNodes).
describe.runIf(isV14)("1.4.0: feedback sources link to their page", () => {
  const sources = [
    { title: "Https source", url: "https://example.test/doc" },
    { title: "Http source", url: "http://example.test/plain" },
    { title: "No address", url: "not a url" },
  ];

  it("with openLinks: an https source opens through the host; others stay text", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], submitOk({ feedback: feedback({ sources }) }));
    const links = Array.from(document.querySelectorAll<HTMLButtonElement>("#view button.src"));
    expect(links.map((a) => a.textContent)).toEqual(["Https source"]);
    // No anchor at all: nothing the browser could open around the host (middle-click, new tab, drag).
    expect(document.querySelector("#view a[href]")).toBeNull();
    // Only an https address is used at all: another scheme leaves the title alone.
    expect(page()).toContain("Http source");
    expect(page()).not.toContain("http://example.test/plain");
    links[0].click();
    const open = sent.find((m) => m.method === "ui/open-link")!;
    expect(open.params).toEqual({ url: "https://example.test/doc" });
    // A refused link leaves its address to copy.
    await answer(open, { isError: true });
    // Up to 1.6.0 the address replaces the link; since 1.7.0 its own line says it and the link stays.
    expect(document.querySelector("#view button.src") === null).toBe(!isV17);
    expect(isV17 ? linkLine() : page()).toContain("https://example.test/doc");
  });

  it("without openLinks: no link, the address is shown", async () => {
    const sent = await boot({ serverTools: {} });
    deliver({ snapshot: snapshot() });
    button("Continue")!.click();
    await answer(calls(sent)[0], { structuredContent: { snapshot: snapshot() }, _meta: LIVE });
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], submitOk({ feedback: feedback({ sources }) }));
    expect(document.querySelector("#view a, #view button.src")).toBeNull();
    expect(page()).toContain("https://example.test/doc");
    expect(sent.find((m) => m.method === "ui/open-link")).toBeUndefined();
  });
});

describe("T2: no call without activation", () => {
  it("select alone submits nothing; one activation is one call; one in flight", async () => {
    const sent = await liveCard();
    expect(calls(sent)).toHaveLength(1);
    expect(button("Check answer")!.disabled).toBe(true);
    choose("a");
    expect(calls(sent)).toHaveLength(1);
    expect(button("Check answer")!.disabled).toBe(false);
    const check = button("Check answer")!;
    check.click();
    check.click();
    button("Skip")?.click();
    expect(calls(sent)).toHaveLength(2);
    expect(calls(sent)[1].params.name).toBe("academy_submit_answer");
    expect(calls(sent)[1].params.arguments).toEqual({
      sessionId: SID,
      expectedSessionVersion: 1,
      questionId: "q-synth0000000",
      questionRevision: REV,
      action: "answer",
      optionId: "a",
      idempotencyKey: expect.stringMatching(UUID_V4),
    });
    expect(buttons().every((b) => b.disabled)).toBe(true);
    expect(radios().every((r) => r.disabled)).toBe(true);
    expect(status()).toBe("Checking your answer…");
  });

  it("changing the choice before the check changes nothing on the wire", async () => {
    const sent = await liveCard();
    choose("a");
    choose("d");
    expect(calls(sent)).toHaveLength(1);
    button("Check answer")!.click();
    expect(calls(sent)[1].params.arguments.optionId).toBe("d");
  });

  it("passes a view receipt back only when the result carried one", async () => {
    const sent = await boot();
    deliver({ snapshot: snapshot() });
    button("Continue")!.click();
    await answer(calls(sent)[0], {
      structuredContent: { snapshot: snapshot() },
      _meta: { ...LIVE, "ai.mctl.academy/viewReceipt": "receipt-1" },
    });
    choose("a");
    button("Check answer")!.click();
    expect(calls(sent)[1].params.arguments.viewReceipt).toBe("receipt-1");
    const plain = await liveCard();
    choose("a");
    button("Check answer")!.click();
    expect(Object.keys(calls(plain)[1].params.arguments)).not.toContain("viewReceipt");
  });

  it("Skip is its own button with its own call and no option", async () => {
    const sent = await liveCard();
    choose("a");
    button("Skip")!.click();
    expect(calls(sent)[1].params.arguments).toMatchObject({
      action: "skip",
      idempotencyKey: expect.any(String),
    });
    expect(calls(sent)[1].params.arguments).not.toHaveProperty("optionId");
    await answer(
      calls(sent)[1],
      submitOk({ feedback: { position: 0, questionId: "q-synth0000000", status: "skipped" } }),
    );
    expect(heading()).toBe("Skipped");
  });

  it("Skip needs no choice: with nothing selected it still sends one skip call", async () => {
    const sent = await liveCard();
    button("Skip")!.click();
    expect(calls(sent)).toHaveLength(2);
    expect(calls(sent)[1].params.arguments).toMatchObject({
      action: "skip",
      idempotencyKey: expect.any(String),
    });
    expect(calls(sent)[1].params.arguments).not.toHaveProperty("optionId");
    await answer(
      calls(sent)[1],
      submitOk({ feedback: { position: 0, questionId: "q-synth0000000", status: "skipped" } }),
    );
    expect(heading()).toBe("Skipped");
  });

  it("Check answer is disabled with nothing selected and sends nothing", async () => {
    const sent = await liveCard();
    expect(button("Check answer")!.disabled).toBe(true);
    button("Check answer")!.click();
    expect(calls(sent)).toHaveLength(1);
  });

  it("uses a fresh key for every confirmed choice", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], submitOk());
    button("Next")!.click();
    choose("b");
    button("Check answer")!.click();
    expect(calls(sent)[2].params.arguments.idempotencyKey).not.toBe(
      calls(sent)[1].params.arguments.idempotencyKey,
    );
    expect(calls(sent)[2].params.arguments.expectedSessionVersion).toBe(2);
  });
});

describe("feedback, summary and results", () => {
  it("shows the outcome, the explanations and the sources as text; Next makes no call", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], submitOk());
    expect(heading()).toBe("Not correct");
    expect(document.activeElement).toBe(document.querySelector("#view h1"));
    expect(status()).toBe("Answer recorded: not correct.");
    expect(page()).toContain("(your answer)");
    expect(page()).toContain("(correct answer)");
    expect(page()).toContain("Because a <u>so</u>");
    expect(page()).toContain("Synthetic source");
    expect(document.querySelector("#view u")).toBeNull();
    // 1.4.0 makes an https source a link (its own cases below); markup in the text is never one.
    expect(document.querySelectorAll("#view a")).toHaveLength(0);
    expect(document.querySelectorAll("#view button.src")).toHaveLength(isV14 ? 1 : 0);
    button("Next")!.click();
    expect(calls(sent)).toHaveLength(2);
    expect(page()).toContain("Which setting1 is <b>right</b>?");
    expect(radios().every((r) => !r.checked && !r.disabled)).toBe(true);
    expect(document.activeElement).toBe(document.querySelector("#view h1"));
  });

  it("says a changed question has no explanation, and a skip is a skip", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(
      calls(sent)[1],
      submitOk({
        feedback: {
          position: 0,
          questionId: "q-synth0000000",
          selectedOptionId: "a",
          correct: true,
          attemptedAt: "x",
          contentChanged: true,
        },
      }),
    );
    expect(heading()).toBe("Correct");
    expect(page()).toContain("changed after your answer");
    expect(page()).not.toContain("Because");
  });

  it("ends in a summary after the last answer, and results come one page per click", async () => {
    const last = snapshot({
      sessionVersion: 3,
      counts: counts({ answered: 2, remaining: 1 }),
      currentItem: item(2),
    });
    const sent = await liveCard(last);
    choose("b");
    button("Check answer")!.click();
    await answer(calls(sent)[1], {
      structuredContent: {
        feedback: feedback({ position: 2, questionId: "q-synth0000002", correct: true }),
        snapshot: finished(),
        replayed: false,
      },
      _meta: LIVE,
    });
    expect(heading()).toBe("Correct");
    button("See summary")!.click();
    expect(heading()).toBe("Practice complete");
    expect(page()).toContain("Answered 3 of 3, correct 2");
    expect(calls(sent)).toHaveLength(2);
    button("Show results")!.click();
    expect(calls(sent)[2].params).toEqual({
      name: "academy_session_results",
      arguments: { sessionId: SID, cursor: 0, limit: 10 },
    });
    const items = Array.from({ length: 10 }, (_, n) => ({
      position: n,
      questionId: `q-synth000000${n}`,
      status: "skipped",
    }));
    const summary = {
      ...finished(),
      currentItem: undefined,
      finishedAt: "2026-12-10T12:00:00.000Z",
      score: { correct: 2, denominator: 3 },
    };
    delete summary.currentItem;
    await answer(calls(sent)[2], { structuredContent: { summary, items, nextCursor: 10 } });
    expect(page()).toContain("Score: 2 of 3");
    expect(document.querySelectorAll("#view li")).toHaveLength(10);
    button("More results")!.click();
    expect(calls(sent)[3].params.arguments).toEqual({ sessionId: SID, cursor: 10, limit: 10 });
    await answer(calls(sent)[3], {
      structuredContent: {
        summary,
        items: [
          {
            position: 10,
            questionId: "q-synth0000010",
            correct: false,
            selectedOptionId: "a",
            contentChanged: true,
          },
        ],
        nextCursor: null,
      },
    });
    expect(document.querySelectorAll("#view li")).toHaveLength(11);
    expect(button("More results")).toBeUndefined();
    expect(page()).toContain("this question changed");
  });

  it("an unreadable results page is an error with a retry, never an empty list", async () => {
    const sent = await boot();
    deliver({ snapshot: finished() });
    button("Show results")!.click();
    await answer(calls(sent)[0], { structuredContent: { summary: { sessionId: SID }, items: [] } });
    expect(page()).toContain("That could not be read");
    expect(page()).not.toContain("No items");
    expect(button("Try again")).toBeDefined();
  });

  it("ends a session only after a second activation", async () => {
    const sent = await liveCard();
    button("End session")!.click();
    expect(calls(sent)).toHaveLength(1);
    expect(page()).toContain("End this session?");
    button("Keep practising")!.click();
    expect(calls(sent)).toHaveLength(1);
    button("End session")!.click();
    button("Yes, end session")!.click();
    expect(calls(sent)[1].params).toEqual({
      name: "academy_finish_session",
      arguments: { sessionId: SID, expectedSessionVersion: 1 },
    });
    await answer(calls(sent)[1], {
      structuredContent: { snapshot: finished({ finishedReason: "ended_by_learner" }) },
      _meta: LIVE,
    });
    expect(heading()).toBe("Practice ended");
  });

  it("explains a blocked session and offers End session only", async () => {
    await boot();
    const sent = await boot();
    deliver({ snapshot: snapshot({ blocked: "all_remaining_withdrawn", currentItem: null }) });
    button("Continue")!.click();
    await answer(calls(sent)[0], {
      structuredContent: { snapshot: snapshot({ blocked: "all_remaining_withdrawn", currentItem: null }) },
      _meta: LIVE,
    });
    expect(page()).toContain("no longer available");
    expect(radios()).toHaveLength(0);
    expect(button("End session")).toBeDefined();
    expect(button("Skip")).toBeUndefined();
  });

  it("starts a practice session with a key and no other option", async () => {
    const sent = await boot();
    deliver(
      { error: { code: "not_found" } },
      { ...LIVE, "ai.mctl.academy/course": { id: "course-one", title: "C" } },
      { isError: true },
    );
    button("Start practice")!.click();
    expect(calls(sent)[0].params).toEqual({
      name: "academy_start_session",
      arguments: { courseId: "course-one", idempotencyKey: expect.stringMatching(UUID_V4) },
    });
    await answer(calls(sent)[0], {
      structuredContent: { snapshot: snapshot(), resumed: false },
      _meta: LIVE,
    });
    expect(radios()).toHaveLength(4);
  });

  // Under 2.0.0 a practice-shaped snapshot that says mock_exam is unreadable instead (mockSessionWidget.test.ts).
  it.skipIf(isV2)("mock exam sessions are never practised in the card", async () => {
    await boot();
    deliver({ snapshot: snapshot({ mode: "mock_exam" }) });
    expect(page()).toContain("continues on the web");
    expect(radios()).toHaveLength(0);
    expect(button("Continue")).toBeUndefined();
  });
});

describe("T4: retry after a timeout", () => {
  it("reuses the key and the payload, and ignores the late original answer", async () => {
    const sent = await liveCard();
    vi.useFakeTimers();
    choose("a");
    button("Check answer")!.click();
    // A host structured-clones the message it carries: keep a copy of what was sent, not the live object.
    const firstSent = JSON.parse(JSON.stringify(calls(sent)[1].params));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page()).toContain("could not confirm");
    expect(page()).not.toContain("recorded: ");
    expect(heading()).toBe("Practice question");
    expect(radios().every((r) => r.disabled)).toBe(true);
    expect(calls(sent)).toHaveLength(2);
    button("Retry")!.click();
    expect(calls(sent)).toHaveLength(3);
    expect(JSON.parse(JSON.stringify(calls(sent)[2].params))).toEqual(firstSent);
    // Nor may sending it again have rewritten the first message after the fact.
    expect(calls(sent)[1].params).toEqual(firstSent);
    // The original answer arrives late: it must not move the card.
    await answer(calls(sent)[1], submitOk());
    expect(heading()).toBe("Practice question");
    await answer(calls(sent)[2], submitOk({ replayed: true }));
    expect(heading()).toBe("Not correct");
  });

  for (const [name, reply] of [
    ["a JSON-RPC error", { error: { code: -32000, message: "no" } }],
    ["a busy server", { result: typedErr("session_busy") }],
    ["an unavailable store", { result: typedErr("temporarily_unavailable") }],
    ["an unreadable result", { result: { structuredContent: { feedback: { position: 0 } } } }],
    ["a result with no body", { result: {} }],
    [
      "feedback for another question",
      { result: submitOk({ feedback: feedback({ questionId: "q-synth0000009" }) }) },
    ],
    [
      "a snapshot of another session",
      { result: submitOk({ snapshot: snapshot({ sessionId: "22222222-2222-4222-8222-222222222222" }) }) },
    ],
  ] as Array<[string, Loose]>) {
    it(`${name} is unknown, never recorded; Reload reads and sends nothing`, async () => {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      const key = calls(sent)[1].params.arguments.idempotencyKey;
      fromHost({ id: calls(sent)[1].id, ...reply });
      await flushPromises();
      expect(page()).toContain("could not confirm");
      expect(page()).not.toContain("Not correct");
      expect(button("Retry")).toBeDefined();
      button("Reload")!.click();
      expect(calls(sent)[2].params).toEqual({ name: "academy_get_session", arguments: { sessionId: SID } });
      expect(JSON.stringify(calls(sent)[2])).not.toContain(key);
    });
  }
});

describe("load: a 429 is shown as service busy and never retried by the card", () => {
  const forms: Array<[string, Loose]> = [
    ["a JSON-RPC error code 429", { error: { code: 429, message: "x" } }],
    ["a status in the error data", { error: { code: -32000, message: "x", data: { status: 429 } } }],
    ["an error message with the status", { error: { code: -32000, message: "HTTP 429 Too Many Requests" } }],
    ["a rate limit message", { error: { code: -32000, message: "Rate limit exceeded" } }],
    [
      "a failed result with only text",
      {
        result: {
          isError: true,
          content: [{ type: "text", text: "Too many requests. Please try again later." }],
        },
      },
    ],
  ];
  for (const [name, reply] of forms) {
    it(`${name}: service busy, nothing recorded, one manual Try again with the same key`, async () => {
      const sent = await liveCard();
      // Fake timers before the click, so a timer the busy path schedules is one the clock below advances.
      vi.useFakeTimers();
      choose("a");
      button("Check answer")!.click();
      const firstSent = JSON.parse(JSON.stringify(calls(sent)[1].params));
      if (reply.error) await fail(calls(sent)[1], reply.error);
      else await answer(calls(sent)[1], reply.result);
      expect(page()).toContain("The service is busy");
      expect(page()).toContain("Nothing was recorded");
      expect(page()).not.toContain("could not confirm");
      expect(page()).not.toContain("may or may not");
      expect(status()).toContain("busy");
      expect(button("Retry")).toBeUndefined();
      expect(radios().every((r) => r.disabled)).toBe(true);
      // Never retried automatically: time passing sends nothing.
      await vi.advanceTimersByTimeAsync(120_000);
      expect(calls(sent)).toHaveLength(2);
      button("Try again")!.click();
      expect(calls(sent)).toHaveLength(3);
      expect(JSON.parse(JSON.stringify(calls(sent)[2].params))).toEqual(firstSent);
      await answer(calls(sent)[2], submitOk());
      expect(heading()).toBe("Not correct");
    });
  }

  it("a busy read or start is a busy card, and a typed refusal is not mistaken for it", async () => {
    const sent = await boot();
    deliver({ snapshot: snapshot() });
    button("Continue")!.click();
    await fail(calls(sent)[0], { code: 429, message: "x" });
    expect(page()).toContain("The service is busy");
    expect(calls(sent)).toHaveLength(1);
    button("Try again")!.click();
    expect(calls(sent)[1].params).toEqual(calls(sent)[0].params);
    await answer(calls(sent)[1], typedErr("daily_limit_reached"));
    expect(page()).not.toContain("The service is busy");
    expect(page()).toContain("Nothing was recorded");
  });

  it("a busy card does not keep its Try again once a later answer is a typed refusal", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await fail(calls(sent)[1], { code: 429, message: "x" });
    button("Try again")!.click();
    await answer(calls(sent)[2], typedErr("unknown_option"));
    expect(page()).toContain("The server refused this request");
    expect(button("Try again")).toBeUndefined();
    expect(button("Continue")).toBeDefined();
    expect(calls(sent)).toHaveLength(3);
  });

  it("a lost send, then a retry refused with a 429, is still unknown: Retry and Reload stay", async () => {
    const sent = await liveCard();
    // Fake timers before the first click, so a timer the unknown-busy path schedules is one the clock advances.
    vi.useFakeTimers();
    choose("a");
    button("Check answer")!.click();
    const firstSent = JSON.parse(JSON.stringify(calls(sent)[1].params));
    await fail(calls(sent)[1], { code: -32000, message: "connection reset" });
    expect(page()).toContain("could not confirm");
    button("Retry")!.click();
    await fail(calls(sent)[2], { code: 429, message: "x" });
    expect(page()).toContain("The service is busy");
    expect(page()).toContain("may or may not be recorded");
    expect(page()).not.toContain("Nothing was recorded");
    expect(button("Try again")).toBeUndefined();
    expect(radios().every((r) => r.disabled)).toBe(true);
    // Never retried automatically, whatever the clock does.
    await vi.advanceTimersByTimeAsync(300_000);
    expect(calls(sent)).toHaveLength(3);
    // Reload still reads and sends nothing that records.
    button("Reload")!.click();
    expect(calls(sent)[3].params).toEqual({ name: "academy_get_session", arguments: { sessionId: SID } });
    await answer(calls(sent)[3], { structuredContent: { snapshot: snapshot() }, _meta: LIVE });
    // Retry again after another unknown: the same key and payload as the first try.
    choose("a");
    button("Check answer")!.click();
    await fail(calls(sent)[4], { code: -32000, message: "connection reset" });
    button("Retry")!.click();
    await fail(calls(sent)[5], { code: 429, message: "x" });
    button("Retry")!.click();
    expect(calls(sent)[6].params).toEqual(calls(sent)[4].params);
    expect(calls(sent)[4].params.arguments.idempotencyKey).not.toBe(firstSent.arguments.idempotencyKey);
    await answer(calls(sent)[6], submitOk({ replayed: true }));
    expect(heading()).toBe("Not correct");
  });

  const lostKinds: Array<[string, (sent: Message[]) => void]> = [
    [
      "Skip",
      () => {
        button("Skip")!.click();
      },
    ],
    [
      "End session",
      () => {
        button("End session")!.click();
        button("Yes, end session")!.click();
      },
    ],
  ];
  for (const [name, act] of lostKinds) {
    it(`a lost ${name}, then a retry refused with a 429, is still unknown and never resent by the clock`, async () => {
      const sent = await liveCard();
      vi.useFakeTimers();
      act(sent);
      await fail(calls(sent)[1], { code: -32000, message: "connection reset" });
      expect(page()).toContain("could not confirm");
      button("Retry")!.click();
      expect(calls(sent)[2].params).toEqual(calls(sent)[1].params);
      await fail(calls(sent)[2], { code: 429, message: "x" });
      expect(page()).toContain("may or may not be recorded");
      expect(page()).not.toContain("Nothing was recorded");
      expect(button("Try again")).toBeUndefined();
      expect(button("Retry")).toBeDefined();
      expect(button("Reload")).toBeDefined();
      await vi.advanceTimersByTimeAsync(300_000);
      expect(calls(sent)).toHaveLength(3);
    });
  }

  // A8a task 5 review round 3 (R3-spec-2): in 2.0.0 a read never settles a write, for every retryable write, a
  // practice submit included. A lost submit followed by a Reload that fails (lost, busy or refused) stays unknown:
  // answering stays off, the notice is the unsure one, and Retry resends the first try. This is a deliberate
  // difference from 1.0.0, whose perform() clears the unknown write before any read: there the lost Reload is a
  // plain unreadable read, and the submit can no longer be retried with its first key. Control (scratch copy of 2.0.0): perform() clearing
  // S.unknown before a read again.
  const failedReloads: Array<[string, (m: Message) => Promise<void>]> = [
    ["lost", (m) => fail(m, { code: -32000, message: "connection reset" })],
    ["busy", (m) => fail(m, { code: 429, message: "x" })],
    ["refused", (m) => answer(m, typedErr("invalid_request"))],
  ];
  for (const [name, reloadFails] of failedReloads) {
    it(`a lost submit, then a ${name} Reload: ${isV2 ? "still unknown (2.0.0)" : "1.0.0 clears it"}`, async () => {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      const firstSent = JSON.parse(JSON.stringify(calls(sent)[1].params));
      await fail(calls(sent)[1], { code: -32000, message: "connection reset" });
      expect(page()).toContain("could not confirm");
      button("Reload")!.click();
      expect(calls(sent)[2].params).toEqual({ name: "academy_get_session", arguments: { sessionId: SID } });
      await reloadFails(calls(sent)[2]);
      if (!isV2) {
        // 1.0.0: the submit is forgotten. A lost read says nothing was changed, and the card offers only Try
        // again for the read, never a Retry of the submit.
        if (name === "lost") expect(page()).toContain("That could not be read. Nothing was changed.");
        expect(button("Retry")).toBeUndefined();
        return;
      }
      expect(page()).toContain("may or may not be recorded");
      expect(page()).not.toMatch(/Nothing was (recorded|changed)/);
      expect(radios().every((r) => r.disabled)).toBe(true);
      for (const label of ["Check answer", "Skip", "End session"])
        expect(button(label)?.disabled ?? true, label).toBe(true);
      expect(button("Reload")).toBeDefined();
      button("Retry")!.click();
      expect(calls(sent)).toHaveLength(4);
      expect(JSON.parse(JSON.stringify(calls(sent)[3].params))).toEqual(firstSent);
      await answer(calls(sent)[3], submitOk({ replayed: true }));
      expect(heading()).toBe("Not correct");
    });
  }

  it("a lost send, a retry, then a typed refusal leaves no stale Retry", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await fail(calls(sent)[1], { code: -32000, message: "connection reset" });
    button("Retry")!.click();
    await answer(calls(sent)[2], typedErr("unknown_option"));
    expect(page()).toContain("The server refused this request");
    expect(button("Retry")).toBeUndefined();
    expect(button("Try again")).toBeUndefined();
  });

  it("a 401 or 403 is still a reconnect, not a busy card", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await fail(calls(sent)[1], { code: 401, message: "HTTP 401: rate limit headers present" });
    expect(page()).not.toContain("The service is busy");
    expect(page()).not.toContain("Which setting0");
  });
});

describe("T5: typed conflicts replace the state and resend nothing", () => {
  const codes = [
    "version_conflict",
    "stale_item",
    "question_unavailable",
    "session_finished",
    "item_already_answered",
  ];
  for (const code of codes) {
    it(code, async () => {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      const moved =
        code === "session_finished" ? finished() : snapshot({ sessionVersion: 5, currentItem: item(2) });
      await answer(calls(sent)[1], typedErr(code, { snapshot: moved }));
      expect(calls(sent)).toHaveLength(2);
      expect(page()).toContain(code === "session_finished" ? "has ended" : "was not recorded");
      expect(status()).toBe(
        code === "session_finished"
          ? "This practice session has ended."
          : "The session moved on, so your choice was not recorded. Choose again.",
      );
      expect(document.activeElement).toBe(document.querySelector("#view h1"));
      if (code === "session_finished") {
        expect(radios()).toHaveLength(0);
        expect(heading()).toBe("Practice complete");
        return;
      }
      expect(page()).toContain("Which setting2");
      expect(radios().every((r) => !r.checked && !r.disabled)).toBe(true);
      expect(button("Check answer")!.disabled).toBe(true);
      choose("b");
      button("Check answer")!.click();
      const args = calls(sent)[2].params.arguments;
      expect(args.expectedSessionVersion).toBe(5);
      expect(args.questionId).toBe("q-synth0000002");
      expect(args.idempotencyKey).not.toBe(calls(sent)[1].params.arguments.idempotencyKey);
    });
  }

  it("a conflict without a readable snapshot is not a new state and offers a read", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], typedErr("version_conflict", { snapshot: { nope: true } }));
    expect(page()).toContain("could not confirm");
    expect(calls(sent)).toHaveLength(2);
  });

  it("another typed refusal records nothing and waits for a read", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], typedErr("unknown_option"));
    expect(page()).toContain("Nothing was recorded");
    expect(radios()).toHaveLength(0);
    button("Continue")!.click();
    expect(calls(sent)[2].params.name).toBe("academy_get_session");
  });
});

describe("T6: a remounted card with an old delivered result", () => {
  it("keeps every control off until Continue, and reads nothing on mount", async () => {
    const sent = await boot();
    deliver({ snapshot: snapshot({ counts: counts({ answered: 1 }), sessionVersion: 7 }) });
    expect(calls(sent)).toHaveLength(0);
    expect(radios()).toHaveLength(0);
    for (const label of ["Check answer", "Skip", "End session"]) expect(button(label)).toBeUndefined();
    expect(page()).toContain("may be out of date");
    button("Continue")!.click();
    expect(calls(sent)).toHaveLength(1);
    expect(calls(sent)[0].params).toEqual({ name: "academy_get_session", arguments: { sessionId: SID } });
    expect(button("Continue")!.disabled).toBe(true);
    expect(radios()).toHaveLength(0);
    await answer(calls(sent)[0], {
      structuredContent: { snapshot: snapshot({ sessionVersion: 9, currentItem: item(2) }) },
      _meta: LIVE,
    });
    expect(radios()).toHaveLength(4);
    choose("a");
    button("Check answer")!.click();
    expect(calls(sent)[1].params.arguments.expectedSessionVersion).toBe(9);
    expect(calls(sent)[1].params.arguments.questionId).toBe("q-synth0000002");
  });

  it("a host echo of the card's own call does not move it", async () => {
    const sent = await liveCard();
    choose("a");
    deliver({ snapshot: snapshot({ sessionVersion: 50, currentItem: item(2) }) });
    expect(calls(sent)).toHaveLength(1);
    expect(page()).toContain("Which setting0");
  });

  it("a newer delivered result replaces the card until the learner acts", async () => {
    await boot();
    deliver({ snapshot: snapshot() });
    deliver({ snapshot: snapshot({ currentItem: item(1) }) });
    expect(page()).toContain("Which setting1");
  });
});

describe("T7: refusals clear content", () => {
  const auth: Array<[string, Loose]> = [
    ["JSON-RPC 401", { error: { code: 401, message: "x" } }],
    ["JSON-RPC 403", { error: { code: 403, message: "x" } }],
    ["status in data", { error: { code: -32000, message: "x", data: { status: 401 } } }],
    ["message text", { error: { code: -32000, message: "HTTP 403 Forbidden" } }],
    ["typed unauthorized", { result: typedErr("unauthorized") }],
    ["typed insufficient_scope", { result: typedErr("insufficient_scope") }],
  ];
  for (const [name, reply] of auth) {
    it(`${name} removes all session content`, async () => {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      fromHost({ id: calls(sent)[1].id, ...reply });
      await flushPromises();
      expect(heading()).toBe("This view needs to be reconnected");
      expect(page()).not.toContain("setting0");
      expect(page()).not.toContain("Option");
      expect(page()).not.toContain("Answered");
      expect(buttons()).toHaveLength(0);
      expect(radios()).toHaveLength(0);
    });
  }

  it("a delivered auth error clears too", async () => {
    await boot();
    deliver({ snapshot: snapshot() });
    deliver({ error: { code: "invalid_token" } }, {}, { isError: true });
    expect(heading()).toBe("This view needs to be reconnected");
    expect(page()).not.toContain("setting0");
  });

  it("not_found says the session no longer exists and shows no session content", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], typedErr("not_found"));
    expect(page()).toContain("no longer exists");
    expect(page()).not.toContain("setting0");
    expect(page()).not.toContain("Answered");
    expect(radios()).toHaveLength(0);
  });

  it("not_found takes answerability from its own result, not from the card it replaces", async () => {
    // A live card whose next result says not_found with no answerable flag, a false one or a non-boolean one
    // is read-only: there is no Start, and nothing can be sent. A live not_found keeps the Start.
    for (const meta of [{}, { [ANSWERABLE]: false }, { [ANSWERABLE]: "true" }]) {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      await answer(calls(sent)[1], typedErr("not_found", {}, meta));
      expect(page()).toContain("no longer exists");
      expect(button("Start practice")).toBeUndefined();
      expect(calls(sent)).toHaveLength(2);
      teardown();
    }
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], typedErr("not_found"));
    expect(button("Start practice")).toBeDefined();
  });

  it("an unreadable read is an error with a retry, not an empty or finished session", async () => {
    const sent = await boot();
    deliver({ snapshot: snapshot() });
    button("Continue")!.click();
    await answer(calls(sent)[0], { structuredContent: { snapshot: { sessionId: SID, status: "finished" } } });
    expect(page()).toContain("could not be read");
    expect(page()).not.toContain("Practice complete");
    expect(radios()).toHaveLength(0);
    expect(button("Try again")).toBeDefined();
    button("Try again")!.click();
    expect(calls(sent)).toHaveLength(2);
  });

  it("a failed start or finish is unknown with the same key on retry", async () => {
    const sent = await boot();
    deliver(
      { error: { code: "not_found" } },
      { ...LIVE, "ai.mctl.academy/course": { id: "course-one", title: "C" } },
      { isError: true },
    );
    button("Start practice")!.click();
    await fail(calls(sent)[0], { code: -32000, message: "no" });
    expect(page()).toContain("could not confirm");
    button("Retry")!.click();
    expect(calls(sent)[1].params).toEqual(calls(sent)[0].params);
  });
});

describe("T8: host capabilities", () => {
  it("without serverTools: no answer control, no call; the question reads as text", async () => {
    const sent = await boot({ openLinks: {} });
    deliver({ snapshot: snapshot() });
    expect(radios()).toHaveLength(0);
    for (const label of ["Continue", "Check answer", "Skip", "End session", "Start practice"]) {
      expect(button(label)).toBeUndefined();
    }
    expect(page()).toContain("Which setting0");
    expect(calls(sent)).toHaveLength(0);
    deliver({ snapshot: finished() });
    expect(button("Show results")).toBeUndefined();
  });

  it("without openLinks: no link or button to open anything", async () => {
    const sent = await boot({ serverTools: {} });
    // A mode the card does not run (neither practice nor, in 2.0.0, a readable mock) continues on the web.
    deliver({ snapshot: snapshot({ mode: "other_mode" }) });
    expect(buttons()).toHaveLength(0);
    expect(page()).toContain("open Academy in your browser");
    deliver({ snapshot: snapshot() }, {});
    expect(buttons()).toHaveLength(0);
    expect(document.querySelector("a")).toBeNull();
    expect(calls(sent)).toHaveLength(0);
  });

  it("with openLinks: one fixed-origin link, and the address when the host refuses", async () => {
    const sent = await boot();
    deliver({ snapshot: snapshot() }, {});
    button("Open practice in Academy")!.click();
    const open = sent.find((m) => m.method === "ui/open-link")!;
    expect(open.params).toEqual({ url: "https://academy.mctl.ai/practice?course=course-one" });
    await answer(open, { isError: true });
    const address = "Open https://academy.mctl.ai/practice?course=course-one";
    if (isV17) expect(linkLine()).toBe(address);
    else expect(button(address)).toBeDefined();
  });

  const ADDRESS = "Open https://academy.mctl.ai/practice?course=course-one";

  it.runIf(isV17)(
    "says the address when the host never answers the link, not after an accepted one",
    async () => {
      vi.useFakeTimers();
      for (const accepted of [false, true]) {
        const sent = await boot();
        deliver({ snapshot: snapshot() }, {});
        button("Open practice in Academy")!.click();
        if (accepted)
          await answer(
            sent.find((m) => m.method === "ui/open-link")!,
            {},
          );
        await vi.advanceTimersByTimeAsync(9_999);
        expect(linkLine()).toBe("");
        await vi.advanceTimersByTimeAsync(1);
        await flushPromises();
        expect(linkLine()).toBe(accepted ? "" : ADDRESS);
        teardown();
      }
    },
  );

  it.runIf(isV17)(
    "only the latest click writes the line: a superseded one that times out says nothing",
    async () => {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      await answer(
        calls(sent)[1],
        submitOk({
          feedback: feedback({ sources: [{ title: "Https source", url: "https://example.test/doc" }] }),
        }),
      );
      vi.useFakeTimers();
      const link = document.querySelector<HTMLButtonElement>("#view button.src")!;
      link.click();
      link.click();
      await answer(sent.filter((m) => m.method === "ui/open-link")[1], {});
      await vi.advanceTimersByTimeAsync(10_000);
      await flushPromises();
      expect(link.isConnected).toBe(true);
      expect(linkLine()).toBe("");
    },
  );

  it.runIf(isV17)("keeps the address over a redraw and the status of a later call", async () => {
    vi.useFakeTimers();
    const sent = await boot();
    deliver({ snapshot: finished() });
    const link = button("Open practice in Academy")!;
    link.click();
    button("Show results")!.click();
    expect(link.isConnected).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    const address = linkLine();
    expect(address).toContain("Open https://academy.mctl.ai/");
    // The results arrive after the fallback: their status does not overwrite the address.
    const summary = { ...finished(), finishedAt: "2026-12-10T12:00:00.000Z", score: null };
    delete (summary as { currentItem?: unknown }).currentItem;
    await answer(calls(sent)[0], { structuredContent: { summary, items: [], nextCursor: null } });
    expect(status()).toBe("Results loaded.");
    expect(button("Back")).toBeDefined();
    expect(linkLine()).toBe(address);
  });

  it.runIf(isV17)("drops the line with its screen: after Next a source says nothing", async () => {
    const source = [{ title: "Https source", url: "https://example.test/doc" }];
    for (const refusedFirst of [false, true]) {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      await answer(calls(sent)[1], submitOk({ feedback: feedback({ sources: source }) }));
      vi.useFakeTimers();
      document.querySelector<HTMLButtonElement>("#view button.src")!.click();
      if (refusedFirst) {
        await answer(
          sent.find((m) => m.method === "ui/open-link")!,
          { isError: true },
        );
        expect(linkLine()).toBe("Open https://example.test/doc");
      }
      button("Next")!.click();
      await vi.advanceTimersByTimeAsync(10_000);
      await flushPromises();
      expect(button("Next")).toBeUndefined();
      expect(linkLine()).toBe("");
      teardown();
      vi.useRealTimers();
    }
  });

  it.runIf(isV17)("drops the line when the host delivers another result, pending or shown", async () => {
    for (const refusedFirst of [false, true]) {
      vi.useFakeTimers();
      const sent = await boot();
      deliver({ snapshot: finished() });
      button("Open practice in Academy")!.click();
      if (refusedFirst) {
        await answer(
          sent.find((m) => m.method === "ui/open-link")!,
          { isError: true },
        );
        expect(linkLine()).toContain("course-one");
      }
      deliver({ snapshot: finished({ courseId: "course-two" }) });
      await vi.advanceTimersByTimeAsync(10_000);
      await flushPromises();
      expect(linkLine()).toBe("");
      teardown();
      vi.useRealTimers();
    }
  });

  it("never builds a link from a course id that is not a course slug", async () => {
    await boot();
    deliver(
      { error: { code: "not_found" } },
      { "ai.mctl.academy/course": { id: "../evil" } },
      { isError: true },
    );
    expect(button("Open practice in Academy")).toBeDefined();
    const sent = await boot();
    deliver(
      { error: { code: "not_found" } },
      { "ai.mctl.academy/course": { id: "../evil" } },
      { isError: true },
    );
    button("Open practice in Academy")!.click();
    expect(sent.find((m) => m.method === "ui/open-link")!.params).toEqual({
      url: "https://academy.mctl.ai/",
    });
  });
});

describe("hosts and lifecycle", () => {
  it("says so when no result is delivered, and when the host never completes the handshake", async () => {
    vi.useFakeTimers();
    await boot();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(status()).toContain("No practice session was received");
    teardown();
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
  });

  it("ignores an answer that arrives after teardown", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    teardown();
    await answer(calls(sent)[1], submitOk());
    expect(heading()).toBe("Practice question");
  });

  it("announces politely, uses native controls, labelled radios and 44 px targets", async () => {
    await liveCard();
    expect(document.getElementById("status")!.getAttribute("aria-live")).toBe("polite");
    expect(document.getElementById("status")!.getAttribute("role")).toBe("status");
    expect(document.querySelector("#view fieldset legend")).not.toBeNull();
    for (const radio of radios()) expect(radio.closest("label")).not.toBeNull();
    expect(html).toMatch(/min-height: 44px/);
    expect(document.querySelectorAll("#view button, #view input").length).toBeGreaterThan(5);
  });

  it("answers ping and refuses an unknown host request", async () => {
    const sent = await boot();
    fromHost({ id: 41, method: "ping" });
    fromHost({ id: 42, method: "nope" });
    expect(sent.find((m) => m.id === 41)).toMatchObject({ result: {} });
    expect(sent.find((m) => m.id === 42)).toMatchObject({ error: { code: -32601 } });
  });

  it("ignores messages that do not come from the parent", async () => {
    const sent = await boot();
    fromHost(
      { method: "ui/notifications/tool-result", params: { structuredContent: { snapshot: snapshot() } } },
      null,
    );
    expect(page()).toBe("");
    expect(calls(sent)).toHaveLength(0);
  });
});

// 1.5.0: ChatGPT hands the view no structured refusal, so the card reads the session once after a write of unknown
// outcome. Control: drop the recheck call in perform().
describe.runIf(isV15)("1.5.0: an unknown write is followed by one read", () => {
  const receipt = "ai.mctl.academy/viewReceipt";
  const hidden = { isError: true, content: [{ type: "text", text: '{"error":{"code":"stale_item"}}' }] };
  const read = (snap: Loose, meta: object = LIVE) => ({ structuredContent: { snapshot: snap }, _meta: meta });
  const submitUnknown = async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], hidden);
    expect(rechecks(sent)).toHaveLength(1);
    expect(rechecks(sent)[0].params).toEqual({ name: "academy_get_session", arguments: { sessionId: SID } });
    return sent;
  };

  const changed = "The session has changed since.";

  it("says the session finished elsewhere and keeps Retry and Reload", async () => {
    const sent = await submitUnknown();
    button("Retry")!.focus();
    const focused = document.activeElement;
    await answer(rechecks(sent)[0], read(finished()));
    expect(status()).toContain(changed);
    expect(page()).toContain(changed);
    expect(document.activeElement).toBe(focused);
    expect(heading()).toBe("Practice question");
    button("Reload")!.click();
    await answer(calls(sent)[2], read(finished()));
    expect(heading()).toBe("Practice complete");
  });

  it("replays a recorded answer on Retry after the session moved on", async () => {
    const sent = await submitUnknown();
    await answer(rechecks(sent)[0], read(snapshot({ sessionVersion: 2, currentItem: item(1) })));
    expect(status()).toContain(changed);
    button("Retry")!.click();
    expect(calls(sent)[2].params).toEqual(calls(sent)[1].params);
    await answer(calls(sent)[2], submitOk({ replayed: true }));
    expect(heading()).toBe("Not correct");
  });

  it("says so after a lost End session too", async () => {
    const sent = await liveCard();
    button("End session")!.click();
    button("Yes, end session")!.click();
    await answer(calls(sent)[1], hidden);
    await answer(rechecks(sent)[0], read(finished()));
    expect(status()).toContain(changed);
  });

  it("asks to reconnect when a refusal carries only text", async () => {
    const sent = await submitUnknown();
    await answer(rechecks(sent)[0], {
      isError: true,
      content: [{ type: "text", text: '{"error":{"code":"insufficient_scope"}}' }],
    });
    expect(status()).toBe("This view needs to be reconnected.");
  });

  it("asks to reconnect when the write itself is refused with only text", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], {
      isError: true,
      content: [{ type: "text", text: '{"error":{"code":"insufficient_scope"}}' }],
    });
    expect(status()).toBe("This view needs to be reconnected.");
    expect(rechecks(sent)).toHaveLength(0);
  });

  it("asks to reconnect when the read is refused for authorization", async () => {
    const sent = await submitUnknown();
    await answer(rechecks(sent)[0], typedErr("insufficient_scope"));
    expect(status()).toBe("This view needs to be reconnected.");
  });

  it("drops a late read once the learner has tried again", async () => {
    const sent = await submitUnknown();
    button("Retry")!.click();
    await answer(calls(sent)[2], hidden);
    await answer(rechecks(sent)[0], read(finished()));
    expect(status()).not.toContain(changed);
    await answer(rechecks(sent)[1], read(finished()));
    expect(status()).toContain(changed);
  });

  it("takes the fresh receipt into Retry on an unmoved session, and changes nothing when the read fails", async () => {
    const sent = await boot();
    deliver({ snapshot: snapshot() });
    button("Continue")!.click();
    await answer(calls(sent)[0], read(snapshot(), { ...LIVE, [receipt]: "old" }));
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], hidden);
    const first = calls(sent)[1].params.arguments;
    expect(first.viewReceipt).toBe("old");
    await answer(rechecks(sent)[0], read(snapshot(), { ...LIVE, [receipt]: "fresh" }));
    expect(page()).toContain("could not confirm");
    button("Retry")!.click();
    expect(calls(sent)[2].params.arguments).toEqual({ ...first, viewReceipt: "fresh" });
    await answer(calls(sent)[2], hidden);
    await fail(rechecks(sent)[1], { code: -32000, message: "no" });
    expect(page()).toContain("could not confirm");
    expect(button("Retry")).toBeDefined();
    expect(rechecks(sent)).toHaveLength(2);
  });

  it("reads nothing after a Start of unknown outcome", async () => {
    const sent = await boot();
    deliver({ snapshot: null }, { ...LIVE, "ai.mctl.academy/course": { id: "course-one", title: "Course" } });
    button("Start practice")!.click();
    await answer(calls(sent)[0], hidden);
    expect(rechecks(sent)).toHaveLength(0);
  });
});

// 1.6.0: the server answers every refusal but authorization as a result without isError (design.md, amendment of
// 2026-12-13), because ChatGPT hands the view no structuredContent of an error result. The card reads it as the typed
// refusal it reads as an error. Control: drop `|| isObj(data.error)` in classify (or the `err` term in fromDelivered).
const refusedResult = (code: string, extra: object = {}, meta: object = LIVE) => ({
  structuredContent: { error: { code }, ...extra },
  _meta: meta,
});

describe.runIf(isV16)("1.6.0: a refusal answered as a result is read as a refusal", () => {
  for (const code of ["stale_item", "session_finished"]) {
    it(`${code} names the refusal and reads nothing again`, async () => {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      const moved =
        code === "session_finished" ? finished() : snapshot({ sessionVersion: 5, currentItem: item(2) });
      await answer(calls(sent)[1], refusedResult(code, { snapshot: moved }));
      expect(status()).toBe(
        code === "session_finished"
          ? "This practice session has ended."
          : "The session moved on, so your choice was not recorded. Choose again.",
      );
      expect(page()).not.toContain("could not confirm");
      expect(rechecks(sent)).toHaveLength(0);
      expect(button("Retry")).toBeUndefined();
    });
  }

  it("not_found says the session no longer exists", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], refusedResult("not_found"));
    expect(page()).toContain("no longer exists");
    expect(radios()).toHaveLength(0);
  });

  it("a code without a snapshot is a refusal that recorded nothing", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], refusedResult("content_not_permitted"));
    expect(page()).toContain("The server refused this request");
    expect(page()).not.toContain("could not confirm");
    expect(rechecks(sent)).toHaveLength(0);
  });

  it("an authorization code still asks to reconnect", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], refusedResult("insufficient_scope"));
    expect(status()).toBe("This view needs to be reconnected.");
  });

  it("an error with no readable code is an unknown outcome", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], { structuredContent: { error: { code: 7 } }, _meta: LIVE });
    expect(page()).toContain("could not confirm");
  });

  it("reads a delivered refusal: not_found with the course key, and a snapshot it carries", async () => {
    await boot();
    deliver(
      { error: { code: "not_found" } },
      { ...LIVE, "ai.mctl.academy/course": { id: "course-one", title: "C" } },
    );
    await flushPromises();
    expect(page()).toContain("That practice session no longer exists.");
    teardown();
    await boot();
    deliver({ error: { code: "mode_not_available" }, snapshot: snapshot() });
    await flushPromises();
    expect(page()).toContain("Which setting0");
  });
});

// The amendment's claim about a cached 1.5.0: a refusal answered as a result is never shown as a recorded answer. A
// refused write is unknown (then the 1.5.0 recheck); only a finish refused session_finished reads as ended.
describe.runIf(viewFile === "session-widget-1.5.0.html")(
  "1.5.0 reading a refusal answered as a result",
  () => {
    it("a refused submit is an unknown outcome, never feedback", async () => {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      await answer(
        calls(sent)[1],
        refusedResult("stale_item", { snapshot: snapshot({ sessionVersion: 5, currentItem: item(2) }) }),
      );
      expect(page()).toContain("could not confirm");
      expect(heading()).toBe("Practice question");
      expect(rechecks(sent)).toHaveLength(1);
    });

    it("a finish refused session_finished reads as ended", async () => {
      const sent = await liveCard();
      button("End session")!.click();
      button("Yes, end session")!.click();
      await answer(calls(sent)[1], refusedResult("session_finished", { snapshot: finished() }));
      expect(heading()).not.toBe("Practice question");
      expect(page()).not.toContain("could not confirm");
    });
  },
);

// 1.8.0: a refusal of a Retry does not say nothing was recorded, because the earlier try may have been (the content
// gate refuses an exact replay too, when the item was withdrawn since). And a link answer after teardown writes
// nothing, and an error result with a null snapshot is a failed read. Controls: drop `again` from the refusal notice; drop
// `|| !active` in follow; put `none` first in the code of fromDelivered,
// or drop `!err` or `params?.isError !== true` from `none`; test `isObj(data.error)` again for `err` or in classify;
// drop the `!active` guard at the top of follow.
describe.runIf(isV18)("1.8.0: a refused Retry and a link after teardown", () => {
  for (const [label, refuse] of [
    ["as a result", (m: Message) => answer(m, refusedResult("content_not_permitted"))],
    ["as an error", (m: Message) => answer(m, typedErr("content_not_permitted"))],
  ] as const) {
    it(`a Retry of a lost submit refused ${label} may or may not be recorded`, async () => {
      const sent = await liveCard();
      choose("a");
      button("Check answer")!.click();
      await fail(calls(sent)[1], { code: -32000, message: "connection reset" });
      button("Retry")!.click();
      expect(calls(sent)[2].params).toEqual(calls(sent)[1].params);
      await refuse(calls(sent)[2]);
      expect(status()).toBe("The server refused this request. The earlier try may or may not be recorded.");
      expect(page()).not.toContain("Nothing was recorded");
    });
  }

  it("a null snapshot is 'no session' only on a success with no error, whatever isError says", async () => {
    const course = { ...LIVE, "ai.mctl.academy/course": { id: "course-one", title: "C" } };
    const shapes: Array<[object, object]> = [
      [{ snapshot: null, error: { code: "temporarily_unavailable" } }, { isError: true }],
      [{ snapshot: null }, { isError: true }],
      [{ snapshot: null, error: { code: "temporarily_unavailable" } }, {}],
      [{ snapshot: null, error: { code: "not_found" } }, {}],
      [{ snapshot: null, error: "read failed" }, {}],
      [{ snapshot: null, error: null }, {}],
    ];
    for (const [data, extra] of shapes) {
      await boot();
      deliver(data, course, extra);
      expect(page()).not.toContain("No practice session is open.");
      teardown();
    }
    await boot();
    deliver({ snapshot: null }, course);
    expect(page()).toContain("No practice session is open.");
  });

  it("a read answered with an error that is not an object is not adopted as a success", async () => {
    for (const error of ["read failed", null]) {
      const sent = await boot();
      deliver({ snapshot: snapshot() });
      button("Continue")!.click();
      await answer(calls(sent)[0], { structuredContent: { snapshot: snapshot(), error }, _meta: LIVE });
      expect(radios()).toHaveLength(0);
      teardown();
    }
  });

  it("a link clicked after teardown sends nothing", async () => {
    const sent = await boot();
    deliver({ snapshot: finished() });
    teardown();
    button("Open practice in Academy")!.click();
    await flushPromises();
    expect(sent.filter((m) => m.method === "ui/open-link")).toHaveLength(0);
  });

  it("a first try refused still says nothing was recorded", async () => {
    const sent = await liveCard();
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[1], refusedResult("content_not_permitted"));
    expect(status()).toBe("The server refused this request. Nothing was recorded.");
  });

  it("a link the host refuses or never answers after teardown writes no address", async () => {
    for (const refused of [false, true]) {
      vi.useFakeTimers();
      const sent = await boot();
      deliver({ snapshot: finished() });
      button("Open practice in Academy")!.click();
      teardown();
      if (refused)
        await answer(
          sent.find((m) => m.method === "ui/open-link")!,
          { isError: true },
        );
      await vi.advanceTimersByTimeAsync(10_000);
      await flushPromises();
      expect(linkLine()).toBe("");
      vi.useRealTimers();
    }
  });
});

// 1.9.0: a start from the card picks only the remaining questions of the permitted list, so a learner who answered
// every one of them correctly got a generic refusal and no way on. Control: drop the no_eligible_questions branch of
// typed(), or the S.done test in start().
describe.runIf(isV19)("1.9.0: no remaining questions offers Practice all again", () => {
  const course = { ...LIVE, "ai.mctl.academy/course": { id: "course-one", title: "C" } };

  for (const [label, refuse] of [
    ["as a result", (m: Message) => answer(m, refusedResult("no_eligible_questions", {}, course))],
    ["as an error", (m: Message) => answer(m, typedErr("no_eligible_questions", {}, course))],
  ] as const) {
    it(`a start refused ${label} says so and offers a start of all questions`, async () => {
      const sent = await boot();
      deliver({ snapshot: null }, course);
      button("Start practice")!.click();
      await flushPromises();
      expect(calls(sent)[0].params.arguments.filter).toBeUndefined();
      await refuse(calls(sent)[0]);
      expect(status()).toBe("No new or missed questions are available. Nothing was recorded.");
      expect(page()).not.toContain("The server refused this request");
      expect(button("Start practice")).toBeUndefined();
      button("Practice all again")!.click();
      await flushPromises();
      const again = calls(sent)[1];
      expect(again.params.name).toBe("academy_start_session");
      expect(again.params.arguments.courseId).toBe("course-one");
      expect(again.params.arguments.filter).toBe("all");
      expect(again.params.arguments.idempotencyKey).toMatch(UUID_V4);
      expect(again.params.arguments.idempotencyKey).not.toBe(calls(sent)[0].params.arguments.idempotencyKey);
    });
  }

  it("a refusal of the start of all questions is the generic one", async () => {
    const sent = await boot();
    deliver({ snapshot: null }, course);
    button("Start practice")!.click();
    await flushPromises();
    await answer(calls(sent)[0], refusedResult("no_eligible_questions", {}, course));
    button("Practice all again")!.click();
    await flushPromises();
    await answer(calls(sent)[1], refusedResult("no_eligible_questions", {}, course));
    expect(status()).toBe("The server refused this request. Nothing was recorded.");
  });

  it("a started session clears the offer: once it is gone, Start practice starts the remaining questions again", async () => {
    const sent = await boot();
    deliver({ snapshot: null }, course);
    button("Start practice")!.click();
    await flushPromises();
    await answer(calls(sent)[0], refusedResult("no_eligible_questions", {}, course));
    button("Practice all again")!.click();
    await flushPromises();
    await answer(calls(sent)[1], {
      structuredContent: { snapshot: snapshot(), resumed: false },
      _meta: LIVE,
    });
    expect(radios()).toHaveLength(4);
    choose("a");
    button("Check answer")!.click();
    await answer(calls(sent)[2], refusedResult("not_found"));
    expect(page()).toContain("no longer exists");
    expect(button("Practice all again")).toBeUndefined();
    button("Start practice")!.click();
    await flushPromises();
    expect(calls(sent)[3].params.arguments.filter).toBeUndefined();
  });
});

// 1.10.0: under four explanations Sources and Next were below the fold. Control: drop the "foot" class in feedbackNodes,
// or set MAX_HEIGHT back to 560.
describe.runIf(isV110)("1.10.0: the count and Next stay at the bottom of an answered question", () => {
  it("the footer is sticky, holds both, and the card may report up to 700 px", () => {
    expect(html).toContain('foot.classList.add("foot")');
    expect(html).toMatch(/\.foot \{\s+position: sticky;\s+bottom: 0;/);
    expect(html).toContain("const MAX_HEIGHT = 700;");
    expect(html).toContain('version: "1.10.0"');
  });
});
