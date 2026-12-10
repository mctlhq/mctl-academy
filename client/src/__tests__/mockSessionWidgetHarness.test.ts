/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount as mountWeb } from "@vue/test-utils";
import ServerMockResultsScreen from "../exam/components/ServerMockResultsScreen.vue";
import { readResultsPage } from "../exam/mockSession";
import { useRouterLinkStub } from "../test-utils/routerLinkStub";
// Plain JavaScript outside the client project: the harness is the REAL A7 service on a database, not a stand-in.
// @ts-expect-error TS7016: no declaration file for a .mjs file
import * as harness from "../../../tests/session-app/mock-harness.mjs";
// @ts-expect-error TS7016
import { openMockDb } from "../../../tests/session-app/mock-db.mjs";
// @ts-expect-error TS7016
import { ERAS } from "../../../tests/session-app/eras.mjs";
// @ts-expect-error TS7016
import { courseM, keyOf, mockBankOf, mockCourse } from "../../../tests/helpers/mock-fixture.mjs";
// @ts-expect-error TS7016
import { cleanBanks, newUser } from "../../../tests/helpers/session-fixture.mjs";
import {
  button,
  buttons,
  choose,
  deliverResult,
  heading,
  mount,
  page,
  radios,
  status,
  teardown,
  viewHtml,
  type Loose,
} from "./helpers/sessionViewHost";

// Issue #711 (A8a, task 4): view 2.0.0 in jsdom against the A8a harness (tests/session-app/mock-harness.mjs): the
// real A7 mock domain on a real database, called through the real personal MCP router in both protocol eras, on a
// controllable server clock. The device clock of the view is `performance.now`, controlled here by a spy; the device's
// wall clock (Date) is skewed where a test says so. Tests T2, T3, T4, T5, T6, T7 and T9 of the proposal, view side.
// The server side of the same tests is tests/session-app-mock-harness.test.mjs. Synthetic questions only (D3).
const { controllableClock, createMockHarness, finalizeOnWeb, mockWorld, tokenFor } = harness;

useRouterLinkStub();
vi.mock("../services/courseCatalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/courseCatalog")>()),
  domainTitlesFor: () => ({}),
}));

const VIEW = viewHtml("session-widget-2.0.0.html");
const MINUTE = 60_000;
const FIXED = new Date("2026-12-10T12:00:00.000Z");
const bankM = mockBankOf([courseM()]);
const bankN = mockBankOf([
  mockCourse(
    "course-n",
    [
      { need: 6, bank: 7 },
      { need: 6, bank: 7 },
    ],
    { timeLimitMinutes: 20 },
  ),
]);

const db = await openMockDb();
const SKIP = db.skip !== null;
const pool = db.pool as import("pg").Pool;
afterAll(async () => {
  await db.close();
  cleanBanks();
});

