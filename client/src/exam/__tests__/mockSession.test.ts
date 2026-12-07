/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import { recover, type ServerAnswer } from "../../practice/sessionRecovery";
import {
  MOCK_DIALECT,
  expectedOverlap,
  mostQuestionsRepeat,
  readAvailability,
  readMockCard,
  readMockSnapshot,
  readResultsPage,
  readUnavailable,
} from "../mockSession";
import { LEAK, createMockStandIn, standInKeyOf } from "../../test-utils/mockSessionStandIn";

// Issue #710 (A7), PR2b: the readers of what the server sends of a mock, and the recovery of its answers.
// Synthetic bodies from the stand-in of the contract; nothing here is an Academy question.

const KEY = "11111111-1111-4111-8111-111111111111";
const body = (r: { body: unknown }) => r.body as any;

function started(over: Parameters<typeof createMockStandIn>[0] = {}) {
  const s = createMockStandIn(over);
  const start = body(
    s.handle("POST", "/api/practice-sessions/start", {
      mode: "mock_exam",
      courseId: "agentic-ai-builder",
      idempotencyKey: KEY,
    }),
  );
  return { s, snap: start.snapshot as any };
}

describe("readMockSnapshot", () => {
  it("reads a snapshot as the server builds it", () => {
    const { snap } = started();
    const read = readMockSnapshot(snap)!;
    expect(read.status).toBe("active");
    expect(read.items).toHaveLength(6);
    expect(read.currentItem?.position).toBe(0);
    expect(read.counts).toEqual({ total: 6, answered: 0, withdrawn: 0, remaining: 6 });
  });

  it("copies the listed fields only: a key, an explanation and a count that a body carried never reach the state", () => {
    const { snap } = started({ poison: true });
    expect(JSON.stringify(snap)).toContain(LEAK);
    const read = readMockSnapshot(snap)!;
    expect(JSON.stringify(read)).not.toContain(LEAK);
    expect(Object.keys(read.counts).sort()).toEqual(["answered", "remaining", "total", "withdrawn"]);
    expect(Object.keys(read.currentItem!).sort()).toEqual(
      [
        "domainTitle",
        "flagged",
        "options",
        "position",
        "questionId",
        "questionRevision",
        "selectedOptionId",
        "stem",
      ].sort(),
    );
    for (const o of read.currentItem!.options) expect(Object.keys(o).sort()).toEqual(["id", "text"]);
    for (const i of read.items)
      expect(Object.keys(i).sort()).toEqual([
        "answered",
        "flagged",
        "position",
        "selectedOptionId",
        "withdrawn",
      ]);
    expect(Object.keys(read).sort()).toEqual(
      [
        "counts",
        "courseId",
        "currentItem",
        "expiresAt",
        "items",
        "serverNow",
        "sessionId",
        "sessionVersion",
        "status",
      ].sort(),
    );
    expect(Object.keys(readMockCard(snap.currentItem)!).sort()).toEqual(
      ["domainTitle", "options", "position", "questionId", "questionRevision", "stem"].sort(),
    );
  });

  it("a finished snapshot keeps the stored correct count and no item", () => {
    const { s, snap } = started();
    const id = snap.sessionId;
    s.handle("POST", "/api/practice-sessions/submit", {
      sessionId: id,
      expectedSessionVersion: snap.sessionVersion,
      questionId: snap.currentItem.questionId,
      questionRevision: snap.currentItem.questionRevision,
      action: "answer",
      optionId: standInKeyOf(snap.currentItem.questionId),
      idempotencyKey: "22222222-2222-4222-8222-000000000001",
    });
    const fin = body(
      s.handle("POST", "/api/practice-sessions/finish", { sessionId: id, expectedSessionVersion: 2 }),
    ).snapshot;
    const read = readMockSnapshot(fin)!;
    expect(read.status).toBe("finished");
    expect(read.counts.correct).toBe(1);
    expect(read.currentItem).toBeNull();
  });

  it("refuses what is not one: an unreadable body is never an empty exam", () => {
    const { snap } = started();
    const clone = () => JSON.parse(JSON.stringify(snap));
    const mutate = (f: (s: any) => void) => {
      const c = clone();
      f(c);
      return c;
    };
    const bad: unknown[] = [null, undefined, [], "x", {}, 7];
    bad.push(
      mutate((s) => delete s.sessionId),
      mutate((s) => (s.mode = "practice")),
      mutate((s) => (s.status = "paused")),
      mutate((s) => (s.sessionVersion = "4")),
      mutate((s) => delete s.serverNow),
      mutate((s) => (s.expiresAt = "soon")),
      mutate((s) => (s.counts = { total: 1 })),
      mutate((s) => (s.counts.remaining = -1)),
      mutate((s) => delete s.items),
      mutate((s) => (s.items = [])),
      mutate((s) => s.items.pop()),
      mutate((s) => (s.items[1].position = 5)),
      mutate((s) => (s.items[0].answered = true)),
      mutate((s) => (s.items[0].selectedOptionId = 3)),
      mutate((s) => delete s.currentItem.stem),
      mutate((s) => (s.currentItem.flagged = "no")),
      // Finished without a reason or without the stored count; active with a reason.
      mutate((s) => (s.status = "finished")),
      mutate((s) => (s.finishedReason = "expired")),
      mutate((s) => ((s.status = "finished"), (s.finishedReason = "expired"))),
    );
    for (const b of bad) expect(readMockSnapshot(b), JSON.stringify(b)).toBeNull();
  });
});

