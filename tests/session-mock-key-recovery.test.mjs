/**
 * T4 of the A7 proposal (issue #710): answer-key recovery on a mock. Two banks that differ in NOTHING but which
 * option of each question is correct (same ids, texts, option order and shuffle) each serve the same learner
 * script: start, replays, conflicts, refusals, answer, revise, clear, flag, unflag and navigation by `position`.
 * Every snapshot, replay, conflict, refusal, active results page, progress row and log line is byte-identical
 * between the banks, with the session id and the learner's ids pinned and a fixed clock.
 *
 * UNTIL the mock is finalized the output holds no `correct`, no count of correct answers, no `skipped`, no
 * explanation, no excerpt and no score: with free revision a count of correct answers is an oracle for the key.
 * The test must fail if `counts.correct` is returned (the mutation proof of the slice report); it also checks the
 * forbidden keys directly. A finalized mock is NOT part of the comparison: its results say what was correct, by
 * design.
 *
 * The database is a throwaway one; the file skips without one, and throws under CI (helpers/oauth-db.mjs).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { SessionError } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { cleanBanks, key, newUser } from "./helpers/session-fixture.mjs";
import { captureConsole } from "./helpers/practice-sessions-probe.mjs";
import { act, courseM, mockBankOf, mockService, rowsOf, startMock } from "./helpers/mock-fixture.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 6 });
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP }, fn);

const FIXED_NOW = new Date("2026-12-10T12:00:00.000Z");
const k = (/** @type {number} */ n) => key(70000 + n);
const bankA = mockBankOf([courseM({ keyShift: 0 })]);
const bankB = mockBankOf([courseM({ keyShift: 1 })]);
const bankC = mockBankOf([courseM({ keyShift: 2 })]);

/** The words that must not appear as a key anywhere in an active mock's output. */
const FORBIDDEN = [
  "correct",
  "skipped",
  "explanation",
  "excerpt",
  "sources",
  "score",
  "correctOptionId",
  "contentMac",
  "bankVersion",
  "bank_version",
];
const keysOf = (/** @type {any} */ v, /** @type {Set<string>} */ out = new Set()) => {
  if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
  else if (v && typeof v === "object") {
    for (const [name, inner] of Object.entries(v)) {
      // `score: null` and `finishedAt: null` of an active mock's summary say "no score"; any other value is a score.
      if (inner !== null) out.add(name);
      keysOf(inner, out);
    }
  }
  return out;
};

/**
 * The script of one learner on one bank: every response is recorded as JSON text. No option is chosen by looking
 * at a key: the same option ids are sent in every run, so which of them is right differs between the banks.
 */