// The device clock of the card: performance.now, moved by hand. Nothing else of the clock is faked unless a test says so.
let perfNow = 5_000;
const elapse = (ms: number) => {
  perfNow += ms;
};
beforeEach(() => {
  perfNow = 5_000;
  vi.spyOn(performance, "now").mockImplementation(() => perfNow);
});
afterEach(() => {
  teardown();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
const d = describe.skipIf(SKIP);

type Era = "legacy" | "modern";
type Rig = Awaited<ReturnType<typeof rig>>;
const keyOfCourse = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** One learner, one harness world, one MCP client of one era; `tool` is what a host forwards for the card. */
async function rig(
  over: { era?: Era; bank?: unknown; clock?: unknown; limits?: unknown; readFinalizes?: boolean } = {},
) {
  const w = mockWorld({
    pool,
    bank: over.bank ?? bankM,
    ...(over.clock ? { clock: over.clock } : {}),
    ...over,
  });
  const userId = await newUser(pool);
  const clientOf = (world: any) =>
    ERAS[over.era ?? "legacy"](world.harness.app, world.harness.url, tokenFor(userId));
  const client = await clientOf(w);
  const forward = (c: any) => async (name: string, args: Loose) => {
    const r = await c.callTool({ name, arguments: args });
    return { content: r.content, structuredContent: r.structuredContent, isError: r.isError, _meta: r._meta };
  };
  return { w, userId, client, tool: forward(client), forward, clientOf };
}

/** What the host delivers to the card: the result of the model's own call. */
async function deliverGet(r: Rig, args: Loose) {
  const res = await r.tool("academy_get_session", args);
  deliverResult(res);
  return res;
}

/** The model started a mock and the host delivered its snapshot; the view is mounted but not yet live. */
async function started(r: Rig, caps?: object) {
  const k = keyOfCourse(1);
  const s = await r.tool("academy_start_session", {
    courseId: "course-m",
    idempotencyKey: k,
    mode: "mock_exam",
  });
  expect(s.isError, JSON.stringify(s.structuredContent)).not.toBe(true);
  const host = await mount(VIEW, caps);
  await deliverGet(r, { sessionId: s.structuredContent.snapshot.sessionId });
  return { host, snapshot: s.structuredContent.snapshot };
}
const settle = (host: any, r: { tool: any }) => host.settleAsync(r.tool);
const click = async (host: any, r: any, label: string) => {
  const b = button(label);
  if (!b) throw new Error(`no button ${label}; page: ${page()}`);
  b.click();
  await settle(host, r);
};
/** Continue: the card reads the session itself, so that it is live. */
async function live(r: Rig, caps?: object) {
  const ctx = await started(r, caps);
  await click(ctx.host, r, "Continue");
  return ctx;
}
const calls = (host: any) => host.calls().map((m: any) => m.params);
const names = (host: any) => calls(host).map((c: any) => c.name);
const optionIds = () => radios().map((x) => x.value);
/** The option that is right for the question on screen, from the fixture rule (never read from a bank). */
const rightOption = () =>
  keyOf(document.querySelector("legend")!.textContent!.match(/q-course-m-d\d-\d\d/)![0]);
const rowsOf = async (sql: string, args: unknown[]) => (await pool.query(sql, args)).rows;
const attempts = async (userId: string) =>
  (await rowsOf(`SELECT * FROM attempts WHERE user_id = $1`, [userId])).length;
const dump = async (userId: string) => ({
  s: await rowsOf(`SELECT xmin::text AS x, * FROM academy_session WHERE user_id = $1 ORDER BY id`, [userId]),
  i: await rowsOf(
    `SELECT i.xmin::text AS x, i.* FROM academy_session_item i JOIN academy_session s ON s.id = i.session_id WHERE s.user_id = $1 ORDER BY i.session_id, i.position`,
    [userId],
  ),
  a: await rowsOf(`SELECT xmin::text AS x, * FROM attempts WHERE user_id = $1 ORDER BY id`, [userId]),
  r: await rowsOf(
    `SELECT a.xmin::text AS x, a.* FROM academy_session_action a JOIN academy_session s ON s.id = a.session_id WHERE s.user_id = $1 ORDER BY a.session_id, a.action_key`,
    [userId],
  ),
});

/** Moves the server clock and the card's own clock together, as real time does. */
const pass = (r: Rig, ms: number) => {
  r.w.clock.advance(ms);
  elapse(ms);
};
/** A look from the learner: a visibility change makes the card re-derive its timer, whatever the timers did. */
const look = () => document.dispatchEvent(new Event("visibilitychange"));
const timer = () => document.getElementById("timer")!.textContent;

// ------------------------------------------------------------------------ T2

d.each(["legacy", "modern"] as Era[])("T2, view side, real service (%s era)", (era) => {
  const bankA = mockBankOf([courseM({ keyShift: 0 })]);
  const bankB = mockBankOf([courseM({ keyShift: 1 })]);
  const uuids = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

  /** Everything a learner or a watching host sees in one run on a bank: the DOM after each step and each message. */
  async function observe(bank: unknown) {
    const r = await rig({ era, bank, clock: controllableClock(FIXED) });
    const seen: string[] = [];
    const received: string[] = [];
    const record = () =>
      seen.push(
        [
          page(),
          status(),
          ...Array.from(document.querySelectorAll("#view *")).flatMap((e) =>
            Array.from(e.attributes)
              .filter((a) => !["value", "for", "id", "name"].includes(a.name))
              .map((a) => `${a.name}=${a.value}`),
          ),
          `checked radios: ${radios().filter((x) => x.checked).length} of ${radios().length}`,
          ...buttons().map((b) => `${b.textContent}:${b.disabled}`),
        ].join("\n"),
      );
    const tool = async (n: string, a: Loose) => {
      const res = await r.tool(n, a);
      received.push(JSON.stringify(res));
      return res;
    };
    const { host } = await started(r);
    record();
    button("Continue")!.click();
    await host.settleAsync(tool);
    record();
    for (let position = 0; position < 3; position += 1) {
      if (position > 0) {
        button("Next")!.click();
        await host.settleAsync(tool);
      }
      choose(optionIds()[position % 4]);
      button("Save answer")!.click();
      await host.settleAsync(tool);
      record();
    }
    button("Flag")!.click();
    await host.settleAsync(tool);
    record();
    button("Clear")!.click();
    await host.settleAsync(tool);
    record();
    const sent = host.sent.map(
      (m: any) =>
        `${m.method ?? "response"}:${JSON.stringify(Object.keys(m.params?.arguments ?? {}).sort())}`,
    );
    teardown();
    return { r, seen, received, sent };
  }

  it("banks that differ only in their keys look identical to the learner and to the host until the exam is finalized", async () => {
    const a = await observe(bankA);
    const b = await observe(bankB);
    expect(a.seen).toHaveLength(7);
    expect(b.seen).toEqual(a.seen);
    expect(b.sent).toEqual(a.sent);
    const strip = (xs: string[]) => xs.map((x) => x.replace(uuids, "ID"));
    expect(strip(b.received)).toEqual(strip(a.received));
    // No key, explanation, source or count of correct answers anywhere.
    for (const text of [...a.seen, ...a.received, ...a.sent]) {
      for (const marker of ["EXPLAIN", "EXCERPT", "SRC-TITLE"]) expect(text).not.toContain(marker);
      expect(text).not.toMatch(/"correct"|"skipped"|"verdict"/);
    }
    // Nothing was recorded as an attempt: with free revision a verdict would be an oracle.
    expect(await attempts(a.r.userId)).toBe(0);
  });

  it("the check can fail: the same comparison tells two banks with different stems apart", async () => {
    const other = mockBankOf([
      (() => {
        const c = courseM();
        return { ...c, questions: c.questions.map((q: any) => ({ ...q, stem: `${q.stem} (other)` })) };
      })(),
    ]);
    const a = await observe(bankA);
    const o = await observe(other);
    expect(o.seen).not.toEqual(a.seen);
  });
});

// ------------------------------------------------------------------------ T3

d("T3, view side: the timer against the real clock of the service", () => {
  it("is derived from the server's numbers: a device wall clock a day ahead or behind changes nothing", async () => {
    for (const skew of [86_400_000, -86_400_000]) {
      const r = await rig();
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + skew });
      const { host } = await live(r);
      expect(timer()).toBe("10:00");
      elapse(90_000);
      look();
      expect(timer()).toBe("8:30");
      vi.setSystemTime(Date.now() + skew * 2);
      elapse(1_000);
      look();
      expect(timer()).toBe("8:29");
      // Every response resets it from the server's own remaining time (the service clock moved 91 s).
      r.w.clock.advance(91_000);
      choose(optionIds()[0]);
      await click(host, r, "Save answer");
      expect(timer()).toBe("8:29");
      teardown();
      vi.useRealTimers();
    }
  });

  it("survives throttled timers: no tick for nine minutes, then one look reads the true time; the answer is still accepted", async () => {
    const r = await rig();
    const { host } = await live(r);
    // The iframe is hidden: its interval never fires. Only the clock moves.
    pass(r, 9 * MINUTE);
    expect(timer()).toBe("10:00");
    look();
    expect(timer()).toBe("1:00");
    expect(document.getElementById("over")!.hidden).toBe(true);
    choose(optionIds()[0]);
    await click(host, r, "Save answer");
    expect(status()).toBe("Answer saved.");
    expect(timer()).toBe("1:00");
    expect(await attempts(r.userId)).toBe(0);
  });

  it("at zero it announces and offers Show result; nothing is called by itself, then Show result reads the real state", async () => {
    const r = await rig();
    const { host } = await live(r);
    const base = host.calls().length;
    pass(r, 10 * MINUTE);
    look();
    expect(timer()).toBe("0:00");
    expect(document.getElementById("over")!.hidden).toBe(false);
    expect(status()).toBe("Time is over. Choose Show result.");
    await new Promise((res) => setTimeout(res, 30));
    expect(host.calls()).toHaveLength(base);
    // The server has finalized nothing, and the card did not ask it to.
    expect(
      ((await rowsOf(`SELECT status FROM academy_session WHERE user_id = $1`, [r.userId]))[0] as any).status,
    ).toBe("active");
    await click(host, r, "Show result");
    expect(host.calls()).toHaveLength(base + 1);
    expect(heading()).toBe("Time is over");
    expect(page()).toContain("Open Academy in the web to record the result.");
    expect(page()).not.toMatch(/Score|Correct/);
  });

  it("zero while a save is in flight: the card shows 0:00 and keeps the button off; the late answer returns the terminal state and is not recorded", async () => {
    const r = await rig();
    const { host } = await live(r);
    const base = host.calls().length;
    pass(r, 10 * MINUTE - 1_000);
    choose(optionIds()[0]);
    button("Save answer")!.click();
    expect(host.calls()).toHaveLength(base + 1);
    expect(status()).toBe("Saving your answer…");
    // The request is still on its way when the deadline passes.
    pass(r, 1_000);
    look();
    expect(timer()).toBe("0:00");
    expect(button("Show result")!.disabled).toBe(true);
    await settle(host, r);
    // The server judged it late: nothing recorded, the terminal snapshot shown, no call of the card's own.
    expect(host.calls()).toHaveLength(base + 1);
    expect(heading()).toBe("Time is over");
    expect(page()).toContain("This mock exam has ended.");
    const items = await rowsOf(
      `SELECT i.selected_option_id FROM academy_session_item i JOIN academy_session s ON s.id = i.session_id WHERE s.user_id = $1`,
      [r.userId],
    );
    expect(items.every((i: any) => i.selected_option_id === null)).toBe(true);
    const [row] = await rowsOf(`SELECT status, finished_reason FROM academy_session WHERE user_id = $1`, [
      r.userId,
    ]);
    expect(row).toMatchObject({ status: "finished", finished_reason: "expired" });
    // No answer was recorded, so the zero-answer rule holds: no attempt of any kind.
    expect(await attempts(r.userId)).toBe(0);
    await new Promise((res) => setTimeout(res, 30));
    expect(host.calls()).toHaveLength(base + 1);
  });

  it("a late answer after the card showed zero without a call: the same terminal state, and the answered one before it stands", async () => {
    const r = await rig();
    const { host } = await live(r);
    choose(optionIds()[0]);
    await click(host, r, "Save answer");
    await click(host, r, "Next");
    pass(r, 10 * MINUTE + 5_000);
    look();
    expect(timer()).toBe("0:00");
    choose(optionIds()[1]);
    const before = host.calls().length;
    await click(host, r, "Save answer");
    expect(host.calls()).toHaveLength(before + 1);
    expect(heading()).toBe("Time is over");
    const stored = await rowsOf(
      `SELECT i.position, i.selected_option_id FROM academy_session_item i JOIN academy_session s ON s.id = i.session_id WHERE s.user_id = $1 ORDER BY i.position`,
      [r.userId],
    );
    expect(stored[0].selected_option_id).not.toBeNull();
    expect(stored[1].selected_option_id).toBeNull();
    // One answered, six eligible unanswered: seven attempts, written by the finalization of this late request.
    expect(await attempts(r.userId)).toBe(7);
  });
});

