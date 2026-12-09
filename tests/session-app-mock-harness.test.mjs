/**
 * The A8a harness of the mock exam on a real database (issue #711, task 4): the test-only mock write tools over the
 * REAL A7 mock domain (server/academy/session/mock-service.mjs, mock-policy.mjs, mock-store.mjs, store.mjs), in both
 * protocol eras, on a controllable clock. This is the server half of T2, T3, T4, T5, T6 and T9 of the A8 proposal;
 * the view half (view 2.0.0 in jsdom against this same harness) is
 * client/src/__tests__/mockSessionWidgetHarness.test.ts, and the browser run of the official AppBridge is
 * tests/session-app/appbridge-run.mjs (see CONFORMANCE.md for what is proven and what is NOT_RUN).
 *
 * Synthetic questions only (tests/helpers/mock-fixture.mjs, D3). Expected values are written out from the fixture
 * rule (keyOf, the quotas of courseM), never read back from the bank or the service. The database is a throwaway
 * one, migrated by the repository's migrations; the file skips without one and throws under CI.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { cleanBanks, key, newUser } from "./helpers/session-fixture.mjs";
import { act, courseM, dumpAll, keyOf, mockBankOf, mockCourse, rowsOf } from "./helpers/mock-fixture.mjs";
import { ERAS } from "./session-app/eras.mjs";
import {
  MOCK_APP_HTML,
  MOCK_APP_URI,
  MOCK_TOOLS,
  controllableClock,
  createMockHarness,
  finalizeOnWeb,
  mockWorld,
  tokenFor,
} from "./session-app/mock-harness.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 10 });
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP }, fn);

const ERA_NAMES = /** @type {const} */ (["legacy", "modern"]);
const bankM = mockBankOf([courseM()]);
const MINUTE = 60_000;
let keys = 70_000;
const nextKey = () => key(keys++);

const world = (bank = bankM, over = {}) => mockWorld({ pool, bank, ...over });
/** @param {"legacy" | "modern"} era @param {ReturnType<typeof world>} w @param {string} userId */
const connect = (era, w, userId) => ERAS[era](w.harness.app, w.harness.url, tokenFor(userId));
/** One tools/call: the typed result, never a throw for a tool error. */
async function call(/** @type {any} */ client, /** @type {string} */ name, /** @type {any} */ args) {
  const r = await client.callTool({ name, arguments: args });
  return { isError: r.isError === true, data: r.structuredContent, meta: r._meta, raw: r };
}
/** Starts a mock for a new learner; returns the client, the snapshot and the cards by position. */
async function begin(/** @type {"legacy" | "modern"} */ era, /** @type {ReturnType<typeof world>} */ w) {
  const userId = await newUser(pool);
  const client = await connect(era, w, userId);
  const started = await call(client, "academy_start_session", {
    courseId: "course-m",
    idempotencyKey: nextKey(),
    mode: "mock_exam",
  });
  assert.equal(started.isError, false, JSON.stringify(started.data));
  const snap = started.data.snapshot;
  const cards = [];
  for (let position = 0; position < snap.items.length; position += 1) {
    const got = await call(client, "academy_get_session", { sessionId: snap.sessionId, position });
    cards.push(got.data.snapshot.currentItem);
  }
  return { userId, client, snap, cards };
}
const sha = (/** @type {string} */ text) => createHash("sha256").update(text).digest("hex");
const wrongOf = (/** @type {string} */ id) => (keyOf(id) === "a" ? "b" : "a");

describe("the harness surface (T1, harness side)", () => {
  for (const era of ERA_NAMES) {
    it(`${era}: six tools, strict schemas, the mock additions to the write schemas, one linked view`, async () => {
      const w = world();
      const client = await connect(era, w, await newUser(pool));
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((t) => t.name).sort(), [...MOCK_TOOLS].sort());
      const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
      for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false, `${t.name} is strict`);
      // The deferred write schemas plus the mock additions (design.md): modes, actions, position.
      assert.deepEqual(byName.academy_start_session.inputSchema.properties.mode.enum, [
        "practice",
        "mock_exam",
      ]);
      assert.deepEqual(byName.academy_submit_answer.inputSchema.properties.action.enum, [
        "answer",
        "skip",
        "clear",
        "flag",
        "unflag",
      ]);
      assert.ok("position" in byName.academy_get_session.inputSchema.properties);
      for (const t of tools) assert.ok(!("userId" in t.inputSchema.properties), `${t.name} takes no user`);
      assert.equal(byName.academy_get_session._meta.ui.resourceUri, MOCK_APP_URI);
      assert.deepEqual(byName.academy_submit_answer._meta.ui.visibility, ["app"]);
      const res = await client.readResource({ uri: MOCK_APP_URI });
      assert.equal(res.contents[0].text, MOCK_APP_HTML);
      assert.equal(
        sha(res.contents[0].text),
        "7816a4aac8248937b7f0d1d78c23ff7bd409671c0072d9888eaaecbe39ce5efb",
      );
      // An unknown key and an unknown action are refused before the service sees them.
      const bad = await client.callTool({
        name: "academy_get_session",
        arguments: { sessionId: key(1), userId: "x" },
      });
      assert.equal(bad.isError, true);
      await client.close();
    });
  }

  it("without a bearer the harness answers 401 like the real router", async () => {
    const w = world();
    const res = await w.harness.app.request(w.harness.url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(res.status, 401);
  });
});

