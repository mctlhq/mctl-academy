/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import {
  BUSY_RETRY_DELAYS_MS,
  COUNTDOWN_TICK_MS,
  EXPIRY_RECHECK_MS,
  RESYNC_MIN_GAP_MS,
  useServerMockSession,
  type ServerMockSession,
} from "../useServerMockSession";
import {
  clearProgress,
  getStoredAttempts,
  resetMemoryFallback,
  setProgressOwner,
  setSyncEnabled,
} from "../../services/progressStore";
import { resetStorage, setItem } from "../../services/storage";
import {
  createMockStandIn,
  standInFetch,
  standInKeyOf,
  type MockStandIn,
  type StandInDomain,
} from "../../test-utils/mockSessionStandIn";

// Issue #710 (A7), PR2b: the guards of the mock engine that the main test file does not reach. Synthetic
// questions only.
//  - results of more than one page (pages of ten, validated as one complete list);
//  - the history cleared (here or in another tab) while a response is in flight: the response of an erased exam is
//    neither shown, nor remembered, nor added to the device log;
//  - an older read that arrives after a newer action does not roll the exam back, and a position already being
//    read is not read twice (the learner limit is 60 requests a minute);
//  - the re-read of a tab that comes back: throttled by the wall clock (which never says how much time is left),
//    guarded after its await like every other response, and silent when it fails.

const OWNER = "user-1";
const COURSE = "agentic-ai-builder";