async function script(/** @type {any} */ bank) {
  const svc = mockService(pool, bank, { mockClock: async () => FIXED_NOW });
  const userId = await newUser(pool);
  /** @type {{ step: string, text: string }[]} */
  const record = [];
  /** @type {Set<string>} */
  const ids = new Set();
  const note = (/** @type {string} */ step, /** @type {any} */ value) => {
    const text = JSON.stringify(value);
    for (const m of text.matchAll(/"sessionId":"([0-9a-f-]{36})"/g)) ids.add(m[1]);
    record.push({ step, text });
    return value;
  };
  /** Runs a call that may be refused; a refusal is recorded with its snapshot. */
  const call = async (/** @type {string} */ step, /** @type {() => Promise<any>} */ fn) => {
    try {
      return note(step, { ok: await fn() });
    } catch (e) {
      assert.ok(e instanceof SessionError, String(/** @type {any} */ (e)?.stack));
      note(step, { refused: e.code, snapshot: e.snapshot, deficits: e.deficits });
      return null;
    }
  };
  const lines = await captureConsole(async () => {
    const started = await call("start", () => svc.start(userId, startMock(k(1))));
    let snap = started.ok.snapshot;
    await call("start resumed", () => svc.start(userId, startMock(k(2))));
    await call("start replayed", () => svc.start(userId, startMock(k(1))));
    await call("start conflict", () =>
      svc.start(userId, startMock(k(1), "course-m", { replace: null, size: 3 })),
    );
    await call("start conflict practice", () =>
      svc.start(userId, { idempotencyKey: k(1), courseId: "course-m" }),
    );
    await call("start filter", () => svc.start(userId, startMock(k(3), "course-m", { filter: "all" })));
    await call("start unknown course", () => svc.start(userId, startMock(k(4), "no-such")));

    /** @type {Map<number, any>} */
    const cards = new Map();
    for (let position = 0; position < 7; position += 1) {
      const got = await call(`get position ${position}`, () =>
        svc.get(userId, { sessionId: snap.sessionId, position }),
      );
      cards.set(position, got.ok.snapshot.currentItem);
    }
    await call("get default", () => svc.get(userId, { sessionId: snap.sessionId }));
    await call("get by course", () => svc.get(userId, { courseId: "course-m", mode: "mock_exam" }));
    await call("get bad position", () => svc.get(userId, { sessionId: snap.sessionId, position: 99 }));
    await call("results active", () => svc.results(userId, { sessionId: snap.sessionId }));

    const send = async (
      /** @type {string} */ step,
      /** @type {number} */ position,
      /** @type {string} */ action,
      /** @type {any} */ over = {},
    ) => {
      const r = await call(step, () =>
        svc.submit(userId, act(snap, action, over.key ?? k(100 + record.length), cards.get(position), over)),
      );
      if (r) snap = r.ok.snapshot;
      return r;
    };
    // Answer with fixed option ids (right in some banks, wrong in others), revise, clear, flag, unflag.
    const first = await send("answer 0 a", 0, "answer", { optionId: "a", key: k(50) });
    await send("answer 1 b", 1, "answer", { optionId: "b" });
    await send("answer 2 c", 2, "answer", { optionId: "c" });
    await send("answer 3 d", 3, "answer", { optionId: "d" });
    await send("answer 5 a", 5, "answer", { optionId: "a" });
    await send("revise 0 b", 0, "answer", { optionId: "b" });
    await send("revise 0 c", 0, "answer", { optionId: "c" });
    await send("flag 2", 2, "flag");
    await send("clear 1", 1, "clear");
    await send("answer 1 a", 1, "answer", { optionId: "a" });
    await send("unflag 2", 2, "unflag");
    await send("flag 6", 6, "flag");
    // Replays and conflicts.
    const replayBody = act({ sessionId: snap.sessionId, sessionVersion: 2 }, "answer", k(50), cards.get(0), {
      optionId: "a",
    });
    await call("replay old key", () =>
      svc.submit(userId, { ...replayBody, expectedSessionVersion: first.ok.snapshot.sessionVersion - 1 }),
    );
    await call("conflict", () =>
      svc.submit(userId, {
        ...replayBody,
        optionId: "d",
        expectedSessionVersion: first.ok.snapshot.sessionVersion - 1,
      }),
    );
    await call("version conflict", () =>
      svc.submit(
        userId,
        act({ ...snap, sessionVersion: 1 }, "answer", k(900), cards.get(4), { optionId: "a" }),
      ),
    );
    await call("stale item", () =>
      svc.submit(
        userId,
        act(snap, "answer", k(901), { ...cards.get(4), questionRevision: "0".repeat(64) }, { optionId: "a" }),
      ),
    );
    await call("unknown option", () =>
      svc.submit(userId, act(snap, "answer", k(902), cards.get(4), { optionId: "z" })),
    );
    await call("skip refused", () => svc.submit(userId, act(snap, "skip", k(903), cards.get(4))));
    await call("results active page", () =>
      svc.results(userId, { sessionId: snap.sessionId, cursor: 2, limit: 3 }),
    );
    await call("results active", () => svc.results(userId, { sessionId: snap.sessionId }));
    for (let position = 0; position < 7; position += 1) {
      await call(`get position ${position} after`, () =>
        svc.get(userId, { sessionId: snap.sessionId, position }),
      );
    }
  });
  // What an active mock leaves in the database that a progress read sees: no attempt at all.
  const attempts = await rowsOf.attempts(pool, userId);
  const sessionRow = (await rowsOf.sessions(pool, userId))[0];
  const stored = (await rowsOf.items(pool, sessionRow.id)).map((i) => [
    i.position,
    i.question_id,
    i.selected_option_id,
    i.flagged,
  ]);
  const pin = (/** @type {string} */ text) => [...ids].reduce((t, id) => t.split(id).join("<SID>"), text);
  return {
    record: record.map((r) => ({ step: r.step, text: pin(r.text) })),
    lines: lines.map(pin),
    attempts: attempts.length,
    // The learner's own selections and flags are the same in every run; the stored outcome is not compared.
    stored: JSON.stringify(stored),
  };
}

it("T4: two banks that differ only in their correct options give byte-identical output through answer, revise, clear and flag", async () => {
  const a = await script(bankA);
  const b = await script(bankB);
  const c = await script(bankC);
  assert.equal(a.record.length > 40, true);
  for (const other of [b, c]) {
    assert.deepEqual(
      a.record.map((r) => r.step),
      other.record.map((r) => r.step),
    );
    for (let n = 0; n < a.record.length; n += 1) {
      assert.equal(
        other.record[n].text,
        a.record[n].text,
        `step "${a.record[n].step}" differs between the banks`,
      );
    }
    assert.deepEqual(other.lines, a.lines);
    assert.equal(other.attempts, a.attempts);
    assert.equal(other.stored, a.stored);
  }
  assert.equal(a.attempts, 0, "an active mock writes no attempt");
});

it("T4: nothing an active mock sends names a key, a count of correct answers, a score, an explanation or a source", async () => {
  const a = await script(bankA);
  const names = new Set();
  for (const r of a.record) keysOf(JSON.parse(r.text), names);
  for (const word of FORBIDDEN)
    assert.equal(names.has(word), false, `"${word}" is sent before the finalization`);
  assert.equal(
    a.record.some((r) => /"counts":\{[^}]*"correct"/.test(r.text)),
    false,
  );
  // The learner's own choice is sent back (A8-D3), and the shown stem and options are the public ones.
  assert.equal(
    a.record.some((r) => /"selectedOptionId":"b"/.test(r.text)),
    true,
  );
  assert.equal(
    a.record.some((r) => /EXPLAIN|SRC-TITLE|EXCERPT/.test(r.text)),
    false,
  );
});

it("T4: answering each of the four options of an item in turn returns replies of one shape (the keys of the reply and of its counts), so the shape does not tell the key", async () => {
  const svc = mockService(pool, bankA, { mockClock: async () => FIXED_NOW });
  const userId = await newUser(pool);
  const { snapshot } = await svc.start(userId, startMock(k(2000)));
  const item = (await svc.get(userId, { sessionId: snapshot.sessionId, position: 0 })).snapshot.currentItem;
  const seen = [];
  let snap = snapshot;
  for (const optionId of ["a", "b", "c", "d"]) {
    const r = await svc.submit(userId, act(snap, "answer", k(2001 + seen.length), item, { optionId }));
    snap = r.snapshot;
    seen.push(JSON.stringify(Object.keys(r).sort()) + JSON.stringify(Object.keys(r.snapshot.counts)));
  }
  assert.equal(new Set(seen).size, 1);
});