describe("a whole mock over the harness on the real service", () => {
  for (const era of ERA_NAMES) {
    it(`${era}: start, answer, revise, clear, flag, unflag, finish, results; the stored rows and the score are the fixture's`, async () => {
      const w = world();
      const { userId, client, snap, cards } = await begin(era, w);
      assert.equal(snap.mode, "mock_exam");
      assert.deepEqual(snap.counts, { total: 7, answered: 0, withdrawn: 0, remaining: 7 });
      assert.equal(new Date(snap.expiresAt).getTime() - new Date(snap.serverNow).getTime(), 10 * MINUTE);
      // The synthetic bank is the only text there is (D3).
      for (const c of cards) assert.match(c.stem, /^STEM q-course-m-d\d-\d\d$/);
      let version = snap.sessionVersion;
      const send = async (
        /** @type {number} */ position,
        /** @type {string} */ action,
        /** @type {any} */ over = {},
      ) => {
        const r = await call(
          client,
          "academy_submit_answer",
          act(
            { sessionId: snap.sessionId, sessionVersion: version },
            action,
            nextKey(),
            cards[position],
            over,
          ),
        );
        assert.equal(r.isError, false, JSON.stringify(r.data));
        assert.equal(r.data.action.position, position);
        assert.equal(r.data.action.action, action);
        version = r.data.snapshot.sessionVersion;
        return r.data.snapshot;
      };
      await send(0, "answer", { optionId: keyOf(cards[0].questionId) });
      await send(1, "answer", { optionId: keyOf(cards[1].questionId) });
      await send(2, "answer", { optionId: wrongOf(cards[2].questionId) });
      await send(2, "answer", { optionId: keyOf(cards[2].questionId) }); // revised to the right one
      await send(3, "answer", { optionId: wrongOf(cards[3].questionId) });
      await send(5, "flag");
      await send(6, "answer", { optionId: keyOf(cards[6].questionId) });
      await send(6, "clear");
      const flagged = await send(4, "flag");
      const unflagged = await send(4, "unflag");
      assert.equal(flagged.items[4].flagged, true);
      assert.equal(unflagged.items[4].flagged, false);
      assert.equal(unflagged.items[5].flagged, true);
      // The learner's own selections come back (A8-D3); no outcome comes back.
      assert.deepEqual(
        unflagged.items.map((i) => i.selectedOptionId),
        [
          keyOf(cards[0].questionId),
          keyOf(cards[1].questionId),
          keyOf(cards[2].questionId),
          wrongOf(cards[3].questionId),
          null,
          null,
          null,
        ],
      );
      assert.deepEqual(unflagged.counts, { total: 7, answered: 4, withdrawn: 0, remaining: 3 });
      assert.equal((await rowsOf.attempts(pool, userId)).length, 0, "an active mock writes no attempt");

      const fin = await call(client, "academy_finish_session", {
        sessionId: snap.sessionId,
        expectedSessionVersion: version,
      });
      assert.equal(fin.isError, false, JSON.stringify(fin.data));
      assert.equal(fin.data.snapshot.status, "finished");
      assert.equal(fin.data.snapshot.finishedReason, "ended_by_learner");
      assert.deepEqual(fin.data.snapshot.counts, {
        total: 7,
        answered: 4,
        correct: 3,
        withdrawn: 0,
        remaining: 3,
      });

      const res = await call(client, "academy_session_results", { sessionId: snap.sessionId });
      assert.deepEqual(res.data.summary.score, { correct: 3, denominator: 7 });
      assert.deepEqual(
        res.data.summary.domains.map((d) => [
          d.domainId,
          d.correct,
          d.incorrect,
          d.unanswered,
          d.total,
          d.withdrawn,
        ]),
        [
          ["domain-1", 3, 0, 0, 3, 0],
          ["domain-2", 0, 1, 1, 2, 0],
          ["domain-3", 0, 0, 2, 2, 0],
        ],
      );
      assert.deepEqual(
        res.data.items.map((i) => i.status ?? (i.correct ? "correct" : "incorrect")),
        ["correct", "correct", "correct", "incorrect", "unanswered", "unanswered", "unanswered"],
      );
      assert.equal(res.data.items[5].flagged, true);
      assert.equal(res.data.nextCursor, null);
      // The finalization wrote an attempt for each answered item (4) and, because the mock has an answer, an
      // incorrect one for each eligible unanswered item (3): the denominator is 7 and every item is recorded.
      assert.equal((await rowsOf.attempts(pool, userId)).length, 7);
      await client.close();
    });
  }

  it("a mock start with filter, size or domainId, a skip, or an option on a clear is refused and writes nothing", async () => {
    const w = world();
    const { userId, client, snap, cards } = await begin("legacy", w);
    const before = await dumpAll(pool, userId);
    const body = (/** @type {string} */ action, over = {}) => act(snap, action, nextKey(), cards[1], over);
    for (const extra of [{ filter: "all" }, { size: 3 }, { domainId: "domain-1" }]) {
      const r = await call(client, "academy_start_session", {
        courseId: "course-m",
        idempotencyKey: nextKey(),
        mode: "mock_exam",
        ...extra,
      });
      assert.equal(r.data.error.code, "invalid_input", JSON.stringify(extra));
    }
    assert.equal(
      (await call(client, "academy_submit_answer", body("skip"))).data.error.code,
      "invalid_input",
    );
    assert.equal(
      (await call(client, "academy_submit_answer", body("clear", { optionId: "a" }))).data.error.code,
      "invalid_input",
    );
    assert.equal(
      (await call(client, "academy_submit_answer", body("answer", { optionId: "z" }))).isError,
      true,
    );
    assert.deepEqual(await dumpAll(pool, userId), before);
    await client.close();
  });

  it("D2 holds in the service: with the mock channel set to mcp a mock is refused and nothing is written", async () => {
    const w = world(bankM, { mockChannel: "mcp" });
    const userId = await newUser(pool);
    const client = await connect("legacy", w, userId);
    const before = await dumpAll(pool, userId);
    const r = await call(client, "academy_start_session", {
      courseId: "course-m",
      idempotencyKey: nextKey(),
      mode: "mock_exam",
    });
    assert.equal(r.isError, true);
    assert.equal(r.data.error.code, "mode_not_available");
    assert.equal(r.data.snapshot, undefined);
    assert.deepEqual(await dumpAll(pool, userId), before);
    await client.close();
  });

  it("another learner's session is not found, with no snapshot and no write", async () => {
    const w = world();
    const mine = await begin("legacy", w);
    const stranger = await connect("modern", w, await newUser(pool));
    const strangerRows = await dumpAll(pool, mine.userId);
    for (const [name, args] of /** @type {[string, any][]} */ ([
      ["academy_get_session", { sessionId: mine.snap.sessionId }],
      ["academy_get_session", { sessionId: mine.snap.sessionId, position: 1 }],
      ["academy_session_results", { sessionId: mine.snap.sessionId }],
      ["academy_finish_session", { sessionId: mine.snap.sessionId, expectedSessionVersion: 1 }],
      ["academy_submit_answer", act(mine.snap, "flag", nextKey(), mine.cards[0])],
    ])) {
      const r = await call(stranger, name, args);
      assert.equal(r.data.error.code, "not_found", name);
      assert.equal(r.data.snapshot, undefined, name);
    }
    assert.deepEqual(await dumpAll(pool, mine.userId), strangerRows);
  });
});