let server = 1_000_000;
let mono = 5_000;
let scope: EffectScope | null = null;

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
  RESYNC_MIN_GAP_MS.value = 5000;
  vi.spyOn(performance, "now").mockImplementation(() => mono);
});
afterEach(() => {
  scope?.stop();
  scope = null;
  setSyncEnabled(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Harness {
  s: ServerMockSession;
  standIn: MockStandIn;
  fetchMock: ReturnType<typeof vi.fn>;
  /** The next request whose url matches is answered by the stand-in at once, but the response arrives when released. */
  hold: (match: (url: string) => boolean) => () => void;
  /** Runs as each request leaves, before the stand-in sees it (a slow network: the clocks move on meanwhile). */
  onRequest: { current: ((url: string) => void) | null };
  /** Rewrites the body of a response (a malformed page) for the urls that match. */
  tamper: (match: (url: string) => boolean, change: (body: any) => any) => void;
}

function open(domains?: StandInDomain[]): Harness {
  const standIn = createMockStandIn({ now: () => server, ...(domains ? { domains } : {}) });
  let held: { match: (url: string) => boolean; gate: Promise<void> } | null = null;
  let tampering: { match: (url: string) => boolean; change: (body: any) => any } | null = null;
  const onRequest: Harness["onRequest"] = { current: null };
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    onRequest.current?.(url);
    const mine = held && held.match(url) ? held : null;
    if (mine) held = null;
    // The server answers NOW (the older state); the response arrives late.
    let response = await standInFetch(standIn)(url, init);
    if (tampering && tampering.match(url)) {
      const body = tampering.change(await response.json());
      response = new Response(JSON.stringify(body), { status: response.status });
    }
    if (mine) await mine.gate;
    return response;
  });
  vi.stubGlobal("fetch", fetchMock);
  scope = effectScope();
  let s!: ServerMockSession;
  scope.run(() => {
    s = useServerMockSession({
      courseId: COURSE,
      owner: OWNER,
      domainOf: (id) => standIn.domainOfQuestion(id),
    });
  });
  return {
    s,
    standIn,
    fetchMock,
    onRequest,
    hold: (match) => {
      let release!: () => void;
      held = { match, gate: new Promise<void>((resolve) => (release = resolve)) };
      return release;
    },
    tamper: (match, change) => {
      tampering = { match, change };
    },
  };
}

async function started(domains?: StandInDomain[]): Promise<Harness> {
  const h = open(domains);
  await vi.waitFor(() => expect(h.s.phase.value).toBe("idle"));
  h.s.start();
  await vi.waitFor(() => expect(h.s.phase.value).toBe("active"));
  await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
  return h;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const resultPages = (h: Harness) =>
  h.fetchMock.mock.calls.filter((c) => String(c[0]).includes("/results")).map((c) => String(c[0]));

const dom = (id: string, need: number): StandInDomain => ({
  id,
  title: id.toUpperCase(),
  need,
  eligible: need + 2,
});

describe("results over several pages", () => {
  it.each([
    { name: "12 questions", domains: [dom("d1", 7), dom("d2", 5)], pages: 2 },
    { name: "30 questions", domains: [dom("d1", 10), dom("d2", 10), dom("d3", 10)], pages: 3 },
  ])("$name: the pages are read in order and joined into one complete list", async ({ domains, pages }) => {
    const h = await started(domains);
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    h.s.finish();
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("ready"));
    const results = h.s.results.value as Extract<typeof h.s.results.value, { status: "ready" }>;
    const total = domains.reduce((n, d) => n + d.need, 0);
    expect(results.items.map((i) => i.position)).toEqual([...Array(total).keys()]);
    const urls = resultPages(h);
    expect(urls).toHaveLength(pages);
    // Each page continues where the last one ended.
    expect(urls.map((u) => new URL(u, "http://x").searchParams.get("cursor"))).toEqual(
      Array.from({ length: pages }, (_, n) => String(n * 10)),
    );
  });

  it("a page 2 that fails is an error, never a shorter list; the retry reads the whole list again", async () => {
    const h = await started([dom("d1", 7), dom("d2", 5)]);
    h.s.finish();
    await vi.waitFor(() => expect(h.s.phase.value).toBe("results"));
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("ready"));
    // Page 2 fails once; page 1 (cursor 0) answered. Re-read from the start by the retry.
    h.standIn.state.failing = { match: (p) => p.includes("cursor=10"), mode: "503", times: 1 };
    h.s.retryResults();
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("error"));
    h.s.retryResults();
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("ready"));
    expect((h.s.results.value as any).items).toHaveLength(12);
  });

  it("a cursor that does not move forward is an error, not an endless read", async () => {
    const h = await started([dom("d1", 7), dom("d2", 5)]);
    h.tamper(
      (u) => u.includes("/results") && u.includes("cursor=0"),
      (body) => ({ ...body, nextCursor: 0 }),
    );
    h.s.finish();
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("error"));
    expect(resultPages(h)).toHaveLength(1);
  });

  it("a list that does not hold every question once is an error, not a shorter result", async () => {
    const h = await started([dom("d1", 7), dom("d2", 5)]);
    h.tamper(
      (u) => u.includes("/results") && u.includes("cursor=10"),
      (body) => ({ ...body, items: body.items.slice(1) }),
    );
    h.s.finish();
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("error"));
    expect(resultPages(h)).toHaveLength(2);
    // Nothing of an unreadable list reaches the device log.
    await sleep(20);
    expect(getStoredAttempts()).toEqual([]);
  });
});

describe("history cleared while an action is in flight", () => {
  it("an obsolete action does not strand what the reloaded exam queued", async () => {
    const h = await started();
    const submits = () => h.fetchMock.mock.calls.filter((c) => String(c[0]).includes("/submit")).length;
    const release = h.hold((u) => u.includes("/submit"));
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(submits()).toBe(1));
    await clearProgress(); // restart: the screen reloads while the old action is still pending
    await vi.waitFor(() => expect(h.s.phase.value).toBe("active"));
    h.s.go(1);
    await vi.waitFor(() => expect(h.s.cards.value.has(1)).toBe(true));
    h.s.answer(standInKeyOf(h.standIn.questionIds()[1])); // queued: the old pump still holds the flag
    expect(submits()).toBe(1);
    release();
    await vi.waitFor(() => expect(submits()).toBe(2));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
  });
});