describe("readAvailability and readUnavailable", () => {
  it("reads the counts of the server and keeps nothing else", () => {
    const a = readAvailability({ ...createMockStandIn().availability(), extra: LEAK })!;
    expect(a.available).toBe(true);
    expect(a.bankSize).toBe(15);
    expect(JSON.stringify(a)).not.toContain(LEAK);
  });

  it("a body that disagrees with itself, or is not an availability answer, is unreadable (never 'unavailable' or 'available')", () => {
    const good = createMockStandIn().availability() as any;
    const bad: unknown[] = [
      null,
      {},
      [],
      { ...good, available: "yes" },
      { ...good, available: false },
      { ...good, reason: "deficit" },
      { ...good, domains: [] },
      { ...good, bankSize: -1 },
    ];
    for (const b of bad) expect(readAvailability(b), JSON.stringify(b)).toBeNull();
    const short = createMockStandIn({
      domains: [{ id: "d1", title: "D1", need: 3, eligible: 2 }],
    }).availability();
    expect(readAvailability(short)).toMatchObject({
      available: false,
      reason: "deficit",
      deficits: [{ domainId: "d1", need: 3, eligible: 2 }],
    });
  });

  it("the refusal of a start is its reason and counts, nothing else", () => {
    expect(
      readUnavailable({
        error: "mock_unavailable",
        reason: "deficit",
        deficits: [{ domainId: "d1", need: 3, eligible: 2 }],
        extra: LEAK,
      }),
    ).toEqual({
      reason: "deficit",
      deficits: [{ domainId: "d1", need: 3, eligible: 2 }],
    });
    expect(readUnavailable({ error: "mock_unavailable" })).toBeNull();
    expect(readUnavailable({ reason: "deficit", deficits: [{ domainId: 1 }] })).toBeNull();
  });
});

describe("disclosure (A7-D7)", () => {
  it("the expected overlap is the sum of need squared over eligible, and 'most repeat' is more than half of a mock", () => {
    expect(
      expectedOverlap([
        { need: 3, eligible: 6 },
        { need: 2, eligible: 5 },
        { need: 1, eligible: 4 },
      ]),
    ).toBeCloseTo(1.5 + 0.8 + 0.25);
    expect(expectedOverlap([{ need: 5, eligible: 0 }])).toBe(0);
    const domains = (n: number, e: number) => [{ domainId: "d", title: "D", need: n, eligible: e }];
    // 9 of 10: two mocks share 8.1 of 9: most. 3 of 90 share 0.1: not.
    expect(mostQuestionsRepeat({ domains: domains(9, 10), questionCount: 9 })).toBe(true);
    expect(mostQuestionsRepeat({ domains: domains(3, 90), questionCount: 3 })).toBe(false);
    // Exactly half is not "most".
    expect(mostQuestionsRepeat({ domains: domains(2, 2), questionCount: 4 })).toBe(false);
  });
});