// ------------------------------------------------------------------------ T4

d.each(["legacy", "modern"] as Era[])("T4, view side: remount mid-mock and after expiry (%s era)", (era) => {
  it("a new mount continues from the server: the saved answers, flags and the first unanswered question come back", async () => {
    const r = await rig({ era });
    const first = await live(r);
    choose(optionIds()[1]);
    await click(first.host, r, "Save answer");
    const saved = optionIds()[1];
    await click(first.host, r, "Flag");
    await click(first.host, r, "Next");
    teardown();
    // A new card: it knows nothing, the host delivers the model's read, Continue reads the session.
    const host = await mount(VIEW);
    await deliverGet(r, { courseId: "course-m", mode: "mock_exam" });
    expect(radios()).toHaveLength(0);
    expect(host.calls()).toHaveLength(0);
    await click(host, r, "Continue");
    expect(heading()).toBe("Question 2 of 7");
    expect(page()).toContain("Answered 1 of 7, flagged 1.");
    await click(host, r, "Previous");
    expect(radios().find((x) => x.checked)!.value).toBe(saved);
    expect(button("Remove flag")).toBeDefined();
  });

  it("after expiry nothing finalized shows no score and no result call; once the web recorded it, a new mount shows the real result", async () => {
    const r = await rig({ era });
    const { host, snapshot } = await live(r);
    choose(rightOption());
    await click(host, r, "Save answer");
    pass(r, 11 * MINUTE);
    teardown();
    const before = await dump(r.userId);
    const m2 = await mount(VIEW);
    await deliverGet(r, { sessionId: snapshot.sessionId });
    expect(heading()).toBe("Time is over");
    expect(page()).toContain("Open Academy in the web to record the result.");
    expect(page()).toContain("shows no score");
    expect(page()).not.toMatch(/Score|Correct|correct/);
    expect(button("Show results")).toBeUndefined();
    expect(m2.calls()).toHaveLength(0);
    expect(await dump(r.userId)).toEqual(before);
    // The learner opens the web: the real service finalizes (the harness read never does), and a fresh card shows it.
    await finalizeOnWeb(r.w.service, r.userId, snapshot.sessionId);
    teardown();
    const m3 = await mount(VIEW);
    await deliverGet(r, { sessionId: snapshot.sessionId });
    expect(heading()).toBe("Time is over");
    await click(m3, r, "Show results");
    expect(page()).toContain("Score: 1 of 7.");
    expect(names(m3)).toEqual(["academy_session_results"]);
  });
});

