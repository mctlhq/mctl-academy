/**
 * Practice-session policy (issue #707, slice 1c): the pure part of T1 (the
 * state machine: transitions, terminal finished, the mock_exam guard, expiry
 * derived then persisted, the blocked state and both exits, replace needs id
 * and version), of T7 (the projection table of "Content change", and the
 * keyless guarantee) and of T8 (selection by filter, the domain filter and
 * the cap arithmetic per channel), and of the pure part of T3 (the two hashes,
 * the replay verdict and the receipt of a start). Needs no database: the policy
 * is a pure module and the bank reads files.
 *
 * Classes that are swept on purpose: a boundary that is judged from one side
 * only (each version, score and cap at n-1, n and n+1, on both sides), a falsy
 * value that is read as an absent one, an order of checks that a twin decision
 * (finish and submit) must keep alike, a success object that is pinned whole, a
 * comparison that looks at part of a value (every id, course, revision and uuid
 * group is tested against values that differ in one place only), a refusal that
 * can hide a wrong call or that drops a flag
 * the store needs (persistExpiry), a column that was not read, and a key, a grade
 * or a position that a test could get right by accident (the fixture keys sit on
 * different letters, and the sources are two).
 *
 * Expected values are written out from the design, not computed with the
 * module: the transition table, the error code lists, the caps, the projection
 * rows and the counts are literals; the two idempotency hashes are literal
 * digests of a typed-out canonical JSON (computed once with Python hashlib);
 * the hand-checked shuffles use scripted random sources. Where a test needs the
 * revision or the MAC of a question it takes them from the bank of slice 1b,
 * which has its own golden tests. The secret is a literal fake one.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { loadQuestionBank } from "../server/academy/session/question-bank.mjs";
import * as typedPolicy from "../server/academy/session/policy.mjs";
import { FIXTURE_CATALOG, writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

/** Untyped on purpose: most of these tests hand the policy values that a request or a row must never hold. */
const policy = /** @type {any} */ (typedPolicy);

const {
  RESULTS_LIMIT,
  SessionPolicyError,
  actionHash,
  checkCourseAndDomain,
  checkDailyItemCap,
  checkDailySessionCap,
  checkModeImplemented,
  checkSize,
  decideFinish,
  decideStart,
  decideSubmit,
  effectiveState,
  finishEffect,
  isExpired,
  nextExpiry,
  nextState,
  pageResults,
  planNewSession,
  projectFeedback,
  projectItem,
  projectResultItems,
  projectSnapshot,
  projectSummary,
  replayVerdict,
  shuffle,
  startHash,
  utcDay,
  validateFinish,
  validateGet,
  validateResults,
  validateStart,
  validateSubmit,
} = policy;

/** @param {string} [code] */
const policyError = (code) => (/** @type {any} */ err) =>
  err instanceof SessionPolicyError && (code === undefined || err.code === code);

const SECRET = "t1c-literal-secret-not-for-production-0123456789abcdef";

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

// ------------------------------------------------------------------ fixtures

/**
 * The key of each fixture question, written out: the keys sit on different letters, so that a grade, a
 * `correctOptionId` or a "first option is right" can never match by accident. Questions that are not
 * in the table (the one of the bare bank) are keyed `a`.
 */
const KEY_OF = {
  "q-p-a1": "a",
  "q-p-a2": "b",
  "q-p-a3": "c",
  "q-p-b1": "d",
  "q-p-b2": "b",
  "q-p-b3": "c",
};
/** The letter after the key, in the cycle a, b, c, d: where a re-keyed question keeps its key. */
const NEXT_LETTER = { a: "b", b: "c", c: "d", d: "a" };

/**
 * A question with four options, the key on `correctId`, two sources, and markers that must never leak
 * before an answer.
 */
const question = (id, domain, courseId = "course-one", correctId = KEY_OF[id] ?? "a") => ({
  id,
  course_id: courseId,
  domain,
  objective: `${domain}/alpha`,
  objectiveTitle: "Alpha",
  stem: `STEM ${id}`,
  sources: ["one", "two"].map((n) => ({
    title: `SRC-TITLE ${id} ${n}`,
    url: `https://example.test/${id}/${n}`,
    excerpt: `EXCERPT ${id} ${n}`,
  })),
  options: ["a", "b", "c", "d"].map((optionId) => ({
    id: optionId,
    text: `TEXT ${id} ${optionId}`,
    correct: optionId === correctId,
    explanation: `EXPLAIN ${id} ${optionId}`,
  })),
});

// course-one lists domain-1 ("First") and domain-2 ("Second"); course-two lists domain-1 and holds nothing.
const BUNDLE = () => [
  question("q-p-a1", "domain-1"),
  question("q-p-a2", "domain-1"),
  question("q-p-a3", "domain-1"),
  question("q-p-b1", "domain-2"),
  question("q-p-b2", "domain-2"),
  question("q-p-b3", "domain-2"),
];

function bankOf(bundle) {
  const dir = writeGeneratedFixture({ bundle, catalog: FIXTURE_CATALOG });
  scratch.push(dir);
  return loadQuestionBank({ dir, secret: SECRET });
}

const bank0 = bankOf(BUNDLE());
/** The bundle with some questions gone (a withdrawn question is absent from the eligible bundle). */
const without = (...ids) => bankOf(BUNDLE().filter((q) => !ids.includes(q.id)));
/** The same question with a reworded stem: the public revision moves. */
const revised = (id) => bankOf(BUNDLE().map((q) => (q.id === id ? { ...q, stem: `${q.stem} (edited)` } : q)));
/** The same question with the key moved to the next letter: only the keyed MAC moves. */
const rekeyed = (id) =>
  bankOf(
    BUNDLE().map((q) =>
      q.id === id
        ? { ...q, options: q.options.map((o) => ({ ...o, correct: o.id === NEXT_LETTER[KEY_OF[id]] })) }
        : q,
    ),
  );
/** A bank in which none of the six questions exists. */
const bareBank = () => bankOf([question("q-p-z1", "domain-1", "course-two")]);