// ------------------------------------------------------------------------ T2

const FORBIDDEN = [
  "correct",
  "skipped",
  "explanation",
  "excerpt",
  "sources",
  "correctOptionId",
  "contentMac",
  "bankVersion",
];
const keysOf = (/** @type {any} */ v, /** @type {Set<string>} */ out = new Set()) => {
  if (Array.isArray(v)) v.forEach((x) => keysOf(x, out));
  else if (v && typeof v === "object") {
    for (const [name, inner] of Object.entries(v)) {
      if (inner !== null) out.add(name);
      keysOf(inner, out);
    }
  }
  return out;
};
const FIXED = new Date("2026-12-10T12:00:00.000Z");

/** One learner's script over the harness wire on a bank; every response, as JSON text, ids pinned. */
async function wireScript(/** @type {"legacy" | "modern"} */ era, /** @type {any} */ bank) {
  const w = world(bank, { clock: controllableClock(FIXED) });
  const userId = await newUser(pool);
  const client = await connect(era, w, userId);
  const record = [];
  const ids = new Set();
  const note = (/** @type {string} */ step, /** @type {any} */ r) => {
    const text = JSON.stringify({ isError: r.isError, data: r.data, meta: r.meta });
    for (const m of text.matchAll(/"sessionId":"([0-9a-f-]{36})"/g)) ids.add(m[1]);
    record.push({ step, text, data: r.data });
    return r;
  };
  const run = async (/** @type {string} */ step, /** @type {string} */ name, /** @type {any} */ args) =>
    note(step, await call(client, name, args));
  const course = await run("course", "academy_course", { courseId: "course-m" });
  assert.equal(course.isError, false);
  const started = await run("start", "academy_start_session", {
    courseId: "course-m",
    idempotencyKey: key(61_000),
    mode: "mock_exam",
  });
  let snap = started.data.snapshot;
  const cards = [];
  for (let p = 0; p < 7; p += 1) {
    const g = await run(`get ${p}`, "academy_get_session", { sessionId: snap.sessionId, position: p });
    cards.push(g.data.snapshot.currentItem);
  }
  await run("get by course", "academy_get_session", { courseId: "course-m", mode: "mock_exam" });
  let n = 0;
  const send = async (
    /** @type {number} */ p,
    /** @type {string} */ action,
    /** @type {any} */ over = {},
  ) => {
    const r = await run(
      `${action} ${p}`,
      "academy_submit_answer",
      act(snap, action, key(61_100 + n++), cards[p], over),
    );
    if (!r.isError) snap = r.data.snapshot;
    return r;
  };
  // The same option ids in every run, so which of them is right differs between the banks.
  await send(0, "answer", { optionId: "a" });
  await send(1, "answer", { optionId: "b" });
  await send(2, "answer", { optionId: "c" });
  await send(3, "answer", { optionId: "d" });
  await send(0, "answer", { optionId: "b" });
  await send(0, "answer", { optionId: "c" });
  await send(2, "flag");
  await send(1, "clear");
  await send(1, "answer", { optionId: "a" });
  await send(2, "unflag");
  await run("replay", "academy_submit_answer", {
    ...act({ sessionId: snap.sessionId, sessionVersion: 2 }, "answer", key(61_100), cards[0], {
      optionId: "a",
    }),
    expectedSessionVersion: 2,
  });
  await run("version conflict", "academy_submit_answer", {
    ...act(snap, "answer", key(61_300), cards[4], { optionId: "a" }),
    expectedSessionVersion: 1,
  });
  await run("stale item", "academy_submit_answer", {
    ...act(snap, "answer", key(61_301), { ...cards[4], questionRevision: "0".repeat(64) }, { optionId: "a" }),
  });
  await run("results", "academy_session_results", { sessionId: snap.sessionId });
  await run("results page", "academy_session_results", { sessionId: snap.sessionId, cursor: 2, limit: 3 });
  const attempts = (await rowsOf.attempts(pool, userId)).length;
  await client.close();
  const pin = (/** @type {string} */ text) => [...ids].reduce((t, id) => t.split(id).join("<SID>"), text);
  return { record: record.map((r) => ({ step: r.step, text: pin(r.text), data: r.data })), attempts };
}