// ------------------------------------------------------------------------ T5

d("T5, view side: conflicts with a second client", () => {
  it("a stale save drops the cache, resends nothing and shows the server's selections", async () => {
    const r = await rig();
    const { host, snapshot } = await live(r);
    // The card reads two more questions (cached), then a second client of the same learner answers question 1.
    await click(host, r, "Next");
    await click(host, r, "Next");
    const readBefore = names(host).length;
    const second = await r.clientOf(r.w);
    const cards: any[] = [];
    for (const p of [0, 1]) {
      const g: any = await second.callTool({
        name: "academy_get_session",
        arguments: { sessionId: snapshot.sessionId, position: p },
      });
      cards.push(g.structuredContent.snapshot.currentItem);
    }
    const pick = keyOf(cards[0].questionId);
    const done: any = await second.callTool({
      name: "academy_submit_answer",
      arguments: {
        sessionId: snapshot.sessionId,
        expectedSessionVersion: 1,
        questionId: cards[0].questionId,
        questionRevision: cards[0].questionRevision,
        action: "answer",
        optionId: pick,
        idempotencyKey: keyOfCourse(77),
      },
    });
    expect(done.isError).not.toBe(true);
    // The card, on version 1, saves question 3.
    expect(heading()).toBe("Question 3 of 7");
    choose(optionIds()[2]);
    expect(button("Save answer")!.disabled).toBe(false);
    const attemptedBefore = await dump(r.userId);
    await click(host, r, "Save answer");
    expect(names(host).length).toBe(readBefore + 1);
    expect(page()).toContain("The session moved on, so your choice was not recorded. Choose again.");
    expect(status()).toBe("The session moved on, so your choice was not recorded. Choose again.");
    // Nothing was sent again by the card, and nothing was written by the refused save.
    await new Promise((res) => setTimeout(res, 30));
    expect(names(host).length).toBe(readBefore + 1);
    expect(await dump(r.userId)).toEqual(attemptedBefore);
    // The card now shows the server's first unanswered question (2), with no selection; question 1 is marked
    // answered in the navigator, and the choice that was not saved is gone.
    expect(heading()).toBe("Question 2 of 7");
    expect(radios().find((x) => x.checked)).toBeUndefined();
    const navHint = Array.from(document.querySelectorAll<HTMLButtonElement>("details .actions button")).map(
      (b) => b.getAttribute("aria-label"),
    );
    expect(navHint[0]).toContain("answered");
    // The cache was dropped: question 1 was read before the conflict, and going back to it is a read again.
    const callsBefore = names(host).length;
    await click(host, r, "Previous");
    expect(names(host).length).toBe(callsBefore + 1);
    expect(calls(host).at(-1)).toMatchObject({ name: "academy_get_session", arguments: { position: 0 } });
    // And what it shows is the other client's choice, the server's.
    expect(radios().find((x) => x.checked)!.value).toBe(pick);
    await second.close();
  });

  it("a stale finish ('Yes, finish the exam' on an old version) ends nothing: the card shows the server's state and resends nothing", async () => {
    const r = await rig();
    const { host, snapshot } = await live(r);
    // A second client of the same learner answers question 1 (version 1 -> 2) while the card still holds version 1.
    const second = await r.clientOf(r.w);
    const g: any = await second.callTool({
      name: "academy_get_session",
      arguments: { sessionId: snapshot.sessionId, position: 0 },
    });
    const card = g.structuredContent.snapshot.currentItem;
    const pick = keyOf(card.questionId);
    const done: any = await second.callTool({
      name: "academy_submit_answer",
      arguments: {
        sessionId: snapshot.sessionId,
        expectedSessionVersion: 1,
        questionId: card.questionId,
        questionRevision: card.questionRevision,
        action: "answer",
        optionId: pick,
        idempotencyKey: keyOfCourse(78),
      },
    });
    expect(done.isError).not.toBe(true);
    const before = await dump(r.userId);
    await click(host, r, "Finish exam");
    await click(host, r, "Finish exam");
    const sent = names(host).length;
    await click(host, r, "Yes, finish the exam");
    // One finish call, with the version the card held; the server refused it.
    expect(names(host).length).toBe(sent + 1);
    expect(calls(host).at(-1)).toMatchObject({
      name: "academy_finish_session",
      arguments: { expectedSessionVersion: 1 },
    });
    expect(heading()).not.toBe("Exam finished");
    expect(page()).not.toMatch(/Score|Show results/);
    expect(page()).toContain("The session moved on");
    // Nothing was written by the refused finish, and the card sends nothing more on its own.
    await new Promise((res) => setTimeout(res, 30));
    expect(names(host).length).toBe(sent + 1);
    expect(await dump(r.userId)).toEqual(before);
    const [row] = await rowsOf(`SELECT status FROM academy_session WHERE user_id = $1`, [r.userId]);
    expect(row.status).toBe("active");
    expect(await attempts(r.userId)).toBe(0);
    await second.close();
  });

  it("an item that becomes withdrawn loses its cached text at once, and the card never asks for it again", async () => {
    const r = await rig();
    const { host } = await live(r);
    // Read every question so that all seven are cached.
    for (let p = 1; p < 7; p += 1) await click(host, r, "Next");
    const stemOfLast = document.querySelector("legend")!.textContent!;
    expect(stemOfLast).toMatch(/STEM q-course-m-d3-\d\d/);
    const gone = stemOfLast.match(/q-course-m-d3-\d\d/)![0];
    // The bank of the same course later: that question left it.
    const base = courseM();
    const later = mockWorld({
      pool,
      bank: mockBankOf([{ ...base, questions: base.questions.filter((q: any) => q.id !== gone) }]),
      clock: r.w.clock,
    });
    const laterClient = await ERAS.legacy(later.harness.app, later.harness.url, tokenFor(r.userId));
    const viaLater = async (name: string, args: Loose) => {
      const x = await laterClient.callTool({ name, arguments: args });
      return {
        content: x.content,
        structuredContent: x.structuredContent,
        isError: x.isError,
        _meta: x._meta,
      };
    };
    await click(host, r, "Previous");
    for (let p = 5; p > 0; p -= 1) await click(host, r, "Previous");
    choose(optionIds()[0]);
    button("Save answer")!.click();
    await host.settleAsync(viaLater);
    expect(status()).toBe("Answer saved.");
    const before = names(host).length;
    // Jump to the withdrawn position through the navigator: no call, no text.
    const nav = Array.from(document.querySelectorAll<HTMLButtonElement>("details .actions button"));
    const target = nav.find((b) => /no longer available/.test(b.getAttribute("aria-label") ?? ""))!;
    expect(target).toBeDefined();
    target.click();
    await host.settleAsync(viaLater);
    expect(names(host).length).toBe(before);
    expect(heading()).toBe("Question 7 of 7");
    expect(page()).toContain("This question is no longer available.");
    expect(page()).not.toContain(gone);
    expect(radios()).toHaveLength(0);
    await laterClient.close();
  });
});