describe("history cleared while a response is in flight", () => {
  async function finishing() {
    const h = await started();
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    const release = h.hold((u) => u.includes("/results"));
    h.s.finish();
    await vi.waitFor(() => expect(h.s.phase.value).toBe("results"));
    await vi.waitFor(() =>
      expect(h.fetchMock.mock.calls.some((c) => String(c[0]).includes("/results"))).toBe(true),
    );
    return { h, release };
  }

  it("in ANOTHER tab: the late results page is neither shown nor logged, and the screen starts over from the server", async () => {
    const { h, release } = await finishing();
    // The other tab cleared the history: the epoch marker moved.
    setItem("academy.progress.epoch", String(Date.now() + 1));
    release();
    await vi.waitFor(() => expect(h.s.phase.value).toBe("idle"));
    expect(h.s.results.value.status).not.toBe("ready");
    expect(getStoredAttempts()).toEqual([]);
  });

  it("in THIS browser: the screen of the erased exam is dropped and starts over", async () => {
    const { h, release } = await finishing();
    release();
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("ready"));
    await vi.waitFor(() => expect(getStoredAttempts().length).toBeGreaterThan(0));
    await clearProgress();
    await vi.waitFor(() => expect(h.s.phase.value).toBe("idle"));
    expect(h.s.snapshot.value).toBeNull();
    expect(getStoredAttempts()).toEqual([]);
  });

  it("when the learner signs in as someone else, the late results are not logged for the new owner", async () => {
    const { h, release } = await finishing();
    setSyncEnabled(false);
    setProgressOwner("user-2");
    setSyncEnabled(true);
    release();
    await sleep(60);
    expect(getStoredAttempts()).toEqual([]);
    expect(h.s.results.value.status).not.toBe("ready");
  });
});