describe("T2: key recovery over the wire, the real service", () => {
  const bankA = mockBankOf([courseM({ keyShift: 0 })]);
  const bankB = mockBankOf([courseM({ keyShift: 1 })]);
  for (const era of ERA_NAMES) {
    it(`${era}: banks that differ only in their keys give byte-identical results through answer, revise, clear, flag, conflicts and active results`, async () => {
      const a = await wireScript(era, bankA);
      const b = await wireScript(era, bankB);
      assert.ok(a.record.length >= 25);
      for (let i = 0; i < a.record.length; i += 1) {
        assert.equal(
          b.record[i].text,
          a.record[i].text,
          `step "${a.record[i].step}" differs between the banks`,
        );
      }
      assert.equal(a.attempts, 0);
      assert.equal(b.attempts, 0);
      // The forbidden keys never appear in a result of an active mock, and a count of correct answers is no key.
      const names = new Set();
      for (const r of a.record) if (r.step !== "course") keysOf(r.data, names);
      for (const word of FORBIDDEN)
        assert.equal(names.has(word), false, `"${word}" is sent before the finalization`);
      assert.ok(!a.record.some((r) => /"counts":\{[^}]*"correct"/.test(r.text)));
      assert.ok(!a.record.some((r) => /EXPLAIN|SRC-TITLE|EXCERPT/.test(r.text)));
      assert.ok(
        a.record.some((r) => /"selectedOptionId":"c"/.test(r.text)),
        "the learner's own choice is sent back",
      );
    });
  }

  it("the check can fail: banks with a different stem are told apart by the same comparison", async () => {
    const other = mockBankOf([
      (() => {
        const c = courseM();
        return { ...c, questions: c.questions.map((q) => ({ ...q, stem: `${q.stem} (other)` })) };
      })(),
    ]);
    const a = await wireScript("legacy", bankA);
    const b = await wireScript("legacy", other);
    assert.ok(a.record.some((r, i) => r.text !== b.record[i].text));
  });
});

// ------------------------------------------------------------------------ T3