// ------------------------------------------------------------------------ T6

d("T6, view side: unavailable and unknown availability, from the real service", () => {
  const short = mockBankOf([
    mockCourse("course-s", [
      { need: 2, bank: 3 },
      { need: 2, bank: 1 },
    ]),
  ]);
  const odd = mockBankOf([mockCourse("course-q", [{ need: 2, bank: 3 }], { questionCount: 5 })]);

  async function entry(r: Rig, courseId: string) {
    const host = await mount(VIEW);
    await deliverGet(r, { courseId, mode: "mock_exam" });
    await click(host, r, "Mock exam");
    return host;
  }
  const noStart = () => expect(buttons().some((b) => /start/i.test(b.textContent!))).toBe(false);

  it("deficit: the short domain is named with its numbers, and no start is offered", async () => {
    const r = await rig({ bank: short });
    const host = await entry(r, "course-s");
    expect(page()).toContain("A mock exam is not available for this course yet.");
    expect(page()).toContain("Domain 2: needs 2, has 1.");
    noStart();
    expect(names(host)).toEqual(["academy_course"]);
    expect(await attempts(r.userId)).toBe(0);
  });

  it("quota mismatch: unavailable with no deficit listed, no start", async () => {
    const r = await rig({ bank: odd });
    await entry(r, "course-q");
    expect(page()).toContain("A mock exam is not available for this course yet.");
    expect(page()).not.toMatch(/needs \d+, has \d+/);
    noStart();
  });

  it("unknown, unreadable configuration: never shown as available or as unavailable, no start", async () => {
    const r = await rig({ bank: { ...bankM, getMockConfig: () => ({ questionCount: -1 }) } });
    await entry(r, "course-m");
    expect(page()).not.toContain("A mock exam is not available");
    expect(page()).not.toMatch(/\d+ questions, \d+ minutes/);
    expect(page()).toContain("That could not be read. Nothing was changed.");
    // No way to start a MOCK from here (the practice start of the same entry screen is not a mock).
    expect(button("Start mock exam")).toBeUndefined();
    expect(button("Yes, start the exam")).toBeUndefined();
  });

  it("unknown, a service without the policy (the course answers with no counts): the card says it could not read", async () => {
    const r = await rig();
    const noPolicy = { ...r.w.service };
    delete noPolicy.mockAvailability;
    const h = createMockHarness({ service: noPolicy, pool, bank: bankM, clock: controllableClock() });
    const c = await ERAS.legacy(h.app, h.url, tokenFor(r.userId));
    const tool = async (name: string, args: Loose) => {
      const x = await c.callTool({ name, arguments: args });
      return {
        content: x.content,
        structuredContent: x.structuredContent,
        isError: x.isError,
        _meta: x._meta,
      };
    };
    const host = await mount(VIEW);
    deliverResult(await tool("academy_get_session", { courseId: "course-m", mode: "mock_exam" }));
    button("Mock exam")!.click();
    await host.settleAsync(tool);
    expect(page()).toContain("could not read whether a mock exam is available");
    noStart();
    await c.close();
  });

  it("T11 (a): available at the entry, short at the start: the real refusal (mock_unavailable) records nothing, and the card shows its deficits and no start", async () => {
    // Control: A8a task 5 (a) reverted (typed() without the mock_unavailable branch): the generic text comes back.
    const r = await rig();
    const host = await mount(VIEW);
    await deliverGet(r, { courseId: "course-m", mode: "mock_exam" });
    await click(host, r, "Mock exam");
    expect(button("Start mock exam")).toBeDefined();
    // The bank-size line of the course read, before the start (course-m is below the repeat threshold).
    expect(page()).toMatch(/7 questions, 10 minutes\. The course has 15 eligible questions\./);
    button("Start mock exam")!.click();
    // The bank loses eligible questions before the learner confirms.
    const base = courseM();
    const thin = mockWorld({
      pool,
      bank: mockBankOf([
        { ...base, questions: base.questions.filter((q: any) => !/-d2-0[1-4]$/.test(q.id)) },
      ]),
      clock: r.w.clock,
    });
    const c = await ERAS.legacy(thin.harness.app, thin.harness.url, tokenFor(r.userId));
    const viaThin = async (name: string, args: Loose) => {
      const x = await c.callTool({ name, arguments: args });
      return {
        content: x.content,
        structuredContent: x.structuredContent,
        isError: x.isError,
        _meta: x._meta,
      };
    };
    const before = await dump(r.userId);
    button("Yes, start the exam")!.click();
    await host.settleAsync(viaThin);
    expect(heading()).toBe("Mock exam: Course course-m");
    expect(page()).not.toContain("The server refused this request.");
    expect(page()).toContain("A mock exam is not available for this course yet.");
    // Domain 2 kept one of its five questions and needs two; the refusal names domains by id.
    expect(Array.from(document.querySelectorAll("#view li")).map((x) => x.textContent)).toEqual([
      "domain-2: needs 2, has 1.",
    ]);
    // The bank-size line and the repeat disclosure came from the course read: dropped with it.
    expect(page()).not.toMatch(/\d+ questions, \d+ minutes|eligible questions|Most questions repeat/);
    expect(page()).not.toMatch(/deficit|quota_mismatch/);
    expect(buttons().some((b) => /start/i.test(b.textContent!))).toBe(false);
    expect(await dump(r.userId)).toEqual(before);
    await new Promise((res) => setTimeout(res, 30));
    expect(names(host)).toEqual(["academy_course", "academy_start_session"]);
    await c.close();
  });
});