describe("reads and actions that cross", () => {
  it("a card read of the previous exam does not block the same position of the next exam", async () => {
    const h = await started();
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    const release = h.hold((u) => u.includes("position=2"));
    h.s.go(2); // the old exam's read of position 2 is held
    h.s.finish();
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("ready"));
    h.s.startOver();
    h.s.start();
    await vi.waitFor(() => expect(h.s.phase.value).toBe("active"));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    h.s.go(2); // the new exam asks for the same position while the old read is still pending
    release();
    await vi.waitFor(() => expect(h.s.cards.value.has(2)).toBe(true));
    expect(h.s.cardLoading.value).toBe(false);
  });

  it("the card shows as loading while its read is in flight, and not once it has arrived", async () => {
    const h = await started();
    const release = h.hold((u) => u.includes("position=2"));
    h.s.go(2);
    await vi.waitFor(() => expect(h.s.cardLoading.value).toBe(true));
    release();
    await vi.waitFor(() => expect(h.s.cards.value.has(2)).toBe(true));
    expect(h.s.cardLoading.value).toBe(false);
  });

  it("the card stays loading while another read of the same exam is still in flight", async () => {
    const h = await started();
    // hold() keeps a single slot: only the read of position 3 is held. The read of position 2 is not held and
    // answers at once, while position 3 is still in flight.
    const release3 = h.hold((u) => u.includes("position=3"));
    h.s.go(2);
    h.s.go(3);
    await vi.waitFor(() => expect(h.s.cardLoading.value).toBe(true));
    await vi.waitFor(() => expect(h.s.cards.value.has(2)).toBe(true));
    expect(h.s.cardLoading.value).toBe(true); // position 3 has not answered yet
    release3();
    await vi.waitFor(() => expect(h.s.cards.value.has(3)).toBe(true));
    expect(h.s.cardLoading.value).toBe(false);
  });

  it("a card read still in flight when the learner starts over does not restore the old exam", async () => {
    const h = await started();
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    const release = h.hold((u) => u.includes("position=2"));
    h.s.go(2);
    h.s.finish();
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("ready"));
    h.s.startOver();
    expect(h.s.phase.value).toBe("idle");
    release();
    await sleep(40);
    expect(h.s.snapshot.value).toBeNull();
    expect(h.s.phase.value).toBe("idle");
  });

  it("an older ACTIVE card read that arrives after the exam was submitted does not bring the exam back", async () => {
    const h = await started();
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    const release = h.hold((u) => u.includes("position=2"));
    h.s.go(2); // the card read is held at the active snapshot
    h.s.finish();
    await vi.waitFor(() => expect(h.s.phase.value).toBe("results"));
    release();
    await sleep(40);
    // The finished exam is terminal: the late active snapshot is dropped, the results stay.
    expect(h.s.snapshot.value!.status).toBe("finished");
    expect(h.s.phase.value).toBe("results");
  });

  it("an older card read that arrives after a newer action does not roll the exam back", async () => {
    const h = await started();
    const release = h.hold((u) => u.includes("position=2"));
    h.s.go(2); // the server answers at the version before the action; the response is held
    h.s.go(0);
    h.s.answer(standInKeyOf("q-d1-00"));
    await vi.waitFor(() => expect(h.s.snapshot.value!.sessionVersion).toBe(2));
    expect(h.s.snapshot.value!.items[0].selectedOptionId).toBe(standInKeyOf("q-d1-00"));
    release();
    await sleep(30);
    // The late response carries version 1: the state keeps version 2 and the learner's answer.
    expect(h.s.snapshot.value!.sessionVersion).toBe(2);
    expect(h.s.snapshot.value!.items[0].selectedOptionId).toBe(standInKeyOf("q-d1-00"));
    expect(h.s.selectedAt(0)).toBe(standInKeyOf("q-d1-00"));
    // Its card is still taken: the question was read once and is cached.
    expect(h.s.cards.value.has(2)).toBe(true);
  });

  it("the response of an older request that arrives after a newer one does not move the countdown", async () => {
    const h = await started();
    const expires = Date.parse(h.s.snapshot.value!.expiresAt);
    // Read A leaves, and a slow network lets the server stamp it 4 s later; its response is held.
    h.onRequest.current = (url) => {
      if (url.includes("position=1")) {
        server += 4_000;
        mono += 4_000;
      }
    };
    const release = h.hold((url) => url.includes("position=1"));
    h.s.go(1);
    await vi.waitFor(() =>
      expect(h.fetchMock.mock.calls.some((c) => String(c[0]).includes("position=1"))).toBe(true),
    );
    h.onRequest.current = null;
    // Read B leaves later, with no delay: its estimate is the server's deadline exactly.
    h.s.go(2);
    await vi.waitFor(() => expect(h.s.cards.value.has(2)).toBe(true));
    await vi.waitFor(() => expect(h.s.remainingMs.value).toBe(expires - server));
    release();
    await vi.waitFor(() => expect(h.s.cards.value.has(1)).toBe(true));
    await sleep(30);
    // A's estimate is 4 s early (it counted from the moment A left): it must not replace B's.
    expect(h.s.remainingMs.value).toBe(expires - server);
  });

  it("going to the same question twice quickly reads its card once", async () => {
    const h = await started();
    const before = h.fetchMock.mock.calls.length;
    h.s.go(3);
    h.s.go(3);
    await vi.waitFor(() => expect(h.s.cards.value.has(3)).toBe(true));
    await sleep(30);
    expect(h.fetchMock.mock.calls.length - before).toBe(1);
  });
});