describe("T3, server half: the deadline on the controllable clock", () => {
  for (const era of ERA_NAMES) {
    it(`${era}: an action up to the last millisecond is recorded; at the deadline the request finalizes and is not applied; a late answer returns the terminal state`, async () => {
      const w = world();
      const { userId, client, snap, cards } = await begin(era, w);
      assert.equal(new Date(snap.serverNow).getTime(), w.clock.now().getTime());
      const answer = (/** @type {number} */ p, /** @type {number} */ version) =>
        call(client, "academy_submit_answer", {
          ...act({ sessionId: snap.sessionId, sessionVersion: version }, "answer", nextKey(), cards[p], {
            optionId: keyOf(cards[p].questionId),
          }),
        });
      w.clock.advance(10 * MINUTE - 1);
      const last = await answer(0, 1);
      assert.equal(last.isError, false, JSON.stringify(last.data));
      assert.equal(last.data.snapshot.serverNow, new Date(w.clock.now()).toISOString());
      w.clock.advance(1);
      const rowsBefore = await rowsOf.items(pool, snap.sessionId);
      const late = await answer(1, 2);
      assert.equal(late.isError, true);
      assert.equal(late.data.error.code, "session_finished");
      assert.equal(late.data.snapshot.status, "finished");
      assert.equal(late.data.snapshot.finishedReason, "expired");
      // The late answer was not applied; the one recorded in time stands. The finalization recorded it and the six
      // eligible unanswered items (an incorrect attempt each, because the mock has an answer).
      const rows = await rowsOf.items(pool, snap.sessionId);
      assert.equal(rows[1].selected_option_id, null);
      assert.equal(rows[0].selected_option_id, rowsBefore[0].selected_option_id);
      assert.equal((await rowsOf.attempts(pool, userId)).length, 7);
      const [stored] = await rowsOf.sessions(pool, userId);
      assert.equal(stored.status, "finished");
      assert.equal(stored.finished_reason, "expired");
      // A second late action, a finish and a replayed key leave the same terminal state and write nothing more.
      const settled = await dumpAll(pool, userId);
      assert.equal((await answer(2, 2)).data.error.code, "session_finished");
      const fin = await call(client, "academy_finish_session", {
        sessionId: snap.sessionId,
        expectedSessionVersion: 2,
      });
      assert.equal(fin.data.error.code, "session_finished");
      assert.deepEqual(await dumpAll(pool, userId), settled);
      await client.close();
    });
  }

  // Harness sanity check only: the harness has no timers, and 50 ms cannot detect a longer one. The card-side
  // zero test (client mockSessionWidgetHarness.test.ts) is the real detector of a card that reads by itself.
  it("harness sanity: advancing the clock sends nothing and writes nothing", async () => {
    const w = world();
    const { userId, client } = await begin("legacy", w);
    const calls = w.harness.calls.length;
    const before = await dumpAll(pool, userId);
    w.clock.advance(3 * 60 * MINUTE);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(w.harness.calls.length, calls);
    assert.deepEqual(await dumpAll(pool, userId), before);
    await client.close();
  });

  it("the clock is injected: the stored deadline is the injected clock's start plus the limit", async () => {
    const w = world(bankM, { clock: controllableClock(FIXED) });
    const { userId, client } = await begin("legacy", w);
    const [row] = await rowsOf.sessions(pool, userId);
    assert.equal(new Date(row.expires_at).getTime(), FIXED.getTime() + 10 * MINUTE);
    await client.close();
  });
});

// ------------------------------------------------------------------------ T4

describe("T4, server half: after the deadline, before and after the finalization", () => {
  for (const era of ERA_NAMES) {
    it(`${era}: an unfinalized expiry shows no score and writes nothing; the web read records the result`, async () => {
      const w = world();
      const { userId, client, snap, cards } = await begin(era, w);
      for (const p of [0, 1]) {
        const r = await call(
          client,
          "academy_submit_answer",
          act({ sessionId: snap.sessionId, sessionVersion: 1 + p }, "answer", nextKey(), cards[p], {
            optionId: keyOf(cards[p].questionId),
          }),
        );
        assert.equal(r.isError, false);
      }
      w.clock.advance(11 * MINUTE);
      const before = await dumpAll(pool, userId);

      const bySession = await call(client, "academy_get_session", { sessionId: snap.sessionId });
      const byCourse = await call(client, "academy_get_session", { courseId: "course-m", mode: "mock_exam" });
      const results = await call(client, "academy_session_results", { sessionId: snap.sessionId });
      for (const s of [bySession.data.snapshot, byCourse.data.snapshot]) {
        assert.equal(s.status, "finished");
        assert.equal(s.finishedReason, "expired");
        assert.equal(s.currentItem, null);
        assert.equal("correct" in s.counts, false, "no count of correct answers");
        assert.equal(s.counts.answered, 2);
      }
      assert.equal(results.data.summary.score, null);
      assert.equal(results.data.summary.finishedAt, null);
      assert.equal("domains" in results.data.summary, false);
      assert.ok(
        results.data.items.every(
          (i) => !("correct" in i) && !("correctOptionId" in i) && !("explanation" in i),
        ),
      );
      assert.deepEqual(await dumpAll(pool, userId), before, "reads write nothing, xmin included");
      assert.equal((await rowsOf.attempts(pool, userId)).length, 0);

      // The learner opens the web: that read finalizes, and now there is a score.
      const web = await finalizeOnWeb(w.service, userId, snap.sessionId);
      assert.equal(web.snapshot.status, "finished");
      assert.deepEqual(web.snapshot.counts, {
        total: 7,
        answered: 2,
        correct: 2,
        withdrawn: 0,
        remaining: 5,
      });
      const after = await call(client, "academy_session_results", { sessionId: snap.sessionId });
      assert.deepEqual(after.data.summary.score, { correct: 2, denominator: 7 });
      assert.equal((await rowsOf.attempts(pool, userId)).length, 7);
      // Exactly once: a second web read changes nothing.
      const settled = await dumpAll(pool, userId);
      await finalizeOnWeb(w.service, userId, snap.sessionId);
      assert.deepEqual(await dumpAll(pool, userId), settled);
      await client.close();
    });
  }

  it("a world that reads as the web does finalizes on the read (the flag is the difference, and it is named)", async () => {
    const w = world(bankM, { readFinalizes: true });
    const { userId, client, snap } = await begin("legacy", w);
    w.clock.advance(11 * MINUTE);
    const read = await call(client, "academy_get_session", { sessionId: snap.sessionId });
    assert.equal(read.data.snapshot.counts.correct, 0);
    const [row] = await rowsOf.sessions(pool, userId);
    assert.equal(row.status, "finished");
    await client.close();
  });
});

