import { describe, expect, it } from "vitest";
import table from "../../../shared/practice-recovery-table.json";
import { readSnapshot, recover, type ServerAnswer } from "./sessionRecovery";

// The recovery table of issue #709 (A6, design.md "Client recovery table") as a fixture table: every row is one
// server answer and what the client does with it. The same file is meant for the A5 view tests.

describe("recovery table", () => {
  it("is a table of synthetic cases with unique names", () => {
    expect(table.cases.length).toBeGreaterThan(40);
    expect(new Set(table.cases.map((c) => c.name)).size).toBe(table.cases.length);
  });

  for (const c of table.cases) {
    it(c.name, () => {
      const answer = { op: c.op, status: c.status, ...("body" in c ? { body: c.body } : {}) } as ServerAnswer;
      expect(recover(answer)).toEqual(c.expect);
    });
  }

  it("covers every typed code of the A4 contract and every kind of unknown outcome", () => {
    const codes = new Set(
      table.cases.map((c) => (c.body as { error?: string } | undefined)?.error).filter(Boolean),
    );
    for (const code of [
      "version_conflict",
      "stale_item",
      "question_unavailable",
      "session_finished",
      "item_already_answered",
      "not_found",
      "invalid_input",
      "unknown_option",
      "mode_not_available",
      "no_eligible_questions",
      "daily_limit_reached",
      "idempotency_conflict",
      "session_busy",
      "temporarily_unavailable",
    ]) {
      expect(codes, code).toContain(code);
    }
    const statuses = new Set(table.cases.map((c) => c.status));
    for (const status of [null, 200, 401, 403, 404, 409, 429, 500, 503])
      expect(statuses, String(status)).toContain(status);
  });

  it("is pure: the same answer gives the same recovery, and the input is not touched", () => {
    for (const c of table.cases) {
      const answer = { op: c.op, status: c.status, ...("body" in c ? { body: c.body } : {}) } as ServerAnswer;
      const before = JSON.stringify(answer);
      expect(recover(answer)).toEqual(recover(answer));
      expect(JSON.stringify(answer)).toBe(before);
    }
  });

  it("never reports a failed read as an absent session, an empty one or a finished one", () => {
    for (const c of table.cases) {
      if (c.op !== "get" || c.expect.kind !== "unknown") continue;
      expect(["gone", "terminal", "empty", "applied"]).not.toContain(c.expect.kind);
    }
    for (const status of [null, 500, 502, 503, 504, 429]) {
      for (const op of ["get", "results"] as const) {
        expect(recover({ op, status, body: undefined }).kind, `${op} ${status}`).toBe("unknown");
      }
    }
  });

  it("never lets an unknown outcome of a write say 'nothing happened'", () => {
    for (const status of [null, 500, 502, 503, 504, 429]) {
      for (const op of ["submit", "finish", "start"] as const) {
        const r = recover({ op, status, body: undefined });
        expect(r.writes, `${op} ${status}`).toBe("unknown");
        expect(r.dropAction, `${op} ${status}`).toBe(false);
      }
    }
  });
});

describe("readSnapshot", () => {
  const snap = () =>
    JSON.parse(JSON.stringify(table.cases.find((c) => c.op === "get" && c.status === 200)!.body)).snapshot;

  it("reads a snapshot as the server builds it", () => {
    expect(readSnapshot(snap())).not.toBeNull();
  });

  it("refuses what is not one", () => {
    const bad: unknown[] = [null, undefined, [], "x", {}, 7];
    const mutate = (f: (s: Record<string, unknown>) => void) => {
      const s = snap();
      f(s);
      return s;
    };
    bad.push(
      mutate((s) => delete s.sessionId),
      mutate((s) => (s.status = "paused")),
      mutate((s) => (s.sessionVersion = "4")),
      mutate((s) => (s.counts = { total: 1 })),
      mutate((s) => ((s.counts as Record<string, unknown>).remaining = -1)),
      mutate((s) => (s.currentItem = { position: 0 })),
      mutate((s) => (s.filter = "everything")),
      mutate((s) => (s.status = "finished")),
      // An active session shows an item or says it is blocked.
      mutate((s) => {
        s.currentItem = null;
        delete s.blocked;
      }),
    );
    for (const b of bad) expect(readSnapshot(b), JSON.stringify(b)).toBeNull();
  });
});