describe("a returning tab: the re-read of the exam", () => {
  let wall = 50_000_000;
  beforeEach(() => {
    wall = 50_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => wall);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });
  const tabBack = () => window.dispatchEvent(new Event("pageshow"));
  const exactReads = (h: Harness) =>
    h.fetchMock.mock.calls.filter((c) => String(c[0]).includes("/session?sessionId")).length;
  /** Answers the next request whose url matches with this status and body; everything else goes on as before. */
  function answerNext(h: Harness, match: string, status: number, body: unknown) {
    const before = h.fetchMock as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    let used = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!used && String(url).includes(match)) {
          used = true;
          return new Response(JSON.stringify(body), { status });
        }
        return before(url, init);
      }),
    );
  }

  it("is throttled by the wall clock: a second event soon after the first reads nothing, a later one reads", async () => {
    const h = await started();
    const base = exactReads(h);
    server += 10 * 60_000;
    tabBack();
    await vi.waitFor(() => expect(h.s.remainingMs.value).toBe(20 * 60_000));
    expect(exactReads(h)).toBe(base + 1);
    // One second later by the wall clock, and the server has moved on: not read (the learner limit is 60 a minute).
    server += 5 * 60_000;
    wall += 1_000;
    tabBack();
    await sleep(30);
    expect(exactReads(h)).toBe(base + 1);
    expect(h.s.remainingMs.value).toBe(20 * 60_000);
    // Past the gap: read, and the countdown is corrected.
    wall += RESYNC_MIN_GAP_MS.value;
    tabBack();
    await vi.waitFor(() => expect(h.s.remainingMs.value).toBe(15 * 60_000));
    expect(exactReads(h)).toBe(base + 2);
  });

  it("a wall clock stepped back (a correction on wake) is not a reason to stay silent", async () => {
    const h = await started();
    server += 10 * 60_000;
    tabBack();
    await vi.waitFor(() => expect(h.s.remainingMs.value).toBe(20 * 60_000));
    // The device wakes, its wall clock is corrected an hour BACK, and the server's has moved on by ten minutes.
    wall -= 3_600_000;
    server += 10 * 60_000;
    tabBack();
    await vi.waitFor(() => expect(h.s.remainingMs.value).toBe(10 * 60_000));
  });

  it("is dropped like any other response when the learner signed in as someone else while it was in flight", async () => {
    const h = await started();
    const release = h.hold((u) => u.includes("/session?sessionId"));
    server += 10 * 60_000;
    tabBack();
    await vi.waitFor(() => expect(exactReads(h)).toBeGreaterThan(0));
    setSyncEnabled(false);
    setProgressOwner("user-2");
    setSyncEnabled(true);
    release();
    await sleep(60);
    // The late answer was not adopted: the countdown is still what it was.
    expect(h.s.remainingMs.value).toBe(30 * 60_000);
  });

  it.each([
    ["503", "503" as const],
    ["no answer at all", "drop" as const],
  ])(
    "a re-read that fails (%s) changes nothing: the exam stays active, nothing is marked unconfirmed, and the next return reads again",
    async (_name, mode) => {
      const h = await started();
      h.standIn.state.failing = { match: (p) => p.includes("/session?sessionId"), mode, times: 1 };
      server += 10 * 60_000;
      tabBack();
      await vi.waitFor(() => expect(h.standIn.state.failing!.times).toBe(0));
      await sleep(30);
      expect(h.s.phase.value).toBe("active");
      expect(h.s.unconfirmed.value).toBe(false);
      expect(h.s.remainingMs.value).toBe(30 * 60_000);
      wall += RESYNC_MIN_GAP_MS.value;
      tabBack();
      await vi.waitFor(() => expect(h.s.remainingMs.value).toBe(20 * 60_000));
    },
  );

  it.each([
    ["the exam is gone (404)", 404, { error: "not_found" }, "gone"],
    ["the session is signed out (401)", 401, { error: "unauthorized" }, "signed_out"],
  ])("when %s the screen says so", async (_name, status, body, phase) => {
    const h = await started();
    answerNext(h, "/session?sessionId", status, body);
    tabBack();
    await vi.waitFor(() => expect(h.s.phase.value).toBe(phase));
    expect(h.s.snapshot.value).toBeNull();
  });

  it.each([
    ["gone", 404, { error: "not_found" }],
    ["signed_out", 401, { error: "unauthorized" }],
  ])(
    "a card read answered before the exam was %s, arriving after it, does not bring the exam back",
    async (phase, status, body) => {
      const h = await started();
      const release = h.hold((u) => u.includes("position=2"));
      h.s.go(2); // answered by the server now, delivered late
      answerNext(h, "/session?sessionId", status, body);
      wall += RESYNC_MIN_GAP_MS.value;
      tabBack();
      await vi.waitFor(() => expect(h.s.phase.value).toBe(phase));
      release();
      await sleep(40);
      expect(h.s.phase.value).toBe(phase);
      expect(h.s.snapshot.value).toBeNull();
      expect(h.s.busy.value).toBe(false);
    },
  );

  it("a conflict that asks for a reload reloads the exam from the server", async () => {
    const h = await started();
    const byCourse = () => h.standIn.state.calls.filter((c) => c.path.includes("/session?courseId")).length;
    const before = byCourse();
    answerNext(h, "/session?sessionId", 409, { error: "idempotency_conflict" });
    tabBack();
    await vi.waitFor(() => expect(byCourse()).toBe(before + 1));
    await vi.waitFor(() => expect(h.s.phase.value).toBe("active"));
  });

  it("reads the question the learner is on, not the first one", async () => {
    const h = await started();
    h.s.go(3);
    await vi.waitFor(() => expect(h.s.cards.value.has(3)).toBe(true));
    wall += RESYNC_MIN_GAP_MS.value;
    tabBack();
    await vi.waitFor(() => {
      const last = h.fetchMock.mock.calls.filter((c) => String(c[0]).includes("/session?sessionId")).pop();
      expect(new URL(String(last![0]), "http://x").searchParams.get("position")).toBe("3");
    });
  });

  it("reads nothing while the time is up and the server has not been heard (the retry is the learner's)", async () => {
    const h = await started();
    h.standIn.state.failing = { match: (p) => p.includes("/session?sessionId"), mode: "503", times: 1 };
    server += 30 * 60_000 + 1;
    mono += 30 * 60_000 + 1;
    await vi.waitFor(() => expect(h.s.expiryCheckFailed.value).toBe(true));
    expect(h.s.timeUp.value).toBe(true);
    const before = exactReads(h);
    tabBack();
    await sleep(30);
    expect(exactReads(h)).toBe(before);
    expect(h.s.timeUp.value).toBe(true);
  });

  it("reads nothing while the screen is not on the exam (a refused action leaves it on the failure screen)", async () => {
    const h = await started();
    answerNext(h, "/submit", 400, { error: "invalid_input" });
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(h.s.phase.value).toBe("failed"));
    const before = exactReads(h);
    tabBack();
    await sleep(30);
    expect(exactReads(h)).toBe(before);
    expect(h.s.phase.value).toBe("failed");
  });

  it("stops listening when the engine is gone: all three events of a returning tab are released", async () => {
    const onWindow = vi.spyOn(window, "removeEventListener");
    const onDocument = vi.spyOn(document, "removeEventListener");
    await started();
    scope?.stop();
    scope = null;
    expect(onWindow.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(["focus", "pageshow"]));
    expect(onDocument.mock.calls.map((c) => c[0])).toContain("visibilitychange");
  });
});