describe("readResultsPage", () => {
  function finishedRun() {
    const { s, snap } = started();
    const id = snap.sessionId;
    s.handle("POST", "/api/practice-sessions/submit", {
      sessionId: id,
      expectedSessionVersion: snap.sessionVersion,
      questionId: snap.currentItem.questionId,
      questionRevision: snap.currentItem.questionRevision,
      action: "answer",
      optionId: "a",
      idempotencyKey: "22222222-2222-4222-8222-000000000002",
    });
    s.handle("POST", "/api/practice-sessions/finish", { sessionId: id, expectedSessionVersion: 2 });
    return body(s.handle("GET", `/api/practice-sessions/results?sessionId=${id}&cursor=0&limit=10`));
  }

  it("reads the summary and the items of a finished mock", () => {
    const page = readResultsPage(finishedRun())!;
    expect(page.summary.score.denominator).toBe(6);
    expect(page.summary.domains.map((d) => d.total)).toEqual([3, 2, 1]);
    expect(page.items).toHaveLength(6);
    expect(page.items[0].kind).toBe("answered");
    expect(page.items.slice(1).every((i) => i.kind === "unanswered")).toBe(true);
    expect(page.nextCursor).toBeNull();
  });

  it("a withdrawn question is out of the denominator and out of its domain's total, and is read as withdrawn", () => {
    const page = JSON.parse(JSON.stringify(finishedRun()));
    page.summary.score.denominator = 5;
    page.summary.counts.withdrawn = 1;
    const last = page.summary.domains[2];
    last.total = 0;
    last.unanswered = 0;
    last.withdrawn = 1;
    page.items[5] = {
      position: 5,
      questionId: page.items[5].questionId,
      status: "withdrawn",
      flagged: false,
    };
    const read = readResultsPage(page)!;
    expect(read.summary.score.denominator).toBe(5);
    expect(read.items[5].kind).toBe("withdrawn");
  });

  it("a summary that does not add up to its own score, or a malformed item, is an unreadable page", () => {
    const good = finishedRun();
    const mutate = (f: (b: any) => void) => {
      const c = JSON.parse(JSON.stringify(good));
      f(c);
      return c;
    };
    const bad = [
      mutate((b) => (b.summary.score.correct += 1)),
      mutate((b) => (b.summary.score.denominator -= 1)),
      mutate((b) => (b.summary.domains[0].total += 1)),
      mutate((b) => (b.summary.status = "active")),
      mutate((b) => delete b.summary.domains),
      mutate((b) => (b.items[0].options = [])),
      mutate((b) => delete b.items[0].selectedOptionId),
      mutate((b) => (b.nextCursor = "x")),
      mutate((b) => (b.items = "none")),
    ];
    for (const b of bad) expect(readResultsPage(b)).toBeNull();
  });
});