// ------------------------------------------------------------------------ T5

describe("T5, server half: a second client of the same learner", () => {
  it("a stale write returns the server's snapshot, with the other client's selection; nothing is applied or resent", async () => {
    const w = world();
    const { userId, client: first, snap, cards } = await begin("legacy", w);
    const second = await connect("modern", w, userId);
    const pick = keyOf(cards[0].questionId);
    // The second client answers position 0 (version 1 -> 2).
    const firstBody = act(snap, "answer", nextKey(), cards[0], { optionId: pick });
    const done = await call(second, "academy_submit_answer", firstBody);
    assert.equal(done.isError, false);
    const rowsBefore = await dumpAll(pool, userId);
    const callsBefore = w.harness.calls.length;
    // The first client, still on version 1, tries to answer position 1 and to flag position 3.
    for (const [position, action] of /** @type {[number, string][]} */ ([
      [1, "answer"],
      [3, "flag"],
    ])) {
      const stale = await call(
        first,
        "academy_submit_answer",
        act(snap, action, nextKey(), cards[position], action === "answer" ? { optionId: "a" } : {}),
      );
      assert.equal(stale.isError, true);
      assert.equal(stale.data.error.code, "version_conflict");
      assert.equal(stale.data.snapshot.sessionVersion, 2);
      assert.equal(stale.data.snapshot.items[0].selectedOptionId, pick);
      assert.equal(stale.data.snapshot.items[position].selectedOptionId, null);
      assert.equal(stale.data.snapshot.items[position].flagged, false);
    }
    assert.deepEqual(await dumpAll(pool, userId), rowsBefore, "a conflict writes nothing");
    assert.equal(w.harness.calls.length, callsBefore + 2, "one call per attempt, nothing resent");
    // The same body and key again, from either client, answers from the receipt: replayed, nothing applied twice.
    const replay = await call(first, "academy_submit_answer", firstBody);
    assert.equal(replay.isError, false, JSON.stringify(replay.data));
    assert.equal(replay.data.replayed, true);
    assert.deepEqual(await dumpAll(pool, userId), rowsBefore);
    await first.close();
    await second.close();
  });

  for (const era of ERA_NAMES) {
    it(`${era}: a stale finish is refused with the server's snapshot; the mock stays active, nothing is written, and the current version still finishes it`, async () => {
      const w = world();
      const { userId, client: first, snap, cards } = await begin(era, w);
      const second = await connect(era === "legacy" ? "modern" : "legacy", w, userId);
      // The second client answers position 0 (version 1 -> 2); the first client does not know.
      const done = await call(
        second,
        "academy_submit_answer",
        act(snap, "answer", nextKey(), cards[0], { optionId: keyOf(cards[0].questionId) }),
      );
      assert.equal(done.isError, false, JSON.stringify(done.data));
      const rowsBefore = await dumpAll(pool, userId);
      const callsBefore = w.harness.calls.length;
      // The first client, still on version 1, tries to end the exam.
      const stale = await call(first, "academy_finish_session", {
        sessionId: snap.sessionId,
        expectedSessionVersion: 1,
      });
      assert.equal(stale.isError, true);
      assert.equal(stale.data.error.code, "version_conflict");
      assert.equal(stale.data.snapshot.sessionVersion, 2);
      assert.equal(stale.data.snapshot.status, "active");
      assert.equal(stale.data.snapshot.items[0].selectedOptionId, keyOf(cards[0].questionId));
      assert.deepEqual(
        await dumpAll(pool, userId),
        rowsBefore,
        "a conflicting finish writes nothing, xmin included",
      );
      assert.equal((await rowsOf.sessions(pool, userId))[0].status, "active");
      assert.equal((await rowsOf.attempts(pool, userId)).length, 0);
      assert.equal(w.harness.calls.length, callsBefore + 1, "one call, nothing resent");
      // With the version the server gave, the same client finishes it.
      const fin = await call(first, "academy_finish_session", {
        sessionId: snap.sessionId,
        expectedSessionVersion: stale.data.snapshot.sessionVersion,
      });
      assert.equal(fin.isError, false, JSON.stringify(fin.data));
      assert.equal((await rowsOf.sessions(pool, userId))[0].status, "finished");
      await first.close();
      await second.close();
    });
  }

  it("an item that becomes withdrawn: the snapshot says so, has no card for it, and it leaves the denominator", async () => {
    const base = courseM();
    const w = world(mockBankOf([base]));
    const { userId, client, snap, cards } = await begin("legacy", w);
    const gone = cards[5].questionId;
    // The bank of the same course later: that question is gone (a content withdrawal, a redeploy).
    const edited = { ...base, questions: base.questions.filter((q) => q.id !== gone) };
    const later = world(mockBankOf([edited]));
    const lc = await connect("legacy", later, userId);
    const read = await call(lc, "academy_get_session", { sessionId: snap.sessionId });
    assert.deepEqual(
      read.data.snapshot.items.map((i) => i.withdrawn),
      [false, false, false, false, false, true, false],
    );
    assert.deepEqual(read.data.snapshot.counts, { total: 7, answered: 0, withdrawn: 1, remaining: 6 });
    const card = await call(lc, "academy_get_session", { sessionId: snap.sessionId, position: 5 });
    assert.equal(card.data.snapshot.currentItem, null);
    // The withdrawn item cannot be answered: the write names it and is refused, nothing is recorded.
    const before = await dumpAll(pool, userId);
    const refused = await call(
      lc,
      "academy_submit_answer",
      act(read.data.snapshot, "answer", nextKey(), cards[5], { optionId: "a" }),
    );
    assert.equal(refused.isError, true);
    assert.ok(
      ["question_unavailable", "stale_item"].includes(refused.data.error.code),
      refused.data.error.code,
    );
    assert.deepEqual(await dumpAll(pool, userId), before);
    // Finished, the withdrawn item is outside the denominator and has no attempt.
    const fin = await call(lc, "academy_finish_session", {
      sessionId: snap.sessionId,
      expectedSessionVersion: 1,
    });
    assert.equal(fin.isError, false, JSON.stringify(fin.data));
    const res = await call(lc, "academy_session_results", { sessionId: snap.sessionId });
    assert.deepEqual(res.data.summary.score, { correct: 0, denominator: 6 });
    assert.equal(res.data.summary.counts.withdrawn, 1);
    assert.deepEqual(
      res.data.items.map((i) => i.status),
      ["unanswered", "unanswered", "unanswered", "unanswered", "unanswered", "withdrawn", "unanswered"],
    );
    await client.close();
    await lc.close();
  });
});