// The P3 tails of A7 PR2b (#823 "Left as P3"), each confirmed against the code before it was fixed.
describe("a failed card read belongs to its own question", () => {
  it("a read of a position the learner already left that fails does not show the retry notice on the current one", async () => {
    const h = await started();
    h.standIn.state.failing = { match: (p) => p.includes("position=2"), mode: "503", times: 1 };
    const release2 = h.hold((u) => u.includes("position=2"));
    const release3 = h.hold((u) => u.includes("position=3"));
    h.s.go(2); // fails at the server, the response arrives late
    h.s.go(3); // the learner has moved on
    await vi.waitFor(() => expect(h.s.cardLoading.value).toBe(true));
    release2();
    await vi.waitFor(() => expect(h.standIn.state.failing!.times).toBe(0));
    await sleep(20);
    // Position 3 is still loading: it is not in error because position 2 failed.
    expect(h.s.position.value).toBe(3);
    expect(h.s.cardError.value).toBe(false);
    release3();
    await vi.waitFor(() => expect(h.s.cards.value.has(3)).toBe(true));
    // Going back to the position that failed reads it again, and the notice is gone while it loads.
    h.s.go(2);
    expect(h.s.cardError.value).toBe(false);
    await vi.waitFor(() => expect(h.s.cards.value.has(2)).toBe(true));
  });

  it("a failure that lands for another position does not take the notice of the one the learner is on", async () => {
    const h = await started();
    h.standIn.state.failing = { match: (p) => /position=[23]/.test(p), mode: "503", times: 2 };
    const release3 = h.hold((u) => u.includes("position=3"));
    h.s.go(3); // fails at the server, the response is held
    await vi.waitFor(() => expect(h.standIn.state.failing!.times).toBe(1));
    h.s.go(2);
    await vi.waitFor(() => expect(h.s.cardError.value).toBe(true));
    release3();
    await sleep(30);
    expect(h.s.position.value).toBe(2);
    expect(h.s.cardError.value).toBe(true);
    h.s.retryCard();
    expect(h.s.cardError.value).toBe(false);
    await vi.waitFor(() => expect(h.s.cards.value.has(2)).toBe(true));
  });
});