const NOW = new Date("2026-12-10T12:00:00.000Z");
const EXPIRES = new Date("2027-01-05T00:00:00.000Z");
const PAST = new Date("2026-11-30T00:00:00.000Z");
const SID = "11111111-1111-4111-8111-111111111111";
const OTHER_SID = "33333333-3333-4333-8333-333333333333";
const key = (n) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, "0")}`;
const hash = (n) => String(n).repeat(64);
const ORDER = ["c", "a", "d", "b"];

/** @returns {any} */
const sessionRow = (over = {}) => ({
  id: SID,
  mode: "practice",
  courseId: "course-one",
  domainId: null,
  filter: "remaining",
  status: "active",
  finishedReason: null,
  version: 3,
  expiresAt: EXPIRES,
  finishedAt: null,
  scoreCorrect: null,
  scoreDenominator: null,
  withdrawnCount: null,
  ...over,
});
/** @returns {any} */
const finishedRow = (reason, over = {}) =>
  sessionRow({
    status: "finished",
    finishedReason: reason,
    finishedAt: new Date("2026-12-09T08:00:00.000Z"),
    scoreCorrect: 1,
    scoreDenominator: 3,
    withdrawnCount: 0,
    ...over,
  });
/** @returns {any} */
const expiredRow = (over = {}) => sessionRow({ expiresAt: PAST, ...over });

/** @returns {any} */
const pendingItem = (bank, id, position, over = {}) => {
  const entry = bank.getQuestion(id);
  assert.ok(entry, id);
  return {
    position,
    questionId: id,
    questionRevision: entry.questionRevision,
    contentMac: entry.contentMac,
    optionOrder: ORDER,
    selectedOptionId: null,
    correct: null,
    attemptedAt: null,
    skippedAt: null,
    actionKey: null,
    actionHash: null,
    ...over,
  };
};
const AT = (n) => new Date(`2026-12-0${n}T10:00:00.000Z`);
/** The stored outcome of an answer follows the key of KEY_OF. */
/** @returns {any} */
const answeredItem = (id, position, optionId, n, over = {}) =>
  pendingItem(bank0, id, position, {
    selectedOptionId: optionId,
    correct: optionId === KEY_OF[id],
    attemptedAt: AT(n),
    actionKey: key(n),
    actionHash: hash(n),
    ...over,
  });
/** @returns {any} */
const skippedItem = (id, position, n, over = {}) =>
  pendingItem(bank0, id, position, { skippedAt: AT(n), actionKey: key(n), actionHash: hash(n), ...over });
/** @returns {any} */
const pend = (id, position, over = {}) => pendingItem(bank0, id, position, over);

const REV = (id) => bank0.getQuestion(id).questionRevision;
const submitReq = (over = {}) => ({
  sessionId: SID,
  expectedSessionVersion: 3,
  questionId: "q-p-a1",
  questionRevision: REV("q-p-a1"),
  action: "answer",
  optionId: "a",
  idempotencyKey: key(9),
  ...over,
});
const finishReq = (over = {}) => ({ sessionId: SID, expectedSessionVersion: 3, ...over });
const startReq = (over = {}) => ({ idempotencyKey: key(5), courseId: "course-one", ...over });
const threePending = () => [pend("q-p-a1", 0), pend("q-p-a2", 1), pend("q-p-b1", 2)];

const SNAPSHOT_CODES = [
  "version_conflict",
  "stale_item",
  "question_unavailable",
  "session_finished",
  "item_already_answered",
];

/** A refusal: the code, whether it carries a snapshot (from the design's list), and the expiry flag. */
function assertRefusal(result, code, { persistExpiry = false } = {}) {
  assert.equal(result.ok, false, `expected ${code}, got ${JSON.stringify(result)}`);
  assert.equal(result.code, code, JSON.stringify(result));
  assert.equal(result.withSnapshot, SNAPSHOT_CODES.includes(code), `${code} snapshot flag`);
  assert.equal(result.persistExpiry, persistExpiry, `${code} persistExpiry`);
}

const submit = (over = {}) =>
  decideSubmit({
    session: sessionRow(),
    items: threePending(),
    request: submitReq(),
    bank: bank0,
    now: NOW,
    ...over,
  });
const finish = (over = {}) =>
  decideFinish({
    session: sessionRow(),
    items: threePending(),
    request: finishReq(),
    bank: bank0,
    now: NOW,
    ...over,
  });
const start = (over = {}) =>
  decideStart({ request: startReq(), receipt: null, active: null, target: undefined, now: NOW, ...over });

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// -------------------------------------------------------------- typed errors

test("T1 errors: the typed codes, and the ones that carry a snapshot, are the two lists of the design", () => {
  assert.deepEqual(
    [...policy.SNAPSHOT_ERROR_CODES],
    ["version_conflict", "stale_item", "question_unavailable", "session_finished", "item_already_answered"],
  );
  assert.deepEqual(
    [...policy.PLAIN_ERROR_CODES],
    [
      "not_found",
      "invalid_input",
      "unknown_option",
      "mode_not_available",
      "no_eligible_questions",
      "daily_limit_reached",
      "idempotency_conflict",
      "session_busy",
      "temporarily_unavailable",
    ],
  );
  assert.equal(policy.ERROR_CODES.length, 14);
  assert.deepEqual(
    [...policy.FINISH_REASONS],
    ["completed", "ended_by_learner", "content_unavailable", "replaced", "expired"],
  );
  assert.deepEqual([...policy.MODES], ["practice", "mock_exam"]);
  assert.deepEqual([...policy.IMPLEMENTED_MODES], ["practice"]);
  assert.deepEqual([...policy.FILTERS], ["remaining", "mistakes", "all"]);
  assert.deepEqual([...policy.CHANNELS], ["web", "mcp"]);
  assert.equal(policy.BLOCKED, "all_remaining_withdrawn");
  // 30 days in milliseconds: what an answer, a skip or a creation adds to expires_at.
  assert.equal(policy.IDLE_MS, 2592000000);
});

test("T1 policy lists: every exported list and table is frozen, all the way down, so that no caller widens what production may do", () => {
  // The objects that the module exports are exactly these; a new one is a new decision about freezing it.
  const objects = Object.entries(typedPolicy)
    .filter(([, value]) => typeof value === "object" && value !== null)
    .map(([name]) => name)
    .sort();
  assert.deepEqual(objects, [
    "CHANNELS",
    "DAILY_CAPS",
    "ERROR_CODES",
    "FILTERS",
    "FINISH_REASONS",
    "IMPLEMENTED_MODES",
    "MODES",
    "PLAIN_ERROR_CODES",
    "RESULTS_LIMIT",
    "SNAPSHOT_ERROR_CODES",
    "TRANSITIONS",
  ]);
  const deepFrozen = (value, path) => {
    assert.equal(Object.isFrozen(value), true, `${path} is not frozen`);
    for (const [name, inner] of Object.entries(value)) {
      if (typeof inner === "object" && inner !== null) deepFrozen(inner, `${path}.${name}`);
    }
  };
  for (const name of objects) deepFrozen(policy[name], name);
  // What the freeze is for: the list that decides which mode is served, and the caps, cannot be changed from outside.
  assert.throws(() => policy.IMPLEMENTED_MODES.push("mock_exam"), TypeError);
  assert.throws(() => policy.MODES.pop(), TypeError);
  assert.throws(() => policy.FILTERS.push("none"), TypeError);
  assert.throws(() => policy.CHANNELS.push("sms"), TypeError);
  assert.throws(() => policy.FINISH_REASONS.push("gave_up"), TypeError);
  assert.throws(() => policy.ERROR_CODES.push("teapot"), TypeError);
  assert.throws(() => policy.SNAPSHOT_ERROR_CODES.pop(), TypeError);
  assert.throws(() => policy.PLAIN_ERROR_CODES.pop(), TypeError);
  assert.throws(() => {
    policy.DAILY_CAPS.mcp.items = 1e9;
  }, TypeError);
  assert.deepEqual([...policy.IMPLEMENTED_MODES], ["practice"]);
  assert.equal(policy.DAILY_CAPS.mcp.items, 200);
});

// --------------------------------------------------------- T1: the transitions

const TRANSITION_TABLE = [
  { from: null, event: "start", when: null, to: "active", reason: null, version: "=1", refusal: null },
  {
    from: "active",
    event: "submit",
    when: "pending_left",
    to: "active",
    reason: null,
    version: "+1",
    refusal: null,
  },
  {
    from: "active",
    event: "submit",
    when: "no_pending_left",
    to: "finished",
    reason: "completed",
    version: "+1",
    refusal: null,
  },
  {
    from: "active",
    event: "finish",
    when: "blocked",
    to: "finished",
    reason: "content_unavailable",
    version: "+1",
    refusal: null,
  },
  {
    from: "active",
    event: "finish",
    when: "not_blocked",
    to: "finished",
    reason: "ended_by_learner",
    version: "+1",
    refusal: null,
  },
  {
    from: "active",
    event: "replace",
    when: null,
    to: "finished",
    reason: "replaced",
    version: "+1",
    refusal: null,
  },
  {
    from: "active",
    event: "expire",
    when: null,
    to: "finished",
    reason: "expired",
    version: "+1",
    refusal: null,
  },
  {
    from: "finished",
    event: "submit",
    when: null,
    to: null,
    reason: null,
    version: "same",
    refusal: "session_finished",
  },
  {
    from: "finished",
    event: "finish",
    when: null,
    to: null,
    reason: null,
    version: "same",
    refusal: "session_finished",
  },
  {
    from: "finished",
    event: "replace",
    when: null,
    to: null,
    reason: null,
    version: "same",
    refusal: "session_finished",
  },
];

/** What each row does when the decisions are run: the same row, observed from the outside. */
/** @type {Array<() => any>} */
const OBSERVED = [
  () => {
    const plan = planNewSession({
      bank: bank0,
      request: startReq(),
      channel: "web",
      quota: { sessions: 0, items: 0 },
      latestAttempts: [],
      now: NOW,
      random: () => 0.5,
      persistExpiry: false,
    });
    assert.equal(plan.ok, true);
    return { to: plan.session.status, reason: null, version: plan.session.version };
  },
  () => {
    const r = submit();
    return {
      to: r.effect.session.status,
      reason: r.effect.session.finishedReason,
      version: r.effect.session.version,
    };
  },
  () => {
    const r = submit({ items: [pend("q-p-a1", 0), answeredItem("q-p-a2", 1, "b", 2)] });
    return {
      to: r.effect.session.status,
      reason: r.effect.session.finishedReason,
      version: r.effect.session.version,
    };
  },
  () => {
    const r = finish({ bank: without("q-p-a1", "q-p-a2", "q-p-b1") });
    return {
      to: r.effect.session.status,
      reason: r.effect.session.finishedReason,
      version: r.effect.session.version,
    };
  },
  () => {
    const r = finish();
    return {
      to: r.effect.session.status,
      reason: r.effect.session.finishedReason,
      version: r.effect.session.version,
    };
  },
  () => {
    const e = finishEffect({
      session: sessionRow(),
      items: threePending(),
      bank: bank0,
      now: NOW,
      event: "replace",
    });
    return { to: e.status, reason: e.finishedReason, version: e.version };
  },
  () => {
    const e = finishEffect({
      session: expiredRow(),
      items: threePending(),
      bank: bank0,
      now: NOW,
      event: "expire",
    });
    return { to: e.status, reason: e.finishedReason, version: e.version };
  },
  () => {
    const r = submit({ session: finishedRow("ended_by_learner") });
    return { refusal: r.code, persistExpiry: r.persistExpiry };
  },
  () => {
    const r = finish({ session: finishedRow("completed") });
    return { refusal: r.code, persistExpiry: r.persistExpiry };
  },
  () => {
    const r = start({
      request: startReq({ replace: { sessionId: SID, expectedSessionVersion: 3 } }),
      active: null,
      target: finishedRow("replaced"),
    });
    return { refusal: r.code, persistExpiry: r.persistExpiry };
  },
];

/** The session at version 3 moves to 4 on every stored change; a new session starts at 1. */
const EXPECTED_OBSERVED = [
  { to: "active", reason: null, version: 1 },
  { to: "active", reason: null, version: 4 },
  { to: "finished", reason: "completed", version: 4 },
  { to: "finished", reason: "content_unavailable", version: 4 },
  { to: "finished", reason: "ended_by_learner", version: 4 },
  { to: "finished", reason: "replaced", version: 4 },
  { to: "finished", reason: "expired", version: 4 },
  { refusal: "session_finished", persistExpiry: false },
  { refusal: "session_finished", persistExpiry: false },
  { refusal: "session_finished", persistExpiry: false },
];

test("T1 transitions: TRANSITIONS is the table of the design, row for row", () => {
  assert.equal(policy.TRANSITIONS.length, TRANSITION_TABLE.length);
  TRANSITION_TABLE.forEach((row, n) => assert.deepEqual({ ...policy.TRANSITIONS[n] }, row, `row ${n}`));
  assert.ok(Object.isFrozen(policy.TRANSITIONS));
  assert.ok(policy.TRANSITIONS.every((row) => Object.isFrozen(row)));
});

test("T1 transitions: every row of the table does what it says when the decisions run", () => {
  assert.equal(OBSERVED.length, TRANSITION_TABLE.length);
  assert.equal(EXPECTED_OBSERVED.length, TRANSITION_TABLE.length);
  OBSERVED.forEach((observe, n) => assert.deepEqual(observe(), EXPECTED_OBSERVED[n], `row ${n}`));
});

test("T1 transitions: nextState picks the row by state, event and guard, and refuses to guess", () => {
  assert.equal(nextState("active", "submit", { pendingLeft: true }).reason, null);
  assert.equal(nextState("active", "submit", { pendingLeft: false }).reason, "completed");
  assert.equal(nextState("active", "finish", { blocked: true }).reason, "content_unavailable");
  assert.equal(nextState("active", "finish", { blocked: false }).reason, "ended_by_learner");
  assert.equal(nextState("active", "replace").reason, "replaced");
  assert.equal(nextState("active", "expire").reason, "expired");
  assert.equal(nextState(null, "start").to, "active");
  assert.equal(nextState("finished", "submit").refusal, "session_finished");
  // A guard that is not decided is not a default: no facts, no row.
  assert.throws(() => nextState("active", "submit"), TypeError);
  assert.throws(() => nextState("active", "submit", { pendingLeft: undefined }), TypeError);
  assert.throws(() => nextState("active", "finish", {}), TypeError);
  // An arrow the design does not draw.
  assert.throws(() => nextState("active", "start"), RangeError);
  assert.throws(() => nextState("finished", "expire"), RangeError);
  assert.throws(() => nextState(null, "submit"), RangeError);
});

test("T1 transitions: finished is terminal, for every finish reason, at any version, past its expiry too", () => {
  for (const reason of ["completed", "ended_by_learner", "content_unavailable", "replaced", "expired"]) {
    for (const over of [{}, { version: 9 }, { expiresAt: PAST }]) {
      const session = finishedRow(reason, over);
      assertRefusal(submit({ session }), "session_finished");
      // A stale version does not outrank it, and a finished row is never "expired again".
      assertRefusal(
        submit({ session, request: submitReq({ expectedSessionVersion: 1 }) }),
        "session_finished",
      );
      assertRefusal(finish({ session }), "session_finished");
      assertRefusal(
        finish({ session, request: finishReq({ expectedSessionVersion: 1 }) }),
        "session_finished",
      );
      const replace = { sessionId: SID, expectedSessionVersion: session.version };
      assertRefusal(
        start({ request: startReq({ replace }), active: null, target: session }),
        "session_finished",
      );
    }
  }
  assert.throws(
    () =>
      finishEffect({
        session: finishedRow("completed"),
        items: threePending(),
        bank: bank0,
        now: NOW,
        event: "finish",
      }),
    TypeError,
  );
});

test("T1 transitions: every stored change raises the version by one, a completing answer once", () => {
  assert.equal(submit().effect.session.version, 4);
  assert.equal(submit({ request: submitReq({ action: "skip", optionId: null }) }).effect.session.version, 4);
  // The answer that completes the session: one higher, not two.
  const completing = submit({ items: [pend("q-p-a1", 0), answeredItem("q-p-a2", 1, "b", 2)] });
  assert.equal(completing.effect.session.version, 4);
  assert.equal(completing.effect.session.finishedReason, "completed");
  assert.equal(finish().effect.session.version, 4);
  for (const [event, session] of [
    ["finish", sessionRow()],
    ["replace", sessionRow()],
    ["expire", expiredRow()],
  ]) {
    assert.equal(
      finishEffect({ session, items: threePending(), bank: bank0, now: NOW, event }).version,
      4,
      event,
    );
  }
  // From another version the rule is "plus one", not "to 4".
  const high = sessionRow({ version: 11 });
  assert.equal(
    submit({ session: high, request: submitReq({ expectedSessionVersion: 11 }) }).effect.session.version,
    12,
  );
  assert.equal(
    finish({ session: high, request: finishReq({ expectedSessionVersion: 11 }) }).effect.session.version,
    12,
  );
});

test("T1 transitions: only an accepted answer or skip moves expires_at, by 30 days from the write", () => {
  assert.equal(nextExpiry(NOW).toISOString(), "2027-01-09T12:00:00.000Z");
  assert.equal(submit().effect.session.expiresAt.toISOString(), "2027-01-09T12:00:00.000Z");
  assert.equal(
    submit({ request: submitReq({ action: "skip", optionId: null }) }).effect.session.expiresAt.toISOString(),
    "2027-01-09T12:00:00.000Z",
  );
  // The answer that completes the session still moves it.
  const completing = submit({ items: [pend("q-p-a1", 0), answeredItem("q-p-a2", 1, "b", 2)] });
  assert.equal(completing.effect.session.expiresAt.toISOString(), "2027-01-09T12:00:00.000Z");
  // Finish, replace and a stored expiry end the session and leave expires_at as it was.
  assert.equal(finish().effect.session.expiresAt.toISOString(), EXPIRES.toISOString());
  for (const [event, session] of [
    ["replace", sessionRow()],
    ["expire", expiredRow()],
  ]) {
    const effect = finishEffect({ session, items: threePending(), bank: bank0, now: NOW, event });
    assert.equal(effect.expiresAt.toISOString(), session.expiresAt.toISOString(), event);
  }
  // The effect owns its dates: changing one does not change the row.
  const effect = finishEffect({
    session: sessionRow(),
    items: threePending(),
    bank: bank0,
    now: NOW,
    event: "replace",
  });
  effect.expiresAt.setUTCFullYear(2099);
  effect.finishedAt.setUTCFullYear(2099);
  assert.equal(EXPIRES.toISOString(), "2027-01-05T00:00:00.000Z");
  assert.equal(NOW.toISOString(), "2026-12-10T12:00:00.000Z");
});

test("T1 expiry: derived by a read (strictly after expires_at), persisted by the next write", () => {
  const at = (ms) => new Date(EXPIRES.getTime() + ms);
  for (const [now, status, reason, stored] of [
    [at(-1), "active", null, true],
    [at(0), "active", null, true],
    [at(1), "finished", "expired", false],
  ]) {
    assert.deepEqual(effectiveState(sessionRow(), now), { status, finishedReason: reason, stored });
    assert.equal(policy.isExpired(sessionRow(), now), !stored);
  }
  // A finished row is stored as it is, whatever the clock says.
  assert.deepEqual(effectiveState(finishedRow("replaced"), at(100000)), {
    status: "finished",
    finishedReason: "replaced",
    stored: true,
  });

  // The next write persists it: a refused submit, a refused finish and a start all carry the flag.
  assertRefusal(submit({ session: expiredRow() }), "session_finished", { persistExpiry: true });
  assertRefusal(
    submit({ session: expiredRow(), request: submitReq({ expectedSessionVersion: 1 }) }),
    "session_finished",
    { persistExpiry: true },
  );
  assertRefusal(finish({ session: expiredRow() }), "session_finished", { persistExpiry: true });
  assertRefusal(
    finish({ session: expiredRow(), request: finishReq({ expectedSessionVersion: 1 }) }),
    "session_finished",
    { persistExpiry: true },
  );
  const first = start({ active: expiredRow() });
  assert.equal(first.ok, true);
  assert.equal(first.kind, "create");
  assert.equal(first.persistExpiry, true);

  // What is written, however late: the time of the write, the version plus one, the serving bundle's score.
  const items = [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-a2", 1), pend("q-p-a3", 2)];
  const effect = finishEffect({
    session: expiredRow({ expiresAt: new Date("2026-11-01T00:00:00.000Z") }),
    items,
    bank: without("q-p-a3"),
    now: NOW,
    event: "expire",
  });
  assert.deepEqual(effect, {
    status: "finished",
    finishedReason: "expired",
    version: 4,
    expiresAt: new Date("2026-11-01T00:00:00.000Z"),
    finishedAt: NOW,
    score: { correct: 1, denominator: 2, withdrawn: 1 },
  });

  // expire is for an expired row only, and the others only for one that is not.
  assert.throws(
    () => finishEffect({ session: sessionRow(), items, bank: bank0, now: NOW, event: "expire" }),
    TypeError,
  );
  for (const event of ["finish", "replace"]) {
    assert.throws(
      () => finishEffect({ session: expiredRow(), items, bank: bank0, now: NOW, event }),
      TypeError,
    );
  }
  // Any other event is refused by name, before the table is asked: a submit would otherwise fail later for want
  // of guard facts, which is a different (and later) message for the same wrong call.
  for (const event of ["submit", "start", "complete", undefined]) {
    assert.throws(
      () => finishEffect({ session: sessionRow(), items, bank: bank0, now: NOW, event }),
      (/** @type {any} */ err) =>
        err instanceof TypeError && err.message === `cannot end a session by ${event}`,
    );
  }
});

test("T1 blocked: pending items with none available keep the session active, and finish or replace are the exits", () => {
  const items = [pend("q-p-a1", 0), pend("q-p-a2", 1)];
  const blockedBank = without("q-p-a1", "q-p-a2");
  const snapshot = projectSnapshot({ session: sessionRow(), items, bank: blockedBank, now: NOW });
  assert.equal(snapshot.status, "active");
  assert.equal(snapshot.blocked, "all_remaining_withdrawn");
  assert.equal(snapshot.currentItem, null);
  assert.deepEqual(snapshot.counts, {
    total: 2,
    answered: 0,
    correct: 0,
    skipped: 0,
    withdrawn: 2,
    remaining: 0,
  });

  // Nothing finishes it by itself: a start without replace returns it, and a submit that names an item is refused.
  const resumed = start({ active: sessionRow() });
  assert.equal(resumed.kind, "resume");
  assertRefusal(submit({ items, bank: blockedBank }), "question_unavailable");

  // Exit one: finish records content_unavailable.
  const finished = finish({ items, bank: blockedBank });
  assert.equal(finished.effect.session.finishedReason, "content_unavailable");
  assert.deepEqual(finished.effect.session.score, { correct: 0, denominator: 0, withdrawn: 2 });
  // Exit two: replace (the replacing start creates its successor, which ends this one as `replaced`).
  const replace = start({
    request: startReq({ replace: { sessionId: SID, expectedSessionVersion: 3 } }),
    active: sessionRow(),
    target: sessionRow(),
  });
  assert.deepEqual(
    { ok: replace.ok, kind: replace.kind, replaces: replace.replaces },
    { ok: true, kind: "create", replaces: SID },
  );
  assert.equal(
    finishEffect({ session: sessionRow(), items, bank: blockedBank, now: NOW, event: "replace" })
      .finishedReason,
    "replaced",
  );

  // One item still available is not blocked: finish is ended_by_learner, and answering the other leaves it pending.
  const partial = without("q-p-a2");
  assert.equal(projectSnapshot({ session: sessionRow(), items, bank: partial, now: NOW }).blocked, undefined);
  assert.equal(finish({ items, bank: partial }).effect.session.finishedReason, "ended_by_learner");
  const answered = submit({ items, bank: partial });
  assert.equal(answered.effect.session.status, "active");
  assert.equal(answered.effect.session.finishedReason, null);
  // ... and then the session is blocked, not completed.
  const after = [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-a2", 1)];
  assert.equal(
    projectSnapshot({ session: sessionRow({ version: 4 }), items: after, bank: partial, now: NOW }).blocked,
    "all_remaining_withdrawn",
  );
});

test("T1 finish: finishEffect gives the reason of the table for a blocked and for a free session, replace and expire ignore it", () => {
  const items = [pend("q-p-a1", 0), pend("q-p-a2", 1)];
  const blocked = without("q-p-a1", "q-p-a2");
  const effect = (event, session, bank) => finishEffect({ session, items, bank, now: NOW, event });
  assert.equal(effect("finish", sessionRow(), blocked).finishedReason, "content_unavailable");
  assert.equal(effect("finish", sessionRow(), bank0).finishedReason, "ended_by_learner");
  assert.equal(effect("finish", sessionRow(), without("q-p-a2")).finishedReason, "ended_by_learner");
  // Replace and expire are the same whatever the bundle holds.
  for (const bank of [bank0, blocked]) {
    assert.equal(effect("replace", sessionRow(), bank).finishedReason, "replaced");
    assert.equal(effect("expire", expiredRow(), bank).finishedReason, "expired");
  }
});

test("T1 finish: the reason is the server's, and a score counts answered and skipped items, not the withdrawn", () => {
  const items = [
    answeredItem("q-p-a1", 0, "a", 1),
    answeredItem("q-p-a2", 1, "c", 2),
    skippedItem("q-p-a3", 2, 3),
    pend("q-p-b1", 3),
    pend("q-p-b2", 4),
  ];
  const ended = finish({ items, bank: without("q-p-b2") });
  assert.deepEqual(ended.effect.session, {
    status: "finished",
    finishedReason: "ended_by_learner",
    version: 4,
    expiresAt: EXPIRES,
    finishedAt: NOW,
    score: { correct: 1, denominator: 4, withdrawn: 1 },
  });
  // Answered items always count, even when their question has changed or is gone.
  const gone = finish({ items, bank: without("q-p-a1", "q-p-a2") });
  assert.deepEqual(gone.effect.session.score, { correct: 1, denominator: 5, withdrawn: 0 });
  assert.equal(gone.effect.session.finishedReason, "ended_by_learner");
  // A sent reason is not read: no client input produces another reason.
  for (const reason of ["completed", "replaced", "expired", "content_unavailable"]) {
    assert.equal(
      finish({ request: finishReq({ reason }) }).effect.session.finishedReason,
      "ended_by_learner",
    );
  }
  // The checks of line 5 in order: input, not_found, mode, finished or expired, version.
  assertRefusal(finish({ request: finishReq({ sessionId: "nope" }) }), "invalid_input");
  assertRefusal(finish({ request: finishReq({ sessionId: OTHER_SID }) }), "not_found");
  assertRefusal(finish({ session: sessionRow({ mode: "mock_exam" }) }), "mode_not_available");
  assertRefusal(finish({ request: finishReq({ expectedSessionVersion: 2 }) }), "version_conflict");
  assertRefusal(
    finish({ session: finishedRow("completed"), request: finishReq({ expectedSessionVersion: 2 }) }),
    "session_finished",
  );
});

// ------------------------------------------------------- T1: replace and start

test("T1 replace: it needs the session id and the expected version, and the named session is checked in order", () => {
  const replaceOf = (over = {}) => ({ sessionId: SID, expectedSessionVersion: 3, ...over });
  const run = (over) => start({ active: sessionRow(), target: sessionRow(), ...over });
  const withReplace = (replace, over = {}) => run({ request: startReq({ replace }), ...over });

  // The shape: both parts, and only both.
  for (const [replace, detail] of [
    [{ expectedSessionVersion: 3 }, "replace.sessionId"],
    [{ sessionId: SID }, "replace.expectedSessionVersion"],
    [{ sessionId: SID, expectedSessionVersion: "3" }, "replace.expectedSessionVersion"],
    [{ sessionId: SID, expectedSessionVersion: 3.5 }, "replace.expectedSessionVersion"],
    [{ sessionId: "not-a-uuid", expectedSessionVersion: 3 }, "replace.sessionId"],
    [{ sessionId: "", expectedSessionVersion: 3 }, "replace.sessionId"],
    [{}, "replace.sessionId"],
    ["yes", "replace.sessionId"],
    [7, "replace.sessionId"],
  ]) {
    const refusal = withReplace(replace);
    assertRefusal(refusal, "invalid_input");
    assert.equal(refusal.detail, detail, JSON.stringify(replace));
  }

  // The accepted one names the session it ends.
  const ok = withReplace(replaceOf());
  assert.deepEqual(
    { ok: ok.ok, kind: ok.kind, replaces: ok.replaces, persistExpiry: ok.persistExpiry },
    {
      ok: true,
      kind: "create",
      replaces: SID,
      persistExpiry: false,
    },
  );

  // One check at a time, in the order of line 12.
  assertRefusal(withReplace(replaceOf(), { target: null }), "not_found");
  assertRefusal(withReplace(replaceOf({ sessionId: OTHER_SID })), "not_found");
  assertRefusal(
    withReplace(replaceOf(), { target: sessionRow({ mode: "mock_exam" }) }),
    "mode_not_available",
  );
  assertRefusal(
    withReplace(replaceOf(), { target: sessionRow({ courseId: "course-two" }) }),
    "invalid_input",
  );
  assertRefusal(withReplace(replaceOf(), { target: finishedRow("ended_by_learner") }), "session_finished");
  assertRefusal(withReplace(replaceOf({ expectedSessionVersion: 2 })), "version_conflict");

  // Each earlier failure outranks every later one.
  const mockOtherCourseFinishedStale = sessionRow({
    mode: "mock_exam",
    courseId: "course-two",
    status: "finished",
    finishedReason: "completed",
    finishedAt: NOW,
    scoreCorrect: 0,
    scoreDenominator: 1,
    withdrawnCount: 0,
  });
  const stale = replaceOf({ expectedSessionVersion: 9 });
  assertRefusal(withReplace(stale, { target: mockOtherCourseFinishedStale }), "mode_not_available");
  assertRefusal(
    withReplace(stale, { target: { ...mockOtherCourseFinishedStale, mode: "practice" } }),
    "invalid_input",
  );
  assertRefusal(
    withReplace(stale, {
      target: { ...mockOtherCourseFinishedStale, mode: "practice", courseId: "course-one" },
    }),
    "session_finished",
  );
  assertRefusal(withReplace(stale), "version_conflict");
  assertRefusal(
    withReplace(replaceOf({ sessionId: OTHER_SID }), { target: mockOtherCourseFinishedStale }),
    "not_found",
  );
  assertRefusal(withReplace(replaceOf(), { target: null, active: sessionRow() }), "not_found");

  // The named session is the learner's one active session: the two reads must agree.
  for (const over of [{ active: null }, { active: sessionRow({ id: OTHER_SID }) }]) {
    assertRefusal(withReplace(replaceOf(), over), "temporarily_unavailable");
  }
  // When they disagree the version that counts is the target's own, never the active session's: the first check
  // of the named session that fails decides, and the disagreement is the last of them.
  const OTHER = { id: OTHER_SID };
  const named = { replace: { sessionId: OTHER_SID, expectedSessionVersion: 3 } };
  assertRefusal(
    start({
      request: startReq(named),
      active: sessionRow({ version: 5 }),
      target: sessionRow({ ...OTHER, version: 3 }),
    }),
    "temporarily_unavailable",
  );
  assertRefusal(
    start({
      request: startReq(named),
      active: sessionRow({ version: 3 }),
      target: sessionRow({ ...OTHER, version: 5 }),
    }),
    "version_conflict",
  );
  // `undefined` is "not read", and `null` is "looked up, nothing there".
  const unreadTarget = withReplace(replaceOf(), { target: undefined });
  assertRefusal(unreadTarget, "temporarily_unavailable");
  // Refused as a read that was not made, not as a row that was read badly.
  assert.match(unreadTarget.detail, /session to replace was not read/);
  const unreadActive = run({ request: startReq(), active: undefined });
  assertRefusal(unreadActive, "temporarily_unavailable");
  // It is refused as a read that was not made, not as a row that was read badly.
  assert.match(unreadActive.detail, /active session was not read/);
  assert.equal(run({ request: startReq(), target: undefined }).kind, "resume");
  assert.equal(run({ request: startReq(), target: null }).kind, "resume");
});

test("T1 replace: a replace that names the expired session names a finished one, and the expiry is still stored", () => {
  const replace = { sessionId: SID, expectedSessionVersion: 3 };
  const expired = expiredRow();
  assertRefusal(
    start({ request: startReq({ replace }), active: expired, target: expired }),
    "session_finished",
    { persistExpiry: true },
  );
  // Every later refusal of the start keeps the flag: the expiry is found before replace is checked.
  const other = (target) => start({ request: startReq({ replace }), active: expired, target });
  assertRefusal(other(null), "not_found", { persistExpiry: true });
  assertRefusal(other(sessionRow({ mode: "mock_exam" })), "mode_not_available", { persistExpiry: true });
  assertRefusal(other(sessionRow({ courseId: "course-two" })), "invalid_input", { persistExpiry: true });
  assertRefusal(other(finishedRow("replaced")), "session_finished", { persistExpiry: true });
  // An id that is not the target's is not_found, and the expiry found before it is still stored.
  assertRefusal(
    start({
      request: startReq({ replace: { sessionId: OTHER_SID, expectedSessionVersion: 3 } }),
      active: expired,
      target: sessionRow(),
    }),
    "not_found",
    { persistExpiry: true },
  );
  // The version of the named session is the last of its checks, and the expiry found first is still stored
  // with it. (A learner never has two active rows of a course and mode, so this target is not the expired
  // active one; the order of the checks and the flag after the active read are the policy's all the same.)
  assertRefusal(
    start({
      request: startReq({ replace: { sessionId: OTHER_SID, expectedSessionVersion: 2 } }),
      active: expired,
      target: sessionRow({ id: OTHER_SID }),
    }),
    "version_conflict",
    { persistExpiry: true },
  );
  // Without an expired active session the same refusal stores nothing.
  assertRefusal(
    start({
      request: startReq({ replace: { sessionId: OTHER_SID, expectedSessionVersion: 2 } }),
      active: sessionRow({ id: OTHER_SID }),
      target: sessionRow({ id: OTHER_SID }),
    }),
    "version_conflict",
  );
});

test("T1 start: an active session is returned whatever the start names; an expired or absent one lets a new one be created", () => {
  const active = sessionRow({ domainId: "domain-1", filter: "mistakes" });
  for (const over of [{}, { filter: "all" }, { domainId: "domain-2" }, { size: 3 }, { size: 50 }]) {
    const r = start({ request: startReq(over), active });
    assert.equal(r.ok, true);
    assert.equal(r.kind, "resume");
    assert.equal(r.persistExpiry, false);
    assert.equal(r.session.id, SID);
  }
  const created = start({ active: null });
  assert.deepEqual(
    { ok: created.ok, kind: created.kind, replaces: created.replaces, persistExpiry: created.persistExpiry },
    {
      ok: true,
      kind: "create",
      replaces: null,
      persistExpiry: false,
    },
  );
  // Expired: stored first, then as if there were none; the row is never returned as the active one.
  const late = start({ active: expiredRow() });
  assert.deepEqual(
    { ok: late.ok, kind: late.kind, replaces: late.replaces, persistExpiry: late.persistExpiry },
    {
      ok: true,
      kind: "create",
      replaces: null,
      persistExpiry: true,
    },
  );
  assert.equal(late.session, undefined);
  // The boundary is the one of `effectiveState`.
  assert.equal(start({ active: sessionRow({ expiresAt: NOW }) }).kind, "resume");
  assert.equal(start({ active: sessionRow({ expiresAt: new Date(NOW.getTime() - 1) }) }).persistExpiry, true);
});

test("T1 start: what is refused before the active session is read stores nothing, an expired one included", () => {
  const expired = expiredRow();
  // `active: undefined` would be refused if it were read: these never get that far.
  const unread = { active: undefined };
  for (const request of [
    startReq({ size: 51 }),
    startReq({ size: 0 }),
    startReq({ size: -3 }),
    startReq({ mode: "mock_exam" }),
    startReq({ mode: "mock_exam", size: 51 }),
    startReq({ filter: "everything" }),
    { courseId: "course-one" },
    null,
  ]) {
    for (const active of [unread.active, expired, null]) {
      const r = start({ request, active });
      assert.equal(r.ok, false, JSON.stringify(request));
      assert.equal(r.persistExpiry, false, JSON.stringify(request));
      assert.ok(r.code === "invalid_input" || r.code === "mode_not_available", r.code);
    }
  }
  assertRefusal(
    start({ request: startReq({ mode: "mock_exam", size: 51 }), active: expired }),
    "mode_not_available",
  );
  assertRefusal(start({ request: startReq({ size: 51 }), active: expired }), "invalid_input");
  // A size inside the bounds goes on to read the session.
  assert.equal(start({ request: startReq({ size: 50 }), active: expired }).persistExpiry, true);
  assert.equal(start({ request: startReq({ size: 1 }), active: expired }).persistExpiry, true);
  // The active row has to be the learner's for this course and mode.
  for (const active of [
    sessionRow({ courseId: "course-two" }),
    sessionRow({ mode: "mock_exam" }),
    finishedRow("completed"),
  ]) {
    assertRefusal(start({ active }), "temporarily_unavailable");
  }
});

// ----------------------------------------------------------- T1: the mock guard

test("T1 mock_exam: a stored row of a mode this release does not implement is refused with nothing else read", () => {
  const mock = sessionRow({ mode: "mock_exam" });
  // Even with unreadable items, a key that matches, a stale version or an expired row.
  for (const over of [
    {},
    { items: [] },
    { items: undefined },
    { session: { ...mock, expiresAt: PAST } },
    { session: { ...mock, version: 99 } },
    {
      session: {
        ...mock,
        status: "finished",
        finishedReason: "completed",
        finishedAt: NOW,
        scoreCorrect: 0,
        scoreDenominator: 1,
        withdrawnCount: 0,
      },
    },
    { items: [answeredItem("q-p-a1", 0, "a", 1, { actionKey: key(9), actionHash: hash(9) })] },
  ]) {
    const session = over.session ?? mock;
    const rest = { ...over };
    delete rest.session;
    const refusal = submit({ session, ...rest });
    assertRefusal(refusal, "mode_not_available");
    assert.deepEqual(Object.keys(refusal).sort(), ["code", "ok", "persistExpiry", "withSnapshot"]);
    assertRefusal(finish({ session, ...rest }), "mode_not_available");
  }
  // Nothing else is read: whatever the other columns hold, the answer is the mode's, for a named session
  // and for the session that a replace names.
  for (const over of [
    { courseId: "" },
    { domainId: "" },
    { filter: "some" },
    { status: "paused" },
    { version: 0 },
    { version: "3" },
    { expiresAt: "soon" },
    { expiresAt: undefined },
    { finishedReason: "completed" },
    { scoreCorrect: 1 },
  ]) {
    const row = { ...mock, ...over };
    assertRefusal(submit({ session: row }), "mode_not_available");
    assertRefusal(finish({ session: row }), "mode_not_available");
    assertRefusal(
      start({
        request: startReq({ replace: { sessionId: SID, expectedSessionVersion: 3 } }),
        active: sessionRow(),
        target: row,
      }),
      "mode_not_available",
    );
  }
  // The id the request names comes first (a row that is not the one named is not_found, as for any session).
  assertRefusal(submit({ session: mock, request: submitReq({ sessionId: OTHER_SID }) }), "not_found");
  // A mode that is not one at all is a row that could not be read.
  for (const mode of ["", "exam", undefined, null, 7]) {
    assertRefusal(submit({ session: sessionRow({ mode }) }), "temporarily_unavailable");
  }
  assert.throws(
    () => projectSnapshot({ session: mock, items: threePending(), bank: bank0, now: NOW }),
    policyError("mode_not_available"),
  );
  // A projection says no to the mode whatever the row's state: stored finished, or active and expired.
  const mockFinished = {
    ...mock,
    status: "finished",
    finishedReason: "completed",
    finishedAt: NOW,
    scoreCorrect: 0,
    scoreDenominator: 1,
    withdrawnCount: 0,
  };
  for (const row of [mockFinished, { ...mock, expiresAt: PAST }]) {
    for (const project of [projectSnapshot, projectSummary]) {
      assert.throws(
        () => project({ session: row, items: threePending(), bank: bank0, now: NOW }),
        policyError("mode_not_available"),
      );
    }
  }
  assert.deepEqual(checkModeImplemented("practice"), { ok: true });
  assertRefusal(checkModeImplemented("mock_exam"), "mode_not_available");
  assertRefusal(checkModeImplemented("exam"), "mode_not_available");
  assertRefusal(checkModeImplemented(undefined), "mode_not_available");
  // A start that asks for it is refused before any read, also over a row that would be expired.
  assertRefusal(
    start({ request: startReq({ mode: "mock_exam" }), active: undefined, target: undefined }),
    "mode_not_available",
  );
  assertRefusal(
    planNewSession({
      bank: bank0,
      request: startReq({ mode: "mock_exam", courseId: "nope", size: 99 }),
      channel: "web",
      quota: { sessions: 99, items: 99999 },
      latestAttempts: undefined,
      now: NOW,
      persistExpiry: false,
    }),
    "mode_not_available",
  );
});

// -------------------------------------------------------------- T1: submit order

/**
 * The checks of line 3 in order. Each step makes one more check fail; with
 * every step from k on applied, the answer is the code of step k, so a check
 * that moves ahead of its neighbour fails here.
 */
/** The items with every pending one answered (by its key): the session has nothing pending left. */
const drained = (items) =>
  items.map((item) =>
    item.selectedOptionId === null && item.skippedAt === null
      ? answeredItem(item.questionId, item.position, KEY_OF[item.questionId], item.position + 6)
      : item,
  );

/** @type {Array<[string, (scenario: any) => any]>} */
const SUBMIT_STEPS = [
  ["invalid_input", (s) => (s.request = { ...s.request, action: "dance" })],
  ["not_found", (s) => (s.request = { ...s.request, sessionId: OTHER_SID })],
  ["mode_not_available", (s) => (s.session = { ...s.session, mode: "mock_exam" })],
  [
    "idempotency_conflict",
    (s) =>
      (s.items[1] = skippedItem("q-p-a2", 1, 4, {
        actionKey: s.request.idempotencyKey,
        actionHash: hash(4),
      })),
  ],
  [
    "session_finished",
    (s) =>
      (s.session = {
        ...s.session,
        status: "finished",
        finishedReason: "ended_by_learner",
        finishedAt: NOW,
        scoreCorrect: 0,
        scoreDenominator: 3,
        withdrawnCount: 0,
      }),
  ],
  // A row stored active with no pending item is unreadable: before the version and the item, after "finished".
  ["temporarily_unavailable", (s) => (s.items = drained(s.items))],
  ["version_conflict", (s) => (s.request = { ...s.request, expectedSessionVersion: 9 })],
  ["item_already_answered", (s) => (s.items[0] = answeredItem("q-p-a1", 0, "c", 5))],
  ["unknown_option", (s) => (s.request = { ...s.request, optionId: "zzz" })],
];

test("T1 submit: the checks run in the order of the design, the first that fails decides", () => {
  for (let k = 0; k < SUBMIT_STEPS.length; k += 1) {
    const scenario = { session: sessionRow(), items: threePending(), request: submitReq() };
    for (const [, apply] of SUBMIT_STEPS.slice(k)) apply(scenario);
    const result = decideSubmit({ ...scenario, bank: bank0, now: NOW });
    assertRefusal(result, SUBMIT_STEPS[k][0]);
  }
  // Without any of them the submit is accepted.
  assert.equal(submit().ok, true);
});

test("T1 submit: an expiry found by a submit is flagged only where the session is read", () => {
  // Replay is before the state checks: no expiry is stored for a replayed key.
  const replayItems = [
    answeredItem("q-p-a1", 0, "b", 1, { actionKey: key(9), actionHash: ACTION_ANSWER_HASH }),
    pend("q-p-a2", 1),
  ];
  const replay = submit({ session: expiredRow(), items: replayItems, request: ANSWER_BODY });
  assert.deepEqual(
    { ok: replay.ok, replayed: replay.replayed, persistExpiry: replay.persistExpiry },
    {
      ok: true,
      replayed: true,
      persistExpiry: false,
    },
  );
  // The refusals that come before the state check store nothing either.
  assertRefusal(submit({ session: expiredRow(), request: submitReq({ action: "x" }) }), "invalid_input");
  assertRefusal(submit({ session: expiredRow({ mode: "mock_exam" }) }), "mode_not_available");
  assertRefusal(submit({ session: expiredRow(), request: submitReq({ sessionId: OTHER_SID }) }), "not_found");
  const conflicting = [
    answeredItem("q-p-a1", 0, "b", 1, { actionKey: key(9), actionHash: hash(1) }),
    pend("q-p-a2", 1),
  ];
  assertRefusal(
    submit({ session: expiredRow(), items: conflicting, request: ANSWER_BODY }),
    "idempotency_conflict",
  );
});

/** The checks of line 5, as SUBMIT_STEPS for line 3. */
/** @type {Array<[string, (scenario: any) => any]>} */
const FINISH_STEPS = [
  ["invalid_input", (s) => (s.request = { ...s.request, sessionId: "nope" })],
  // The row of another session than the one the request names (a request that is no uuid names none).
  ["not_found", (s) => (s.session = { ...s.session, id: OTHER_SID })],
  ["mode_not_available", (s) => (s.session = { ...s.session, mode: "mock_exam" })],
  [
    "session_finished",
    (s) =>
      (s.session = {
        ...s.session,
        status: "finished",
        finishedReason: "completed",
        finishedAt: NOW,
        scoreCorrect: 3,
        scoreDenominator: 3,
        withdrawnCount: 0,
      }),
  ],
  ["temporarily_unavailable", (s) => (s.items = drained(s.items))],
  ["version_conflict", (s) => (s.request = { ...s.request, expectedSessionVersion: 9 })],
];

test("T1 finish: the checks run in the order of the design, a completed session is finished before anything is said about its items", () => {
  for (let k = 0; k < FINISH_STEPS.length; k += 1) {
    const scenario = { session: sessionRow(), items: threePending(), request: finishReq() };
    for (const [, apply] of FINISH_STEPS.slice(k)) apply(scenario);
    assertRefusal(decideFinish({ ...scenario, bank: bank0, now: NOW }), FINISH_STEPS[k][0]);
  }
  assert.equal(finish().ok, true);
});

test("T1 finish: a finish or a submit on a finished session is session_finished with its snapshot, whether or not an item is left", () => {
  const allAnswered = () => [
    answeredItem("q-p-a1", 0, "a", 1),
    answeredItem("q-p-a2", 1, "b", 2),
    answeredItem("q-p-b1", 2, "d", 3),
  ];
  const someLeft = () => [answeredItem("q-p-a1", 0, "a", 1), skippedItem("q-p-a2", 1, 2), pend("q-p-b1", 2)];
  for (const reason of ["completed", "ended_by_learner", "content_unavailable", "replaced", "expired"]) {
    for (const items of [allAnswered(), someLeft(), threePending()]) {
      // The stored version is 3: a finish that was sent for 2, 3 or 4, or for another, is the same refusal.
      for (const expectedSessionVersion of [2, 3, 4, 9]) {
        const session = finishedRow(reason);
        assertRefusal(
          finish({ session, items, request: finishReq({ expectedSessionVersion }) }),
          "session_finished",
        );
        assertRefusal(
          submit({ session, items, request: submitReq({ expectedSessionVersion }) }),
          "session_finished",
        );
      }
    }
  }
  // A second finish of the session that the first one just ended is the same, whatever the store keeps.
  const first = finish();
  assert.equal(first.effect.session.status, "finished");
  const stored = finishedRow(first.effect.session.finishedReason, {
    version: first.effect.session.version,
    finishedAt: first.effect.session.finishedAt,
    scoreCorrect: first.effect.session.score.correct,
    scoreDenominator: first.effect.session.score.denominator,
    withdrawnCount: first.effect.session.score.withdrawn,
  });
  assertRefusal(
    finish({ session: stored, request: finishReq({ expectedSessionVersion: 4 }) }),
    "session_finished",
  );
  // The completed session has nothing pending left, which is how it ended and not a read that went wrong.
  assertRefusal(finish({ session: finishedRow("completed"), items: allAnswered() }), "session_finished");
  // A stored-active one that has the same items is the read that went wrong, at any version.
  for (const expectedSessionVersion of [2, 3, 4]) {
    assertRefusal(
      finish({ items: allAnswered(), request: finishReq({ expectedSessionVersion }) }),
      "temporarily_unavailable",
    );
    assertRefusal(
      submit({ items: allAnswered(), request: submitReq({ expectedSessionVersion }) }),
      "temporarily_unavailable",
    );
  }
});

test("T1 versions: submit, finish and replace take the stored version only, each at n-1, n and n+1, whatever the stored number", () => {
  for (const stored of [1, 3, 41]) {
    const session = sessionRow({ version: stored });
    for (const offset of [-2, -1, 0, 1, 2]) {
      const expectedSessionVersion = stored + offset;
      const replace = { sessionId: SID, expectedSessionVersion };
      const submitted = submit({ session, request: submitReq({ expectedSessionVersion }) });
      const finished = finish({ session, request: finishReq({ expectedSessionVersion }) });
      const replaced = start({ request: startReq({ replace }), active: session, target: session });
      if (offset === 0) {
        assert.equal(submitted.effect.session.version, stored + 1, `submit ${stored}`);
        assert.equal(finished.effect.session.version, stored + 1, `finish ${stored}`);
        assert.equal(replaced.kind, "create", `replace ${stored}`);
      } else {
        assertRefusal(submitted, "version_conflict");
        assertRefusal(finished, "version_conflict");
        assertRefusal(replaced, "version_conflict");
      }
    }
  }
  // The version is checked before the item and the option, on either side of the stored one.
  const answered = [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-a2", 1), pend("q-p-b1", 2)];
  const skipped = [skippedItem("q-p-a1", 0, 1), pend("q-p-a2", 1), pend("q-p-b1", 2)];
  for (const expectedSessionVersion of [2, 4]) {
    assertRefusal(
      submit({ items: answered, request: submitReq({ expectedSessionVersion }) }),
      "version_conflict",
    );
    assertRefusal(
      submit({ items: skipped, request: submitReq({ expectedSessionVersion }) }),
      "version_conflict",
    );
    assertRefusal(
      submit({ bank: without("q-p-a1"), request: submitReq({ expectedSessionVersion }) }),
      "version_conflict",
    );
    assertRefusal(
      submit({ request: submitReq({ expectedSessionVersion, questionId: "q-p-b1" }) }),
      "version_conflict",
    );
    assertRefusal(
      submit({ request: submitReq({ expectedSessionVersion, optionId: "zzz" }) }),
      "version_conflict",
    );
  }
});

test("T1 order: a request that is no request is refused as such before the stored state is read, whatever that state holds", () => {
  for (const [name, apply] of BROKEN) {
    const scenario = { session: sessionRow(), items: threePending() };
    apply(scenario);
    const common = { bank: bank0, now: NOW };
    assertRefusal(
      decideSubmit({ ...scenario, request: submitReq({ action: "dance" }), ...common }),
      "invalid_input",
    );
    assertRefusal(
      decideFinish({ ...scenario, request: finishReq({ sessionId: "nope" }), ...common }),
      "invalid_input",
    );
    if (name.startsWith("session:")) {
      assertRefusal(start({ request: startReq({ size: "x" }), active: scenario.session }), "invalid_input");
      assertRefusal(
        start({ request: startReq({ replace: false }), active: scenario.session, target: scenario.session }),
        "invalid_input",
      );
    }
  }
});

// ------------------------------------------------------- T4 (policy part): items

test("T1 submit: what the named question is decides one of three codes (line 4), before the option is looked at", () => {
  const a1 = REV("q-p-a1");
  /** @type {Array<[string, any[], any, any, string]>} */
  const cases = [
    // [name, items, bank, request override, expected code]
    ["answered", [answeredItem("q-p-a1", 0, "b", 1), pend("q-p-a2", 1)], bank0, {}, "item_already_answered"],
    [
      "answered, then removed",
      [answeredItem("q-p-a1", 0, "b", 1), pend("q-p-a2", 1)],
      without("q-p-a1"),
      {},
      "item_already_answered",
    ],
    [
      "answered, then revised",
      [answeredItem("q-p-a1", 0, "b", 1), pend("q-p-a2", 1)],
      revised("q-p-a1"),
      {},
      "item_already_answered",
    ],
    ["skipped", [skippedItem("q-p-a1", 0, 1), pend("q-p-a2", 1)], bank0, {}, "stale_item"],
    [
      "skipped, then removed",
      [skippedItem("q-p-a1", 0, 1), pend("q-p-a2", 1)],
      without("q-p-a1"),
      {},
      "stale_item",
    ],
    ["pending, revised", threePending(), revised("q-p-a1"), {}, "question_unavailable"],
    ["pending, key only", threePending(), rekeyed("q-p-a1"), {}, "question_unavailable"],
    ["pending, removed", threePending(), without("q-p-a1"), {}, "question_unavailable"],
    [
      "pending, revised, another revision sent",
      threePending(),
      revised("q-p-a1"),
      { questionRevision: "x".repeat(64) },
      "question_unavailable",
    ],
    [
      "pending, unchanged, not the current one",
      threePending(),
      bank0,
      { questionId: "q-p-a2", questionRevision: REV("q-p-a2") },
      "stale_item",
    ],
    [
      "pending, unchanged, behind the last one",
      threePending(),
      bank0,
      { questionId: "q-p-b1", questionRevision: REV("q-p-b1") },
      "stale_item",
    ],
    [
      "not an item of the session",
      threePending(),
      bank0,
      { questionId: "q-p-b3", questionRevision: REV("q-p-b3") },
      "stale_item",
    ],
    [
      "a question the bank does not have",
      threePending(),
      bank0,
      { questionId: "q-nope", questionRevision: a1 },
      "stale_item",
    ],
    [
      "the current item, another revision",
      threePending(),
      bank0,
      { questionRevision: "0".repeat(64) },
      "stale_item",
    ],
    [
      "the current item, the revision of another question",
      threePending(),
      bank0,
      { questionRevision: REV("q-p-a2") },
      "stale_item",
    ],
  ];
  for (const [name, items, bank, over, code] of cases) {
    // The same, with an option the item does not have: the item's code still wins.
    for (const optionId of ["a", "zzz"]) {
      assertRefusal(submit({ items, bank, request: submitReq({ ...over, optionId }) }), code, {});
      assert.ok(true, name);
    }
  }
  // The current item with an option it does not have is the only unknown_option.
  assertRefusal(submit({ request: submitReq({ optionId: "zzz" }) }), "unknown_option");
  assertRefusal(submit({ request: submitReq({ optionId: "A" }) }), "unknown_option");
  assertRefusal(submit({ request: submitReq({ optionId: " a" }) }), "unknown_option");
  // An id that only starts or ends like an option is not that option.
  for (const optionId of ["ab", "aa", "ba", "a ", "a\u0000", "abcd"]) {
    assertRefusal(submit({ request: submitReq({ optionId }) }), "unknown_option");
  }
  // A skip carries no option, so there is nothing to look up.
  assert.equal(submit({ request: submitReq({ action: "skip", optionId: null }) }).ok, true);
});

test("T1 submit: the current item is the lowest pending position that is available; a withdrawn one in front moves it", () => {
  const items = threePending();
  // a1 is removed: a2 is current, a1 is question_unavailable, b1 is stale.
  const served = without("q-p-a1");
  const accepted = submit({
    items,
    bank: served,
    request: submitReq({ questionId: "q-p-a2", questionRevision: REV("q-p-a2"), optionId: "b" }),
  });
  assert.equal(accepted.ok, true);
  // The row the store updates is a2's, at position 1; the lowest pending position (a1's, 0) is withdrawn.
  assert.equal(accepted.effect.position, 1);
  assert.equal(accepted.effect.questionId, "q-p-a2");
  assertRefusal(submit({ items, bank: served }), "question_unavailable");
  assertRefusal(
    submit({
      items,
      bank: served,
      request: submitReq({ questionId: "q-p-b1", questionRevision: REV("q-p-b1") }),
    }),
    "stale_item",
  );
  // Items given in any order are read in position order.
  const shuffled = [items[2], items[0], items[1]];
  assert.equal(submit({ items: shuffled }).ok, true);
  assertRefusal(
    submit({
      items: shuffled,
      request: submitReq({ questionId: "q-p-a2", questionRevision: REV("q-p-a2") }),
    }),
    "stale_item",
  );
});

// ------------------------------------------------------- the accepted submit

test("T1 submit: an accepted answer writes one attempt, a skip none, and the effect says what the store writes", () => {
  const wrongRequest = submitReq({ optionId: "b" });
  const keyed = (req) =>
    sha256(
      `{"action":"${req.action}","expectedSessionVersion":3,"optionId":${JSON.stringify(req.optionId ?? null)},"questionId":"q-p-a1","questionRevision":"${REV("q-p-a1")}","sessionId":"${SID}"}`,
    );
  const right = submit();
  assert.equal(right.effect.position, 0);
  assert.deepEqual(right, {
    ok: true,
    replayed: false,
    persistExpiry: false,
    request: submitReq(),
    effect: {
      action: "answer",
      position: 0,
      questionId: "q-p-a1",
      selectedOptionId: "a",
      correct: true,
      attempt: { questionId: "q-p-a1", domain: "domain-1", correct: true },
      actionKey: key(9),
      actionHash: keyed(submitReq()),
      session: {
        status: "active",
        finishedReason: null,
        version: 4,
        expiresAt: new Date("2027-01-09T12:00:00.000Z"),
        finishedAt: null,
        score: null,
      },
    },
  });
  const wrong = submit({ request: wrongRequest });
  assert.equal(wrong.effect.correct, false);
  assert.deepEqual(wrong.effect.attempt, { questionId: "q-p-a1", domain: "domain-1", correct: false });
  assert.equal(wrong.effect.selectedOptionId, "b");
  assert.equal(wrong.effect.actionHash, keyed(wrongRequest));
  // The domain is the question's, not the session's: b1 sits in another domain. Its key is d, not a, and
  // the effect names the row the store updates: the item's own position, 1, not that of the first item.
  const second = submit({
    request: submitReq({ questionId: "q-p-b1", questionRevision: REV("q-p-b1"), optionId: "d" }),
    items: [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-b1", 1), pend("q-p-b2", 2)],
  });
  assert.equal(second.effect.position, 1);
  assert.equal(second.effect.questionId, "q-p-b1");
  assert.equal(second.effect.correct, true);
  assert.deepEqual(second.effect.attempt, { questionId: "q-p-b1", domain: "domain-2", correct: true });
  const secondWrong = submit({
    request: submitReq({ questionId: "q-p-b1", questionRevision: REV("q-p-b1"), optionId: "a" }),
    items: [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-b1", 1), pend("q-p-b2", 2)],
  });
  assert.equal(secondWrong.effect.correct, false);
  assert.equal(secondWrong.effect.attempt.correct, false);
  // The position is the stored column, whatever the order of the list the store hands over: here the
  // current item is the second element of the list and sits at position 1, the last element is at 2.
  const unordered = submit({
    request: submitReq({ questionId: "q-p-a2", questionRevision: REV("q-p-a2"), optionId: "b" }),
    items: [pend("q-p-b1", 2), skippedItem("q-p-a1", 0, 1), pend("q-p-a2", 1)],
  });
  assert.equal(unordered.effect.position, 1);
  assert.equal(unordered.effect.correct, true);
  // It is the stored column, not the place in the list: positions that leave gaps are named as stored.
  const gaps = submit({
    request: submitReq({ questionId: "q-p-a2", questionRevision: REV("q-p-a2"), optionId: "b" }),
    items: [skippedItem("q-p-a1", 10, 1), pend("q-p-a2", 20), pend("q-p-b1", 30)],
  });
  assert.equal(gaps.effect.position, 20);
  // A skip names its row as well.
  const skipSecond = submit({
    request: submitReq({
      questionId: "q-p-a2",
      questionRevision: REV("q-p-a2"),
      action: "skip",
      optionId: null,
    }),
    items: [skippedItem("q-p-a1", 0, 1), pend("q-p-a2", 1), pend("q-p-b1", 2)],
  });
  assert.equal(skipSecond.effect.position, 1);

  const skip = submit({ request: submitReq({ action: "skip", optionId: null }) });
  assert.equal(skip.ok, true);
  assert.equal(skip.effect.attempt, null);
  assert.equal(skip.effect.selectedOptionId, null);
  assert.equal(skip.effect.correct, null);
  assert.equal(skip.effect.action, "skip");
  assert.equal(skip.effect.actionHash, keyed({ action: "skip", optionId: null }));
  // A skip with the option absent is the same payload as one with it null.
  const absent = submit({ request: { ...submitReq({ action: "skip" }), optionId: undefined } });
  assert.deepEqual(absent.effect, skip.effect);
});

test("T1 submit: the last pending item completes the session, with the score of the write", () => {
  const items = [pend("q-p-a1", 0), answeredItem("q-p-a2", 1, "b", 2), skippedItem("q-p-a3", 2, 3)];
  const answered = submit({ items });
  assert.deepEqual(answered.effect.session, {
    status: "finished",
    finishedReason: "completed",
    version: 4,
    expiresAt: new Date("2027-01-09T12:00:00.000Z"),
    finishedAt: NOW,
    score: { correct: 2, denominator: 3, withdrawn: 0 },
  });
  // The answer that completes it counts in its own score: wrong, it does not.
  assert.deepEqual(submit({ items, request: submitReq({ optionId: "c" }) }).effect.session.score, {
    correct: 1,
    denominator: 3,
    withdrawn: 0,
  });
  // Skipping the last pending item completes it too; the skipped items count in the denominator.
  const skipped = submit({ items, request: submitReq({ action: "skip", optionId: null }) });
  assert.equal(skipped.effect.session.finishedReason, "completed");
  assert.deepEqual(skipped.effect.session.score, { correct: 1, denominator: 3, withdrawn: 0 });
  // Not the last one: pending items remain, so it stays active, unfinished and with no score.
  const more = submit({ items: [pend("q-p-a1", 0), pend("q-p-a2", 1)] });
  assert.equal(more.effect.session.status, "active");
  assert.equal(more.effect.session.finishedAt, null);
  assert.equal(more.effect.session.score, null);
});

test("T1 grading: every question is graded by its own key, whatever the letter and whatever order was stored", () => {
  const orders = [ORDER, [...ORDER].reverse(), ["a", "b", "c", "d"]];
  for (const [id, keyLetter] of Object.entries(KEY_OF)) {
    const other = id === "q-p-a1" ? "q-p-a2" : "q-p-a1";
    for (const optionOrder of orders) {
      for (const optionId of ["a", "b", "c", "d"]) {
        const right = optionId === keyLetter;
        const where = `${id} ${optionId} in ${optionOrder.join("")}`;
        // The submit: the grade of the effect and of the attempt that the store writes.
        const accepted = submit({
          items: [pend(id, 0, { optionOrder }), pend(other, 1)],
          request: submitReq({ questionId: id, questionRevision: REV(id), optionId }),
        });
        assert.equal(accepted.ok, true, where);
        assert.equal(accepted.effect.correct, right, `${where}: effect`);
        assert.equal(accepted.effect.attempt.correct, right, `${where}: attempt`);
        // The score of the write that completes the session counts the same grade.
        const completing = submit({
          items: [pend(id, 0, { optionOrder }), skippedItem(other, 1, 2)],
          request: submitReq({ questionId: id, questionRevision: REV(id), optionId }),
        });
        assert.deepEqual(
          completing.effect.session.score,
          { correct: right ? 1 : 0, denominator: 2, withdrawn: 0 },
          where,
        );
        // The same answer once stored: shown against the key of the question.
        const shown = projectFeedback(answeredItem(id, 0, optionId, 1, { optionOrder }), bank0);
        assert.equal(shown.correct, right, `${where}: shown`);
        assert.equal(shown.correctOptionId, keyLetter, `${where}: key shown`);
        assert.deepEqual(
          shown.options.map((o) => o.id),
          optionOrder,
          `${where}: order`,
        );
      }
    }
  }
});

// ------------------------------------------------------------- idempotency

const REV_LITERAL = "0123456789abcdef".repeat(4);
const ANSWER_BODY = {
  sessionId: SID,
  expectedSessionVersion: 3,
  questionId: "q-p-a1",
  questionRevision: REV_LITERAL,
  action: "answer",
  optionId: "b",
  idempotencyKey: key(9),
};
const SKIP_BODY = { ...ANSWER_BODY, action: "skip", optionId: null };
// Literals: the SHA-256 of the canonical JSON typed out in the comment (sorted keys, no whitespace), by Python hashlib.
//   {"action":"answer","expectedSessionVersion":3,"optionId":"b","questionId":"q-p-a1","questionRevision":"0123...cdef","sessionId":"1111...1111"}
const ACTION_ANSWER_HASH = "b141b0fca630b7e26bf61a1a440a82d4c4cf6df30d4c865673743b2c68bd20c9";
//   the same with "action":"skip" and "optionId":null
const ACTION_SKIP_HASH = "b9186a89fad1b83fc8c984a7d423fd1ec3e046911f84360091b503ac1e128af8";
//   {"courseId":"course-one","domainId":null,"filter":"remaining","mode":"practice","replace":null,"size":10}
const START_DEFAULT_HASH = "0f4faca4eb13e15543e33dbb9ac0d601f1d9ce345129f5f38f36366098abd05f";
//   {"courseId":"course-one","domainId":"domain-1","filter":"mistakes","mode":"practice","replace":{"expectedSessionVersion":3,"sessionId":"2222...2222"},"size":5}
const START_FULL_HASH = "5b8214b928aa4949c9b273c8cb945532b17388f17068f1c9b3457275998b63b8";

test("T3 hashes: the action hash and the start hash are the digests of the canonical payloads written in the design", () => {
  assert.equal(actionHash(validateSubmit(ANSWER_BODY).request), ACTION_ANSWER_HASH);
  assert.equal(actionHash(validateSubmit(SKIP_BODY).request), ACTION_SKIP_HASH);
  assert.equal(startHash(validateStart(startReq()).request), START_DEFAULT_HASH);
  assert.equal(
    startHash(
      validateStart(
        startReq({
          domainId: "domain-1",
          filter: "mistakes",
          size: 5,
          replace: { sessionId: "22222222-2222-4222-8222-222222222222", expectedSessionVersion: 3 },
        }),
      ).request,
    ),
    START_FULL_HASH,
  );
  // The key and the receipt are not in the payload; every other field is.
  assert.equal(
    actionHash(validateSubmit({ ...ANSWER_BODY, idempotencyKey: key(1) }).request),
    ACTION_ANSWER_HASH,
  );
  assert.equal(
    startHash(validateStart({ ...startReq(), idempotencyKey: key(7) }).request),
    START_DEFAULT_HASH,
  );
  for (const over of [
    { sessionId: OTHER_SID },
    { expectedSessionVersion: 4 },
    { questionId: "q-p-a2" },
    { questionRevision: "f".repeat(64) },
    { optionId: "c" },
    { action: "skip", optionId: null },
  ]) {
    assert.notEqual(
      actionHash(validateSubmit({ ...ANSWER_BODY, ...over }).request),
      ACTION_ANSWER_HASH,
      JSON.stringify(over),
    );
  }
  for (const over of [
    { courseId: "course-two" },
    { domainId: "domain-1" },
    { filter: "all" },
    { size: 9 },
    { replace: { sessionId: SID, expectedSessionVersion: 3 } },
  ]) {
    assert.notEqual(
      startHash(validateStart({ ...startReq(), ...over }).request),
      START_DEFAULT_HASH,
      JSON.stringify(over),
    );
  }
  // Defaults are filled in before hashing: the omitted and the spelled-out start are one payload.
  const spelled = startReq({
    mode: "practice",
    filter: "remaining",
    size: 10,
    domainId: null,
    replace: null,
  });
  assert.equal(startHash(validateStart(spelled).request), START_DEFAULT_HASH);
  // `skip` with no option and with a null one are one payload.
  const noOption = { ...SKIP_BODY };
  delete noOption.optionId;
  assert.equal(actionHash(validateSubmit(noOption).request), ACTION_SKIP_HASH);
  // A request that was not normalized cannot be hashed into something else.
  assert.throws(
    () => actionHash({ ...validateSubmit(ANSWER_BODY).request, questionId: undefined }),
    TypeError,
  );
});

test("T3 replay: an equal hash returns the recorded item, another hash conflicts, whatever the session has become", () => {
  const replayItems = () => [
    answeredItem("q-p-a1", 0, "b", 1, { actionKey: key(9), actionHash: ACTION_ANSWER_HASH }),
    pend("q-p-a2", 1),
  ];
  const skipItems = () => [
    skippedItem("q-p-a1", 0, 1, { actionKey: key(9), actionHash: ACTION_SKIP_HASH }),
    pend("q-p-a2", 1),
  ];
  const sessions = [
    sessionRow(),
    sessionRow({ version: 8 }),
    finishedRow("completed"),
    finishedRow("replaced", { version: 7 }),
    expiredRow(),
  ];
  for (const session of sessions) {
    const replay = submit({ session, items: replayItems(), request: ANSWER_BODY });
    assert.equal(replay.ok, true);
    assert.equal(replay.replayed, true);
    assert.equal(replay.persistExpiry, false);
    assert.equal(replay.item.position, 0);
    assert.equal(replay.item.questionId, "q-p-a1");
    const skipped = submit({ session, items: skipItems(), request: SKIP_BODY });
    assert.equal(skipped.replayed, true);
    assert.equal(skipped.item.state, "skipped");
    for (const over of [
      { optionId: "c" },
      { expectedSessionVersion: 4 },
      { questionId: "q-p-a2" },
      { questionRevision: "f".repeat(64) },
    ]) {
      assertRefusal(
        submit({ session, items: replayItems(), request: { ...ANSWER_BODY, ...over } }),
        "idempotency_conflict",
      );
    }
    assertRefusal(submit({ session, items: replayItems(), request: SKIP_BODY }), "idempotency_conflict");
    assertRefusal(submit({ session, items: skipItems(), request: ANSWER_BODY }), "idempotency_conflict");
  }
  // The key is looked up among the items of this session only: another key is a new submit.
  const fresh = submit({
    items: replayItems(),
    request: submitReq({ questionId: "q-p-a2", questionRevision: REV("q-p-a2"), idempotencyKey: key(8) }),
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.replayed, false);
  // A key that differs from the stored one at any single character is another key.
  for (let at = 0; at < 36; at += 1) {
    if (key(9)[at] === "-") continue;
    const other = key(9)[at] === "a" ? "b" : "a";
    const changed = `${key(9).slice(0, at)}${other}${key(9).slice(at + 1)}`;
    const different = submit({
      items: replayItems(),
      request: submitReq({
        questionId: "q-p-a2",
        questionRevision: REV("q-p-a2"),
        idempotencyKey: changed,
      }),
    });
    assert.equal(different.replayed, false, `position ${at}`);
    assert.equal(different.ok, true, `position ${at}`);
  }
  // The same key in the other case is the same key.
  assert.equal(
    submit({ items: replayItems(), request: { ...ANSWER_BODY, idempotencyKey: key(9).toUpperCase() } })
      .replayed,
    true,
  );
  // A stored hash that is not a SHA-256 is a receipt that could not be read, never a different payload.
  // Anchored at both ends: a digest with something before or after it is not a digest.
  for (const bad of [
    "",
    "xyz",
    "A".repeat(64),
    "1".repeat(63),
    "1".repeat(65),
    `0${"1".repeat(64)}`,
    `${"1".repeat(64)}\n`,
  ]) {
    const items = replayItems();
    items[0] = { ...items[0], actionHash: bad };
    assertRefusal(submit({ items, request: ANSWER_BODY }), "temporarily_unavailable");
  }
});

test("T3 replay: replayVerdict says replay, conflict or unreadable, and never conflict for a hash it could not read", () => {
  assert.deepEqual(replayVerdict(ACTION_ANSWER_HASH, ACTION_ANSWER_HASH), { ok: true, replayed: true });
  assertRefusal(replayVerdict(ACTION_ANSWER_HASH, ACTION_SKIP_HASH), "idempotency_conflict");
  // One digit different, at any position: the whole digest is compared.
  for (let at = 0; at < 64; at += 1) {
    const other = ACTION_ANSWER_HASH[at] === "0" ? "1" : "0";
    const changed = `${ACTION_ANSWER_HASH.slice(0, at)}${other}${ACTION_ANSWER_HASH.slice(at + 1)}`;
    assertRefusal(replayVerdict(ACTION_ANSWER_HASH, changed), "idempotency_conflict");
  }
  for (const bad of [
    undefined,
    null,
    "",
    7,
    "1".repeat(63),
    "1".repeat(65),
    `g${"1".repeat(64)}`,
    `${"1".repeat(64)}\n`,
    `${"1".repeat(63)}g`,
    "A".repeat(64),
  ]) {
    assertRefusal(replayVerdict(bad, ACTION_ANSWER_HASH), "temporarily_unavailable");
  }
  assert.throws(() => replayVerdict(ACTION_ANSWER_HASH, "short"), TypeError);
  // A value that only reads like a digest once it is turned into text is not a stored digest.
  for (const bad of [
    [ACTION_ANSWER_HASH],
    { toString: () => ACTION_ANSWER_HASH },
    new String(ACTION_ANSWER_HASH),
  ]) {
    assertRefusal(replayVerdict(bad, ACTION_ANSWER_HASH), "temporarily_unavailable");
  }
});

test("T1 decisions: what a finish, a start and a replay accept is exactly the object that the store reads, with nothing added or left out", () => {
  // A finish: no expiry to store, the request as validated, and the write of the session.
  assert.deepEqual(finish(), {
    ok: true,
    persistExpiry: false,
    request: { sessionId: SID, expectedSessionVersion: 3 },
    effect: {
      session: {
        status: "finished",
        finishedReason: "ended_by_learner",
        version: 4,
        expiresAt: EXPIRES,
        finishedAt: NOW,
        score: { correct: 0, denominator: 3, withdrawn: 0 },
      },
    },
  });
  assert.deepEqual(
    finish({ request: finishReq({ sessionId: SID.toUpperCase(), reason: "completed" }) }).request,
    {
      sessionId: SID,
      expectedSessionVersion: 3,
    },
  );

  // A start: the request with its defaults filled in, and the session that it creates, returns or replaces.
  const defaults = {
    idempotencyKey: key(5),
    courseId: "course-one",
    mode: "practice",
    filter: "remaining",
    size: 10,
    domainId: null,
    replace: null,
  };
  assert.deepEqual(start(), {
    ok: true,
    kind: "create",
    persistExpiry: false,
    replaces: null,
    request: defaults,
  });
  assert.deepEqual(start({ active: expiredRow() }), {
    ok: true,
    kind: "create",
    persistExpiry: true,
    replaces: null,
    request: defaults,
  });
  const active = sessionRow();
  assert.deepEqual(start({ active }), {
    ok: true,
    kind: "resume",
    persistExpiry: false,
    session: active,
    request: defaults,
  });
  const replace = { sessionId: SID, expectedSessionVersion: 3 };
  assert.deepEqual(start({ request: startReq({ replace }), active, target: active }), {
    ok: true,
    kind: "create",
    persistExpiry: false,
    replaces: SID,
    request: { ...defaults, replace },
  });
  assert.deepEqual(start({ receipt: { hash: START_DEFAULT_HASH } }), {
    ok: true,
    kind: "replay",
    persistExpiry: false,
    request: defaults,
  });

  // A submit that is a replay: the item that holds the key, as it was read, and nothing the key could add.
  const answeredReplay = answeredItem("q-p-a1", 0, "b", 1, {
    actionKey: key(9),
    actionHash: ACTION_ANSWER_HASH,
  });
  assert.deepEqual(submit({ items: [answeredReplay, pend("q-p-a2", 1)], request: ANSWER_BODY }), {
    ok: true,
    replayed: true,
    persistExpiry: false,
    item: { ...answeredReplay, state: "answered" },
  });
  const skippedReplay = skippedItem("q-p-a1", 0, 1, { actionKey: key(9), actionHash: ACTION_SKIP_HASH });
  assert.deepEqual(submit({ items: [skippedReplay, pend("q-p-a2", 1)], request: SKIP_BODY }), {
    ok: true,
    replayed: true,
    persistExpiry: false,
    item: { ...skippedReplay, state: "skipped" },
  });
});

test("T3 start receipt: a key that has a receipt is a replay or a conflict before the size, the session or the course is looked at", () => {
  const hashOf = (request) => startHash(validateStart(request).request);
  const recorded = { hash: START_DEFAULT_HASH };
  assert.equal(hashOf(startReq()), START_DEFAULT_HASH);

  // The same payload is a replay, whatever the learner's sessions are now: they are not even read.
  for (const active of [null, sessionRow(), expiredRow(), undefined]) {
    const replay = start({ receipt: recorded, active });
    assert.deepEqual(replay, {
      ok: true,
      kind: "replay",
      persistExpiry: false,
      request: validateStart(startReq()).request,
    });
  }
  // A payload that spells out the defaults is the same payload.
  assert.equal(
    start({
      receipt: recorded,
      request: startReq({ mode: "practice", filter: "remaining", size: 10, domainId: null }),
    }).kind,
    "replay",
  );
  // Any other payload under that key conflicts, and nothing is stored, an expired session included.
  for (const over of [
    { courseId: "course-two" },
    { domainId: "domain-1" },
    { filter: "all" },
    { filter: "mistakes" },
    { size: 9 },
    { size: 11 },
    { replace: { sessionId: SID, expectedSessionVersion: 3 } },
  ]) {
    for (const active of [null, expiredRow(), undefined]) {
      assertRefusal(start({ receipt: recorded, request: startReq(over), active }), "idempotency_conflict");
    }
  }
  // A size out of bounds under a key that has a receipt is the conflict, not a bad size; without one it is a bad size.
  for (const size of [-3, 0, 51, 1000]) {
    assertRefusal(start({ receipt: recorded, request: startReq({ size }) }), "idempotency_conflict");
    assertRefusal(start({ receipt: null, request: startReq({ size }) }), "invalid_input");
  }
  // ... and a size in bounds with a receipt that has another size is the conflict too.
  assertRefusal(
    start({ receipt: { hash: hashOf(startReq({ size: 3 })) }, request: startReq({ size: 50 }) }),
    "idempotency_conflict",
  );

  // Input and the mode come before the receipt: a key with a receipt does not make them pass.
  assertRefusal(start({ receipt: recorded, request: { courseId: "course-one" } }), "invalid_input");
  assertRefusal(start({ receipt: recorded, request: null }), "invalid_input");
  assertRefusal(start({ receipt: recorded, request: startReq({ mode: "mock_exam" }) }), "mode_not_available");
  assertRefusal(
    start({
      receipt: { hash: hashOf(startReq({ mode: "mock_exam" })) },
      request: startReq({ mode: "mock_exam" }),
    }),
    "mode_not_available",
  );

  // A receipt that was not read is not "no receipt", and one that cannot be read is not a different payload.
  const unread = start({ receipt: undefined });
  assertRefusal(unread, "temporarily_unavailable");
  assert.match(unread.detail, /receipt of the start key was not read/);
  // A receipt that is no record is refused as that; a record without a readable digest, as a hash.
  for (const receipt of ["x", 5, [], true]) {
    const refusal = start({ receipt });
    assertRefusal(refusal, "temporarily_unavailable");
    assert.equal(refusal.detail, "stored state unreadable: receipt");
  }
  for (const receipt of [
    {},
    { hash: undefined },
    { hash: null },
    { hash: "abc" },
    { hash: START_DEFAULT_HASH.toUpperCase() },
  ]) {
    const refusal = start({ receipt });
    assertRefusal(refusal, "temporarily_unavailable");
    assert.equal(refusal.detail, "stored hash");
  }
  // The receipt is judged before the session is read, so an unread session cannot hide a conflict.
  assertRefusal(start({ receipt: { hash: "0".repeat(64) }, active: undefined }), "idempotency_conflict");
  // No receipt, in bounds: on to the session, as before.
  assert.equal(start({ receipt: null, active: sessionRow() }).kind, "resume");
});

// ------------------------------------------------------------ request shapes

test("T1 input: a submit is judged by shape only, and a violation is invalid_input naming the field", () => {
  const good = validateSubmit(ANSWER_BODY);
  assert.deepEqual(good, { ok: true, request: ANSWER_BODY });
  // UUIDs come back lower-case; fields that are not listed are not read.
  const upper = validateSubmit({
    ...ANSWER_BODY,
    sessionId: SID.toUpperCase(),
    idempotencyKey: key(9).toUpperCase(),
    userId: "x",
    extra: 1,
  });
  assert.deepEqual(upper, { ok: true, request: ANSWER_BODY });

  const bad = (over, field) => {
    const body = { ...ANSWER_BODY, ...over };
    for (const [name, value] of Object.entries(over)) if (value === "__absent__") delete body[name];
    const r = validateSubmit(body);
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, field, JSON.stringify(over));
  };
  for (const value of [
    "__absent__",
    null,
    "",
    "nope",
    7,
    "11111111-1111-4111-8111-11111111111",
    "g1111111-1111-4111-8111-111111111111",
    "{11111111-1111-4111-8111-111111111111}",
    `${SID}0`,
    `0${SID}`,
    `${SID} `,
    ` ${SID}`,
    `${SID}\n`,
  ]) {
    bad({ sessionId: value }, "sessionId");
    bad({ idempotencyKey: value }, "idempotencyKey");
  }
  for (const value of ["__absent__", null, "3", 3.5, NaN, Infinity, true, [3]])
    bad({ expectedSessionVersion: value }, "expectedSessionVersion");
  for (const value of ["__absent__", null, "", 7, ["q"]]) {
    bad({ questionId: value }, "questionId");
    bad({ questionRevision: value }, "questionRevision");
  }
  for (const value of ["__absent__", null, "", "ANSWER", "answers", "skipp", 1])
    bad({ action: value }, "action");
  // `answer` needs an option; `skip` takes none, and a null one is the same as an absent one.
  for (const value of ["__absent__", null, "", 7, ["a"], {}]) bad({ optionId: value }, "optionId");
  for (const value of ["a", "", 0, false, "x"]) bad({ action: "skip", optionId: value }, "optionId");
  assert.equal(validateSubmit({ ...SKIP_BODY, optionId: undefined }).ok, true);
  assert.equal(validateSubmit({ ...SKIP_BODY, optionId: null }).ok, true);
  for (const body of [null, undefined, 5, "x", [], [ANSWER_BODY], true]) {
    const r = validateSubmit(body);
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, "body");
  }
  // Big or negative versions are integers: that is a version_conflict later, not a shape error.
  assert.equal(validateSubmit({ ...ANSWER_BODY, expectedSessionVersion: -1 }).ok, true);
  assert.equal(validateSubmit({ ...ANSWER_BODY, expectedSessionVersion: 0 }).ok, true);
});

// The ids of the fixtures above are digits only, which upper-casing leaves as they are.
const LETTER_SID = "abcdef01-2345-4678-89ab-cdef01234567";

test("T1 input: ids are compared as the database compares uuids, in lower case, whatever case was sent", () => {
  const upper = LETTER_SID.toUpperCase();
  assert.notEqual(upper, LETTER_SID);
  assert.equal(validateSubmit({ ...ANSWER_BODY, sessionId: upper }).request.sessionId, LETTER_SID);
  assert.equal(validateFinish({ sessionId: upper, expectedSessionVersion: 3 }).request.sessionId, LETTER_SID);
  assert.equal(
    validateStart(startReq({ replace: { sessionId: upper, expectedSessionVersion: 3 } })).request.replace
      .sessionId,
    LETTER_SID,
  );
  // A row stored under one case is the session that a request names in the other, through every decision.
  for (const [stored, sent] of [
    [LETTER_SID, upper],
    [upper, LETTER_SID],
  ]) {
    const session = sessionRow({ id: stored });
    assert.equal(submit({ session, request: submitReq({ sessionId: sent }) }).ok, true);
    assert.equal(finish({ session, request: finishReq({ sessionId: sent }) }).ok, true);
    const replace = start({
      request: startReq({ replace: { sessionId: sent, expectedSessionVersion: 3 } }),
      active: session,
      target: session,
    });
    assert.equal(replace.kind, "create");
    assert.equal(replace.replaces, stored);
  }
  // A key stored in one case is the key that a request sends in the other.
  const upperKey = key(9).toUpperCase();
  assert.notEqual(upperKey, key(9));
  const stored = [
    answeredItem("q-p-a1", 0, "b", 1, { actionKey: upperKey, actionHash: ACTION_ANSWER_HASH }),
    pend("q-p-a2", 1),
  ];
  assert.equal(submit({ items: stored, request: ANSWER_BODY }).replayed, true);
});

// ---------------------------------------------------------- near misses of an id

/**
 * The values that differ from `value` in exactly one character, one for each position: a comparison that
 * looks at the head, at the tail or at a run in the middle of a value cannot tell them from the value.
 * A digit is replaced by another digit, so that a hex id stays a hex id.
 */
const oneCharOff = (value, { dashes = false } = {}) =>
  [...value].flatMap((ch, at) =>
    ch === "-" && !dashes ? [] : [`${value.slice(0, at)}${ch === "1" ? "2" : "1"}${value.slice(at + 1)}`],
  );
/** The values that contain `value`, or that it contains, or that differ only in case. */
const affixed = (value) =>
  [`${value}x`, `x${value}`, value.slice(0, -1), value.slice(1), value.toUpperCase()].filter(
    (v) => v !== value,
  );

test("T1 near misses: an id that differs from the stored one in one place only is another id, in every decision that compares them", () => {
  for (const stored of [SID, LETTER_SID]) {
    const near = oneCharOff(stored);
    assert.equal(near.length, 32);
    assert.ok(near.every((id) => id !== stored && id.length === stored.length));
    const session = sessionRow({ id: stored });
    const replaceOf = (sessionId) => startReq({ replace: { sessionId, expectedSessionVersion: 3 } });
    for (const id of near) {
      // A session that another id names is not found, whichever group of the id differs.
      assertRefusal(submit({ session, request: submitReq({ sessionId: id }) }), "not_found");
      assertRefusal(finish({ session, request: finishReq({ sessionId: id }) }), "not_found");
      assertRefusal(start({ request: replaceOf(id), active: session, target: session }), "not_found");
      // The session to replace is the learner's active one, and no other: the two reads must be one row.
      assertRefusal(
        start({ request: replaceOf(stored), active: sessionRow({ id }), target: session }),
        "temporarily_unavailable",
      );
    }
    // The id itself, the same row twice, is accepted.
    assert.equal(submit({ session, request: submitReq({ sessionId: stored }) }).ok, true);
    assert.equal(start({ request: replaceOf(stored), active: session, target: session }).kind, "create");
  }
});

test("T1 near misses: a question id that is only like an item of the session is not an item of it", () => {
  const id = "q-p-a1";
  const nearIds = [...oneCharOff(id, { dashes: true }), ...affixed(id)];
  // None of them names the first item, answered or skipped or pending: each is refused as stale.
  /** @type {Array<[string, any[], string]>} */
  const lists = [
    ["pending", threePending(), "stale_item"],
    ["answered", [answeredItem("q-p-a1", 0, "b", 1), pend("q-p-a2", 1), pend("q-p-b1", 2)], "stale_item"],
    ["skipped", [skippedItem("q-p-a1", 0, 1), pend("q-p-a2", 1), pend("q-p-b1", 2)], "stale_item"],
  ];
  for (const [name, items, code] of lists) {
    for (const near of nearIds) {
      const other = items.some((i) => i.questionId === near);
      const result = submit({ items, request: submitReq({ questionId: near, questionRevision: REV(id) }) });
      // `q-p-a2` is the one near miss that is an item itself: pending, and not the current one.
      assert.ok(!other || near === "q-p-a2", `${name}: ${near} is an item`);
      assertRefusal(result, code);
    }
  }
  // The exact id, with the revision of the item, is the one that is accepted.
  assert.equal(submit().ok, true);
});

test("T1 near misses: a revision that differs from the stored one in one place only is another revision", () => {
  const stored = REV("q-p-a1");
  assert.match(stored, /^[0-9a-f]{64}$/);
  const near = [...oneCharOff(stored), ...affixed(stored)];
  // One per position, and the revision has letters, so the upper-cased one is another value too.
  assert.equal(near.length, 64 + 5);
  for (const questionRevision of near) {
    assertRefusal(submit({ request: submitReq({ questionRevision }) }), "stale_item");
  }
  assert.equal(submit({ request: submitReq({ questionRevision: stored }) }).ok, true);
});

test("T1 near misses: a course that is only like the course of the learner's session is another course", () => {
  const course = "course-one";
  const nearCourses = [...oneCharOff(course, { dashes: true }), ...affixed(course)];
  const replace = { sessionId: SID, expectedSessionVersion: 3 };
  for (const near of nearCourses) {
    // The active session of this course is the learner's: an active one of another course is a read that went wrong.
    assertRefusal(
      start({ request: startReq({ courseId: course }), active: sessionRow({ courseId: near }) }),
      "temporarily_unavailable",
    );
    assertRefusal(
      start({ request: startReq({ courseId: near }), active: sessionRow({ courseId: course }) }),
      "temporarily_unavailable",
    );
    // The session to replace is of the course that the start names.
    const named = start({
      request: startReq({ courseId: course, replace }),
      active: sessionRow(),
      target: sessionRow({ courseId: near }),
    });
    assertRefusal(named, "invalid_input");
    assert.equal(named.detail, "replace.courseId");
    const asked = start({
      request: startReq({ courseId: near, replace }),
      active: sessionRow({ courseId: near }),
      target: sessionRow({ courseId: course }),
    });
    assertRefusal(asked, "invalid_input");
    assert.equal(asked.detail, "replace.courseId");
  }
  assert.equal(start({ request: startReq({ courseId: course }), active: sessionRow() }).kind, "resume");
});

test("T1 near misses: a uuid has five groups of exactly 8, 4, 4, 4 and 12 hex digits", () => {
  const groups = SID.split("-");
  assert.deepEqual(
    groups.map((g) => g.length),
    [8, 4, 4, 4, 12],
  );
  /** The id with one digit more or less in group `g`. */
  const resized = (g, delta) =>
    groups.map((part, at) => (at !== g ? part : delta < 0 ? part.slice(1) : `${part}1`)).join("-");
  for (let g = 0; g < 5; g += 1) {
    for (const delta of [-1, 1]) {
      const id = resized(g, delta);
      assert.notEqual(id, SID);
      const where = `group ${g} ${delta}`;
      for (const field of ["sessionId", "idempotencyKey"]) {
        const refusal = validateSubmit({ ...ANSWER_BODY, [field]: id });
        assertRefusal(refusal, "invalid_input");
        assert.equal(refusal.detail, field, where);
      }
      assert.equal(validateFinish({ sessionId: id, expectedSessionVersion: 3 }).detail, "sessionId", where);
      assert.equal(validateStart(startReq({ idempotencyKey: id })).detail, "idempotencyKey", where);
      assert.equal(
        validateStart(startReq({ replace: { sessionId: id, expectedSessionVersion: 3 } })).detail,
        "replace.sessionId",
        where,
      );
    }
  }
  // Four groups, or one group too many, are no uuid either.
  for (const id of [groups.slice(0, 4).join("-"), `${SID}-1111`, SID.replaceAll("-", "")]) {
    assertRefusal(validateSubmit({ ...ANSWER_BODY, sessionId: id }), "invalid_input");
  }
  assert.equal(validateSubmit({ ...ANSWER_BODY, sessionId: SID }).ok, true);
});

test("T1 input: a finish is a session id and an expected version, and nothing else is read", () => {
  assert.deepEqual(validateFinish(finishReq()), {
    ok: true,
    request: { sessionId: SID, expectedSessionVersion: 3 },
  });
  assert.deepEqual(validateFinish({ ...finishReq({ sessionId: SID.toUpperCase() }), reason: "expired" }), {
    ok: true,
    request: { sessionId: SID, expectedSessionVersion: 3 },
  });
  for (const [over, field] of /** @type {Array<[any, string]>} */ ([
    [{ sessionId: "nope" }, "sessionId"],
    [{ sessionId: undefined }, "sessionId"],
    [{ expectedSessionVersion: "3" }, "expectedSessionVersion"],
    [{ expectedSessionVersion: 3.1 }, "expectedSessionVersion"],
    [{ expectedSessionVersion: undefined }, "expectedSessionVersion"],
  ])) {
    const r = validateFinish({ ...finishReq(), ...over });
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, field);
  }
  for (const body of [null, undefined, "x", [], 3]) assertRefusal(validateFinish(body), "invalid_input");
});

test("T1 input: a start is judged by shape only, defaults are filled in, a size out of bounds is a later check", () => {
  const filled = validateStart({ idempotencyKey: key(5).toUpperCase(), courseId: "course-one" });
  assert.deepEqual(filled, {
    ok: true,
    request: {
      idempotencyKey: key(5),
      courseId: "course-one",
      mode: "practice",
      filter: "remaining",
      size: 10,
      domainId: null,
      replace: null,
    },
  });
  const full = validateStart({
    idempotencyKey: key(5),
    courseId: "course-two",
    mode: "mock_exam",
    filter: "all",
    size: 50,
    domainId: "domain-1",
    replace: { sessionId: SID.toUpperCase(), expectedSessionVersion: 2 },
  });
  assert.deepEqual(full.request, {
    idempotencyKey: key(5),
    courseId: "course-two",
    mode: "mock_exam",
    filter: "all",
    size: 50,
    domainId: "domain-1",
    replace: { sessionId: SID, expectedSessionVersion: 2 },
  });
  // Absent and null are one thing for the optional fields; a null mode, filter or size is a violation.
  assert.equal(validateStart(startReq({ domainId: null })).request.domainId, null);
  assert.equal(validateStart(startReq({ replace: null })).request.replace, null);
  assert.equal(
    validateStart(
      startReq({
        domainId: undefined,
        replace: undefined,
        mode: undefined,
        filter: undefined,
        size: undefined,
      }),
    ).ok,
    true,
  );

  const bad = (over, field) => {
    const r = validateStart(startReq(over));
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, field, JSON.stringify(over));
  };
  for (const value of [null, "", "nope", 7]) bad({ idempotencyKey: value }, "idempotencyKey");
  bad({ idempotencyKey: undefined }, "idempotencyKey");
  for (const value of [null, "", 7, ["course-one"]]) bad({ courseId: value }, "courseId");
  bad({ courseId: undefined }, "courseId");
  for (const value of [null, "", "exam", "PRACTICE", 1]) bad({ mode: value }, "mode");
  for (const value of [null, "", "every", "ALL", 1]) bad({ filter: value }, "filter");
  for (const value of [null, "10", 1.5, NaN, Infinity, true, [5]]) bad({ size: value }, "size");
  for (const value of ["", 7, ["domain-1"], {}]) bad({ domainId: value }, "domainId");
  for (const body of [null, undefined, 5, "x", [], [startReq()]])
    assertRefusal(validateStart(body), "invalid_input");
  // Any integer is a shape; the bounds are the next check.
  for (const size of [-1, 0, 51, 1000])
    assert.equal(validateStart(startReq({ size })).ok, true, String(size));
});

test("T1 input: a falsy value is a value and not the absent one, for every optional field of a start, a submit and a finish", () => {
  const badStart = (over, field) => {
    const r = validateStart(startReq(over));
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, field, JSON.stringify(over));
  };
  // Only `undefined` and `null` are absent; a start that carries `false`, 0, "" or NaN is malformed, not a plain start.
  for (const value of [false, 0, "", NaN, [], {}]) {
    badStart({ mode: value }, "mode");
    badStart({ filter: value }, "filter");
    badStart({ domainId: value }, "domainId");
  }
  for (const value of [false, "", NaN, [], {}]) badStart({ size: value }, "size");
  // 0 is an integer, which is a shape; that it is below the bound is the next check.
  assert.equal(validateStart(startReq({ size: 0 })).request.size, 0);
  for (const value of [false, 0, "", NaN, [], "yes", 7, true])
    badStart({ replace: value }, "replace.sessionId");
  badStart({ replace: {} }, "replace.sessionId");
  for (const value of [false, 0, "", NaN, null, undefined, [], {}]) {
    badStart({ replace: { sessionId: value, expectedSessionVersion: 3 } }, "replace.sessionId");
  }
  for (const value of [false, "", NaN, null, undefined, "3", 3.5, Infinity, [], {}]) {
    badStart(
      { replace: { sessionId: SID, expectedSessionVersion: value } },
      "replace.expectedSessionVersion",
    );
  }
  // 0 is an integer here too, and it is a version_conflict later.
  assert.equal(validateStart(startReq({ replace: { sessionId: SID, expectedSessionVersion: 0 } })).ok, true);
  // Through every decision that takes a start: refused, never turned into a plain start.
  for (const over of [
    { replace: false },
    { replace: 0 },
    { replace: "" },
    { replace: NaN },
    { domainId: false },
  ]) {
    assertRefusal(start({ request: startReq(over) }), "invalid_input");
    assertRefusal(plan({ request: startReq(over) }), "invalid_input");
  }
  // A submit: the option of an answer and of a skip.
  const badSubmit = (over, field) => {
    const r = validateSubmit({ ...ANSWER_BODY, ...over });
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, field, JSON.stringify(over));
  };
  for (const value of [false, 0, "", NaN, [], {}]) {
    badSubmit({ optionId: value }, "optionId");
    badSubmit({ action: "skip", optionId: value }, "optionId");
  }
  // A finish.
  for (const value of [false, 0, "", NaN, null, undefined, [], {}]) {
    const r = validateFinish(finishReq({ sessionId: value }));
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, "sessionId");
  }
  for (const value of [false, "", NaN, null, undefined, [], {}]) {
    const r = validateFinish(finishReq({ expectedSessionVersion: value }));
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, "expectedSessionVersion");
  }
  assert.equal(validateFinish(finishReq({ expectedSessionVersion: 0 })).ok, true);
});

test("T8 size: a size outside 1 to 50 is refused, not clamped; each bound at n-1, n, n+1", () => {
  for (const [size, ok] of [
    [-1, false],
    [0, false],
    [1, true],
    [2, true],
    [49, true],
    [50, true],
    [51, false],
    [52, false],
  ]) {
    if (ok) assert.deepEqual(checkSize(size), { ok: true }, String(size));
    else assertRefusal(checkSize(size), "invalid_input");
  }
  for (const size of [1.5, NaN, Infinity, "5", null, undefined])
    assertRefusal(checkSize(size), "invalid_input");
  assert.equal(policy.DEFAULT_SIZE, 10);
  assert.equal(policy.MIN_SIZE, 1);
  assert.equal(policy.MAX_SIZE, 50);
});

test("T1 input: no request, whatever it holds, makes a decision throw or succeed", () => {
  const garbage = [
    null,
    undefined,
    0,
    1,
    "x",
    true,
    [],
    [1],
    {},
    { sessionId: SID },
    () => 1,
    Symbol.for("x"),
    new Date(),
    new Map(),
  ];
  for (const request of garbage) {
    assertRefusal(
      decideSubmit({ session: sessionRow(), items: threePending(), request, bank: bank0, now: NOW }),
      "invalid_input",
    );
    assertRefusal(
      decideFinish({ session: sessionRow(), items: threePending(), request, bank: bank0, now: NOW }),
      "invalid_input",
    );
    assertRefusal(decideStart({ request, active: null, now: NOW }), "invalid_input");
    assertRefusal(
      planNewSession({
        bank: bank0,
        request,
        channel: "web",
        quota: { sessions: 0, items: 0 },
        latestAttempts: [],
        now: NOW,
        persistExpiry: false,
      }),
      "invalid_input",
    );
  }
});

// ----------------------------------------------- stored state that cannot be read

/** Variants of a stored row or item that a reader cannot use; each is a typed refusal, never a success or an empty read. */
/** @type {Array<[string, (scenario: any) => any]>} */
const BROKEN = [
  ["session: no id", (s) => (s.session = { ...s.session, id: undefined })],
  ["session: empty id", (s) => (s.session = { ...s.session, id: "" })],
  ["session: empty course", (s) => (s.session = { ...s.session, courseId: "" })],
  ["session: domain not read", (s) => (s.session = { ...s.session, domainId: undefined })],
  ["session: empty domain", (s) => (s.session = { ...s.session, domainId: "" })],
  ["session: unknown filter", (s) => (s.session = { ...s.session, filter: "some" })],
  ["session: unknown status", (s) => (s.session = { ...s.session, status: "paused" })],
  ["session: version 0", (s) => (s.session = { ...s.session, version: 0 })],
  ["session: version 2.5", (s) => (s.session = { ...s.session, version: 2.5 })],
  ["session: version as text", (s) => (s.session = { ...s.session, version: "3" })],
  ["session: expiry as text", (s) => (s.session = { ...s.session, expiresAt: "2027-01-05T00:00:00.000Z" })],
  ["session: expiry invalid", (s) => (s.session = { ...s.session, expiresAt: new Date("nope") })],
  ["session: expiry missing", (s) => (s.session = { ...s.session, expiresAt: undefined })],
  [
    "session: active with a finish reason",
    (s) => (s.session = { ...s.session, finishedReason: "completed" }),
  ],
  ["session: active with a finish time", (s) => (s.session = { ...s.session, finishedAt: NOW })],
  ["session: active with a score", (s) => (s.session = { ...s.session, scoreCorrect: 1 })],
  ["session: active with a denominator", (s) => (s.session = { ...s.session, scoreDenominator: 1 })],
  ["session: active with a withdrawn count", (s) => (s.session = { ...s.session, withdrawnCount: 0 })],
  ["session: finish column not read", (s) => (s.session = { ...s.session, finishedReason: undefined })],
  [
    "session: finished without a reason",
    (s) => (s.session = { ...finishedRow("completed"), finishedReason: null }),
  ],
  ["session: finished with an unknown reason", (s) => (s.session = finishedRow("gave_up"))],
  [
    "session: finished without a time",
    (s) => (s.session = { ...finishedRow("completed"), finishedAt: null }),
  ],
  [
    "session: finished with a time as text",
    (s) => (s.session = { ...finishedRow("completed"), finishedAt: "2026-12-09" }),
  ],
  [
    "session: finished without a score",
    (s) => (s.session = { ...finishedRow("completed"), scoreCorrect: null }),
  ],
  [
    "session: finished without a denominator",
    (s) => (s.session = { ...finishedRow("completed"), scoreDenominator: null }),
  ],
  [
    "session: finished without a withdrawn count",
    (s) => (s.session = { ...finishedRow("completed"), withdrawnCount: null }),
  ],
  [
    "session: score above denominator",
    (s) => (s.session = finishedRow("completed", { scoreCorrect: 4, scoreDenominator: 3 })),
  ],
  ["session: negative score", (s) => (s.session = finishedRow("completed", { scoreCorrect: -1 }))],
  [
    "session: fractional withdrawn count",
    (s) => (s.session = finishedRow("completed", { withdrawnCount: 0.5 })),
  ],
  ["items: not read", (s) => (s.items = undefined)],
  ["items: none", (s) => (s.items = [])],
  ["items: not a list", (s) => (s.items = { 0: pend("q-p-a1", 0) })],
  ["item: not an object", (s) => (s.items[1] = null)],
  ["item: negative position", (s) => (s.items[1] = { ...s.items[1], position: -1 })],
  ["item: fractional position", (s) => (s.items[1] = { ...s.items[1], position: 1.5 })],
  ["item: position repeated", (s) => (s.items[1] = { ...s.items[1], position: 0 })],
  ["item: question repeated", (s) => (s.items[1] = { ...s.items[1], questionId: "q-p-a1" })],
  ["item: no question id", (s) => (s.items[1] = { ...s.items[1], questionId: "" })],
  ["item: no revision", (s) => (s.items[1] = { ...s.items[1], questionRevision: "" })],
  ["item: revision not read", (s) => (s.items[1] = { ...s.items[1], questionRevision: undefined })],
  ["item: no MAC", (s) => (s.items[1] = { ...s.items[1], contentMac: undefined })],
  ["item: no option order", (s) => (s.items[1] = { ...s.items[1], optionOrder: [] })],
  ["item: option order not a list", (s) => (s.items[1] = { ...s.items[1], optionOrder: "cadb" })],
  [
    "item: option order with a repeat",
    (s) => (s.items[1] = { ...s.items[1], optionOrder: ["a", "a", "b", "c"] }),
  ],
  [
    "item: option order with a non-string",
    (s) => (s.items[1] = { ...s.items[1], optionOrder: ["a", 2, "b", "c"] }),
  ],
  ["item: selection not read", (s) => (s.items[1] = { ...s.items[1], selectedOptionId: undefined })],
  ["item: selection empty", (s) => (s.items[1] = { ...s.items[1], selectedOptionId: "" })],
  ["item: outcome not read", (s) => (s.items[1] = { ...s.items[1], correct: undefined })],
  ["item: outcome as text", (s) => (s.items[1] = { ...s.items[1], correct: "yes" })],
  ["item: skip time as text", (s) => (s.items[1] = { ...s.items[1], skippedAt: "2026-12-01" })],
  ["item: skip time not read", (s) => (s.items[1] = { ...s.items[1], skippedAt: undefined })],
  ["item: attempt time as a number", (s) => (s.items[1] = { ...s.items[1], attemptedAt: 17 })],
  ["item: attempt time not read", (s) => (s.items[1] = { ...s.items[1], attemptedAt: undefined })],
  ["item: key not a uuid", (s) => (s.items[1] = { ...s.items[1], actionKey: "key" })],
  ["item: hash not a digest", (s) => (s.items[1] = { ...s.items[1], actionHash: "abc" })],
  [
    "item: hash with a digit too many",
    (s) => (s.items[1] = skippedItem("q-p-a2", 1, 2, { actionHash: `${hash(2)}1` })),
  ],
  [
    "item: key with a character too many",
    (s) => (s.items[1] = skippedItem("q-p-a2", 1, 2, { actionKey: `${key(2)}0` })),
  ],
  ["item: key without a hash", (s) => (s.items[1] = { ...s.items[1], actionKey: key(1), actionHash: null })],
  ["item: hash without a key", (s) => (s.items[1] = { ...s.items[1], actionKey: null, actionHash: hash(1) })],
  [
    "item: answered without an outcome",
    (s) => (s.items[1] = { ...answeredItem("q-p-a2", 1, "a", 2), correct: null }),
  ],
  [
    "item: answered without an attempt",
    (s) => (s.items[1] = { ...answeredItem("q-p-a2", 1, "a", 2), attemptedAt: null }),
  ],
  [
    "item: answered and skipped",
    (s) => (s.items[1] = { ...answeredItem("q-p-a2", 1, "a", 2), skippedAt: AT(2) }),
  ],
  ["item: selection not an option", (s) => (s.items[1] = answeredItem("q-p-a2", 1, "z", 2))],
  // An option id is compared as it is: not in lower case, not trimmed, not as a prefix.
  ["item: selection in capitals", (s) => (s.items[1] = answeredItem("q-p-a2", 1, "B", 2))],
  ["item: selection with a space after", (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b ", 2))],
  ["item: selection with a space before", (s) => (s.items[1] = answeredItem("q-p-a2", 1, " b", 2))],
  ["item: selection that is an option twice", (s) => (s.items[1] = answeredItem("q-p-a2", 1, "bb", 2))],
  ["item: skipped with an outcome", (s) => (s.items[1] = { ...skippedItem("q-p-a2", 1, 2), correct: false })],
  [
    "item: skipped with an attempt",
    (s) => (s.items[1] = { ...skippedItem("q-p-a2", 1, 2), attemptedAt: AT(2) }),
  ],
  ["item: pending with an outcome", (s) => (s.items[1] = { ...s.items[1], correct: true })],
  ["item: pending with an attempt", (s) => (s.items[1] = { ...s.items[1], attemptedAt: AT(2) })],
  [
    "item: pending with a key",
    (s) => (s.items[1] = { ...s.items[1], actionKey: key(2), actionHash: hash(2) }),
  ],
  [
    "item: answered, attempt time as a number",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { attemptedAt: 17 })),
  ],
  [
    "item: answered, attempt time empty",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { attemptedAt: "" })),
  ],
  [
    "item: answered, attempt time is no time",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { attemptedAt: "garbage" })),
  ],
  [
    "item: answered, attempt time is an invalid Date",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { attemptedAt: new Date("nope") })),
  ],
  [
    "item: answered, attempt time as an object",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { attemptedAt: {} })),
  ],
  [
    "item: answered, outcome as text",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { correct: "yes" })),
  ],
  [
    "item: answered, outcome as a number",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { correct: 1 })),
  ],
  [
    "item: answered, outcome not read",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { correct: undefined })),
  ],
  [
    "item: answered, selection as a number",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { selectedOptionId: 7 })),
  ],
  [
    "item: answered, selection as an object",
    (s) => (s.items[1] = answeredItem("q-p-a2", 1, "b", 2, { selectedOptionId: {} })),
  ],
];

/** What each row of BROKEN is refused for: the field that could not be read, which `detail` names. */
const BROKEN_DETAIL = {
  "session: no id": "session id",
  "session: empty id": "session id",
  "session: empty course": "session course",
  "session: domain not read": "session domain",
  "session: empty domain": "session domain",
  "session: unknown filter": "session filter",
  "session: unknown status": "session status",
  "session: version 0": "session version",
  "session: version 2.5": "session version",
  "session: version as text": "session version",
  "session: expiry as text": "session expiry",
  "session: expiry invalid": "session expiry",
  "session: expiry missing": "session expiry",
  "session: active with a finish reason": "session finish columns do not match status",
  "session: active with a finish time": "session finish columns do not match status",
  "session: active with a score": "session finish columns do not match status",
  "session: active with a denominator": "session finish columns do not match status",
  "session: active with a withdrawn count": "session finish columns do not match status",
  "session: finish column not read": "session finish columns",
  "session: finished without a reason": "session finish columns do not match status",
  "session: finished with an unknown reason": "session finish reason",
  "session: finished without a time": "session finish columns do not match status",
  "session: finished with a time as text": "session finish time",
  "session: finished without a score": "session finish columns do not match status",
  "session: finished without a denominator": "session finish columns do not match status",
  "session: finished without a withdrawn count": "session finish columns do not match status",
  "session: score above denominator": "session score above its denominator",
  "session: negative score": "session score",
  "session: fractional withdrawn count": "session score",
  "items: not read": "items",
  "items: none": "items",
  "items: not a list": "items",
  "item: not an object": "item",
  "item: negative position": "item position",
  "item: fractional position": "item position",
  "item: position repeated": "item position repeated",
  "item: question repeated": "question repeated",
  "item: no question id": "item question id",
  "item: no revision": "item revision",
  "item: revision not read": "item revision",
  "item: no MAC": "item revision",
  "item: no option order": "item option order",
  "item: option order not a list": "item option order",
  "item: option order with a repeat": "item option order",
  "item: option order with a non-string": "item option order",
  "item: selection not read": "item selection",
  "item: selection empty": "item selection",
  "item: outcome not read": "item outcome",
  "item: outcome as text": "item outcome",
  "item: skip time as text": "item skip time",
  "item: skip time not read": "item skip time",
  "item: attempt time as a number": "item attempt time",
  "item: attempt time not read": "item attempt time",
  "item: key not a uuid": "item action key",
  "item: hash not a digest": "item action hash",
  "item: hash with a digit too many": "item action hash",
  "item: key with a character too many": "item action key",
  "item: key without a hash": "item action key and hash",
  "item: hash without a key": "item action key and hash",
  "item: answered without an outcome": "answered item",
  "item: answered without an attempt": "answered item",
  "item: answered and skipped": "answered item",
  "item: selection not an option": "item selection is not one of its options",
  "item: selection in capitals": "item selection is not one of its options",
  "item: selection with a space after": "item selection is not one of its options",
  "item: selection with a space before": "item selection is not one of its options",
  "item: selection that is an option twice": "item selection is not one of its options",
  "item: skipped with an outcome": "skipped item",
  "item: skipped with an attempt": "skipped item",
  "item: pending with an outcome": "pending item",
  "item: pending with an attempt": "pending item",
  "item: pending with a key": "pending item",
  "item: answered, attempt time as a number": "item attempt time",
  "item: answered, attempt time empty": "item attempt time",
  "item: answered, attempt time is no time": "item attempt time",
  "item: answered, attempt time is an invalid Date": "item attempt time",
  "item: answered, attempt time as an object": "item attempt time",
  "item: answered, outcome as text": "item outcome",
  "item: answered, outcome as a number": "item outcome",
  "item: answered, outcome not read": "item outcome",
  "item: answered, selection as a number": "item selection",
  "item: answered, selection as an object": "item selection",
};

test("T1 unreadable state: a row or an item the policy cannot read is a typed refusal, never a success or an empty read", () => {
  // The two tables list the same rows: one that is in neither is a case nobody wrote down.
  assert.deepEqual(BROKEN.map(([name]) => name).sort(), Object.keys(BROKEN_DETAIL).sort());
  assert.equal(new Set(BROKEN.map(([name]) => name)).size, BROKEN.length);
  for (const [name, apply] of BROKEN) {
    const scenario = { session: sessionRow(), items: threePending(), request: submitReq() };
    apply(scenario);
    const common = { bank: bank0, now: NOW };
    // It is refused for the field that could not be read, in every decision and every projection.
    const detail = `stored state unreadable: ${BROKEN_DETAIL[name]}`;
    const refusal = decideSubmit({ ...scenario, ...common });
    assertRefusal(refusal, "temporarily_unavailable");
    assert.equal(refusal.detail, detail, name);
    const finishing = decideFinish({
      session: scenario.session,
      items: scenario.items,
      request: finishReq(),
      ...common,
    });
    assertRefusal(finishing, "temporarily_unavailable");
    assert.equal(finishing.detail, detail, name);
    const unreadable = (err) =>
      err instanceof SessionPolicyError && err.code === "temporarily_unavailable" && err.message === detail;
    assert.throws(
      () => projectSnapshot({ session: scenario.session, items: scenario.items, ...common }),
      unreadable,
      name,
    );
    assert.throws(
      () => projectSummary({ session: scenario.session, items: scenario.items, ...common }),
      unreadable,
      name,
    );
  }
  // The item projections refuse an item that cannot be read as well.
  for (const item of [
    null,
    { ...pend("q-p-a1", 0), correct: true },
    { ...pend("q-p-a1", 0), optionOrder: [] },
    // An attempt time that is no time: the same rule as the attempt log of shared/progress.mjs.
    answeredItem("q-p-a1", 0, "a", 1, { attemptedAt: "garbage" }),
    answeredItem("q-p-a1", 0, "a", 1, { attemptedAt: "" }),
    answeredItem("q-p-a1", 0, "a", 1, { attemptedAt: new Date("nope") }),
  ]) {
    assert.throws(() => projectItem(item, bank0), policyError("temporarily_unavailable"));
  }
  assert.throws(() => projectResultItems([], bank0), policyError());
  assert.throws(() => projectResultItems(undefined, bank0), policyError());
});

test("T1 unreadable state: a session with nothing pending that is stored active could not be read either", () => {
  const items = [answeredItem("q-p-a1", 0, "a", 1), answeredItem("q-p-a2", 1, "b", 2)];
  assert.throws(
    () => projectSnapshot({ session: sessionRow(), items, bank: bank0, now: NOW }),
    policyError("temporarily_unavailable"),
  );
  // Nor can it be ended: a finish, a replace or an expiry of it would write a score for a session that
  // the store should already have finished.
  assertRefusal(
    decideFinish({ session: sessionRow(), items, request: finishReq(), bank: bank0, now: NOW }),
    "temporarily_unavailable",
  );
  // A submit reads the row the same way, whatever it names: the answered item, one that is not an item,
  // another version. It is not item_already_answered, stale_item or version_conflict, which are about a
  // session that can be written to.
  for (const over of [
    {},
    { questionId: "q-p-b3", questionRevision: REV("q-p-b3") },
    { expectedSessionVersion: 9 },
    { action: "skip", optionId: null },
  ]) {
    const refusal = submit({ items, request: submitReq(over) });
    assertRefusal(refusal, "temporarily_unavailable");
    assert.match(refusal.detail, /an active session with no pending item/);
  }
  // Also when every item is skipped or the rest are answered and skipped.
  assertRefusal(
    submit({ items: [skippedItem("q-p-a1", 0, 1), skippedItem("q-p-a2", 1, 2)] }),
    "temporarily_unavailable",
  );
  // A finished row with the same items is a refusal of its own, not a read that went wrong.
  assertRefusal(submit({ session: finishedRow("completed"), items }), "session_finished");
  for (const [event, session] of [
    ["finish", sessionRow()],
    ["replace", sessionRow()],
    ["expire", expiredRow()],
  ]) {
    assert.throws(
      () => finishEffect({ session, items, bank: bank0, now: NOW, event }),
      policyError("temporarily_unavailable"),
      event,
    );
  }
  // A finished one with the same items is fine.
  assert.equal(
    projectSnapshot({ session: finishedRow("completed"), items, bank: bank0, now: NOW }).status,
    "finished",
  );
  // A row stored active has a pending item whether or not it has expired. Past its expiry it is neither
  // reported expired nor asked to be stored as expired: the expiry that the next write stores scores the
  // pending items and finishEffect (above) cannot build it, so the module must not promise it. The store
  // that is told to persist an expiry is never told it for a row that finishEffect would then refuse.
  const expired = expiredRow();
  assert.throws(
    () => projectSnapshot({ session: expired, items, bank: bank0, now: NOW }),
    policyError("temporarily_unavailable"),
  );
  assert.throws(
    () => projectSummary({ session: expired, items, bank: bank0, now: NOW }),
    policyError("temporarily_unavailable"),
  );
  assertRefusal(finish({ session: expired, items }), "temporarily_unavailable");
  for (const over of [
    {},
    { questionId: "q-p-b3", questionRevision: REV("q-p-b3") },
    { expectedSessionVersion: 9 },
    { action: "skip", optionId: null },
  ]) {
    const refusal = submit({ session: expired, items, request: submitReq(over) });
    assertRefusal(refusal, "temporarily_unavailable");
    assert.match(refusal.detail, /an active session with no pending item/);
  }
  // The same row with a pending item left is the ordinary expiry: reported, and flagged for the next write.
  const pending = [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-a2", 1)];
  assert.equal(
    projectSnapshot({ session: expired, items: pending, bank: bank0, now: NOW }).status,
    "finished",
  );
  assertRefusal(finish({ session: expired, items: pending }), "session_finished", { persistExpiry: true });
  assertRefusal(submit({ session: expired, items: pending }), "session_finished", { persistExpiry: true });
  // A stored withdrawn count that is larger than the pending items cannot be.
  assert.throws(
    () =>
      projectSnapshot({
        session: finishedRow("ended_by_learner", { withdrawnCount: 3 }),
        items: [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-a2", 1)],
        bank: bank0,
        now: NOW,
      }),
    policyError(),
  );
});

test("T1 unreadable state: the stored version, score and withdrawn count at n-1, n and n+1 of what bounds them", () => {
  const unreadable = policyError("temporarily_unavailable");
  // A version is an integer from 1 on.
  for (const [version, ok] of /** @type {Array<[number, boolean]>} */ ([
    [-1, false],
    [0, false],
    [1, true],
    [2, true],
  ])) {
    if (ok) assert.equal(effectiveState(sessionRow({ version }), NOW).status, "active", String(version));
    else assert.throws(() => effectiveState(sessionRow({ version }), NOW), unreadable, String(version));
  }
  // The score is a count that is not above its denominator: below, at and above it, and with a denominator of 0.
  for (const [scoreCorrect, scoreDenominator, ok] of /** @type {Array<[number, number, boolean]>} */ ([
    [0, 3, true],
    [2, 3, true],
    [3, 3, true],
    [4, 3, false],
    [0, 0, true],
    [1, 0, false],
    [-1, 3, false],
  ])) {
    const row = finishedRow("completed", { scoreCorrect, scoreDenominator });
    const label = `${scoreCorrect}/${scoreDenominator}`;
    if (ok) assert.equal(effectiveState(row, NOW).status, "finished", label);
    else assert.throws(() => effectiveState(row, NOW), unreadable, label);
  }
  // The stored withdrawn count is not above the pending items of the session: two are pending here.
  const items = [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-a2", 1), pend("q-p-b1", 2)];
  for (const [withdrawnCount, remaining] of /** @type {Array<[number, number | null]>} */ ([
    [0, 2],
    [1, 1],
    [2, 0],
    [3, null],
    [4, null],
  ])) {
    const read = () =>
      projectSnapshot({
        session: finishedRow("ended_by_learner", { withdrawnCount }),
        items,
        bank: bank0,
        now: NOW,
      });
    if (remaining === null) assert.throws(read, unreadable, String(withdrawnCount));
    else assert.deepEqual(read().counts.remaining, remaining, String(withdrawnCount));
  }
});

test("T1 unreadable state: effectiveState and isExpired, which the store reads with, refuse a row as every decision does", () => {
  const rows = BROKEN.filter(([name]) => name.startsWith("session:"));
  assert.ok(rows.length > 25);
  for (const [name, apply] of rows) {
    const scenario = { session: sessionRow(), items: threePending() };
    apply(scenario);
    const unreadable = (err) =>
      err instanceof SessionPolicyError &&
      err.code === "temporarily_unavailable" &&
      err.message === `stored state unreadable: ${BROKEN_DETAIL[name]}`;
    assert.throws(() => effectiveState(scenario.session, NOW), unreadable, name);
    assert.throws(() => isExpired(scenario.session, NOW), unreadable, name);
  }
  // A mode that is not one of the two, and what is no row at all.
  for (const mode of [undefined, null, "", "exam", "PRACTICE", 7]) {
    for (const check of [effectiveState, isExpired]) {
      assert.throws(
        () => check(sessionRow({ mode }), NOW),
        (/** @type {any} */ err) =>
          policyError("temporarily_unavailable")(err) && /session mode/.test(err.message),
      );
    }
  }
  for (const row of [undefined, null, {}, [], 0, "active", () => 1]) {
    assert.throws(() => effectiveState(row, NOW), policyError("temporarily_unavailable"));
    assert.throws(() => isExpired(row, NOW), policyError("temporarily_unavailable"));
  }
  // Rows that read are answered: the clock says expired, the stored status says finished or active.
  assert.deepEqual(effectiveState(sessionRow(), NOW), {
    status: "active",
    finishedReason: null,
    stored: true,
  });
  assert.deepEqual(effectiveState(expiredRow(), NOW), {
    status: "finished",
    finishedReason: "expired",
    stored: false,
  });
  assert.deepEqual(effectiveState(finishedRow("replaced"), NOW), {
    status: "finished",
    finishedReason: "replaced",
    stored: true,
  });
  assert.equal(isExpired(expiredRow(), NOW), true);
  assert.equal(isExpired(sessionRow(), NOW), false);
  assert.equal(isExpired(finishedRow("completed", { expiresAt: PAST }), NOW), false);
});

test("T1 unreadable state: the item projections refuse every item or list that a decision refuses, for the same field", () => {
  // The list-wide faults (a repeated position or question) are the list's, and need the whole list.
  const single = BROKEN.filter(
    ([name]) =>
      name.startsWith("item: ") && name !== "item: position repeated" && name !== "item: question repeated",
  );
  assert.ok(single.length > 40);
  for (const [name, apply] of single) {
    const scenario = { session: sessionRow(), items: threePending() };
    apply(scenario);
    const unreadable = (err) =>
      err instanceof SessionPolicyError &&
      err.code === "temporarily_unavailable" &&
      err.message === `stored state unreadable: ${BROKEN_DETAIL[name]}`;
    const item = scenario.items[1];
    assert.throws(() => projectItem(item, bank0), unreadable, name);
    assert.throws(() => projectFeedback(item, bank0), unreadable, name);
    assert.throws(() => projectResultItems(scenario.items, bank0), unreadable, name);
  }
  for (const [name, apply] of BROKEN.filter(([n]) => n.startsWith("items:") || /repeated/.test(n))) {
    const scenario = { session: sessionRow(), items: threePending() };
    apply(scenario);
    assert.throws(
      () => projectResultItems(scenario.items, bank0),
      (/** @type {any} */ err) =>
        err instanceof SessionPolicyError &&
        err.message === `stored state unreadable: ${BROKEN_DETAIL[name]}`,
      name,
    );
  }
  // A feedback is for an item that has an outcome: a pending one has none, whatever it holds.
  assert.throws(() => projectFeedback(pend("q-p-a1", 0), bank0), policyError("temporarily_unavailable"));
});

test("T1 unreadable state: the state of an item comes from its columns, and a `state` that a row carries is not read", () => {
  // The three rows say the opposite of their columns: pending with "answered", answered with "pending", pending with "skipped".
  const lying = [
    pend("q-p-a1", 0, { state: "answered" }),
    answeredItem("q-p-a2", 1, "b", 2, { state: "pending" }),
    pend("q-p-b1", 2, { state: "skipped" }),
  ];
  const snapshot = projectSnapshot({ session: sessionRow(), items: lying, bank: bank0, now: NOW });
  assert.deepEqual(snapshot.counts, {
    total: 3,
    answered: 1,
    correct: 1,
    skipped: 0,
    withdrawn: 0,
    remaining: 2,
  });
  assert.equal(snapshot.currentItem.position, 0);
  assert.deepEqual(projectItem(lying[0], bank0), { position: 0, questionId: "q-p-a1", status: "unanswered" });
  assert.equal(projectItem(lying[1], bank0).correctOptionId, "b");
  assert.deepEqual(projectItem(lying[2], bank0), { position: 2, questionId: "q-p-b1", status: "unanswered" });
  assert.throws(() => projectFeedback(lying[0], bank0), policyError("temporarily_unavailable"));
  // A submit counts them by the columns as well: the pending one at position 0 is the current item.
  assert.equal(submit({ items: lying }).ok, true);
});

test("T1 submit: the order stored for the graded item is a permutation of its options, or the row is as unreadable for a write as for a read", () => {
  const detail = "stored state unreadable: the stored option order is not a permutation of the options";
  /** @type {Array<[string, string[]]>} */
  const bad = [
    ["an option missing", ["a", "b", "c"]],
    ["one option only", ["d"]],
    ["an option too many", ["a", "b", "c", "d", "e"]],
    ["an id that is none of the options", ["a", "b", "c", "x"]],
    ["an id in capitals", ["a", "b", "c", "D"]],
    ["an id with a space", ["a", "b", "c", "d "]],
  ];
  for (const [name, optionOrder] of bad) {
    const items = [pend("q-p-a1", 0, { optionOrder }), pend("q-p-a2", 1), pend("q-p-b1", 2)];
    // The option the learner never saw, ones they saw, one nobody has, and a skip: one answer for all.
    for (const over of [
      { optionId: "d" },
      { optionId: "a" },
      { optionId: "zzz" },
      { action: "skip", optionId: null },
    ]) {
      const refusal = submit({ items, request: submitReq(over) });
      assertRefusal(refusal, "temporarily_unavailable");
      assert.equal(refusal.detail, detail, `${name} ${JSON.stringify(over)}`);
    }
    // The read of the same row refuses it too: one verdict for the row, whether it is read or written.
    assert.throws(
      () => projectSnapshot({ session: sessionRow(), items, bank: bank0, now: NOW }),
      (/** @type {any} */ err) => policyError("temporarily_unavailable")(err) && err.message === detail,
      name,
    );
  }
  // It is read after the checks that name the item: a request that those refuse is refused for that.
  const broken = [pend("q-p-a1", 0, { optionOrder: ["a", "b", "c"] }), pend("q-p-a2", 1), pend("q-p-b1", 2)];
  assertRefusal(
    submit({ items: broken, request: submitReq({ expectedSessionVersion: 9 }) }),
    "version_conflict",
  );
  assertRefusal(submit({ items: broken, bank: without("q-p-a1") }), "question_unavailable");
  assertRefusal(
    submit({ items: broken, request: submitReq({ questionId: "q-p-a2", questionRevision: REV("q-p-a2") }) }),
    "stale_item",
  );
  // Also when the item that the request names is the one with the bad order: answered, not the current one,
  // or named with another revision. Only the item that is graded is read for its order.
  const order = ["a", "b", "c"];
  assertRefusal(
    submit({
      items: [
        answeredItem("q-p-a1", 0, "b", 1, { optionOrder: order }),
        pend("q-p-a2", 1),
        pend("q-p-b1", 2),
      ],
    }),
    "item_already_answered",
  );
  assertRefusal(
    submit({
      items: [pend("q-p-a1", 0), pend("q-p-a2", 1, { optionOrder: order }), pend("q-p-b1", 2)],
      request: submitReq({ questionId: "q-p-a2", questionRevision: REV("q-p-a2") }),
    }),
    "stale_item",
  );
  assertRefusal(
    submit({
      items: [skippedItem("q-p-a1", 0, 1, { optionOrder: order }), pend("q-p-a2", 1), pend("q-p-b1", 2)],
    }),
    "stale_item",
  );
  assertRefusal(
    submit({ items: broken, request: submitReq({ questionRevision: "0".repeat(64) }) }),
    "stale_item",
  );
  // A permutation in any order is read: the stored order is what the learner saw, not the bank's.
  for (const optionOrder of [
    ["a", "b", "c", "d"],
    ["d", "c", "b", "a"],
    ["b", "d", "a", "c"],
  ]) {
    const items = [pend("q-p-a1", 0, { optionOrder }), pend("q-p-a2", 1), pend("q-p-b1", 2)];
    assert.equal(submit({ items }).effect.correct, true);
    assert.equal(submit({ items, request: submitReq({ optionId: "d" }) }).effect.correct, false);
    assertRefusal(submit({ items, request: submitReq({ optionId: "zzz" }) }), "unknown_option");
  }
});

test("T1 calls: an error that is not the policy's own is the caller's, never turned into a refusal", () => {
  const boom = new TypeError("boom");
  const thrown = (err) => err === boom;
  const fails = (method) => ({
    ...bank0,
    [method]: () => {
      throw boom;
    },
  });
  // A bank that breaks while the policy asks it: the submit and the finish let it out.
  assert.throws(() => submit({ bank: fails("isUnchanged") }), thrown);
  assert.throws(() => finish({ bank: fails("isUnchanged") }), thrown);
  assert.throws(() => submit({ bank: fails("getQuestion") }), thrown);
  // A row that breaks while it is read: the start lets it out as well.
  const broken = {
    ...sessionRow(),
    get id() {
      throw boom;
    },
  };
  assert.throws(() => start({ active: broken }), thrown);
  assert.throws(() => submit({ session: broken }), thrown);
  // The policy's own error is the answer, with the same inputs otherwise.
  assertRefusal(submit({ session: sessionRow({ id: "" }) }), "temporarily_unavailable");
  assertRefusal(start({ active: sessionRow({ id: "" }) }), "temporarily_unavailable");
});

test("T1 calls: a wrong call is a TypeError before the request or the row is read, so that no refusal can hide it", () => {
  const session = sessionRow();
  const noClock = (now) => (err) =>
    err instanceof TypeError && /now must be a valid Date/.test(err.message) && now === now;
  // A request that every decision would refuse as invalid_input, and a row that every one would find unreadable:
  // with no clock the call is wrong, and that is what is reported.
  for (const now of [undefined, null, "2026-12-10", new Date("nope")]) {
    const wrong = noClock(now);
    assert.throws(
      () => decideSubmit({ session, items: threePending(), request: null, bank: bank0, now }),
      wrong,
    );
    assert.throws(
      () => decideFinish({ session, items: threePending(), request: null, bank: bank0, now }),
      wrong,
    );
    assert.throws(() => decideStart({ request: null, receipt: null, active: null, now }), wrong);
    assert.throws(
      () =>
        planNewSession({
          bank: bank0,
          request: null,
          channel: "web",
          quota: QUOTA,
          latestAttempts: [],
          now,
          persistExpiry: false,
        }),
      wrong,
    );
    assert.throws(() => projectSnapshot({ session: null, items: [], bank: bank0, now }), wrong);
    assert.throws(() => projectSummary({ session: null, items: [], bank: bank0, now }), wrong);
    assert.throws(() => finishEffect({ session: null, items: [], bank: bank0, now, event: "finish" }), wrong);
  }
  // The same with a bank that lacks any one of the four methods that the policy calls.
  for (const method of ["getCourse", "listQuestions", "getQuestion", "isUnchanged"]) {
    const bank = { ...bank0, [method]: undefined };
    const wrong = (err) => err instanceof TypeError && err.message === `bank.${method} is missing`;
    assert.throws(
      () => decideSubmit({ session, items: threePending(), request: null, bank, now: NOW }),
      wrong,
      method,
    );
    assert.throws(
      () => decideFinish({ session, items: threePending(), request: null, bank, now: NOW }),
      wrong,
      method,
    );
    assert.throws(() => projectItem(null, bank), wrong, method);
    assert.throws(() => projectFeedback(null, bank), wrong, method);
    assert.throws(() => projectResultItems(undefined, bank), wrong, method);
    assert.throws(() => projectSnapshot({ session: null, items: [], bank, now: NOW }), wrong, method);
    assert.throws(
      () => finishEffect({ session: null, items: [], bank, now: NOW, event: "finish" }),
      wrong,
      method,
    );
    assert.throws(() => checkCourseAndDomain(bank, "course-one", null), wrong, method);
    assert.throws(
      () =>
        planNewSession({
          bank,
          request: null,
          channel: "web",
          quota: QUOTA,
          latestAttempts: [],
          now: NOW,
          persistExpiry: false,
        }),
      wrong,
      method,
    );
  }
  // The same for the arguments of the cap and replay checks: a count or a hash that is wrong is a wrong call,
  // whatever the quota or the stored digest that comes with it.
  for (const quota of [undefined, { sessions: -1, items: 0 }, QUOTA]) {
    for (const count of [0, -1, 1.5, "3", undefined]) {
      assert.throws(
        () => checkDailyItemCap("web", quota, count),
        (/** @type {any} */ err) =>
          err instanceof TypeError && /count must be a positive integer/.test(err.message),
      );
    }
  }
  for (const stored of [undefined, "abc", ACTION_ANSWER_HASH]) {
    for (const hash of [undefined, "short", 5, `${ACTION_ANSWER_HASH}0`]) {
      assert.throws(
        () => replayVerdict(stored, hash),
        (/** @type {any} */ err) =>
          err instanceof TypeError && /hash must be a SHA-256 hex/.test(err.message),
      );
    }
  }
  // An unknown channel is as wrong a call as the rest, and outranks a request that is refused.
  assert.throws(
    () =>
      planNewSession({
        bank: bank0,
        request: null,
        channel: "mobile",
        quota: QUOTA,
        latestAttempts: [],
        now: NOW,
        persistExpiry: false,
      }),
    (err) => err instanceof TypeError && /unknown channel/.test(err.message),
  );
});

test("T1 calls: what neither a request nor the store can cause throws instead of answering", () => {
  const good = { session: sessionRow(), items: threePending(), request: submitReq(), bank: bank0, now: NOW };
  for (const now of [undefined, null, "2026-12-10", 17, new Date("nope")]) {
    assert.throws(() => decideSubmit({ ...good, now }), TypeError);
    assert.throws(() => decideFinish({ ...good, request: finishReq(), now }), TypeError);
    assert.throws(() => decideStart({ request: startReq(), active: null, now }), TypeError);
    assert.throws(
      () => projectSnapshot({ session: sessionRow(), items: threePending(), bank: bank0, now }),
      TypeError,
    );
    assert.throws(() => effectiveState(sessionRow(), now), TypeError);
    assert.throws(() => nextExpiry(now), TypeError);
    assert.throws(() => utcDay(now), TypeError);
  }
  for (const bank of [undefined, null, {}, { getCourse() {}, listQuestions() {}, getQuestion() {} }]) {
    assert.throws(() => decideSubmit({ ...good, bank }), TypeError);
    assert.throws(() => decideFinish({ ...good, request: finishReq(), bank }), TypeError);
    assert.throws(() => projectItem(pend("q-p-a1", 0), bank), TypeError);
    assert.throws(() => projectResultItems(threePending(), bank), TypeError);
    assert.throws(() => checkCourseAndDomain(bank, "course-one", null), TypeError);
  }
});

// ------------------------------------------------------------- T7: projection

const A_AT = AT(1);
/** Each row of the table of "Content change", against the bank that stored the item and three that changed it. */
/** @type {Array<{ name: string, item: () => any, bank: () => any, expected: any }>} */
const PROJECTION_TABLE = [
  {
    name: "answered, unchanged",
    item: () => answeredItem("q-p-a1", 0, "b", 1),
    bank: () => bank0,
    expected: {
      position: 0,
      questionId: "q-p-a1",
      stem: "STEM q-p-a1",
      options: [
        { id: "c", text: "TEXT q-p-a1 c", explanation: "EXPLAIN q-p-a1 c" },
        { id: "a", text: "TEXT q-p-a1 a", explanation: "EXPLAIN q-p-a1 a" },
        { id: "d", text: "TEXT q-p-a1 d", explanation: "EXPLAIN q-p-a1 d" },
        { id: "b", text: "TEXT q-p-a1 b", explanation: "EXPLAIN q-p-a1 b" },
      ],
      selectedOptionId: "b",
      correct: false,
      correctOptionId: "a",
      // Both sources, in the order of the question.
      sources: [
        {
          title: "SRC-TITLE q-p-a1 one",
          url: "https://example.test/q-p-a1/one",
          excerpt: "EXCERPT q-p-a1 one",
        },
        {
          title: "SRC-TITLE q-p-a1 two",
          url: "https://example.test/q-p-a1/two",
          excerpt: "EXCERPT q-p-a1 two",
        },
      ],
      attemptedAt: A_AT,
    },
  },
  {
    // The key of a2 is b, and the learner chose c: the key shown is the question's, not "a".
    name: "answered wrong, unchanged, key on b",
    item: () => answeredItem("q-p-a2", 1, "c", 2),
    bank: () => bank0,
    expected: {
      position: 1,
      questionId: "q-p-a2",
      stem: "STEM q-p-a2",
      options: [
        { id: "c", text: "TEXT q-p-a2 c", explanation: "EXPLAIN q-p-a2 c" },
        { id: "a", text: "TEXT q-p-a2 a", explanation: "EXPLAIN q-p-a2 a" },
        { id: "d", text: "TEXT q-p-a2 d", explanation: "EXPLAIN q-p-a2 d" },
        { id: "b", text: "TEXT q-p-a2 b", explanation: "EXPLAIN q-p-a2 b" },
      ],
      selectedOptionId: "c",
      correct: false,
      correctOptionId: "b",
      sources: [
        {
          title: "SRC-TITLE q-p-a2 one",
          url: "https://example.test/q-p-a2/one",
          excerpt: "EXCERPT q-p-a2 one",
        },
        {
          title: "SRC-TITLE q-p-a2 two",
          url: "https://example.test/q-p-a2/two",
          excerpt: "EXCERPT q-p-a2 two",
        },
      ],
      attemptedAt: AT(2),
    },
  },
  {
    // The key of b1 is d, and the learner chose it.
    name: "answered right, unchanged, key on d",
    item: () => answeredItem("q-p-b1", 3, "d", 3),
    bank: () => bank0,
    expected: {
      position: 3,
      questionId: "q-p-b1",
      stem: "STEM q-p-b1",
      options: [
        { id: "c", text: "TEXT q-p-b1 c", explanation: "EXPLAIN q-p-b1 c" },
        { id: "a", text: "TEXT q-p-b1 a", explanation: "EXPLAIN q-p-b1 a" },
        { id: "d", text: "TEXT q-p-b1 d", explanation: "EXPLAIN q-p-b1 d" },
        { id: "b", text: "TEXT q-p-b1 b", explanation: "EXPLAIN q-p-b1 b" },
      ],
      selectedOptionId: "d",
      correct: true,
      correctOptionId: "d",
      sources: [
        {
          title: "SRC-TITLE q-p-b1 one",
          url: "https://example.test/q-p-b1/one",
          excerpt: "EXCERPT q-p-b1 one",
        },
        {
          title: "SRC-TITLE q-p-b1 two",
          url: "https://example.test/q-p-b1/two",
          excerpt: "EXCERPT q-p-b1 two",
        },
      ],
      attemptedAt: AT(3),
    },
  },
  .../** @type {Array<[string, () => any]>} */ ([
    ["answered, revised", () => revised("q-p-a1")],
    ["answered, key only", () => rekeyed("q-p-a1")],
    ["answered, removed", () => without("q-p-a1")],
  ]).map(([name, bank]) => ({
    name,
    item: () => answeredItem("q-p-a1", 0, "b", 1),
    bank,
    expected: {
      position: 0,
      questionId: "q-p-a1",
      selectedOptionId: "b",
      correct: false,
      attemptedAt: A_AT,
      contentChanged: true,
    },
  })),
  {
    name: "skipped, unchanged",
    item: () => skippedItem("q-p-a2", 1, 2),
    bank: () => bank0,
    expected: { position: 1, questionId: "q-p-a2", status: "skipped" },
  },
  .../** @type {Array<[string, () => any]>} */ ([
    ["skipped, revised", () => revised("q-p-a2")],
    ["skipped, key only", () => rekeyed("q-p-a2")],
    ["skipped, removed", () => without("q-p-a2")],
  ]).map(([name, bank]) => ({
    name,
    item: () => skippedItem("q-p-a2", 1, 2),
    bank,
    expected: { position: 1, questionId: "q-p-a2", status: "skipped", contentChanged: true },
  })),
  {
    name: "pending, unchanged",
    item: () => pend("q-p-a3", 2),
    bank: () => bank0,
    expected: { position: 2, questionId: "q-p-a3", status: "unanswered" },
  },
  .../** @type {Array<[string, () => any]>} */ ([
    ["pending, revised", () => revised("q-p-a3")],
    ["pending, key only", () => rekeyed("q-p-a3")],
    ["pending, removed", () => without("q-p-a3")],
  ]).map(([name, bank]) => ({
    name,
    item: () => pend("q-p-a3", 2),
    bank,
    expected: { position: 2, questionId: "q-p-a3", status: "withdrawn", contentChanged: true },
  })),
];

test("T7 projection: each row of the table of the design, and the whole key set of every changed or gone one", () => {
  assert.equal(PROJECTION_TABLE.length, 14);
  for (const { name, item, bank, expected } of PROJECTION_TABLE) {
    const projected = projectItem(item(), bank());
    assert.deepEqual(projected, expected, name);
    assert.deepEqual(Object.keys(projected).sort(), Object.keys(expected).sort(), `${name}: key set`);
    // The same row for a result list and, for an answered or skipped item, for feedback.
    assert.deepEqual(projectResultItems([item()], bank()), [expected], `${name}: results`);
    if (!name.startsWith("pending"))
      assert.deepEqual(projectFeedback(item(), bank()), expected, `${name}: feedback`);
  }
  // Feedback needs an answer or a skip.
  assert.throws(() => projectFeedback(pend("q-p-a1", 0), bank0), policyError());
  // A skip has no attempt, so no `attemptedAt`, before or after the item changes.
  for (const bank of [bank0, revised("q-p-a2"), without("q-p-a2")]) {
    assert.equal("attemptedAt" in projectFeedback(skippedItem("q-p-a2", 1, 2), bank), false);
  }
});

test("T7 projection: the answer shows all four explanations, the key, the sources and the server attemptedAt", () => {
  const projected = projectFeedback(answeredItem("q-p-a1", 0, "a", 1), bank0);
  assert.equal(projected.correct, true);
  assert.equal(projected.correctOptionId, "a");
  assert.deepEqual(
    projected.options.map((o) => o.explanation),
    ["EXPLAIN q-p-a1 c", "EXPLAIN q-p-a1 a", "EXPLAIN q-p-a1 d", "EXPLAIN q-p-a1 b"],
  );
  // Both sources, in the order of the question: none dropped, none moved.
  assert.deepEqual(
    projected.sources.map((x) => x.title),
    ["SRC-TITLE q-p-a1 one", "SRC-TITLE q-p-a1 two"],
  );
  // The options follow the order stored for the session, not the order of the bundle.
  assert.deepEqual(
    projected.options.map((o) => o.id),
    ["c", "a", "d", "b"],
  );
  // The attempt time is passed through untouched, a Date as a Date and a string as a string.
  assert.deepEqual(projected.attemptedAt, A_AT);
  assert.equal(
    projectFeedback(answeredItem("q-p-a1", 0, "a", 1, { attemptedAt: "2026-12-01T10:00:00.123Z" }), bank0)
      .attemptedAt,
    "2026-12-01T10:00:00.123Z",
  );
  // The projection owns what it returns: changing it leaves the bank alone.
  projected.options[0].text = "changed";
  projected.sources[0].title = "changed";
  const again = projectFeedback(answeredItem("q-p-a1", 0, "a", 1), bank0);
  assert.equal(again.options[0].text, "TEXT q-p-a1 c");
  assert.equal(again.sources[0].title, "SRC-TITLE q-p-a1 one");
  // A feedback that would contradict the key, or have no explanation, is not built.
  assert.throws(
    () => projectFeedback({ ...answeredItem("q-p-a1", 0, "a", 1), correct: false }, bank0),
    policyError(),
  );
  assert.throws(
    () => projectFeedback({ ...answeredItem("q-p-a1", 0, "b", 1), correct: true }, bank0),
    policyError(),
  );
  assert.throws(
    () => projectFeedback({ ...answeredItem("q-p-a1", 0, "a", 1), optionOrder: ["a", "b", "c"] }, bank0),
    policyError(),
  );
  assert.throws(
    () => projectFeedback({ ...answeredItem("q-p-a1", 0, "a", 1), optionOrder: ["a", "b", "c", "e"] }, bank0),
    policyError(),
  );
  // A question with no key, or with two, is a bank that broke its own rule: nothing is shown or guessed.
  const withOptions = (change) => ({
    ...bank0,
    getQuestion: (id) => {
      const entry = bank0.getQuestion(id);
      return { ...entry, question: { ...entry.question, options: entry.question.options.map(change) } };
    },
  });
  for (const [name, change, outcome] of /** @type {Array<[string, (o: any) => any, boolean]>} */ ([
    ["no key", (o) => ({ ...o, correct: false }), false],
    ["two keys", (o) => ({ ...o, correct: o.id === "a" || o.id === "b" }), false],
    ["every option a key", (o) => ({ ...o, correct: true }), true],
  ])) {
    // The learner chose c, which agrees with the stored outcome in each case, so only the key is in question.
    assert.throws(
      () => projectFeedback(answeredItem("q-p-a1", 0, "c", 1, { correct: outcome }), withOptions(change)),
      (/** @type {any} */ err) => err instanceof SessionPolicyError && /no single key/.test(err.message),
      name,
    );
  }
  const noExplanation = bankOf(
    BUNDLE().map((q) =>
      q.id === "q-p-a1" ? { ...q, options: q.options.map(({ explanation: _drop, ...o }) => o) } : q,
    ),
  );
  assert.throws(
    () =>
      projectFeedback(
        answeredItem("q-p-a1", 0, "a", 1, {
          questionRevision: noExplanation.getQuestion("q-p-a1").questionRevision,
          contentMac: noExplanation.getQuestion("q-p-a1").contentMac,
        }),
        noExplanation,
      ),
    policyError("temporarily_unavailable"),
  );
});

const MIXED_ITEMS = () => [
  answeredItem("q-p-a1", 0, "a", 1),
  answeredItem("q-p-a2", 1, "c", 2),
  skippedItem("q-p-a3", 2, 3),
  pend("q-p-b1", 3),
  pend("q-p-b2", 4),
  pend("q-p-b3", 5),
];

test("T7 snapshot: an active session shows its counts and the lowest pending item that is available, with no key", () => {
  const snapshot = projectSnapshot({
    session: sessionRow(),
    items: MIXED_ITEMS(),
    bank: without("q-p-b2"),
    now: NOW,
  });
  assert.deepEqual(snapshot, {
    sessionId: SID,
    mode: "practice",
    courseId: "course-one",
    domainId: null,
    filter: "remaining",
    status: "active",
    sessionVersion: 3,
    expiresAt: "2027-01-05T00:00:00.000Z",
    counts: { total: 6, answered: 2, correct: 1, skipped: 1, withdrawn: 1, remaining: 2 },
    currentItem: {
      position: 3,
      questionId: "q-p-b1",
      questionRevision: REV("q-p-b1"),
      domainTitle: "Second",
      stem: "STEM q-p-b1",
      options: [
        { id: "c", text: "TEXT q-p-b1 c" },
        { id: "a", text: "TEXT q-p-b1 a" },
        { id: "d", text: "TEXT q-p-b1 d" },
        { id: "b", text: "TEXT q-p-b1 b" },
      ],
    },
  });
  assert.deepEqual(Object.keys(snapshot.currentItem).sort(), [
    "domainTitle",
    "options",
    "position",
    "questionId",
    "questionRevision",
    "stem",
  ]);
  assert.ok(snapshot.currentItem.options.every((o) => Object.keys(o).sort().join() === "id,text"));
  // Not finished, so no reason; not blocked, so no blocked.
  assert.equal("finishedReason" in snapshot, false);
  assert.equal("blocked" in snapshot, false);
  // The domain and the filter of the session are reported as stored.
  const domain = projectSnapshot({
    session: sessionRow({ domainId: "domain-2", filter: "mistakes" }),
    items: threePending(),
    bank: bank0,
    now: NOW,
  });
  assert.equal(domain.domainId, "domain-2");
  assert.equal(domain.filter, "mistakes");
  // The current item moves past a withdrawn one in front of it, however the item changed.
  for (const bank of [without("q-p-a1"), revised("q-p-a1"), rekeyed("q-p-a1")]) {
    const moved = projectSnapshot({ session: sessionRow(), items: threePending(), bank, now: NOW });
    assert.equal(moved.currentItem.questionId, "q-p-a2");
    assert.equal(moved.currentItem.position, 1);
    assert.deepEqual(moved.counts, {
      total: 3,
      answered: 0,
      correct: 0,
      skipped: 0,
      withdrawn: 1,
      remaining: 2,
    });
  }
  // The id is reported as the row stores it (lower-case, as the database keeps it), through both reads.
  const lettered = sessionRow({ id: LETTER_SID });
  assert.equal(
    projectSnapshot({ session: lettered, items: threePending(), bank: bank0, now: NOW }).sessionId,
    LETTER_SID,
  );
  assert.equal(
    projectSummary({ session: lettered, items: threePending(), bank: bank0, now: NOW }).sessionId,
    LETTER_SID,
  );
  // Items given in any order are read in position order.
  const reversed = projectSnapshot({
    session: sessionRow(),
    items: [...threePending()].reverse(),
    bank: bank0,
    now: NOW,
  });
  assert.equal(reversed.currentItem.position, 0);
});

test("T7 keyless: before an answer no key, explanation, source or MAC can be in anything that is sent", () => {
  const forbidden = [
    "EXPLAIN",
    "EXCERPT",
    "SRC-TITLE",
    "example.test",
    "explanation",
    "sources",
    "contentMac",
    "content_mac",
    "correctOptionId",
  ];
  const items = [pend("q-p-a1", 0), skippedItem("q-p-a2", 1, 2), pend("q-p-b1", 2), pend("q-p-b2", 3)];
  const sent = [
    projectSnapshot({ session: sessionRow(), items, bank: without("q-p-b2"), now: NOW }),
    projectSummary({ session: sessionRow(), items, bank: bank0, now: NOW }),
    projectSnapshot({ session: finishedRow("ended_by_learner"), items, bank: bank0, now: NOW }),
    projectSnapshot({ session: expiredRow(), items, bank: bank0, now: NOW }),
    projectResultItems(items, bank0),
    projectResultItems(items, without("q-p-b2")),
    projectFeedback(skippedItem("q-p-a2", 1, 2), bank0),
  ];
  for (const value of sent) {
    const text = JSON.stringify(value);
    for (const word of forbidden) assert.equal(text.includes(word), false, `${word} in ${text}`);
    // `counts.correct` is a number; a `correct` flag would be a boolean.
    assert.doesNotMatch(text, /"correct":(true|false)/);
    for (const item of items) {
      assert.equal(text.includes(item.contentMac), false, "a MAC");
    }
  }
  // Only the current item of an active session has text; every other item of results has none.
  const results = projectResultItems(items, bank0);
  for (const item of results) assert.equal("stem" in item || "options" in item, false);
  assert.deepEqual(results[0], { position: 0, questionId: "q-p-a1", status: "unanswered" });

  // Metamorphic: the same public question with another key reads the same before an answer.
  const flipped = bankOf(
    BUNDLE().map((q) => ({ ...q, options: q.options.map((o) => ({ ...o, correct: o.id === "d" })) })),
  );
  const storedWith = (bank) => [
    pendingItem(bank, "q-p-a1", 0),
    pendingItem(bank, "q-p-a2", 1, { skippedAt: AT(2), actionKey: key(2), actionHash: hash(2) }),
    pendingItem(bank, "q-p-b1", 2),
  ];
  assert.deepEqual(
    projectSnapshot({ session: sessionRow(), items: storedWith(bank0), bank: bank0, now: NOW }),
    projectSnapshot({ session: sessionRow(), items: storedWith(flipped), bank: flipped, now: NOW }),
  );
  assert.deepEqual(
    projectResultItems(storedWith(bank0), bank0),
    projectResultItems(storedWith(flipped), flipped),
  );
});

test("T7 snapshot: a row stored active and past expires_at is reported expired, with nothing written and no key", () => {
  const items = [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-a2", 1), pend("q-p-b1", 2), pend("q-p-b2", 3)];
  const snapshot = projectSnapshot({
    session: expiredRow({ version: 5 }),
    items,
    bank: without("q-p-b2"),
    now: NOW,
  });
  assert.deepEqual(snapshot, {
    sessionId: SID,
    mode: "practice",
    courseId: "course-one",
    domainId: null,
    filter: "remaining",
    status: "finished",
    finishedReason: "expired",
    sessionVersion: 5,
    expiresAt: "2026-11-30T00:00:00.000Z",
    // As the serving bundle gives them: one pending item is withdrawn, the other two are not.
    counts: { total: 4, answered: 1, correct: 1, skipped: 0, withdrawn: 1, remaining: 2 },
    currentItem: null,
  });
  assert.equal("blocked" in snapshot, false);
  // Blocked or not, an expired one never says blocked.
  const blocked = projectSnapshot({
    session: expiredRow(),
    items: [pend("q-p-a1", 0)],
    bank: without("q-p-a1"),
    now: NOW,
  });
  assert.equal("blocked" in blocked, false);
  assert.equal(blocked.currentItem, null);
  assert.equal(blocked.status, "finished");
  // The summary of it has no finish time and no score: it is not stored.
  const summary = projectSummary({ session: expiredRow(), items, bank: bank0, now: NOW });
  assert.equal(summary.finishedAt, null);
  assert.equal(summary.score, null);
  assert.equal(summary.finishedReason, "expired");
  // The same row is active until the clock passes it, to the millisecond.
  const edge = projectSnapshot({ session: sessionRow({ expiresAt: NOW }), items, bank: bank0, now: NOW });
  assert.equal(edge.status, "active");
  assert.equal(
    projectSnapshot({
      session: sessionRow({ expiresAt: new Date(NOW.getTime() - 1) }),
      items,
      bank: bank0,
      now: NOW,
    }).status,
    "finished",
  );
});

test("T7 snapshot: a session stored finished keeps its stored withdrawn count and its stored score whatever the bundle holds", () => {
  const items = [answeredItem("q-p-a1", 0, "a", 1), pend("q-p-a2", 1), pend("q-p-a3", 2), pend("q-p-b1", 3)];
  const session = finishedRow("ended_by_learner", {
    scoreCorrect: 1,
    scoreDenominator: 3,
    withdrawnCount: 1,
  });
  const snapshot = projectSnapshot({ session, items, bank: bank0, now: NOW });
  assert.deepEqual(snapshot, {
    sessionId: SID,
    mode: "practice",
    courseId: "course-one",
    domainId: null,
    filter: "remaining",
    status: "finished",
    finishedReason: "ended_by_learner",
    sessionVersion: 3,
    expiresAt: "2027-01-05T00:00:00.000Z",
    // The bundle holds all three now, but the stored count is 1: remaining is the other pending items.
    counts: { total: 4, answered: 1, correct: 1, skipped: 0, withdrawn: 1, remaining: 2 },
    currentItem: null,
  });
  // The summary: the snapshot without the current item, plus the stored finish time and score.
  const summary = projectSummary({ session, items, bank: bank0, now: NOW });
  const { currentItem: _none, ...snapshotWithoutCurrent } = snapshot;
  assert.deepEqual(summary, {
    ...snapshotWithoutCurrent,
    finishedAt: "2026-12-09T08:00:00.000Z",
    score: { correct: 1, denominator: 3 },
  });
  assert.equal("currentItem" in summary, false);
  // A later change of the bundle moves no number of the summary, only what the items read.
  for (const bank of [without("q-p-a1", "q-p-a2"), revised("q-p-a2"), rekeyed("q-p-a3"), bareBank(), bank0]) {
    assert.deepEqual(projectSummary({ session, items, bank, now: NOW }), summary);
  }
  assert.deepEqual(
    projectResultItems(items, without("q-p-a2")).map((i) => i.status ?? "answered"),
    ["answered", "withdrawn", "unanswered", "unanswered"],
  );
  // A completed one has nothing pending, so nothing remaining.
  const done = projectSnapshot({
    session: finishedRow("completed", { scoreCorrect: 2, scoreDenominator: 2, withdrawnCount: 0 }),
    items: [answeredItem("q-p-a1", 0, "a", 1), skippedItem("q-p-a2", 1, 2)],
    bank: bank0,
    now: NOW,
  });
  assert.deepEqual(done.counts, {
    total: 2,
    answered: 1,
    correct: 1,
    skipped: 1,
    withdrawn: 0,
    remaining: 0,
  });
  assert.equal(done.finishedReason, "completed");
  assert.equal(done.currentItem, null);
  // The two kinds of read of one stored session agree on its version.
  assert.equal(snapshot.sessionVersion, session.version);
});

test("T7 content change: a stored revision alone, or a stored MAC alone, that is not the bundle's makes the item changed", () => {
  const good = bank0.getQuestion("q-p-a1");
  const halves = [
    { questionRevision: "f".repeat(64) },
    { contentMac: "f".repeat(64) },
    { questionRevision: good.questionRevision.toUpperCase() },
    { questionRevision: good.questionRevision.slice(0, 63) },
    { contentMac: good.contentMac.slice(0, 63) },
  ];
  assert.deepEqual(projectItem(pend("q-p-a1", 0), bank0), {
    position: 0,
    questionId: "q-p-a1",
    status: "unanswered",
  });
  for (const over of halves) {
    const withdrawn = { position: 0, questionId: "q-p-a1", status: "withdrawn", contentChanged: true };
    assert.deepEqual(projectItem(pend("q-p-a1", 0, over), bank0), withdrawn, JSON.stringify(over));
    assert.deepEqual(
      projectItem(answeredItem("q-p-a1", 0, "b", 1, over), bank0),
      {
        position: 0,
        questionId: "q-p-a1",
        selectedOptionId: "b",
        correct: false,
        attemptedAt: A_AT,
        contentChanged: true,
      },
      JSON.stringify(over),
    );
    // The same item is not the current one of its session, and a submit on it is refused.
    const snapshot = projectSnapshot({
      session: sessionRow(),
      items: [pend("q-p-a1", 0, over), pend("q-p-a2", 1)],
      bank: bank0,
      now: NOW,
    });
    assert.equal(snapshot.currentItem.questionId, "q-p-a2");
    assert.equal(snapshot.counts.withdrawn, 1);
  }
});

test("T7 content change: two bundles alternating and the content restored read the same item the same way", () => {
  const item = pend("q-p-a1", 0);
  const read = (bank) => projectItem(item, bank);
  const gone = without("q-p-a1");
  const sequence = [bank0, gone, bank0, revised("q-p-a1"), bank0, rekeyed("q-p-a1"), bank0].map(read);
  const unanswered = { position: 0, questionId: "q-p-a1", status: "unanswered" };
  const withdrawn = { position: 0, questionId: "q-p-a1", status: "withdrawn", contentChanged: true };
  assert.deepEqual(sequence, [
    unanswered,
    withdrawn,
    unanswered,
    withdrawn,
    unanswered,
    withdrawn,
    unanswered,
  ]);
  // A bundle that holds the question again with the same content makes it available again, key and all.
  assert.equal(
    projectSnapshot({ session: sessionRow(), items: [item], bank: bankOf(BUNDLE()), now: NOW }).currentItem
      .questionId,
    "q-p-a1",
  );
});

test("T7 counts: a skipped item whose question later changed or went is still a skipped one, in every count, in the completion and in the score", () => {
  /** @type {Array<[string, any]>} */
  const variants = [
    ["edited", revised("q-p-a1")],
    ["re-keyed", rekeyed("q-p-a1")],
    ["withdrawn", without("q-p-a1")],
  ];
  const skippedFirst = () => [skippedItem("q-p-a1", 0, 1), pend("q-p-a2", 1), pend("q-p-b1", 2)];
  for (const [name, bank] of variants) {
    // The snapshot: the skipped item is skipped, it is not withdrawn and it is not remaining.
    const snapshot = projectSnapshot({ session: sessionRow(), items: skippedFirst(), bank, now: NOW });
    assert.deepEqual(
      snapshot.counts,
      { total: 3, answered: 0, correct: 0, skipped: 1, withdrawn: 0, remaining: 2 },
      name,
    );
    assert.equal(snapshot.currentItem.position, 1, name);
    assert.equal("blocked" in snapshot, false, name);
    // A session stored finished keeps its stored withdrawn count; the skipped item adds to none of the rest.
    const stored = projectSnapshot({
      session: finishedRow("ended_by_learner", { scoreDenominator: 3 }),
      items: skippedFirst(),
      bank,
      now: NOW,
    });
    assert.deepEqual(
      stored.counts,
      { total: 3, answered: 0, correct: 0, skipped: 1, withdrawn: 0, remaining: 2 },
      name,
    );
    // The item itself still reads as the table says: skipped, and changed.
    assert.deepEqual(
      projectItem(skippedFirst()[0], bank),
      { position: 0, questionId: "q-p-a1", status: "skipped", contentChanged: true },
      name,
    );
    // A finish ends it by the learner's choice, and the skipped item stays in the denominator.
    assert.deepEqual(
      finish({ items: skippedFirst(), bank }).effect.session.score,
      { correct: 0, denominator: 3, withdrawn: 0 },
      name,
    );
    assert.equal(
      finish({ items: skippedFirst(), bank }).effect.session.finishedReason,
      "ended_by_learner",
      name,
    );
    // The last pending item completes the session, however the skipped one has changed: right, wrong or skipped.
    const last = [skippedItem("q-p-a1", 0, 1), answeredItem("q-p-a2", 1, "b", 2), pend("q-p-b1", 2)];
    const request = (over) =>
      submitReq({ questionId: "q-p-b1", questionRevision: REV("q-p-b1"), optionId: "d", ...over });
    /** @type {Array<[any, number]>} */
    const finals = [
      [request({}), 2],
      [request({ optionId: "a" }), 1],
      [request({ action: "skip", optionId: null }), 1],
    ];
    for (const [req, correct] of finals) {
      const done = submit({ items: last, bank, request: req });
      assert.equal(done.ok, true, name);
      assert.deepEqual(
        done.effect.session,
        {
          status: "finished",
          finishedReason: "completed",
          version: 4,
          expiresAt: new Date("2027-01-09T12:00:00.000Z"),
          finishedAt: NOW,
          score: { correct, denominator: 3, withdrawn: 0 },
        },
        name,
      );
    }
    // An answer that leaves a pending item stays active, whatever the skipped item is.
    assert.equal(
      submit({
        items: skippedFirst(),
        bank,
        request: request({ questionId: "q-p-a2", questionRevision: REV("q-p-a2"), optionId: "b" }),
      }).effect.session.status,
      "active",
      name,
    );
  }
  // Blocked: the pending item is withdrawn too, and a skipped item that is gone is not an available one.
  const both = without("q-p-a1", "q-p-a2");
  const items = [skippedItem("q-p-a1", 0, 1), pend("q-p-a2", 1)];
  const blocked = projectSnapshot({ session: sessionRow(), items, bank: both, now: NOW });
  assert.equal(blocked.blocked, "all_remaining_withdrawn");
  assert.equal(blocked.currentItem, null);
  assert.deepEqual(blocked.counts, {
    total: 2,
    answered: 0,
    correct: 0,
    skipped: 1,
    withdrawn: 1,
    remaining: 0,
  });
  const exit = finish({ items, bank: both }).effect.session;
  assert.equal(exit.finishedReason, "content_unavailable");
  assert.deepEqual(exit.score, { correct: 0, denominator: 1, withdrawn: 1 });
  // And with an available skipped item in front of the same withdrawn pending one.
  const kept = projectSnapshot({ session: sessionRow(), items, bank: without("q-p-a2"), now: NOW });
  assert.equal(kept.blocked, "all_remaining_withdrawn");
  assert.deepEqual(kept.counts, {
    total: 2,
    answered: 0,
    correct: 0,
    skipped: 1,
    withdrawn: 1,
    remaining: 0,
  });
});

const BIG_BUNDLE = () =>
  Array.from({ length: 12 }, (_, n) => question(`q-p-c${String(n).padStart(2, "0")}`, "domain-1"));
const BIG = bankOf(BIG_BUNDLE());
const bigId = (n) => `q-p-c${String(n).padStart(2, "0")}`;
/** @returns {any} */
const bigItem = (bank, n, over = {}) => pendingItem(bank, bigId(n), n, over);
/** @returns {any} */
const bigAnswered = (bank, n) =>
  bigItem(bank, n, {
    selectedOptionId: "a",
    correct: true,
    attemptedAt: AT(1),
    // Not key(9), which the default submit sends.
    actionKey: key(n + 20),
    actionHash: hash(n % 10),
  });

test("T7 positions: items are read in numeric position order, with ten or more of them (a session has up to 50)", () => {
  // Positions 2, 3, 10 and 11 are pending, the rest answered, and the list comes in no order.
  const pending = new Set([2, 3, 10, 11]);
  const items = Array.from({ length: 12 }, (_, n) =>
    pending.has(n) ? bigItem(BIG, n) : bigAnswered(BIG, n),
  );
  const scrambled = [11, 3, 10, 0, 7, 2, 9, 1, 5, 4, 8, 6].map((n) => items[n]);
  const read = (bank, list = scrambled) =>
    projectSnapshot({ session: sessionRow(), items: list, bank, now: NOW });
  const snapshot = read(BIG);
  assert.equal(snapshot.currentItem.position, 2);
  assert.equal(snapshot.currentItem.questionId, "q-p-c02");
  assert.deepEqual(snapshot.counts, {
    total: 12,
    answered: 8,
    correct: 8,
    skipped: 0,
    withdrawn: 0,
    remaining: 4,
  });
  assert.deepEqual(
    projectResultItems(scrambled, BIG).map((item) => item.position),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
  // The current item moves on in numeric order as the lowest pending ones are withdrawn: 2, then 3, then 10, then 11.
  const gone = (...ids) => bankOf(BIG_BUNDLE().filter((q) => !ids.includes(q.id)));
  assert.equal(read(gone("q-p-c02")).currentItem.position, 3);
  assert.equal(read(gone("q-p-c02", "q-p-c03")).currentItem.position, 10);
  assert.equal(read(gone("q-p-c02", "q-p-c03", "q-p-c10")).currentItem.position, 11);
  // A submit names the current item, which is the lowest position and not the first in the text order (10, 11, 2, 3).
  const named = (bank, n) =>
    submitReq({ questionId: bigId(n), questionRevision: bank.getQuestion(bigId(n)).questionRevision });
  assert.equal(submit({ items: scrambled, bank: BIG, request: named(BIG, 2) }).effect.position, 2);
  for (const n of [3, 10, 11]) {
    assertRefusal(submit({ items: scrambled, bank: BIG, request: named(BIG, n) }), "stale_item");
  }
  // The same by position in the stored order of the list, however it is handed over.
  assert.deepEqual(
    projectResultItems([...scrambled].reverse(), BIG).map((item) => item.position),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
});

// ----------------------------------------------------------------- T8: selection

/** [0, 1) values that leave every Fisher-Yates draw at the top: nothing moves. */
const KEEP = () => 0.999999;
/** A scripted random source. */
const scripted = (values) => {
  let n = 0;
  return () => {
    assert.ok(n < values.length, "the plan drew more values than the test scripted");
    return values[n++];
  };
};
const QUOTA = { sessions: 0, items: 0 };
const plan = (over = {}) =>
  planNewSession({
    bank: bank0,
    request: startReq(),
    channel: "web",
    quota: QUOTA,
    latestAttempts: [],
    now: NOW,
    random: KEEP,
    persistExpiry: false,
    ...over,
  });
const row = (questionId, correct) => ({ questionId, correct, attemptedAt: AT(1) });
// a1 and b3 never attempted, a2 and b1 latest correct, a3 and b2 latest incorrect.
const ATTEMPTS = () => [row("q-p-a2", true), row("q-p-a3", false), row("q-p-b1", true), row("q-p-b2", false)];
const ids = (result) => result.items.map((i) => i.questionId);

test("T8 filters: all, remaining and mistakes select what the design says, never-attempted questions first", () => {
  assert.deepEqual(ids(plan({ latestAttempts: ATTEMPTS(), request: startReq({ filter: "all" }) })), [
    "q-p-a1",
    "q-p-b3",
    "q-p-a2",
    "q-p-a3",
    "q-p-b1",
    "q-p-b2",
  ]);
  assert.deepEqual(ids(plan({ latestAttempts: ATTEMPTS() })), ["q-p-a1", "q-p-b3", "q-p-a3", "q-p-b2"]);
  assert.deepEqual(ids(plan({ latestAttempts: ATTEMPTS(), request: startReq({ filter: "remaining" }) })), [
    "q-p-a1",
    "q-p-b3",
    "q-p-a3",
    "q-p-b2",
  ]);
  assert.deepEqual(ids(plan({ latestAttempts: ATTEMPTS(), request: startReq({ filter: "mistakes" }) })), [
    "q-p-a3",
    "q-p-b2",
  ]);
  // With no history `remaining` and `all` are the whole course, in bundle order, and mistakes is empty.
  const whole = ["q-p-a1", "q-p-a2", "q-p-a3", "q-p-b1", "q-p-b2", "q-p-b3"];
  assert.deepEqual(ids(plan({ request: startReq({ filter: "all" }) })), whole);
  assert.deepEqual(ids(plan({ request: startReq({ filter: "remaining" }) })), whole);
  assertRefusal(plan({ request: startReq({ filter: "mistakes" }) }), "no_eligible_questions");
  // A learner who has answered everything correctly has nothing remaining and no mistakes, and still has `all`.
  const allRight = whole.map((id) => row(id, true));
  assertRefusal(plan({ latestAttempts: allRight }), "no_eligible_questions");
  assertRefusal(
    plan({ latestAttempts: allRight, request: startReq({ filter: "mistakes" }) }),
    "no_eligible_questions",
  );
  assert.deepEqual(ids(plan({ latestAttempts: allRight, request: startReq({ filter: "all" }) })), whole);
  // Answered everything wrong: everything is remaining and everything is a mistake, none is unseen.
  const allWrong = whole.map((id) => row(id, false));
  assert.deepEqual(ids(plan({ latestAttempts: allWrong })), whole);
  assert.deepEqual(ids(plan({ latestAttempts: allWrong, request: startReq({ filter: "mistakes" }) })), whole);
  // Attempts at questions that are not candidates (another course, or none at all) change nothing.
  assert.deepEqual(
    ids(plan({ latestAttempts: [...ATTEMPTS(), row("q-elsewhere", false), row("q-gone", true)] })),
    ["q-p-a1", "q-p-b3", "q-p-a3", "q-p-b2"],
  );
  // The default filter and size are `remaining` and 10.
  assert.equal(plan({ latestAttempts: ATTEMPTS() }).request.filter, "remaining");
  assert.equal(plan({ latestAttempts: ATTEMPTS() }).request.size, 10);
});

test("T8 domain filter (D13): only the questions of the named domain, and a domain the course does not list is refused", () => {
  assert.deepEqual(ids(plan({ request: startReq({ domainId: "domain-1" }) })), [
    "q-p-a1",
    "q-p-a2",
    "q-p-a3",
  ]);
  assert.deepEqual(ids(plan({ request: startReq({ domainId: "domain-2" }) })), [
    "q-p-b1",
    "q-p-b2",
    "q-p-b3",
  ]);
  assert.deepEqual(ids(plan({ request: startReq({ domainId: null }) })).length, 6);
  // The filter applies inside the domain.
  assert.deepEqual(
    ids(
      plan({ latestAttempts: ATTEMPTS(), request: startReq({ domainId: "domain-2", filter: "mistakes" }) }),
    ),
    ["q-p-b2"],
  );
  assert.deepEqual(ids(plan({ latestAttempts: ATTEMPTS(), request: startReq({ domainId: "domain-1" }) })), [
    "q-p-a1",
    "q-p-a3",
  ]);
  assert.equal(plan({ request: startReq({ domainId: "domain-2" }) }).session.domainId, "domain-2");
  // Listed with nothing eligible is one answer, not listed is another.
  assertRefusal(plan({ request: startReq({ courseId: "course-two" }) }), "no_eligible_questions");
  assertRefusal(
    plan({ request: startReq({ courseId: "course-two", domainId: "domain-1" }) }),
    "no_eligible_questions",
  );
  const unlisted = [
    startReq({ courseId: "course-three" }),
    startReq({ courseId: "course-one", domainId: "domain-3" }),
    startReq({ courseId: "course-two", domainId: "domain-2" }),
    startReq({ courseId: "COURSE-ONE" }),
  ];
  // The refusal names what is not listed: the course, or else the domain of a listed course.
  const unlistedField = ["courseId", "domainId", "domainId", "courseId"];
  unlisted.forEach((request, n) => {
    const refusal = plan({ request });
    assertRefusal(refusal, "invalid_input");
    assert.equal(refusal.detail, unlistedField[n], JSON.stringify(request));
  });
  assert.deepEqual(checkCourseAndDomain(bank0, "course-one", null), { ok: true });
  assert.deepEqual(checkCourseAndDomain(bank0, "course-one", "domain-2"), { ok: true });
  assert.deepEqual(checkCourseAndDomain(bank0, "course-two", "domain-1"), { ok: true });
  assertRefusal(checkCourseAndDomain(bank0, "course-three", null), "invalid_input");
  assertRefusal(checkCourseAndDomain(bank0, "course-two", "domain-2"), "invalid_input");
  assert.equal(checkCourseAndDomain(bank0, "course-three", null).detail, "courseId");
  assert.equal(checkCourseAndDomain(bank0, "course-three", "domain-1").detail, "domainId");
  assert.equal(checkCourseAndDomain(bank0, "course-two", "domain-2").detail, "domainId");
  // The bank of a course with no eligible question at all reports them the same way.
  assertRefusal(plan({ bank: bareBank() }), "no_eligible_questions");
});

test("T8 history: one row per question is the latest attempt, and a log that is not that is not an empty history", () => {
  assert.equal(plan({ latestAttempts: [] }).ok, true);
  for (const latestAttempts of [
    undefined,
    null,
    "[]",
    {},
    [null],
    [{ questionId: "q-p-a1" }],
    [{ questionId: "q-p-a1", correct: "yes", attemptedAt: AT(1) }],
    [{ questionId: 7, correct: true, attemptedAt: AT(1) }],
    [{ questionId: "q-p-a1", correct: true, attemptedAt: "not a date" }],
    [row("q-p-a1", true), { questionId: "q-p-a2", correct: true }],
    // Two rows for one question: which is the latest is the store's rule, and the policy will not choose.
    [row("q-p-a1", true), row("q-p-a1", false)],
    [row("q-p-a1", false), row("q-p-a1", false)],
  ]) {
    const refusal = plan({ latestAttempts });
    assertRefusal(refusal, "temporarily_unavailable");
    assert.equal(typeof refusal.detail, "string");
  }
  // Strings and Dates are both attempt times.
  assert.equal(
    plan({
      latestAttempts: [{ questionId: "q-p-a1", correct: false, attemptedAt: "2026-12-01T10:00:00.000Z" }],
    }).ok,
    true,
  );
});

test("T8 order: each group is shuffled, never-attempted first; the shuffle is Fisher-Yates over the scripted draws", () => {
  // Draw 0 every time: [a1, b3] -> [b3, a1]; [a2, a3, b1, b2] -> [a3, b1, b2, a2] (worked out by hand);
  // then each item's options a,b,c,d -> b,c,d,a.
  const zero = plan({
    request: startReq({ filter: "all" }),
    latestAttempts: ATTEMPTS(),
    random: scripted(Array(1 + 3 + 6 * 3).fill(0)),
  });
  assert.deepEqual(ids(zero), ["q-p-b3", "q-p-a1", "q-p-a3", "q-p-b1", "q-p-b2", "q-p-a2"]);
  assert.ok(zero.items.every((i) => i.optionOrder.join("") === "bcda"));
  // The identity draw keeps bundle order within each group and a,b,c,d for the options.
  const keep = plan({ request: startReq({ filter: "all" }), latestAttempts: ATTEMPTS() });
  assert.deepEqual(ids(keep), ["q-p-a1", "q-p-b3", "q-p-a2", "q-p-a3", "q-p-b1", "q-p-b2"]);
  assert.ok(keep.items.every((i) => i.optionOrder.join("") === "abcd"));

  // Whatever the draws, the never-attempted ones are first and the plan is a permutation of the selection.
  for (let seed = 1; seed <= 40; seed += 1) {
    let state = seed * 2654435761;
    const random = () => {
      state = (state * 1103515245 + 12345) % 2147483648;
      return state / 2147483648;
    };
    const result = plan({ request: startReq({ filter: "all" }), latestAttempts: ATTEMPTS(), random });
    assert.deepEqual(ids(result).slice(0, 2).sort(), ["q-p-a1", "q-p-b3"], `seed ${seed}`);
    assert.deepEqual(
      [...ids(result)].sort(),
      ["q-p-a1", "q-p-a2", "q-p-a3", "q-p-b1", "q-p-b2", "q-p-b3"],
      `seed ${seed}`,
    );
    for (const item of result.items)
      assert.deepEqual([...item.optionOrder].sort(), ["a", "b", "c", "d"], `seed ${seed}`);
  }
  // The same source gives the same plan; the default source is Math.random and still gives a valid one.
  const again = (seed) => {
    let s = seed;
    return () => (s = (s * 16807) % 2147483647) / 2147483647;
  };
  assert.deepEqual(plan({ random: again(7) }), plan({ random: again(7) }));
  const unseeded = planNewSession({
    bank: bank0,
    request: startReq(),
    channel: "web",
    quota: QUOTA,
    latestAttempts: [],
    now: NOW,
    persistExpiry: false,
  });
  assert.equal(unseeded.ok, true);
  assert.equal(unseeded.items.length, 6);
});

test("T8 shuffle: every permutation is reachable once, a draw out of range throws, the input is untouched", () => {
  // n = 3: the draws for i = 2 and i = 1 choose j in {0,1,2} and {0,1}: six combinations, six permutations.
  const seen = new Set();
  for (const j2 of [0, 1, 2]) {
    for (const j1 of [0, 1]) {
      const out = shuffle(["x", "y", "z"], scripted([(j2 + 0.5) / 3, (j1 + 0.5) / 2]));
      seen.add(out.join(""));
    }
  }
  assert.deepEqual([...seen].sort(), ["xyz", "xzy", "yxz", "yzx", "zxy", "zyx"]);
  // Exactly the draws a list of n needs: n - 1 of them.
  assert.deepEqual(shuffle([], scripted([])), []);
  assert.deepEqual(shuffle(["only"], scripted([])), ["only"]);
  assert.deepEqual(shuffle(["p", "q"], scripted([0])), ["q", "p"]);
  assert.deepEqual(shuffle(["p", "q"], scripted([0.5])), ["p", "q"]);
  const input = ["p", "q", "r", "s"];
  const out = shuffle(input, scripted([0, 0, 0]));
  assert.deepEqual(out, ["q", "r", "s", "p"]);
  assert.deepEqual(input, ["p", "q", "r", "s"]);
  assert.deepEqual(shuffle(input, KEEP), input);
  // Draws that are not in [0, 1) would corrupt the permutation silently.
  for (const bad of [1, 1.5, -0.1, NaN, Infinity, "0.5", null, undefined, {}]) {
    assert.throws(() => shuffle(["p", "q"], () => bad), TypeError, String(bad));
  }
  assert.deepEqual(
    shuffle(["p", "q"], () => 0),
    ["q", "p"],
  );
  assert.deepEqual(
    shuffle(["p", "q"], () => 0.9999999999999999),
    ["p", "q"],
  );
});

test("T8 size: a session has min(requested, selected) items, taken from the front of the order", () => {
  const all = (size) => ids(plan({ request: startReq({ filter: "all", size }), latestAttempts: ATTEMPTS() }));
  assert.deepEqual(all(1), ["q-p-a1"]);
  assert.deepEqual(all(3), ["q-p-a1", "q-p-b3", "q-p-a2"]);
  assert.deepEqual(all(5).length, 5);
  assert.deepEqual(all(6).length, 6);
  assert.deepEqual(all(7).length, 6);
  assert.deepEqual(all(50).length, 6);
  assert.equal(plan({ latestAttempts: ATTEMPTS() }).items.length, 4);
  // The positions run from 0 in the order of the session, and each item carries what the store keeps.
  const result = plan({ request: startReq({ size: 3 }) });
  assert.deepEqual(
    result.items.map((i) => i.position),
    [0, 1, 2],
  );
  for (const item of result.items) {
    const entry = bank0.getQuestion(item.questionId);
    assert.deepEqual(Object.keys(item).sort(), [
      "contentMac",
      "optionOrder",
      "position",
      "questionId",
      "questionRevision",
    ]);
    assert.equal(item.questionRevision, entry.questionRevision);
    assert.equal(item.contentMac, entry.contentMac);
  }
  // A size outside the bounds is refused here too, before anything is selected.
  for (const size of [0, 51, -1]) assertRefusal(plan({ request: startReq({ size }) }), "invalid_input");
  assert.equal(plan({ request: startReq({ size: 50 }) }).items.length, 6);
  assert.equal(plan({ request: startReq({ size: 1 }) }).items.length, 1);
});

test("T8 plan: the new session is active at version 1 for 30 days, and the quota moves by one session and its items", () => {
  const result = plan({ request: startReq({ size: 4, domainId: "domain-1", filter: "all" }) });
  assert.equal(result.ok, true);
  assert.deepEqual(result.session, {
    mode: "practice",
    courseId: "course-one",
    domainId: "domain-1",
    filter: "all",
    status: "active",
    version: 1,
    expiresAt: new Date("2027-01-09T12:00:00.000Z"),
  });
  assert.deepEqual(result.quotaDelta, { sessions: 1, items: 3 });
  assert.equal(result.bankVersion, bank0.bankVersion);
  assert.match(result.bankVersion, /^[0-9a-f]{64}$/);
  assert.deepEqual(result.request, {
    ...startReq(),
    mode: "practice",
    filter: "all",
    size: 4,
    domainId: "domain-1",
    replace: null,
  });
  // A replacing start is a new session with new items like any other.
  const replacing = plan({
    request: startReq({ size: 4, replace: { sessionId: SID, expectedSessionVersion: 3 } }),
  });
  assert.deepEqual(replacing.quotaDelta, { sessions: 1, items: 4 });
  assert.equal(replacing.session.version, 1);
  assertRefusal(
    plan({
      request: startReq({ replace: { sessionId: SID, expectedSessionVersion: 3 } }),
      quota: { sessions: 40, items: 0 },
    }),
    "daily_limit_reached",
  );
});

// --------------------------------------------------- T8: cap arithmetic per channel

/**
 * The caps as the design states them (D7: 20 sessions and 200 items a day on
 * the MCP channel; D12: 40 and 1,000 on the web), and each one with a used
 * count one under, at and one over what the new session would reach.
 */
test("T8 caps (D12, D7): the ceilings of each channel are the design's numbers", () => {
  assert.deepEqual(JSON.parse(JSON.stringify(policy.DAILY_CAPS)), {
    web: { sessions: 40, items: 1000 },
    mcp: { sessions: 20, items: 200 },
  });
  assert.ok(
    Object.isFrozen(policy.DAILY_CAPS) &&
      Object.isFrozen(policy.DAILY_CAPS.web) &&
      Object.isFrozen(policy.DAILY_CAPS.mcp),
  );
});

test("T8 caps: the daily session cap, each channel's value at n-1, n and n+1", () => {
  const cases = [
    // [channel, sessions used today, allowed]; the used count is what the learner has already started.
    ["web", 38, true],
    ["web", 39, true],
    ["web", 40, false],
    ["web", 41, false],
    ["web", 0, true],
    ["mcp", 18, true],
    ["mcp", 19, true],
    ["mcp", 20, false],
    ["mcp", 21, false],
    ["mcp", 0, true],
  ];
  for (const [channel, sessions, allowed] of cases) {
    // The items used do not matter to the session cap.
    for (const items of [0, 5000]) {
      const result = checkDailySessionCap(channel, { sessions, items });
      if (allowed) assert.deepEqual(result, { ok: true }, `${channel} ${sessions}`);
      else assertRefusal(result, "daily_limit_reached");
    }
  }
  // The two channels are counted apart: 25 sessions is fine on the web and over the cap on mcp.
  assert.deepEqual(checkDailySessionCap("web", { sessions: 25, items: 0 }), { ok: true });
  assertRefusal(checkDailySessionCap("mcp", { sessions: 25, items: 0 }), "daily_limit_reached");
});

test("T8 caps: the daily item cap, each channel's value at n-1, n and n+1 for the size of the session", () => {
  const cases = [
    // [channel, items used, items the session would add, allowed]
    ["web", 998, 1, true],
    ["web", 999, 1, true],
    ["web", 1000, 1, false],
    ["web", 1001, 1, false],
    ["web", 989, 10, true],
    ["web", 990, 10, true],
    ["web", 991, 10, false],
    ["web", 949, 50, true],
    ["web", 950, 50, true],
    ["web", 951, 50, false],
    ["mcp", 198, 1, true],
    ["mcp", 199, 1, true],
    ["mcp", 200, 1, false],
    ["mcp", 201, 1, false],
    ["mcp", 189, 10, true],
    ["mcp", 190, 10, true],
    ["mcp", 191, 10, false],
    ["mcp", 149, 50, true],
    ["mcp", 150, 50, true],
    ["mcp", 151, 50, false],
    ["web", 0, 50, true],
    ["mcp", 0, 50, true],
  ];
  for (const [channel, items, count, allowed] of cases) {
    // The sessions used do not matter to the item cap.
    for (const sessions of [0, 39]) {
      const result = checkDailyItemCap(channel, { sessions, items }, count);
      if (allowed) assert.deepEqual(result, { ok: true }, `${channel} ${items}+${count}`);
      else assertRefusal(result, "daily_limit_reached");
    }
  }
  // The same count is fine on the web and over the cap on mcp.
  assert.deepEqual(checkDailyItemCap("web", { sessions: 0, items: 500 }, 10), { ok: true });
  assertRefusal(checkDailyItemCap("mcp", { sessions: 0, items: 500 }, 10), "daily_limit_reached");
});

test("T8 caps: through a start the session is refused whole, never shortened, and the order of the checks is the design's", () => {
  const on = (channel, quota, over = {}) => plan({ channel, quota, ...over });
  // Items: 6 eligible and a size of 10 is 6 items; at 994 used that is 1000 and fits, at 995 it does not, and it is not cut to 5.
  assert.equal(on("web", { sessions: 0, items: 994 }).items.length, 6);
  assertRefusal(on("web", { sessions: 0, items: 995 }), "daily_limit_reached");
  assert.equal(on("mcp", { sessions: 0, items: 194 }).items.length, 6);
  assertRefusal(on("mcp", { sessions: 0, items: 195 }), "daily_limit_reached");
  // The count is the number of items the session would have, so a smaller size fits where a larger one does not.
  assert.equal(on("web", { sessions: 0, items: 995 }, { request: startReq({ size: 5 }) }).items.length, 5);
  assertRefusal(
    on("web", { sessions: 0, items: 995 }, { request: startReq({ size: 6 }) }),
    "daily_limit_reached",
  );
  // Sessions at the cap: refused, and the item count is not looked at.
  assert.equal(on("web", { sessions: 39, items: 0 }).ok, true);
  assertRefusal(on("web", { sessions: 40, items: 0 }), "daily_limit_reached");
  assert.equal(on("mcp", { sessions: 19, items: 0 }).ok, true);
  assertRefusal(on("mcp", { sessions: 20, items: 0 }), "daily_limit_reached");

  // The session cap is judged before the selection, the item cap after it.
  assertRefusal(
    on("web", { sessions: 40, items: 0 }, { request: startReq({ courseId: "course-two" }) }),
    "daily_limit_reached",
  );
  assertRefusal(
    on("web", { sessions: 0, items: 1000 }, { request: startReq({ courseId: "course-two" }) }),
    "no_eligible_questions",
  );
  assertRefusal(
    on("web", { sessions: 0, items: 1000 }, { request: startReq({ filter: "mistakes" }) }),
    "no_eligible_questions",
  );
  assertRefusal(
    on("web", { sessions: 40, items: 1000 }, { request: startReq({ filter: "mistakes" }) }),
    "daily_limit_reached",
  );
  // Input, mode and size outrank the caps; the catalogue check outranks them too.
  assertRefusal(
    on("web", { sessions: 40, items: 1000 }, { request: startReq({ size: 51 }) }),
    "invalid_input",
  );
  assertRefusal(
    on("web", { sessions: 40, items: 1000 }, { request: startReq({ mode: "mock_exam" }) }),
    "mode_not_available",
  );
  assertRefusal(
    on("web", { sessions: 40, items: 1000 }, { request: startReq({ courseId: "course-three" }) }),
    "invalid_input",
  );
  assertRefusal(
    on(
      "web",
      { sessions: 40, items: 1000 },
      { request: startReq({ courseId: "course-one", domainId: "domain-9" }) },
    ),
    "invalid_input",
  );
  // The history is read only after the session cap: an unreadable one does not hide a cap that is reached.
  assertRefusal(on("web", { sessions: 40, items: 0 }, { latestAttempts: undefined }), "daily_limit_reached");
  assertRefusal(
    on("web", { sessions: 0, items: 0 }, { latestAttempts: undefined }),
    "temporarily_unavailable",
  );
});

test("T1 start: the expiry that a start found is committed with every refusal of the plan that follows, and with the creation", () => {
  // The start meets the learner's expired active session: it is stored first, then the plan is made.
  const found = start({ active: expiredRow() });
  assert.equal(found.kind, "create");
  assert.equal(found.persistExpiry, true);
  const planAfter = (over = {}) => plan({ persistExpiry: found.persistExpiry, ...over });

  // Each refusal that comes after the active session was read commits the expiry (line 13) and creates nothing.
  /** @type {Array<[string, any, string]>} */
  const after = [
    ["a course that is not listed", { request: startReq({ courseId: "course-three" }) }, "invalid_input"],
    ["a domain that is not listed", { request: startReq({ domainId: "domain-3" }) }, "invalid_input"],
    ["the session cap on the web", { quota: { sessions: 40, items: 0 } }, "daily_limit_reached"],
    ["the session cap on mcp", { channel: "mcp", quota: { sessions: 20, items: 0 } }, "daily_limit_reached"],
    ["nothing to select", { request: startReq({ filter: "mistakes" }) }, "no_eligible_questions"],
    ["a course with no question", { request: startReq({ courseId: "course-two" }) }, "no_eligible_questions"],
    ["the item cap on the web", { quota: { sessions: 0, items: 995 } }, "daily_limit_reached"],
    ["the item cap on mcp", { channel: "mcp", quota: { sessions: 0, items: 195 } }, "daily_limit_reached"],
  ];
  for (const [name, over, code] of after) {
    const refusal = planAfter(over);
    assert.equal(refusal.ok, false, name);
    assert.equal(refusal.code, code, name);
    assert.equal(refusal.persistExpiry, true, `${name}: persistExpiry`);
    assert.equal(refusal.withSnapshot, false, name);
    // With no expired session found, the same refusal stores nothing.
    assertRefusal(plan(over), code);
    assertRefusal(plan({ ...over, persistExpiry: false }), code);
  }
  // The write that creates the session says so as well, so the store reads one object for both.
  const created = planAfter();
  assert.equal(created.ok, true);
  assert.equal(created.persistExpiry, true);
  assert.equal(plan().persistExpiry, false);

  // What is refused before the active session is read stores nothing, and so does a read that failed
  // (that transaction aborts), whatever flag the plan is handed.
  /** @type {Array<[string, any, string]>} */
  const unflagged = [
    ["a size out of bounds", { request: startReq({ size: 51 }) }, "invalid_input"],
    ["a mode that is not implemented", { request: startReq({ mode: "mock_exam" }) }, "mode_not_available"],
    ["a request that is no start", { request: { courseId: "course-one" } }, "invalid_input"],
    ["a quota that was not read", { quota: undefined }, "temporarily_unavailable"],
    ["attempts that were not read", { latestAttempts: undefined }, "temporarily_unavailable"],
    [
      "attempts with a question twice",
      { latestAttempts: [row("q-p-a1", true), row("q-p-a1", false)] },
      "temporarily_unavailable",
    ],
  ];
  for (const [name, over, code] of unflagged) {
    const refusal = planAfter(over);
    assert.equal(refusal.code, code, name);
    assert.equal(refusal.persistExpiry, false, `${name}: persistExpiry`);
  }

  // A replacing start ends the active session as `replaced` and stores no expiry: nothing to commit.
  const replacing = start({
    request: startReq({ replace: { sessionId: SID, expectedSessionVersion: 3 } }),
    active: sessionRow(),
    target: sessionRow(),
  });
  assert.equal(replacing.persistExpiry, false);
  assertRefusal(
    plan({ persistExpiry: replacing.persistExpiry, quota: { sessions: 40, items: 0 } }),
    "daily_limit_reached",
  );
  // The flag is a boolean that the caller read from a decision: anything else is a wrong call, and so is
  // leaving it out, which is not the same as having read `false` (an expired session would stay stored active
  // and a second one would be created beside it).
  for (const bad of ["true", "false", 1, 0, null, undefined, NaN, {}, []]) {
    assert.throws(
      () => plan({ persistExpiry: bad }),
      (err) => err instanceof TypeError && /persistExpiry must be a boolean/.test(err.message),
      String(bad),
    );
  }
  assert.throws(
    () =>
      planNewSession({
        bank: bank0,
        request: startReq(),
        channel: "web",
        quota: QUOTA,
        latestAttempts: [],
        now: NOW,
      }),
    (err) => err instanceof TypeError && /persistExpiry must be a boolean/.test(err.message),
  );
  // A wrong call is reported before the request or the quota is looked at, so that no refusal hides it.
  for (const over of [{ request: null }, { request: startReq({ size: 99 }) }, { quota: undefined }]) {
    assert.throws(
      () =>
        planNewSession({
          bank: bank0,
          request: startReq(),
          channel: "web",
          quota: QUOTA,
          latestAttempts: [],
          now: NOW,
          ...over,
        }),
      TypeError,
    );
  }
  assert.equal(plan({ persistExpiry: true }).persistExpiry, true);
  assert.equal(plan({ persistExpiry: false }).persistExpiry, false);
});

test("T8 caps: a count that was not read is not zero", () => {
  for (const quota of [
    undefined,
    null,
    {},
    { sessions: 0 },
    { items: 0 },
    { sessions: -1, items: 0 },
    { sessions: 0, items: -1 },
    { sessions: "3", items: 0 },
    { sessions: 3, items: "0" },
    { sessions: 1.5, items: 0 },
    { sessions: NaN, items: 0 },
    { sessions: Infinity, items: 0 },
    [0, 0],
    0,
  ]) {
    assertRefusal(checkDailySessionCap("web", quota), "temporarily_unavailable");
    assertRefusal(checkDailyItemCap("web", quota, 1), "temporarily_unavailable");
    assertRefusal(plan({ quota }), "temporarily_unavailable");
  }
  // Including the names that every object has: a channel is one of the two, not a property of the table.
  for (const channel of [
    undefined,
    null,
    "",
    "WEB",
    "mobile",
    "web ",
    1,
    "toString",
    "constructor",
    "__proto__",
    "hasOwnProperty",
    "valueOf",
  ]) {
    assert.throws(() => checkDailySessionCap(channel, QUOTA), TypeError);
    assert.throws(() => checkDailyItemCap(channel, QUOTA, 1), TypeError);
    assert.throws(() => plan({ channel }), TypeError);
  }
  for (const count of [0, -1, 1.5, NaN, "3", undefined])
    assert.throws(() => checkDailyItemCap("web", QUOTA, count), TypeError);
});

test("T8 caps: the quota day is the UTC day of the write", () => {
  assert.equal(utcDay(new Date("2026-12-10T23:59:59.999Z")), "2026-12-10");
  assert.equal(utcDay(new Date("2026-12-11T00:00:00.000Z")), "2026-12-11");
  assert.equal(utcDay(new Date("2026-12-10T00:00:00.000Z")), "2026-12-10");
  assert.equal(utcDay(new Date("2026-12-10T23:30:00-05:00")), "2026-12-11");
  assert.equal(utcDay(new Date("2027-01-01T00:30:00+02:00")), "2026-12-31");
  assert.equal(utcDay(new Date("2028-02-29T12:00:00Z")), "2028-02-29");
});

// ---------------------------- round 3: partial comparisons, columns, orders of checks

/** The six questions of the fixture bank, in the order that the lists below take them. */
const SIX = ["q-p-a1", "q-p-a2", "q-p-a3", "q-p-b1", "q-p-b2", "q-p-b3"];
/** `n` pending items at positions 0, stride, 2 * stride and so on. */
const listOf = (n, stride = 1) => SIX.slice(0, n).map((id, i) => pend(id, i * stride));
/** The same list as it may come out of a read: as it is, reversed, and rotated by one. */
const orders = (items) => [items, [...items].reverse(), [...items.slice(1), ...items.slice(0, 1)]];

/**
 * Every decision and projection that reads a whole list of items refuses it for the same detail.
 *
 * @param {any[]} items
 * @param {string} detail
 * @param {string} label
 */
function assertListUnreadable(items, detail, label) {
  const message = `stored state unreadable: ${detail}`;
  const unreadable = (/** @type {any} */ err) =>
    err instanceof SessionPolicyError && err.code === "temporarily_unavailable" && err.message === message;
  assert.throws(() => projectResultItems(items, bank0), unreadable, label);
  assert.throws(
    () => projectSnapshot({ session: sessionRow(), items, bank: bank0, now: NOW }),
    unreadable,
    label,
  );
  for (const refusal of [submit({ items }), finish({ items })]) {
    assertRefusal(refusal, "temporarily_unavailable");
    assert.equal(refusal.detail, message, label);
  }
}

/** The control of the two tests below: a list that holds no repeat is read, whatever its order. */
function assertListReadable(items, label) {
  for (const order of orders(items)) {
    assert.equal(projectResultItems(order, bank0).length, items.length, label);
    const snapshot = projectSnapshot({ session: sessionRow(), items: order, bank: bank0, now: NOW });
    assert.deepEqual([snapshot.counts.total, snapshot.counts.remaining], [items.length, items.length], label);
  }
}

test("T1 unreadable state: a repeated position is refused wherever it sits in the list, for 2 to 6 items", () => {
  for (const stride of [1, 3]) {
    for (let n = 2; n <= 6; n += 1) {
      assertListReadable(listOf(n, stride), `control: ${n} items, stride ${stride}`);
      // The pair (p, p + 1) holds one position: the first pair, a middle pair, the last pair, every one of them.
      for (let p = 0; p + 1 < n; p += 1) {
        const items = listOf(n, stride);
        items[p + 1] = { ...items[p + 1], position: items[p].position };
        for (const [k, order] of orders(items).entries()) {
          assertListUnreadable(
            order,
            "item position repeated",
            `${n} items, stride ${stride}, pair ${p}, order ${k}`,
          );
        }
      }
    }
  }
  // Three items on one position, and two separate pairs in one list: any of them is enough.
  const triple = listOf(4).map((item, i) => (i < 3 ? { ...item, position: 0 } : item));
  assertListUnreadable(triple, "item position repeated", "three on one position");
  const twice = listOf(6).map((item, i) => ({ ...item, position: Math.floor(i / 2) }));
  assertListUnreadable(twice, "item position repeated", "three pairs");
});

test("T1 unreadable state: a repeated question is refused wherever its copies sit, next to each other or apart", () => {
  for (let n = 2; n <= 6; n += 1) {
    for (let i = 0; i < n; i += 1) {
      for (let j = i + 1; j < n; j += 1) {
        const items = listOf(n);
        items[j] = { ...items[j], questionId: items[i].questionId };
        for (const [k, order] of orders(items).entries()) {
          assertListUnreadable(order, "question repeated", `${n} items, copies at ${i} and ${j}, order ${k}`);
        }
      }
    }
  }
  // The same question three times, apart.
  const thrice = listOf(5).map((item, i) => (i % 2 === 0 ? { ...item, questionId: "q-p-a1" } : item));
  assertListUnreadable(thrice, "question repeated", "three copies");
});

test("T1 unreadable state: every stored count column that is not a count is refused, the denominator as well as the score and the withdrawn count", () => {
  const detail = "stored state unreadable: session score";
  const unreadable = (/** @type {any} */ err) =>
    err instanceof SessionPolicyError && err.code === "temporarily_unavailable" && err.message === detail;
  // Written out: a text, a fraction, a value that is no number, and the ones that a comparison with the
  // other column lets through (`1 > "abc"` is false, `1 > Infinity` is false, `"9"` is above 1 as text).
  const notCounts = ["abc", "9", "1", "", 1.5, 2.5, Infinity, -Infinity, NaN, -1, true, [3], {}];
  const columns = /** @type {Array<[string, (value: any) => any]>} */ ([
    ["scoreDenominator", (value) => ({ scoreCorrect: 1, scoreDenominator: value, withdrawnCount: 0 })],
    ["scoreCorrect", (value) => ({ scoreCorrect: value, scoreDenominator: 3, withdrawnCount: 0 })],
    ["withdrawnCount", (value) => ({ scoreCorrect: 1, scoreDenominator: 3, withdrawnCount: value })],
  ]);
  for (const [column, columnsOf] of columns) {
    for (const value of notCounts) {
      const label = `${column} = ${JSON.stringify(value)} (${typeof value})`;
      const session = finishedRow("completed", columnsOf(value));
      const items = threePending();
      assert.throws(() => effectiveState(session, NOW), unreadable, label);
      assert.throws(() => isExpired(session, NOW), unreadable, label);
      assert.throws(() => projectSummary({ session, items, bank: bank0, now: NOW }), unreadable, label);
      assert.throws(() => projectSnapshot({ session, items, bank: bank0, now: NOW }), unreadable, label);
      for (const refusal of [submit({ session, items }), finish({ session, items })]) {
        assertRefusal(refusal, "temporarily_unavailable");
        assert.equal(refusal.detail, detail, label);
      }
    }
  }
  // The control: the same three columns as counts are read, and the summary carries them.
  const summary = projectSummary({
    session: finishedRow("completed", { scoreCorrect: 1, scoreDenominator: 3, withdrawnCount: 0 }),
    items: threePending(),
    bank: bank0,
    now: NOW,
  });
  assert.equal(summary.score.correct, 1);
  assert.equal(summary.score.denominator, 3);
});

test("T1 replace: a target row whose id is empty or not a string is an unreadable read, never `not_found` and never a raw error", () => {
  const request = startReq({ replace: { sessionId: SID, expectedSessionVersion: 3 } });
  const expiredActive = expiredRow();
  for (const id of ["", undefined, null, 5, 0, true, {}, [SID]]) {
    for (const active of [sessionRow(), expiredActive]) {
      const label = `target id ${JSON.stringify(id)} (${typeof id}), active ${active.expiresAt === PAST ? "expired" : "live"}`;
      const refusal = start({ request, active, target: sessionRow({ id }) });
      assertRefusal(refusal, "temporarily_unavailable");
      assert.equal(refusal.detail, "stored state unreadable: session id", label);
    }
  }
  // The control: the id that the request names is accepted, as are the same id in capitals.
  assert.equal(start({ request, active: sessionRow(), target: sessionRow() }).kind, "create");
  assert.equal(
    start({ request, active: sessionRow(), target: sessionRow({ id: SID.toUpperCase() }) }).kind,
    "create",
  );
});

test("T1 order: a request that is no request is refused as such before the stored MODE is read, a mode that cannot be read included", () => {
  const modes = [undefined, null, "", "exam", "PRACTICE", 7, "mock_exam"];
  const sessions = [...modes.map((mode) => sessionRow({ mode })), undefined, null, {}, [], 0, "row"];
  for (const session of sessions) {
    for (const request of [{}, submitReq({ action: "dance" }), submitReq({ sessionId: 5 }), null, "x"]) {
      assertRefusal(submit({ session, request }), "invalid_input");
    }
    for (const request of [
      {},
      finishReq({ sessionId: "nope" }),
      finishReq({ expectedSessionVersion: "3" }),
      null,
    ]) {
      assertRefusal(finish({ session, request }), "invalid_input");
    }
  }
  // A valid request then reads the mode first: one that cannot be read is unreadable, mock_exam is not available.
  for (const mode of modes.filter((mode) => mode !== "mock_exam")) {
    for (const refusal of [
      submit({ session: sessionRow({ mode }) }),
      finish({ session: sessionRow({ mode }) }),
    ]) {
      assertRefusal(refusal, "temporarily_unavailable");
      assert.equal(refusal.detail, "stored state unreadable: session mode", String(mode));
    }
  }
  assertRefusal(submit({ session: sessionRow({ mode: "mock_exam" }) }), "mode_not_available");
  assertRefusal(finish({ session: sessionRow({ mode: "mock_exam" }) }), "mode_not_available");
});

test("T1 order: a start judges its input, then the mode, then the size, before it reads a row that was handed to it", () => {
  const junk = { junk: 1 };
  const replace = { sessionId: SID, expectedSessionVersion: 3 };
  for (const [active, target] of [
    [junk, undefined],
    [junk, junk],
    [undefined, undefined],
    [sessionRow({ mode: "nope" }), sessionRow({ mode: "nope" })],
  ]) {
    // Input first, then the mode: neither reads the active session or the target.
    assertRefusal(start({ request: startReq({ size: "x" }), active, target }), "invalid_input");
    assertRefusal(start({ request: startReq({ mode: "dance" }), active, target }), "invalid_input");
    assertRefusal(start({ request: startReq({ mode: "mock_exam" }), active, target }), "mode_not_available");
    assertRefusal(
      start({ request: startReq({ mode: "mock_exam", replace }), active, target }),
      "mode_not_available",
    );
    // A size out of bounds is refused before the active session is read, below, at and above both bounds.
    for (const size of [-1, 0, 51, 1000]) {
      assertRefusal(start({ request: startReq({ size }), active, target }), "invalid_input");
      assertRefusal(start({ request: startReq({ size, replace }), active, target }), "invalid_input");
    }
  }
  // The control: a size in bounds reads the row, and a row that cannot be read is unreadable.
  for (const size of [1, 50]) {
    assertRefusal(start({ request: startReq({ size }), active: junk }), "temporarily_unavailable");
  }
});

test("T1 transitions: nextState takes a guard fact only as the boolean it is, so that a truthy value is not `true`", () => {
  const truthy = ["yes", "true", 1, {}, [], "x"];
  const falsy = [0, "", null, "false", NaN];
  for (const value of [...truthy, ...falsy]) {
    const label = JSON.stringify(value);
    assert.throws(
      () => nextState("active", "submit", { pendingLeft: value }),
      TypeError,
      `pendingLeft ${label}`,
    );
    assert.throws(() => nextState("active", "finish", { blocked: value }), TypeError, `blocked ${label}`);
  }
  // A fact that belongs to the other guard is no fact for this one.
  assert.throws(() => nextState("active", "submit", { blocked: true }), TypeError);
  assert.throws(() => nextState("active", "finish", { pendingLeft: true }), TypeError);
  // The control: the two booleans pick their own rows.
  assert.equal(nextState("active", "submit", { pendingLeft: true }).when, "pending_left");
  assert.equal(nextState("active", "submit", { pendingLeft: false }).when, "no_pending_left");
  assert.equal(nextState("active", "finish", { blocked: true }).when, "blocked");
  assert.equal(nextState("active", "finish", { blocked: false }).when, "not_blocked");
});

// ------------------------------------------------------- results paging and read input

/** The twelve items of BIG: positions 2, 3, 10 and 11 pending, the rest answered; handed over in no order. */
const pagedItems = () => {
  const pending = new Set([2, 3, 10, 11]);
  const items = Array.from({ length: 12 }, (_, n) =>
    pending.has(n) ? bigItem(BIG, n) : bigAnswered(BIG, n),
  );
  return [11, 3, 10, 0, 7, 2, 9, 1, 5, 4, 8, 6].map((n) => items[n]);
};
const positionsOf = (page) => page.items.map((item) => item.position);

test("T7 results paging: the cursor is inclusive and nextCursor is the first position after the page, at each boundary", () => {
  // [cursor, limit, positions on the page, nextCursor]: written out from line 15 of the clarifications.
  const table = [
    [0, 10, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 10],
    [0, 1, [0], 1],
    [1, 10, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 11],
    // Exactly `limit` items remain: the page is full and there is no next one.
    [2, 10, [2, 3, 4, 5, 6, 7, 8, 9, 10, 11], null],
    [3, 10, [3, 4, 5, 6, 7, 8, 9, 10, 11], null],
    [10, 10, [10, 11], null],
    [10, 1, [10], 11],
    [10, 2, [10, 11], null],
    [10, 3, [10, 11], null],
    [11, 1, [11], null],
    [11, 10, [11], null],
    [5, 3, [5, 6, 7], 8],
    [5, 7, [5, 6, 7, 8, 9, 10, 11], null],
    [5, 6, [5, 6, 7, 8, 9, 10], 11],
  ];
  for (const [cursor, limit, positions, nextCursor] of table) {
    const page = pageResults({ items: pagedItems(), bank: BIG, cursor, limit });
    assert.deepEqual(positionsOf(page), positions, `cursor ${cursor} limit ${limit}`);
    assert.equal(page.nextCursor, nextCursor, `cursor ${cursor} limit ${limit}: nextCursor`);
  }
});

test("T7 results paging: a cursor past the last position is an empty page and a success, not an unreadable read", () => {
  for (const cursor of [12, 13, 50, 1000000]) {
    for (const limit of [1, 10]) {
      assert.deepEqual(
        pageResults({ items: pagedItems(), bank: BIG, cursor, limit }),
        { items: [], nextCursor: null },
        `cursor ${cursor} limit ${limit}`,
      );
    }
  }
  // The whole-session projection still refuses a list with nothing in it: it is not a page.
  assert.throws(() => projectResultItems([], BIG), policyError("temporarily_unavailable"));
});

test("T7 results paging: an empty or unread item list is unreadable, whatever the cursor is", () => {
  for (const items of [[], undefined, null, "x", {}]) {
    for (const cursor of [0, 1, 12]) {
      assert.throws(
        () => pageResults({ items, bank: BIG, cursor, limit: 10 }),
        policyError("temporarily_unavailable"),
        `${JSON.stringify(items)} at ${cursor}`,
      );
    }
  }
  // A list that holds a repeat, or an item that cannot be read, is unreadable even when the page would miss it.
  const repeated = [...pagedItems(), bigItem(BIG, 11)];
  assert.throws(
    () => pageResults({ items: repeated, bank: BIG, cursor: 0, limit: 1 }),
    policyError("temporarily_unavailable"),
  );
  const broken = [...pagedItems().slice(1), { ...bigItem(BIG, 11), correct: true }];
  assert.throws(
    () => pageResults({ items: broken, bank: BIG, cursor: 0, limit: 1 }),
    policyError("temporarily_unavailable"),
  );
});

test("T7 results paging: a page is the table row of each of its items, taken from the whole list and in position order", () => {
  const whole = projectResultItems(pagedItems(), BIG);
  assert.deepEqual(
    whole.map((item) => item.position),
    [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
  );
  for (const [cursor, limit] of [
    [0, 10],
    [4, 3],
    [10, 10],
  ]) {
    assert.deepEqual(
      pageResults({ items: pagedItems(), bank: BIG, cursor, limit }).items,
      whole.slice(cursor, cursor + limit),
      `cursor ${cursor} limit ${limit}`,
    );
  }
  // Pending items of a page are keyless; a withdrawn one says so and shows nothing else.
  const page = pageResults({ items: pagedItems(), bank: BIG, cursor: 2, limit: 2 });
  assert.deepEqual(page.items, [
    { position: 2, questionId: "q-p-c02", status: "unanswered" },
    { position: 3, questionId: "q-p-c03", status: "unanswered" },
  ]);
  const gone = bankOf(BIG_BUNDLE().filter((q) => q.id !== "q-p-c03"));
  assert.deepEqual(pageResults({ items: pagedItems(), bank: gone, cursor: 3, limit: 1 }), {
    items: [{ position: 3, questionId: "q-p-c03", status: "withdrawn", contentChanged: true }],
    nextCursor: 4,
  });
});

test("T7 results paging: nextCursor is a position, not an index, when positions are not consecutive", () => {
  const at = (n, position) => bigItem(BIG, n, { position });
  const items = [at(3, 20), at(0, 0), at(2, 9), at(1, 5)];
  const read = (cursor, limit) => {
    const page = pageResults({ items, bank: BIG, cursor, limit });
    return [positionsOf(page), page.nextCursor];
  };
  assert.deepEqual(read(0, 2), [[0, 5], 9]);
  assert.deepEqual(read(5, 2), [[5, 9], 20]);
  assert.deepEqual(read(6, 2), [[9, 20], null]);
  assert.deepEqual(read(9, 1), [[9], 20]);
  assert.deepEqual(read(10, 10), [[20], null]);
  assert.deepEqual(read(21, 10), [[], null]);
});

test("T7 results paging: a wrong call (a cursor or a limit that validateResults would have refused) throws TypeError", () => {
  const call = (over) => () => pageResults({ items: pagedItems(), bank: BIG, cursor: 0, limit: 10, ...over });
  for (const cursor of [-1, 1.5, "0", undefined, null, NaN, Infinity]) {
    assert.throws(call({ cursor }), TypeError, `cursor ${String(cursor)}`);
  }
  for (const limit of [0, 11, -1, 1.5, "5", undefined, null, NaN, Infinity]) {
    assert.throws(call({ limit }), TypeError, `limit ${String(limit)}`);
  }
  assert.throws(() => pageResults({ items: pagedItems(), cursor: 0, limit: 10 }), TypeError);
  assert.doesNotThrow(call({ limit: 1 }));
  assert.doesNotThrow(call({ limit: 10 }));
});

test("T7 results paging: a wrong call is reported before any row is looked at, whatever the rows hold", () => {
  // An empty or unreadable item list must not turn a wrong call into an empty page
  // or into an unreadable-read refusal: the call is judged first (bank, cursor, limit).
  const unreadable = [{ junk: 1 }];
  for (const items of [[], unreadable, pagedItems()]) {
    assert.throws(() => pageResults({ items, bank: undefined, cursor: 99, limit: 10 }), TypeError, "no bank");
    assert.throws(() => pageResults({ items, bank: BIG, cursor: -1, limit: 10 }), TypeError, "bad cursor");
    assert.throws(() => pageResults({ items, bank: BIG, cursor: 0, limit: 0 }), TypeError, "bad limit");
    assert.throws(
      () => pageResults({ items, bank: undefined, cursor: -1, limit: 0 }),
      TypeError,
      "everything wrong",
    );
  }
});

test("T1 results input: defaults, bounds and the shape of cursor and limit, each bound at n-1, n and n+1", () => {
  assert.deepEqual(RESULTS_LIMIT, { min: 1, max: 10, default: 10 });
  assert.deepEqual(validateResults({ sessionId: SID }), {
    ok: true,
    request: { sessionId: SID, cursor: 0, limit: 10 },
  });
  assert.deepEqual(validateResults({ sessionId: LETTER_SID.toUpperCase(), cursor: 7, limit: 3, extra: 1 }), {
    ok: true,
    request: { sessionId: LETTER_SID, cursor: 7, limit: 3 },
  });
  for (const cursor of [0, 1, 11, 12, 1000000]) {
    assert.equal(validateResults({ sessionId: SID, cursor }).request.cursor, cursor, `cursor ${cursor}`);
  }
  for (const limit of [1, 2, 9, 10]) {
    assert.equal(validateResults({ sessionId: SID, limit }).request.limit, limit, `limit ${limit}`);
  }
  for (const cursor of [-1, -0.5, 1.5, "1", "", null, NaN, Infinity, true, [], {}]) {
    const r = validateResults({ sessionId: SID, cursor });
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, "cursor", `cursor ${String(cursor)}`);
  }
  for (const limit of [0, 11, -1, 1.5, "5", "", null, NaN, Infinity, 100, true, [], {}]) {
    const r = validateResults({ sessionId: SID, limit });
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, "limit", `limit ${String(limit)}`);
  }
  for (const sessionId of [undefined, null, "", "x", `${SID}0`, 5]) {
    const r = validateResults({ sessionId });
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, "sessionId");
  }
  for (const body of [null, undefined, "x", [], 3]) {
    const r = validateResults(body);
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, "body");
  }
});

test("T1 get input: exactly one of sessionId or courseId, mode only with courseId and defaulting to practice", () => {
  assert.deepEqual(validateGet({ sessionId: SID }), { ok: true, request: { sessionId: SID } });
  assert.deepEqual(validateGet({ sessionId: LETTER_SID.toUpperCase(), extra: 1 }), {
    ok: true,
    request: { sessionId: LETTER_SID },
  });
  assert.deepEqual(validateGet({ courseId: "course-one" }), {
    ok: true,
    request: { courseId: "course-one", mode: "practice" },
  });
  assert.deepEqual(validateGet({ courseId: "course-one", mode: "mock_exam" }), {
    ok: true,
    request: { courseId: "course-one", mode: "mock_exam" },
  });
  assert.equal(validateGet({ courseId: "course-one", mode: "practice" }).request.mode, "practice");
  const refused = (body, detail) => {
    const r = validateGet(body);
    assertRefusal(r, "invalid_input");
    assert.equal(r.detail, detail, JSON.stringify(body));
  };
  refused({}, "sessionId or courseId");
  refused({ mode: "practice" }, "sessionId or courseId");
  refused({ sessionId: SID, courseId: "course-one" }, "sessionId and courseId");
  refused({ sessionId: SID, courseId: null }, "sessionId and courseId");
  refused({ sessionId: null, courseId: "course-one" }, "sessionId and courseId");
  for (const mode of ["practice", "mock_exam", "x", null, ""]) refused({ sessionId: SID, mode }, "mode");
  for (const sessionId of [null, "", "x", 5, `${SID}0`]) refused({ sessionId }, "sessionId");
  for (const courseId of [null, "", 5, [], {}]) refused({ courseId }, "courseId");
  for (const mode of ["x", "", null, 5, "PRACTICE"]) refused({ courseId: "course-one", mode }, "mode");
  for (const body of [null, undefined, "x", [], 3]) refused(body, "body");
});