// ------------------------------------------------------------------------ T16

d("T16 (A8a task 5 (f)): Reload from the mock entry reads the mock, with a practice session active", () => {
  // Control: (f) reverted (reload() sends no `mode`, and gone() names a practice session).
  /** A learner with an active practice session, on the mock entry screen, who confirms the start; `lose` decides
   * whether the start reaches the service before its response is lost. */
  async function lostStart(r: Rig, recorded: boolean) {
    const p = await r.tool("academy_start_session", {
      courseId: "course-m",
      idempotencyKey: keyOfCourse(31),
    });
    expect(p.isError, JSON.stringify(p.structuredContent)).not.toBe(true);
    expect(p.structuredContent.snapshot.mode).toBe("practice");
    const host = await mount(VIEW);
    await deliverGet(r, { courseId: "course-m", mode: "mock_exam" });
    await click(host, r, "Mock exam");
    button("Start mock exam")!.click();
    button("Yes, start the exam")!.click();
    await host.settleAsync(async (name: string, args: Loose) => {
      if (recorded) await r.tool(name, args);
      throw new Error("the response was lost");
    });
    expect(page()).toContain("We could not confirm that this went through.");
    return host;
  }

  it("a recorded start whose response was lost reloads into the mock, never the practice question, and writes nothing", async () => {
    const r = await rig();
    const host = await lostStart(r, true);
    const before = await dump(r.userId);
    await click(host, r, "Reload");
    expect(calls(host).at(-1)).toEqual({
      name: "academy_get_session",
      arguments: { courseId: "course-m", mode: "mock_exam" },
    });
    expect(heading()).toBe("Question 1 of 7");
    expect(page()).not.toContain("Practice question");
    expect(await dump(r.userId)).toEqual(before);
  });

  it("an unrecorded one says that no mock exam is open for this course", async () => {
    const r = await rig();
    const host = await lostStart(r, false);
    const before = await dump(r.userId);
    await click(host, r, "Reload");
    expect(calls(host).at(-1).arguments).toEqual({ courseId: "course-m", mode: "mock_exam" });
    expect(page()).toContain("No mock exam is open for this course.");
    expect(page()).not.toMatch(/practice session no longer exists|Practice question/);
    expect(radios()).toHaveLength(0);
    expect(await dump(r.userId)).toEqual(before);
  });
});

// ------------------------------------------------------------------------ T7

type Outcome = "correct" | "incorrect" | "unanswered" | "withdrawn";
/** What a learner reads off the web results screen, fed with the page the real service sent. */
function webView(body: unknown) {
  const read = readResultsPage(body);
  expect(read, "the web client reads the real page").not.toBeNull();
  const w = mountWeb(ServerMockResultsScreen, {
    props: { results: { status: "ready", summary: read!.summary, items: read!.items } as any },
  });
  const n = (cls: string) => Number(w.find(`.${cls} strong`).text());
  const link = w.findAll('a[href^="/practice?domain="]')[0];
  const withdrawn = w.find('[data-testid="mock-results-withdrawn"]');
  const label: Record<string, Outcome> = {
    "✓ Correct": "correct",
    "✗ Incorrect": "incorrect",
    "– Not answered": "unanswered",
    "– No longer available": "withdrawn",
  };
  return {
    score: w.find('[data-testid="score"]').text().replace(/\s+/g, "").replace("correct", ""),
    correct: n("count-correct"),
    incorrect: n("count-incorrect"),
    unanswered: n("count-unanswered"),
    withdrawn: withdrawn.exists() ? Number(withdrawn.text().match(/^\s*(\d+)/)![1]) : 0,
    domains: w.findAll(".mock-results-domains li").map((li) => {
      const [title, share] = li.findAll("span").map((e) => e.text());
      return `${title}|${share.replace(/\s*\/\s*/, "|")}`;
    }),
    weakest: link ? link.text().replace(/^Practice\s+/, "") : null,
    rows: w.findAll(".mock-results-question").map((li) => label[li.find(".outcome").text()]),
    text: w.text(),
  };
}

/** What a learner reads off the card, from the same real page (`html` is the view under test). */
async function cardView(r: Rig, sessionId: string, html: string = VIEW) {
  const host = await mount(html);
  await deliverGet(r, { sessionId });
  expect(heading()).toBe("Mock exam finished");
  button("Show results")!.click();
  await host.settleAsync(r.tool);
  const text = page();
  const m = text.match(/Correct (\d+), not correct (\d+), not answered (\d+), total (\d+)\./)!;
  const gone = text.match(/No longer available, not counted: (\d+)\./);
  const weak = text.match(/Weakest domain: (.*) \((\d+) of (\d+)\)\./);
  const rows = Array.from(document.querySelectorAll("#view ul")).at(-1)
    ? Array.from(document.querySelectorAll("#view li"))
        .map((li) =>
          li.textContent!.match(/^Question (\d+): (correct|not correct|not answered|no longer available)/),
        )
        .filter(Boolean)
        .map(
          (x) =>
            ({
              correct: "correct",
              "not correct": "incorrect",
              "not answered": "unanswered",
              "no longer available": "withdrawn",
            })[x![2]] as Outcome,
        )
    : [];
  const out = {
    score: text
      .match(/Score: (\d+) of (\d+)\./)!
      .slice(1)
      .join("/"),
    correct: Number(m[1]),
    incorrect: Number(m[2]),
    unanswered: Number(m[3]),
    total: Number(m[4]),
    withdrawn: gone ? Number(gone[1]) : 0,
    domains: Array.from(document.querySelectorAll("#view li"))
      .map((li) => li.textContent!.match(/^(.*): (\d+) of (\d+) correct/))
      .filter(Boolean)
      .map((x) => `${x![1]}|${x![2]}|${x![3]}`),
    weakest: weak ? weak[1] : null,
    rows,
    text,
  };
  teardown();
  return out;
}