describe("a finish that crosses a read-driven finish", () => {
  /** The finish answer is held while a card read, answered after the server finished, ends the exam first. */
  async function crossing() {
    const h = await started();
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    const releaseFinish = h.hold((u) => u.includes("/finish"));
    h.s.finish();
    await vi.waitFor(() => expect(h.standIn.state.calls.some((c) => c.path.includes("/finish"))).toBe(true));
    h.s.go(2); // answered with the finished snapshot: ends the exam from the read
    await vi.waitFor(() => expect(h.s.phase.value).toBe("results"));
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("ready"));
    return { h, releaseFinish };
  }

  it("ends the exam once: the results are read once, not again when the finish answer arrives", async () => {
    const { h, releaseFinish } = await crossing();
    expect(resultPages(h)).toHaveLength(1);
    releaseFinish();
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    await sleep(30);
    expect(resultPages(h)).toHaveLength(1);
    expect(h.s.phase.value).toBe("results");
    expect(h.s.results.value.status).toBe("ready");
  });

  it("does not leave the learner unable to start over while that finish answer is still on its way", async () => {
    const { h, releaseFinish } = await crossing();
    expect(h.s.busy.value).toBe(true); // the finish request is still in flight
    h.s.startOver();
    expect(h.s.phase.value).toBe("idle");
    expect(h.s.busy.value).toBe(false);
    releaseFinish();
    await sleep(40);
    // The late answer of the old exam does not bring it back over the start screen.
    expect(h.s.phase.value).toBe("idle");
    expect(h.s.snapshot.value).toBeNull();
    // And the next exam starts and works.
    h.s.start();
    await vi.waitFor(() => expect(h.s.phase.value).toBe("active"));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
  });

  it("a reload of a finished exam still reaches its results", async () => {
    const { h } = await crossing();
    h.s.reload();
    await vi.waitFor(() => expect(h.s.phase.value).toBe("results"));
    await vi.waitFor(() => expect(h.s.results.value.status).toBe("ready"));
  });
});

describe("the time-up flag after a check that asked for a reload", () => {
  it("is cleared when the reload finds the exam still running", async () => {
    const h = await started();
    // The device clock says the time is up; the server's clock says there is time left.
    const real = h.fetchMock as unknown as (url: string, init?: RequestInit) => Promise<Response>;
    let used = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (!used && String(url).includes("/session?sessionId")) {
          used = true;
          return new Response(JSON.stringify({ error: "idempotency_conflict" }), { status: 409 });
        }
        return real(url, init);
      }),
    );
    mono += 30 * 60_000 + 1;
    await vi.waitFor(() => expect(used).toBe(true));
    await vi.waitFor(() => expect(h.s.phase.value).toBe("active"));
    await vi.waitFor(() => expect(h.s.busy.value).toBe(false));
    expect(h.s.remainingMs.value).toBeGreaterThan(0);
    expect(h.s.timeUp.value).toBe(false);
    // The learner can act again.
    h.s.answer(standInKeyOf(h.standIn.questionIds()[0]));
    await vi.waitFor(() => expect(h.s.selectedAt(0)).toBe(standInKeyOf(h.standIn.questionIds()[0])));
    await vi.waitFor(() => expect(h.s.snapshot.value!.items[0].selectedOptionId).not.toBeNull());
  });
});