// ------------------------------------------------------------------------ T6

describe("T6, server half: availability, the two deficit shapes and an unknown one", () => {
  const short = mockBankOf([
    mockCourse("course-s", [
      { need: 2, bank: 3 },
      { need: 2, bank: 1 },
    ]),
  ]);
  const odd = mockBankOf([mockCourse("course-q", [{ need: 2, bank: 3 }], { questionCount: 5 })]);

  it("deficit: unavailable with the short domain; a start is refused with mock_unavailable and its deficits, and writes nothing", async () => {
    const w = world(short);
    const userId = await newUser(pool);
    const client = await connect("legacy", w, userId);
    const course = await call(client, "academy_course", { courseId: "course-s" });
    assert.deepEqual(
      { ...course.data.mockAvailability, domains: undefined },
      {
        available: false,
        reason: "deficit",
        questionCount: 4,
        timeLimitMinutes: 60,
        discloseBankSize: true,
        bankSize: 4,
        domains: undefined,
        deficits: [{ domainId: "domain-2", need: 2, eligible: 1 }],
      },
    );
    const before = await dumpAll(pool, userId);
    const start = await call(client, "academy_start_session", {
      courseId: "course-s",
      idempotencyKey: nextKey(),
      mode: "mock_exam",
    });
    assert.equal(start.isError, true);
    assert.equal(start.data.error.code, "mock_unavailable");
    assert.deepEqual(start.data.deficits, [{ domainId: "domain-2", need: 2, eligible: 1 }]);
    assert.equal(start.data.reason, "deficit");
    assert.equal(start.data.snapshot, undefined);
    assert.deepEqual(await dumpAll(pool, userId), before);
    await client.close();
  });

  it("quota mismatch: unavailable with no deficit listed; a start is refused with the reason", async () => {
    const w = world(odd);
    const userId = await newUser(pool);
    const client = await connect("modern", w, userId);
    const course = await call(client, "academy_course", { courseId: "course-q" });
    assert.equal(course.data.mockAvailability.available, false);
    assert.equal(course.data.mockAvailability.reason, "quota_mismatch");
    assert.deepEqual(course.data.mockAvailability.deficits, []);
    const start = await call(client, "academy_start_session", {
      courseId: "course-q",
      idempotencyKey: nextKey(),
      mode: "mock_exam",
    });
    assert.equal(start.data.error.code, "mock_unavailable");
    assert.deepEqual(start.data.deficits, []);
    assert.equal(start.data.reason, "quota_mismatch");
    await client.close();
  });

  it("unknown: a configuration that cannot be read is an error, never 'unavailable' or 'available'; a service without the policy sends no counts at all", async () => {
    const unreadable = { ...bankM, getMockConfig: () => ({ questionCount: -1 }) };
    const w = world(/** @type {any} */ (unreadable));
    const client = await connect("legacy", w, await newUser(pool));
    const r = await call(client, "academy_course", { courseId: "course-m" });
    assert.equal(r.isError, true);
    assert.equal(r.data.error.code, "temporarily_unavailable");
    assert.equal(r.data.mockAvailability, undefined);
    await client.close();

    // A pod without the A7 policy: the course answers, the counts are absent (the view must read that as unknown).
    const noPolicy = { ...world().service };
    delete (/** @type {any} */ (noPolicy).mockAvailability);
    const h2 = createMockHarness({
      service: /** @type {any} */ (noPolicy),
      pool,
      bank: bankM,
      clock: controllableClock(),
    });
    const c2 = await ERAS.legacy(h2.app, h2.url, tokenFor(await newUser(pool)));
    const r2 = await call(c2, "academy_course", { courseId: "course-m" });
    assert.equal(r2.isError, false);
    assert.deepEqual(r2.data, { id: "course-m", title: "Course course-m" });
    await c2.close();
  });
});