async function pageOf(r: Rig, sessionId: string) {
  return (await r.tool("academy_session_results", { sessionId, limit: 10 })).structuredContent;
}

// Counters, not random numbers: every run draws the same keys, and none is drawn twice.
let nextStartKey = 500;
let nextSaveKey = 100_000;

/** A finished real mock on a bank with these answers: position -> "right" | "wrong" (others stay unanswered). */
async function finished(r: Rig, plan: Record<number, "right" | "wrong">, bankAfter?: unknown) {
  const s = await r.tool("academy_start_session", {
    courseId: "course-m",
    idempotencyKey: keyOfCourse(nextStartKey++),
    mode: "mock_exam",
  });
  let snap = s.structuredContent.snapshot;
  const sid = snap.sessionId;
  for (const [pos, how] of Object.entries(plan)) {
    const g = await r.tool("academy_get_session", { sessionId: sid, position: Number(pos) });
    const card = g.structuredContent.snapshot.currentItem;
    const right = keyOf(card.questionId);
    const optionId = how === "right" ? right : right === "a" ? "b" : "a";
    const x = await r.tool("academy_submit_answer", {
      sessionId: sid,
      expectedSessionVersion: snap.sessionVersion,
      questionId: card.questionId,
      questionRevision: card.questionRevision,
      action: "answer",
      optionId,
      idempotencyKey: keyOfCourse(nextSaveKey++),
    });
    expect(x.isError, JSON.stringify(x.structuredContent)).not.toBe(true);
    snap = x.structuredContent.snapshot;
  }
  let reader = r;
  if (bankAfter) {
    const later = mockWorld({ pool, bank: bankAfter, clock: r.w.clock });
    const c = await ERAS.legacy(later.harness.app, later.harness.url, tokenFor(r.userId));
    reader = {
      ...r,
      tool: async (name: string, args: Loose) => {
        const x = await c.callTool({ name, arguments: args });
        return {
          content: x.content,
          structuredContent: x.structuredContent,
          isError: x.isError,
          _meta: x._meta,
        };
      },
    } as Rig;
  }
  const f = await reader.tool("academy_finish_session", {
    sessionId: sid,
    expectedSessionVersion: snap.sessionVersion,
  });
  expect(f.isError, JSON.stringify(f.structuredContent)).not.toBe(true);
  return { sid, reader };
}

const FIXTURES: Array<[string, Record<number, "right" | "wrong">, ((base: any) => unknown) | null]> = [
  [
    "mixed: right, wrong and unanswered (recorded as incorrect attempts because the mock has an answer)",
    { 0: "right", 1: "wrong", 3: "right", 6: "wrong" },
    null,
  ],
  [
    "nothing answered: every question unanswered and NOT recorded (no attempt), the denominator still 7",
    {},
    null,
  ],
  [
    "a tie: domains 2 and 3 both at zero, the first listed wins",
    { 0: "right", 1: "right", 2: "wrong", 3: "wrong", 5: "wrong" },
    null,
  ],
  [
    "every answered question right: unanswered stays apart from incorrect",
    { 0: "right", 1: "right", 2: "right" },
    null,
  ],
  [
    "a withdrawn question beside scored ones: counted apart, out of the total, no text",
    { 0: "right", 3: "wrong" },
    (base) => ({ ...base, questions: base.questions.filter((q: any) => q.id !== "q-course-m-d3-01") }),
  ],
];