describe("recovery of the answers of a mock (the dialect of the one reducer)", () => {
  const answer = (op: ServerAnswer["op"], status: number | null, b?: unknown): ServerAnswer => ({
    op,
    status,
    body: b,
  });
  const { snap } = started();
  const action = (replayed: boolean) => ({
    action: {
      position: 0,
      questionId: snap.currentItem.questionId,
      action: "answer",
      optionId: "a",
      sessionVersion: 2,
    },
    snapshot: snap,
    replayed,
  });
  const finishedSnap = (() => {
    const t = createMockStandIn();
    const st = body(
      t.handle("POST", "/api/practice-sessions/start", {
        mode: "mock_exam",
        courseId: "agentic-ai-builder",
        idempotencyKey: KEY,
      }),
    ).snapshot;
    return body(
      t.handle("POST", "/api/practice-sessions/finish", {
        sessionId: st.sessionId,
        expectedSessionVersion: 1,
      }),
    ).snapshot;
  })();

  it("a start, a read and an action are applied; a replay is a replay", () => {
    expect(recover(answer("start", 200, { snapshot: snap, resumed: false }), MOCK_DIALECT)).toMatchObject({
      kind: "applied",
      writes: "committed",
      adoptSnapshot: true,
    });
    expect(recover(answer("start", 200, { snapshot: snap, resumed: true }), MOCK_DIALECT)).toMatchObject({
      kind: "applied",
      writes: "none",
    });
    expect(recover(answer("get", 200, { snapshot: snap }), MOCK_DIALECT)).toMatchObject({
      kind: "applied",
      writes: "none",
    });
    expect(recover(answer("submit", 200, action(false)), MOCK_DIALECT)).toMatchObject({
      kind: "applied",
      writes: "committed",
      dropAction: true,
    });
    expect(recover(answer("submit", 200, action(true)), MOCK_DIALECT)).toMatchObject({
      kind: "replay",
      writes: "none",
    });
    expect(recover(answer("finish", 200, { snapshot: finishedSnap }), MOCK_DIALECT)).toMatchObject({
      kind: "applied",
      writes: "committed",
    });
  });

  it("an action answered with a practice feedback, or without one of its fields, is unreadable", () => {
    expect(
      recover(
        answer("submit", 200, {
          feedback: { position: 0, questionId: "q" },
          snapshot: snap,
          replayed: false,
        }),
        MOCK_DIALECT,
      ).kind,
    ).toBe("unknown");
    expect(recover(answer("submit", 200, { ...action(false), replayed: undefined }), MOCK_DIALECT).kind).toBe(
      "unknown",
    );
    expect(
      recover(
        answer("submit", 200, { action: { position: "0" }, snapshot: snap, replayed: false }),
        MOCK_DIALECT,
      ).kind,
    ).toBe("unknown");
    expect(recover(answer("get", 200, { snapshot: { ...snap, items: [] } }), MOCK_DIALECT).kind).toBe(
      "unknown",
    );
  });

  it("conflicts adopt the snapshot and drop the action; session_finished is terminal with the final snapshot", () => {
    for (const code of ["version_conflict", "stale_item", "question_unavailable"]) {
      expect(recover(answer("submit", 409, { error: code, snapshot: snap }), MOCK_DIALECT)).toMatchObject({
        kind: "conflict",
        adoptSnapshot: true,
        dropAction: true,
      });
    }
    expect(
      recover(answer("submit", 409, { error: "session_finished", snapshot: finishedSnap }), MOCK_DIALECT),
    ).toMatchObject({ kind: "terminal", adoptSnapshot: true, notice: "session_finished" });
    // A refusal that should carry a snapshot and does not is a reload, not a conflict.
    expect(recover(answer("submit", 409, { error: "version_conflict" }), MOCK_DIALECT).kind).toBe("reload");
    expect(
      recover(
        answer("submit", 409, { error: "session_finished", snapshot: { ...snap, mode: "practice" } }),
        MOCK_DIALECT,
      ).kind,
    ).toBe("reload");
  });

  it("mock_unavailable is its own answer, only for a mock; the practice reducer is unchanged and treats it as unknown", () => {
    const refusal = { error: "mock_unavailable", reason: "deficit", deficits: [] };
    expect(recover(answer("start", 409, refusal), MOCK_DIALECT)).toMatchObject({
      kind: "unavailable",
      writes: "none",
      next: "show_unavailable",
    });
    expect(recover(answer("start", 409, refusal)).kind).toBe("unknown");
  });

  it("an answer that says nothing about what happened is an unknown outcome, never 'nothing happened'", () => {
    for (const status of [null, 429, 500, 502, 503, 504]) {
      for (const op of ["submit", "finish", "start"] as const) {
        const r = recover(answer(op, status, undefined), MOCK_DIALECT);
        expect(r, `${op} ${status}`).toMatchObject({ kind: "unknown", writes: "unknown", dropAction: false });
      }
      for (const op of ["get", "results"] as const) {
        expect(recover(answer(op, status, undefined), MOCK_DIALECT), `${op} ${status}`).toMatchObject({
          kind: "unknown",
          writes: "none",
        });
      }
    }
    expect(recover(answer("submit", 409, { error: "session_busy" }), MOCK_DIALECT).kind).toBe("unknown");
    expect(recover(answer("get", 404, { error: "not_found" }), MOCK_DIALECT).kind).toBe("gone");
    expect(recover(answer("get", 401, { error: "Authentication required" }), MOCK_DIALECT).kind).toBe(
      "signed_out",
    );
  });
});