// ------------------------------------------------------------------------ T7

describe("T7, server half: the stated total, unanswered recorded or not", () => {
  it("nothing answered: the denominator is still 7, every item is unanswered and no attempt is recorded; with one answer the unanswered ones are recorded as incorrect", async () => {
    const w = world();
    const none = await begin("legacy", w);
    const fin = await call(none.client, "academy_finish_session", {
      sessionId: none.snap.sessionId,
      expectedSessionVersion: 1,
    });
    assert.equal(fin.isError, false);
    const res = await call(none.client, "academy_session_results", { sessionId: none.snap.sessionId });
    assert.deepEqual(res.data.summary.score, { correct: 0, denominator: 7 });
    assert.deepEqual(
      res.data.summary.domains.map((d) => [d.correct, d.incorrect, d.unanswered, d.total]),
      [
        [0, 0, 3, 3],
        [0, 0, 2, 2],
        [0, 0, 2, 2],
      ],
    );
    assert.equal((await rowsOf.attempts(pool, none.userId)).length, 0, "zero answers record nothing");

    const one = await begin("modern", w);
    await call(
      one.client,
      "academy_submit_answer",
      act(one.snap, "answer", nextKey(), one.cards[0], { optionId: wrongOf(one.cards[0].questionId) }),
    );
    await call(one.client, "academy_finish_session", {
      sessionId: one.snap.sessionId,
      expectedSessionVersion: 2,
    });
    const res1 = await call(one.client, "academy_session_results", { sessionId: one.snap.sessionId });
    assert.deepEqual(res1.data.summary.score, { correct: 0, denominator: 7 });
    assert.deepEqual(
      res1.data.summary.domains.map((d) => [d.correct, d.incorrect, d.unanswered, d.total]),
      [
        [0, 1, 2, 3],
        [0, 0, 2, 2],
        [0, 0, 2, 2],
      ],
    );
    const rows = await rowsOf.attempts(pool, one.userId);
    assert.equal(rows.length, 7);
    assert.ok(rows.every((r) => r.correct === false));
  });
});

// ------------------------------------------------------------------------ T9

describe("T9, server half: the call count of a full mock and the limiter", () => {
  // Harness sanity check: it counts the calls this test itself issues, so it only proves the harness records
  // them. The card half (client T9) is what proves the card makes exactly these 17 calls.
  it("harness sanity: a full 7-question mock in the order the card uses is 17 recorded calls (course, start, 6 reads, 7 saves, finish, results)", async () => {
    const w = world();
    const userId = await newUser(pool);
    const client = await connect("legacy", w, userId);
    const k = () => nextKey();
    await call(client, "academy_course", { courseId: "course-m" });
    const start = await call(client, "academy_start_session", {
      courseId: "course-m",
      idempotencyKey: k(),
      mode: "mock_exam",
    });
    let snap = start.data.snapshot;
    const cards = [snap.currentItem];
    for (let p = 1; p < 7; p += 1) {
      cards.push(
        (await call(client, "academy_get_session", { sessionId: snap.sessionId, position: p })).data.snapshot
          .currentItem,
      );
    }
    for (let p = 0; p < 7; p += 1) {
      const r = await call(
        client,
        "academy_submit_answer",
        act(snap, "answer", k(), cards[p], { optionId: keyOf(cards[p].questionId) }),
      );
      snap = r.data.snapshot;
    }
    await call(client, "academy_finish_session", {
      sessionId: snap.sessionId,
      expectedSessionVersion: snap.sessionVersion,
    });
    await call(client, "academy_session_results", { sessionId: snap.sessionId, limit: 10 });
    const names = w.harness.calls.map((c) => c.name);
    assert.equal(names.length, 17);
    assert.deepEqual(Object.fromEntries(MOCK_TOOLS.map((t) => [t, names.filter((n) => n === t).length])), {
      academy_course: 1,
      academy_get_session: 6,
      academy_session_results: 1,
      academy_start_session: 1,
      academy_submit_answer: 7,
      academy_finish_session: 1,
    });
    await client.close();
  });

  for (const era of ERA_NAMES) {
    it(`${era}: past the token limit the router answers 429 before the service; the harness records no call and writes nothing`, async () => {
      const w = world(bankM, {
        limits: { ipMax: Number.MAX_SAFE_INTEGER, tokenMax: 4, windowMs: 60 * MINUTE },
      });
      const userId = await newUser(pool);
      const client = await connect(era, w, userId);
      let refusedAt = -1;
      let message = "";
      for (let n = 0; n < 12; n += 1) {
        try {
          await call(client, "academy_course", { courseId: "course-m" });
        } catch (e) {
          refusedAt = n;
          message = String(/** @type {any} */ (e)?.message ?? e);
          break;
        }
      }
      assert.ok(refusedAt > 0, "a call was refused");
      assert.match(message, /429|too many|rate/i);
      assert.equal(w.harness.calls.length, refusedAt, "the refused call never reached the service");
      await client.close().catch(() => {});
    });
  }
});