d("T7, results parity with the web component, on pages the real service sent", () => {
  it.each(FIXTURES)("%s", async (_name, plan, edit) => {
    const r = await rig();
    const base = courseM();
    const { sid, reader } = await finished(r, plan, edit ? mockBankOf([edit(base)]) : undefined);
    const body: any = await pageOf(reader as Rig, sid);
    const w = webView(body);
    const c = await cardView(reader as Rig, sid);
    expect(c.score).toBe(w.score);
    expect([c.correct, c.incorrect, c.unanswered, c.withdrawn]).toEqual([
      w.correct,
      w.incorrect,
      w.unanswered,
      w.withdrawn,
    ]);
    // The stated total is correct + incorrect + unanswered; withdrawn is outside it.
    expect(c.total).toBe(c.correct + c.incorrect + c.unanswered);
    expect(c.total).toBe(body.summary.score.denominator);
    expect(c.withdrawn).toBe(body.summary.counts.withdrawn);
    // Written out from the fixture, not read back from the service: 7 questions, one of them withdrawn or not.
    expect(c.withdrawn).toBe(edit ? 1 : 0);
    expect(c.total).toBe(7 - (edit ? 1 : 0));
    expect(c.domains.slice(0, body.summary.domains.length)).toEqual(w.domains);
    expect(c.weakest).toBe(w.weakest);
    // The review, position by position: the same outcome on both screens.
    expect(c.rows).toEqual(w.rows);
    expect(c.rows).toHaveLength(7);
    // Unanswered is its own class on both: never folded into incorrect, whether or not it was recorded.
    expect(c.unanswered).toBe(
      Object.keys(plan).length === 7 ? 0 : 7 - Object.keys(plan).length - c.withdrawn,
    );
    // Withdrawn content is not shown on either screen.
    if (c.withdrawn > 0) {
      expect(c.text).not.toContain("q-course-m-d3-01");
      expect(w.text).not.toContain("q-course-m-d3-01");
      expect(w.rows[5]).toBe("withdrawn");
    }
    // What the finalization recorded: answered items, plus unanswered eligible ones only if there was an answer.
    const recorded = await attempts(r.userId);
    expect(recorded).toBe(Object.keys(plan).length === 0 ? 0 : 7 - c.withdrawn);
  });

  it("the check can fail: a view whose weakest-domain tie-break is reversed disagrees with the web screen on the tie fixture", async () => {
    const r = await rig();
    const { sid } = await finished(r, FIXTURES[2][1]);
    const body: any = await pageOf(r, sid);
    const w = webView(body);
    const good = await cardView(r, sid);
    expect(good.weakest).toBe(w.weakest);
    const mutated = VIEW.replace(
      "d.correct / d.total < weakest.correct / weakest.total",
      "d.correct / d.total <= weakest.correct / weakest.total",
    );
    expect(mutated).not.toBe(VIEW);
    const bad = await cardView(r, sid, mutated);
    expect(bad.weakest).not.toBe(w.weakest);
  });

  it("the check can fail: a view that folds unanswered into incorrect disagrees on the counts", async () => {
    const r = await rig();
    const { sid } = await finished(r, FIXTURES[1][1]);
    const body: any = await pageOf(r, sid);
    const w = webView(body);
    expect([w.incorrect, w.unanswered]).toEqual([0, 7]);
    const mutated = VIEW.replace(
      'not correct ${add("incorrect")}',
      'not correct ${add("incorrect") + add("unanswered")}',
    );
    expect(mutated).not.toBe(VIEW);
    const bad = await cardView(r, sid, mutated);
    expect(bad.incorrect).not.toBe(w.incorrect);
  });
});

// ------------------------------------------------------------------------ T9

d("T9, view side: the call count of a full mock and the limiter", () => {
  it("a full 7-question mock through the card is 17 calls: course, start, 6 reads, 7 saves, finish, results", async () => {
    const r = await rig();
    const host = await mount(VIEW);
    await deliverGet(r, { courseId: "course-m", mode: "mock_exam" });
    await click(host, r, "Mock exam");
    await click(host, r, "Start mock exam");
    await click(host, r, "Yes, start the exam");
    expect(heading()).toBe("Question 1 of 7");
    for (let p = 0; p < 7; p += 1) {
      if (p > 0) await click(host, r, "Next");
      choose(optionIds()[0]);
      await click(host, r, "Save answer");
    }
    await click(host, r, "Finish exam");
    await click(host, r, "Finish exam");
    await click(host, r, "Yes, finish the exam");
    await click(host, r, "Show results");
    const count = (n: string) => names(host).filter((x: string) => x === n).length;
    expect(names(host)).toHaveLength(17);
    expect([
      count("academy_course"),
      count("academy_start_session"),
      count("academy_get_session"),
      count("academy_submit_answer"),
      count("academy_finish_session"),
      count("academy_session_results"),
    ]).toEqual([1, 1, 6, 7, 1, 1]);
    expect(page()).toContain("Score:");
    // The harness saw exactly those calls and the model's one read.
    expect(r.w.harness.calls).toHaveLength(17 + 1);
  });

  it("a 12-question mock: results come ten at a time, one call per click", async () => {
    const r = await rig({ bank: bankN });
    const s = await r.tool("academy_start_session", {
      courseId: "course-n",
      idempotencyKey: keyOfCourse(9),
      mode: "mock_exam",
    });
    const host = await mount(VIEW);
    await deliverGet(r, { sessionId: s.structuredContent.snapshot.sessionId });
    await click(host, r, "Continue");
    await click(host, r, "Finish exam");
    await click(host, r, "Finish exam");
    await click(host, r, "Yes, finish the exam");
    await click(host, r, "Show results");
    expect(page()).toContain("Score: 0 of 12.");
    expect(button("More results")).toBeDefined();
    const before = names(host).length;
    await click(host, r, "More results");
    expect(names(host).length).toBe(before + 1);
    expect(calls(host).at(-1).arguments).toMatchObject({ cursor: 10, limit: 10 });
    expect(button("More results")).toBeUndefined();
  });

  it.each(["legacy", "modern"] as Era[])(
    "a 429 of the real limiter keeps the screen and says busy; one call per activation, never resent, nothing recorded (%s era)",
    async (era) => {
      const r = await rig({
        era,
        limits: { ipMax: Number.MAX_SAFE_INTEGER, tokenMax: 40, windowMs: 60 * MINUTE },
      });
      const { host } = await live(r);
      // Use up the token's budget through another client, until the router refuses.
      const other = await r.clientOf(r.w);
      let refused = false;
      for (let n = 0; n < 60 && !refused; n += 1) {
        try {
          await other.callTool({ name: "academy_course", arguments: { courseId: "course-m" } });
        } catch {
          refused = true;
        }
      }
      expect(refused).toBe(true);
      const before = await dump(r.userId);
      const sent = host.calls().length;
      choose(optionIds()[0]);
      button("Save answer")!.click();
      await settle(host, r);
      expect(host.calls()).toHaveLength(sent + 1);
      expect(page()).toContain("The service is busy. Nothing was recorded. Try again in a moment.");
      expect(heading()).toBe("Question 1 of 7");
      expect(radios().length).toBeGreaterThan(0);
      await new Promise((res) => setTimeout(res, 30));
      expect(host.calls()).toHaveLength(sent + 1);
      // One manual retry is one more call with the same key, still refused, still nothing recorded.
      const firstKey = calls(host).at(-1).arguments.idempotencyKey;
      await click(host, r, "Try again");
      expect(host.calls()).toHaveLength(sent + 2);
      expect(calls(host).at(-1).arguments.idempotencyKey).toBe(firstKey);
      expect(await dump(r.userId)).toEqual(before);
      await other.close().catch(() => undefined);
    },
  );
});
