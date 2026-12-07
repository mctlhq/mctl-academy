/**
 * The mock-exam policy, pure (issue #710, proposal A7, PR1): T1 (availability and selection of all seven courses,
 * on a fixture shaped like the table of the design; a quota sum that is not the count fails closed; an unreadable
 * bank or configuration is an error, never a deficit), T2 (the boundary of a domain: exactly the quota, one short;
 * a bundle that changes between the availability and the start), T3 (membership, no repeat, grouped order and
 * uniform sampling over many seeded runs), and the decisions and projections that need no database: the order of
 * the checks of an action, the finalization plan of A7-D2, the disclosure rules of an active mock, and the
 * unreadable-state mappings.
 *
 * Expected values are written out from the design, not computed with the module. Synthetic data only.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import {
  MOCK_ACTIONS,
  checkMockStoredScore,
  cryptoRandom,
  decideMockFinish,
  decideMockStart,
  decideMockSubmit,
  mockAvailability,
  mockStartHash,
  pageMockResults,
  planMockFinalization,
  planNewMockSession,
  projectMockSnapshot,
  projectMockSummary,
  readMockItems,
  validateMockPosition,
  validateMockStart,
  validateMockSubmit,
} from "../server/academy/session/mock-policy.mjs";
import { planNewSession } from "../server/academy/session/policy.mjs";
import { cleanBanks, key, lcg } from "./helpers/session-fixture.mjs";
import { courseM, mockBankOf, mockCourse } from "./helpers/mock-fixture.mjs";

after(() => cleanBanks());

const NOW = new Date("2026-12-10T12:00:00.000Z");
const MIN = 60_000;

// ------------------------------------------------------------------------ T1

/** The seven courses of the design table, with the figures of that table (bank, mock) and a split into domains. */
const SEVEN = [
  [
    "agentic-ai-builder",
    [
      [6, 20],
      [10, 30],
      [8, 21],
      [6, 20],
    ],
    60,
    true,
  ],
  [
    "agentic-web-search",
    [
      [5, 14],
      [5, 13],
      [5, 13],
      [5, 13],
    ],
    45,
    true,
  ],
  [
    "ai-cloudops-engineer",
    [
      [8, 9],
      [8, 9],
      [8, 10],
      [6, 9],
    ],
    60,
    true,
  ],
  [
    "ai-leader",
    [
      [12, 13],
      [6, 9],
      [6, 9],
      [6, 8],
    ],
    60,
    true,
  ],
  [
    "physical-ai",
    [
      [8, 12],
      [8, 11],
      [7, 11],
      [7, 11],
    ],
    60,
    true,
  ],
  [
    "ai-infrastructure-engineer",
    [
      [6, 4],
      [10, 8],
      [8, 8],
      [6, 8],
    ],
    60,
    false,
  ],
  [
    "ai-solutions-architect",
    [
      [8, 6],
      [8, 6],
      [7, 5],
      [7, 5],
    ],
    60,
    false,
  ],
];
const sevenBank = mockBankOf(
  SEVEN.map(([id, split, limit]) =>
    mockCourse(
      /** @type {string} */ (id),
      /** @type {number[][]} */ (split).map(([need, bank]) => ({ need, bank })),
      {
        timeLimitMinutes: /** @type {number} */ (limit),
      },
    ),
  ),
);

test("T1 availability: five of the seven courses offer a mock and two do not, with the deficits of the table", () => {
  const out = Object.fromEntries(
    SEVEN.map(([id]) => [id, mockAvailability(sevenBank, /** @type {string} */ (id))]),
  );
  for (const [id, , , available] of SEVEN)
    assert.equal(out[/** @type {string} */ (id)].available, available, String(id));
  assert.deepEqual(out["ai-infrastructure-engineer"].deficits, [
    { domainId: "domain-1", need: 6, eligible: 4 },
    { domainId: "domain-2", need: 10, eligible: 8 },
  ]);
  assert.deepEqual(
    out["ai-solutions-architect"].deficits.map((d) => d.need - d.eligible),
    [2, 2, 2, 2],
  );
  assert.equal(out["ai-solutions-architect"].reason, "deficit");
  assert.equal(out["agentic-ai-builder"].reason, null);
  assert.equal(out["agentic-ai-builder"].bankSize, 91);
  assert.equal(out["agentic-web-search"].questionCount, 20);
  assert.equal(out["agentic-web-search"].timeLimitMinutes, 45);
  // Counts only: nothing of a question, no id.
  assert.doesNotMatch(JSON.stringify(out), /q-|STEM|TEXT/);
});

test("T1 start plan: the five available courses start with exact per-domain quotas and unique ids; the other two are refused with the stated deficits", () => {
  for (const [id, split, , available] of SEVEN) {
    const plan = planNewMockSession({
      bank: sevenBank,
      request: { idempotencyKey: key(1), courseId: id, mode: "mock_exam" },
      channel: "web",
      quota: { sessions: 0, items: 0 },
      now: NOW,
      random: lcg(3),
    });
    if (!available) {
      assert.equal(plan.ok, false, String(id));
      assert.equal(plan.code, "mock_unavailable");
      assert.equal(plan.persistExpiry, false);
      continue;
    }
    assert.equal(plan.ok, true, String(id));
    const quotas = /** @type {number[][]} */ (split).map(([need]) => need);
    assert.deepEqual(
      quotas.map((_, d) => plan.items.filter((i) => i.domainId === `domain-${d + 1}`).length),
      quotas,
    );
    assert.equal(
      plan.items.length,
      quotas.reduce((a, b) => a + b, 0),
    );
    assert.equal(new Set(plan.items.map((i) => i.questionId)).size, plan.items.length);
    assert.equal(plan.session.mode, "mock_exam");
    assert.equal(plan.session.filter, "all");
    assert.equal(plan.session.domainId, null);
    assert.deepEqual(plan.quotaDelta, { sessions: 1, items: plan.items.length });
  }
  // Practice starts on a course that has no mock.
  const practice = planNewSession({
    bank: sevenBank,
    request: { idempotencyKey: key(2), courseId: "ai-solutions-architect", mode: "practice" },
    channel: "web",
    quota: { sessions: 0, items: 0 },
    latestAttempts: [],
    now: NOW,
    random: lcg(3),
    persistExpiry: false,
  });
  assert.equal(practice.ok, true);
});

test("T1 availability: a quota sum that is not the question count fails closed, and says so", () => {
  const bank = mockBankOf([
    mockCourse(
      "c-under",
      [
        { need: 2, bank: 5 },
        { need: 2, bank: 5 },
      ],
      { questionCount: 5 },
    ),
    mockCourse(
      "c-over",
      [
        { need: 2, bank: 5 },
        { need: 2, bank: 5 },
      ],
      { questionCount: 3 },
    ),
  ]);
  for (const id of ["c-under", "c-over"]) {
    const a = mockAvailability(bank, id);
    assert.equal(a.ok, true);
    assert.equal(a.available, false);
    assert.equal(a.reason, "quota_mismatch");
    assert.deepEqual(a.deficits, []);
  }
});

/** A bank that answers like `base` except for the named parts. */
const tweak = (/** @type {any} */ base, /** @type {Record<string, any>} */ over) => ({ ...base, ...over });

test("T1 availability: an unreadable bank or configuration is an error, never a deficit and never availability", () => {
  const base = mockBankOf([courseM()]);
  const cfg = base.getMockConfig("course-m");
  const unreadable = (/** @type {any} */ bank, /** @type {string} */ why) => {
    const a = mockAvailability(bank, "course-m");
    assert.equal(a.ok, false, why);
    assert.equal(a.code, "temporarily_unavailable", why);
    assert.equal("available" in a, false, why);
    assert.equal("deficits" in a, false, why);
  };
  unreadable(
    tweak(base, {
      listQuestions: (/** @type {string} */ c, /** @type {any} */ d) =>
        d === "domain-2" ? undefined : base.listQuestions(c, d),
    }),
    "a domain the bank cannot list",
  );
  unreadable(
    tweak(base, {
      listQuestions: (/** @type {string} */ c, /** @type {any} */ d) =>
        d == null ? undefined : base.listQuestions(c, d),
    }),
    "a course the bank cannot list",
  );
  unreadable(
    tweak(base, {
      listQuestions: (/** @type {string} */ c, /** @type {any} */ d) =>
        d == null ? base.listQuestions(c).slice(1) : base.listQuestions(c, d),
    }),
    "domains that do not add up to the course",
  );
  unreadable(tweak(base, { getMockConfig: () => undefined }), "no configuration for a listed course");
  for (const [why, mutate] of /** @type {Array<[string, (c: any) => any]>} */ ([
    ["question count 0", (c) => ({ ...c, questionCount: 0 })],
    ["question count 3.5", (c) => ({ ...c, questionCount: 3.5 })],
    ["question count a string", (c) => ({ ...c, questionCount: "7" })],
    ["no time limit", (c) => ({ ...c, timeLimitMinutes: undefined })],
    ["time limit 0", (c) => ({ ...c, timeLimitMinutes: 0 })],
    ["time limit over a day", (c) => ({ ...c, timeLimitMinutes: 1441 })],
    ["disclose flag missing", (c) => ({ ...c, discloseBankSize: undefined })],
    ["no domains", (c) => ({ ...c, domains: [] })],
    ["a domain fewer than the course", (c) => ({ ...c, domains: c.domains.slice(1) })],
    [
      "a domain id that is not the course's",
      (c) => ({ ...c, domains: c.domains.map((d, n) => (n === 0 ? { ...d, id: "domain-x" } : d)) }),
    ],
    [
      "a quota of -1",
      (c) => ({ ...c, domains: c.domains.map((d, n) => (n === 0 ? { ...d, mockQuestions: -1 } : d)) }),
    ],
    [
      "a quota of 1.5",
      (c) => ({ ...c, domains: c.domains.map((d, n) => (n === 0 ? { ...d, mockQuestions: 1.5 } : d)) }),
    ],
    [
      "a quota missing",
      (c) => ({ ...c, domains: c.domains.map((d, n) => (n === 0 ? { ...d, mockQuestions: undefined } : d)) }),
    ],
  ])) {
    unreadable(tweak(base, { getMockConfig: () => mutate(cfg) }), why);
  }
  // A course the catalogue does not list is the caller's mistake, not a failed read.
  const missing = mockAvailability(base, "no-such");
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "invalid_input");
  // A bank without the method is a wrong call.
  assert.throws(() => mockAvailability({ ...base, getMockConfig: undefined }, "course-m"), TypeError);
});

test("T1 start plan: a plan on an unreadable bank is the refusal of the read, not a start with fewer items", () => {
  const base = mockBankOf([courseM()]);
  const bank = tweak(base, {
    listQuestions: (/** @type {string} */ c, /** @type {any} */ d) =>
      d === "domain-1" ? undefined : base.listQuestions(c, d),
  });
  const plan = planNewMockSession({
    bank,
    request: { idempotencyKey: key(3), courseId: "course-m", mode: "mock_exam" },
    channel: "web",
    quota: { sessions: 0, items: 0 },
    now: NOW,
    random: lcg(1),
  });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, "temporarily_unavailable");
});

// ------------------------------------------------------------------------ T2

test("T2 boundary: a domain with exactly its quota is available; one short is not, and says so", () => {
  const exact = mockBankOf([
    mockCourse("c-exact", [
      { need: 4, bank: 4 },
      { need: 3, bank: 3 },
    ]),
  ]);
  assert.equal(mockAvailability(exact, "c-exact").available, true);
  const planOf = (/** @type {any} */ bank, /** @type {string} */ id) =>
    planNewMockSession({
      bank,
      request: { idempotencyKey: key(4), courseId: id, mode: "mock_exam" },
      channel: "web",
      quota: { sessions: 0, items: 0 },
      now: NOW,
      random: lcg(5),
    });
  // Every question of a domain that has exactly its quota is in the mock.
  const plan = planOf(exact, "c-exact");
  assert.equal(plan.ok, true);
  assert.deepEqual(
    plan.items
      .slice(0, 4)
      .map((i) => i.questionId)
      .sort(),
    exact
      .listQuestions("c-exact", "domain-1")
      .map((e) => e.id)
      .sort(),
  );
  const oneShort = mockBankOf([
    mockCourse("c-short", [
      { need: 4, bank: 3 },
      { need: 3, bank: 3 },
    ]),
  ]);
  const short = mockAvailability(oneShort, "c-short");
  assert.equal(short.available, false);
  assert.deepEqual(short.deficits, [{ domainId: "domain-1", need: 4, eligible: 3 }]);
  // The other domain's surplus is never borrowed: even with plenty elsewhere the mock is unavailable.
  const rich = mockBankOf([
    mockCourse("c-rich", [
      { need: 4, bank: 3 },
      { need: 3, bank: 30 },
    ]),
  ]);
  assert.equal(mockAvailability(rich, "c-rich").available, false);
  assert.equal(planOf(rich, "c-rich").code, "mock_unavailable");
});

test("T2 bundle change: availability on one bundle and a start on another is judged again at the start", () => {
  const before = mockBankOf([courseM()]);
  const after = mockBankOf([
    mockCourse(
      "course-m",
      [
        { need: 3, bank: 6 },
        { need: 2, bank: 1 },
        { need: 2, bank: 4 },
      ],
      { timeLimitMinutes: 10 },
    ),
  ]);
  assert.equal(mockAvailability(before, "course-m").available, true);
  const plan = planNewMockSession({
    bank: after,
    request: { idempotencyKey: key(5), courseId: "course-m", mode: "mock_exam" },
    channel: "web",
    quota: { sessions: 0, items: 0 },
    now: NOW,
    random: lcg(5),
  });
  assert.equal(plan.code, "mock_unavailable");
  assert.deepEqual(plan.deficits, [{ domainId: "domain-2", need: 2, eligible: 1 }]);
});

test("T2 caps: the daily caps count the mock's whole question count, a session is never shortened", () => {
  const bank = mockBankOf([courseM()]);
  const plan = (/** @type {any} */ quota) =>
    planNewMockSession({
      bank,
      request: { idempotencyKey: key(6), courseId: "course-m", mode: "mock_exam" },
      channel: "web",
      quota,
      now: NOW,
      random: lcg(5),
    });
  assert.equal(plan({ sessions: 0, items: 993 }).ok, true); // 993 + 7 = 1000
  assert.equal(plan({ sessions: 0, items: 994 }).code, "daily_limit_reached");
  assert.equal(plan({ sessions: 39, items: 0 }).ok, true);
  assert.equal(plan({ sessions: 40, items: 0 }).code, "daily_limit_reached");
  assert.equal(plan({ sessions: "x", items: 0 }).code, "temporarily_unavailable");
});

test("T2 channel: a mock plans on the web channel only", () => {
  const bank = mockBankOf([courseM()]);
  const plan = planNewMockSession({
    bank,
    request: { idempotencyKey: key(7), courseId: "course-m", mode: "mock_exam" },
    channel: "mcp",
    quota: { sessions: 0, items: 0 },
    now: NOW,
  });
  assert.equal(plan.code, "mode_not_available");
});

// ------------------------------------------------------------------------ T3

test("T3 selection: over many seeded runs, membership, no repeat inside a mock, quotas and grouped order hold", () => {
  const bank = mockBankOf([courseM()]);
  const pools = [1, 2, 3].map((d) => new Set(bank.listQuestions("course-m", `domain-${d}`).map((e) => e.id)));
  for (let seed = 1; seed <= 400; seed += 1) {
    const plan = planNewMockSession({
      bank,
      request: { idempotencyKey: key(8), courseId: "course-m", mode: "mock_exam" },
      channel: "web",
      quota: { sessions: 0, items: 0 },
      now: NOW,
      random: lcg(seed),
    });
    assert.equal(plan.ok, true);
    assert.deepEqual(
      plan.items.map((i) => i.position),
      [0, 1, 2, 3, 4, 5, 6],
    );
    assert.deepEqual(
      plan.items.map((i) => i.domainId),
      ["domain-1", "domain-1", "domain-1", "domain-2", "domain-2", "domain-3", "domain-3"],
    );
    assert.equal(new Set(plan.items.map((i) => i.questionId)).size, 7);
    for (const i of plan.items) {
      assert.equal(pools[Number(i.domainId.slice(-1)) - 1].has(i.questionId), true);
      assert.deepEqual([...i.optionOrder].sort(), ["a", "b", "c", "d"]);
    }
  }
});

test("T3 selection: sampling is uniform inside a domain, and so is the order of the options", () => {
  const bank = mockBankOf([
    mockCourse("c-u", [
      { need: 3, bank: 10 },
      { need: 2, bank: 5 },
    ]),
  ]);
  const runs = 6000;
  const random = lcg(2026);
  /** @type {Map<string, number>} */
  const picked = new Map();
  /** @type {Map<string, number>} */
  const orders = new Map();
  for (let n = 0; n < runs; n += 1) {
    const plan = planNewMockSession({
      bank,
      request: { idempotencyKey: key(9), courseId: "c-u", mode: "mock_exam" },
      channel: "web",
      quota: { sessions: 0, items: 0 },
      now: NOW,
      random,
    });
    for (const i of plan.items) {
      picked.set(i.questionId, (picked.get(i.questionId) ?? 0) + 1);
      const order = i.optionOrder.join("");
      orders.set(order, (orders.get(order) ?? 0) + 1);
    }
  }
  // Each question of the 10-question domain is in 3 of every 10 picks, of the 5-question domain in 2 of every 5.
  for (const e of bank.listQuestions("c-u", "domain-1")) {
    const share = (picked.get(e.id) ?? 0) / runs;
    assert.equal(Math.abs(share - 0.3) < 0.03, true, `${e.id}: ${share}`);
  }
  for (const e of bank.listQuestions("c-u", "domain-2")) {
    const share = (picked.get(e.id) ?? 0) / runs;
    assert.equal(Math.abs(share - 0.4) < 0.03, true, `${e.id}: ${share}`);
  }
  // 24 orders of four options, each about 1/24 of the 30,000 items.
  assert.equal(orders.size, 24);
  for (const [order, count] of orders) {
    assert.equal(Math.abs(count / (runs * 5) - 1 / 24) < 0.006, true, `${order}: ${count}`);
  }
});

test("T3 selection: without an injected source the draw is the system's, in [0, 1), and two mocks differ", () => {
  for (let n = 0; n < 2000; n += 1) {
    const v = cryptoRandom();
    assert.equal(v >= 0 && v < 1, true);
  }
  const bank = mockBankOf([mockCourse("c-r", [{ need: 5, bank: 40 }])]);
  const ids = () =>
    planNewMockSession({
      bank,
      request: { idempotencyKey: key(10), courseId: "c-r", mode: "mock_exam" },
      channel: "web",
      quota: { sessions: 0, items: 0 },
      now: NOW,
    })
      .items.map((i) => i.questionId)
      .join();
  assert.notEqual(ids(), ids());
});

test("T3 plan: the deadline is the start plus the course's time limit, on the clock it is given", () => {
  const bank = mockBankOf([courseM()]);
  const plan = planNewMockSession({
    bank,
    request: { idempotencyKey: key(11), courseId: "course-m", mode: "mock_exam" },
    channel: "web",
    quota: { sessions: 0, items: 0 },
    now: NOW,
    random: lcg(1),
  });
  assert.equal(plan.session.expiresAt.getTime(), NOW.getTime() + 10 * MIN);
  assert.equal(plan.session.version, 1);
  assert.equal(plan.session.status, "active");
});

// ------------------------------------------------------------------ validators

test("validators: a mock start refuses filter, size and domainId whenever sent; an action is one of four; a position is an integer from 0", () => {
  const ok = { idempotencyKey: key(12), courseId: "course-m", mode: "mock_exam" };
  assert.equal(validateMockStart(ok).ok, true);
  for (const extra of [
    { filter: "all" },
    { filter: undefined, size: 10 },
    { size: null },
    { domainId: "domain-1" },
    { domainId: null },
  ]) {
    const r = validateMockStart({ ...ok, ...extra });
    assert.equal(
      r.ok,
      Object.values(extra).every((v) => v === undefined),
    );
    if (!r.ok) assert.equal(r.code, "invalid_input");
  }
  assert.equal(validateMockStart({ ...ok, mode: "practice" }).ok, false);
  assert.equal(validateMockStart({ ...ok, mode: undefined }).ok, false);
  assert.equal(
    validateMockStart({ ...ok, replace: { sessionId: "x", expectedSessionVersion: 1 } }).ok,
    false,
  );
  assert.equal(validateMockStart({ ...ok, idempotencyKey: "nope" }).ok, false);
  assert.deepEqual(MOCK_ACTIONS, ["answer", "clear", "flag", "unflag"]);
  const base = {
    sessionId: "bbbbbbbb-0000-4000-8000-000000000001",
    expectedSessionVersion: 1,
    questionId: "q",
    questionRevision: "r",
    idempotencyKey: key(13),
  };
  assert.equal(validateMockSubmit({ ...base, action: "answer", optionId: "a" }).ok, true);
  assert.equal(validateMockSubmit({ ...base, action: "answer" }).ok, false);
  for (const action of ["clear", "flag", "unflag"]) {
    assert.equal(validateMockSubmit({ ...base, action }).ok, true);
    assert.equal(validateMockSubmit({ ...base, action, optionId: null }).ok, true);
    assert.equal(validateMockSubmit({ ...base, action, optionId: "a" }).ok, false);
  }
  assert.equal(validateMockSubmit({ ...base, action: "skip" }).ok, false);
  assert.equal(validateMockSubmit({ ...base, action: "ANSWER", optionId: "a" }).ok, false);
  assert.deepEqual(validateMockPosition(undefined), { ok: true, position: null });
  assert.deepEqual(validateMockPosition(0), { ok: true, position: 0 });
  for (const bad of [-1, 1.5, "1", null, NaN]) assert.equal(validateMockPosition(bad).ok, false);
  // A mock start has its own hash: the same key under a practice payload cannot collide.
  assert.notEqual(
    mockStartHash({ courseId: "course-m", replace: null }),
    mockStartHash({ courseId: "course-n", replace: null }),
  );
});

// --------------------------------------------------- stored rows and decisions

const bank0 = mockBankOf([courseM()]);
const SID = "bbbbbbbb-0000-4000-8000-000000000001";
const EXPIRES = new Date(NOW.getTime() + 10 * MIN);
const sessionRow = (/** @type {any} */ over = {}) => ({
  id: SID,
  mode: "mock_exam",
  courseId: "course-m",
  domainId: null,
  filter: "all",
  status: "active",
  finishedReason: null,
  version: 1,
  expiresAt: EXPIRES,
  finishedAt: null,
  scoreCorrect: null,
  scoreDenominator: null,
  withdrawnCount: null,
  ...over,
});
const itemRow = (/** @type {number} */ position, /** @type {any} */ over = {}) => {
  // The layout of a mock of `courseM`: three questions of domain-1, two of domain-2, two of domain-3.
  const [domain, index] = /** @type {Array<[string, number]>} */ ([
    ["domain-1", 0],
    ["domain-1", 1],
    ["domain-1", 2],
    ["domain-2", 0],
    ["domain-2", 1],
    ["domain-3", 0],
    ["domain-3", 1],
  ])[position];
  const entry = bank0.listQuestions("course-m", domain)[index];
  return {
    position,
    questionId: entry.id,
    questionRevision: entry.questionRevision,
    contentMac: entry.contentMac,
    optionOrder: ["c", "a", "d", "b"],
    domainId: entry.domain,
    flagged: false,
    selectedOptionId: null,
    correct: null,
    attemptedAt: null,
    skippedAt: null,
    actionKey: null,
    actionHash: null,
    finalizedWithdrawn: null,
    ...over,
  };
};
const items7 = (/** @type {Record<number, any>} */ over = {}) =>
  Array.from({ length: 7 }, (_, n) => itemRow(n, over[n]));
const submitReq = (/** @type {any} */ over = {}) => ({
  sessionId: SID,
  expectedSessionVersion: 1,
  questionId: items7()[2].questionId,
  questionRevision: items7()[2].questionRevision,
  action: "answer",
  optionId: "a",
  idempotencyKey: key(20),
  ...over,
});
const decide = (/** @type {any} */ over = {}) =>
  decideMockSubmit({
    session: sessionRow(),
    items: items7(),
    receipt: null,
    request: submitReq(),
    bank: bank0,
    now: NOW,
    ...over,
  });

test("decide: the checks of an action run in the order of the design, and each refusal carries what it should", () => {
  const ok = decide();
  assert.equal(ok.ok, true);
  assert.equal(ok.effect.resultingVersion, 2);
  assert.equal(ok.effect.session.expiresAt.getTime(), EXPIRES.getTime(), "the deadline is never extended");
  assert.equal(ok.effect.selectedOptionId, "a");
  assert.equal(typeof ok.effect.correct, "boolean");
  const r = (/** @type {any} */ over) => decide(over);
  assert.equal(
    r({ request: { ...submitReq(), sessionId: "bbbbbbbb-0000-4000-8000-000000000002" } }).code,
    "not_found",
  );
  assert.equal(r({ request: { ...submitReq(), action: "skip" } }).code, "invalid_input");
  assert.equal(r({ request: submitReq({ expectedSessionVersion: 5 }) }).code, "version_conflict");
  assert.equal(r({ request: submitReq({ questionId: "q-else" }) }).code, "stale_item");
  assert.equal(r({ request: submitReq({ questionRevision: "0".repeat(64) }) }).code, "stale_item");
  assert.equal(r({ request: submitReq({ optionId: "z" }) }).code, "unknown_option");
  // The version is judged before the item, the item before the option.
  assert.equal(
    r({ request: submitReq({ expectedSessionVersion: 5, questionId: "q-else", optionId: "z" }) }).code,
    "version_conflict",
  );
  assert.equal(r({ request: submitReq({ questionId: "q-else", optionId: "z" }) }).code, "stale_item");
  // A changed item is question_unavailable for every action.
  const edited = mockBankOf([courseM()]);
  const changedItems = items7({ 2: { questionRevision: "f".repeat(64) } });
  for (const action of MOCK_ACTIONS) {
    const refused = decideMockSubmit({
      session: sessionRow(),
      items: changedItems,
      receipt: null,
      request: submitReq({
        action,
        optionId: action === "answer" ? "a" : undefined,
        questionRevision: "f".repeat(64),
      }),
      bank: edited,
      now: NOW,
    });
    assert.equal(refused.code, "question_unavailable", action);
    assert.equal(refused.withSnapshot, true);
  }
  // A finished session refuses a new action.
  const done = sessionRow({
    status: "finished",
    finishedReason: "ended_by_learner",
    version: 2,
    finishedAt: NOW,
    scoreCorrect: 0,
    scoreDenominator: 7,
    withdrawnCount: 0,
  });
  const finishedItems = items7().map((i) => ({ ...i, finalizedWithdrawn: false }));
  assert.equal(
    decideMockSubmit({
      session: done,
      items: finishedItems,
      receipt: null,
      request: submitReq({ expectedSessionVersion: 2 }),
      bank: bank0,
      now: NOW,
    }).code,
    "session_finished",
  );
  // A receipt that was not read is an unreadable state, not "no receipt".
  assert.equal(r({ receipt: undefined }).code, "temporarily_unavailable");
});

test("decide: the deadline comes before the replay and before everything but the input and the session; at the deadline is expired", () => {
  const receipt = { hash: "0".repeat(64), position: 2, resultingVersion: 2 };
  for (const [offset, expired] of /** @type {Array<[number, boolean]>} */ ([
    [-1, false],
    [0, true],
    [1, true],
  ])) {
    const at = new Date(EXPIRES.getTime() + offset);
    const d = decide({ now: at });
    assert.equal(d.ok, !expired, `offset ${offset}`);
    if (expired) {
      assert.equal(d.code, "session_finished");
      assert.equal(d.persistExpiry, true);
    }
    // With a receipt the expiry still wins: the caller finalizes and decides again.
    const r = decide({ now: at, receipt });
    assert.equal(r.persistExpiry === true, expired, `receipt, offset ${offset}`);
  }
  assert.equal(
    decideMockFinish({
      session: sessionRow(),
      items: items7(),
      request: { sessionId: SID, expectedSessionVersion: 1 },
      bank: bank0,
      now: EXPIRES,
    }).persistExpiry,
    true,
  );
  assert.equal(
    decideMockFinish({
      session: sessionRow(),
      items: items7(),
      request: { sessionId: SID, expectedSessionVersion: 1 },
      bank: bank0,
      now: new Date(EXPIRES.getTime() - 1),
    }).ok,
    true,
  );
});

test("decide: a replay is judged by hash, on an active or a finished session alike, before the finished and version checks", () => {
  const req = submitReq();
  const first = decide();
  const receipt = { hash: first.effect.actionHash, position: 2, resultingVersion: 2 };
  // The session has moved on (version 5): the old key still replays.
  const replay = decide({ session: sessionRow({ version: 5 }), receipt });
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(decide({ receipt: { ...receipt, hash: "1".repeat(64) } }).code, "idempotency_conflict");
  assert.equal(decide({ receipt: { ...receipt, hash: "xyz" } }).code, "temporarily_unavailable");
  assert.equal(decide({ receipt: { ...receipt, position: 99 } }).code, "temporarily_unavailable");
  const done = sessionRow({
    status: "finished",
    finishedReason: "ended_by_learner",
    version: 6,
    finishedAt: NOW,
    scoreCorrect: 0,
    scoreDenominator: 7,
    withdrawnCount: 0,
  });
  const finishedItems = items7().map((i) => ({ ...i, finalizedWithdrawn: false }));
  const onFinished = decideMockSubmit({
    session: done,
    items: finishedItems,
    receipt,
    request: req,
    bank: bank0,
    now: NOW,
  });
  assert.equal(onFinished.replayed, true);
  void req;
});

test("decide start: receipt, active mock, replace, in the order of the design; an expired mock must have been finalized first", () => {
  const req = { idempotencyKey: key(21), courseId: "course-m", mode: "mock_exam" };
  const d = (/** @type {any} */ over = {}) =>
    decideMockStart({ request: req, receipt: null, active: null, target: undefined, now: NOW, ...over });
  assert.deepEqual(d().kind, "create");
  assert.equal(d({ active: sessionRow() }).kind, "resume");
  assert.equal(
    d({ receipt: { hash: mockStartHash({ courseId: "course-m", replace: null }) } }).kind,
    "replay",
  );
  assert.equal(d({ receipt: { hash: "0".repeat(64) } }).code, "idempotency_conflict");
  assert.equal(d({ receipt: undefined }).code, "temporarily_unavailable");
  assert.equal(d({ active: undefined }).code, "temporarily_unavailable");
  assert.equal(d({ active: sessionRow({ courseId: "other" }) }).code, "temporarily_unavailable");
  assert.throws(() => d({ active: sessionRow({ expiresAt: NOW }) }), TypeError);
  const rep = { ...req, replace: { sessionId: SID, expectedSessionVersion: 1 } };
  assert.equal(
    decideMockStart({ request: rep, receipt: null, active: sessionRow(), target: sessionRow(), now: NOW })
      .replaces,
    SID,
  );
  assert.equal(
    decideMockStart({ request: rep, receipt: null, active: sessionRow(), target: null, now: NOW }).code,
    "not_found",
  );
  assert.equal(
    decideMockStart({ request: rep, receipt: null, active: sessionRow(), target: undefined, now: NOW }).code,
    "temporarily_unavailable",
  );
  assert.equal(
    decideMockStart({
      request: { ...rep, replace: { sessionId: SID, expectedSessionVersion: 9 } },
      receipt: null,
      active: sessionRow(),
      target: sessionRow(),
      now: NOW,
    }).code,
    "version_conflict",
  );
  assert.equal(
    decideMockStart({
      request: rep,
      receipt: null,
      active: null,
      target: sessionRow({
        status: "finished",
        finishedReason: "expired",
        finishedAt: NOW,
        scoreCorrect: 0,
        scoreDenominator: 7,
        withdrawnCount: 0,
      }),
      now: NOW,
    }).code,
    "session_finished",
  );
  assert.equal(
    decideMockStart({
      request: rep,
      receipt: null,
      active: sessionRow(),
      target: { ...sessionRow(), mode: "practice" },
      now: NOW,
    }).code,
    "mode_not_available",
  );
});

// ------------------------------------------------------------ finalization plan

const plan = (/** @type {any} */ over = {}) =>
  planMockFinalization({
    session: sessionRow(),
    items: items7(),
    bank: bank0,
    clock: NOW,
    event: "finish",
    ...over,
  });
const ans = (/** @type {string} */ option, /** @type {boolean} */ correct) => ({
  selectedOptionId: option,
  correct,
});

test("T8 plan: answered items one attempt each with the stored correctness and domain; unanswered eligible ones incorrect once there is an answer", () => {
  const p = plan({ items: items7({ 0: ans("a", true), 3: ans("b", false), 4: ans("c", true) }) });
  assert.equal(p.reason, "ended_by_learner");
  assert.equal(p.instant.getTime(), NOW.getTime());
  assert.deepEqual(
    p.attempts.map((a) => [a.position, a.correct, a.linked, a.domain]),
    [
      [0, true, true, "domain-1"],
      [1, false, false, "domain-1"],
      [2, false, false, "domain-1"],
      [3, false, true, "domain-2"],
      [4, true, true, "domain-2"],
      [5, false, false, "domain-3"],
      [6, false, false, "domain-3"],
    ],
  );
  assert.deepEqual(p.session.score, { correct: 2, denominator: 7, withdrawn: 0 });
  assert.deepEqual(
    p.marks.map((m) => [m.position, m.withdrawn]),
    [
      [1, false],
      [2, false],
      [5, false],
      [6, false],
    ],
  );
  assert.equal(p.session.version, 2);
  assert.equal(p.session.finishedAt.getTime(), NOW.getTime());
});

test("T8 plan: a mock with no answer records no attempt and keeps its unanswered items in the denominator", () => {
  const p = plan();
  assert.deepEqual(p.attempts, []);
  assert.deepEqual(p.session.score, { correct: 0, denominator: 7, withdrawn: 0 });
  assert.equal(p.marks.length, 7);
});

test("T8 plan: unanswered items that changed or are gone are withdrawn: no attempt, out of the denominator; an answered one counts however it changed", () => {
  const edited = mockBankOf([courseM()]);
  const rows = items7({
    0: ans("a", true),
    1: { questionRevision: "e".repeat(64) },
    2: { contentMac: "e".repeat(64) },
    0.5: undefined,
  });
  rows[0] = { ...rows[0], questionRevision: "e".repeat(64) };
  const p = plan({ items: rows, bank: edited });
  assert.deepEqual(p.session.score, { correct: 1, denominator: 5, withdrawn: 2 });
  assert.deepEqual(
    p.marks.filter((m) => m.withdrawn).map((m) => m.position),
    [1, 2],
  );
  assert.equal(
    p.attempts.some((a) => a.position === 1 || a.position === 2),
    false,
  );
  assert.equal(
    p.attempts.some((a) => a.position === 0 && a.linked),
    true,
  );
  // Everything withdrawn and nothing answered: a finalization with an empty denominator, no attempt.
  const gone = mockBankOf([mockCourse("other", [{ need: 1, bank: 2 }])]);
  const all = plan({ bank: gone });
  assert.deepEqual(all.session.score, { correct: 0, denominator: 0, withdrawn: 7 });
  assert.deepEqual(all.attempts, []);
});

test("T8 plan: the instant is the clock, or the deadline when the clock went past it; the reason follows", () => {
  const late = new Date(EXPIRES.getTime() + 90_000);
  const expired = plan({ clock: late, event: "expire" });
  assert.equal(expired.reason, "expired");
  assert.equal(expired.instant.getTime(), EXPIRES.getTime());
  assert.equal(expired.session.finishedAt.getTime(), EXPIRES.getTime());
  assert.equal(plan({ event: "replace" }).reason, "replaced");
  // The event must fit the clock: a wrong call, not a quiet rewrite.
  assert.throws(() => plan({ clock: late, event: "finish" }), TypeError);
  assert.throws(() => plan({ clock: NOW, event: "expire" }), TypeError);
  assert.throws(() => plan({ event: "abandon" }), TypeError);
  assert.throws(
    () =>
      plan({
        session: sessionRow({
          status: "finished",
          finishedReason: "expired",
          finishedAt: NOW,
          scoreCorrect: 0,
          scoreDenominator: 7,
          withdrawnCount: 0,
        }),
      }),
    TypeError,
  );
});

// -------------------------------------------------------------- projections

test("projection: an active mock's counts hold no correct and no skipped; items carry the learner's own selection and flag", () => {
  const snap = projectMockSnapshot({
    session: sessionRow(),
    items: items7({ 0: ans("a", true), 1: { ...ans("b", false), flagged: true }, 5: { flagged: true } }),
    bank: bank0,
    now: NOW,
  });
  assert.deepEqual(snap.counts, { total: 7, answered: 2, withdrawn: 0, remaining: 5 });
  assert.deepEqual(snap.items[1], {
    position: 1,
    answered: true,
    flagged: true,
    withdrawn: false,
    selectedOptionId: "b",
  });
  assert.deepEqual(snap.items[5], {
    position: 5,
    answered: false,
    flagged: true,
    withdrawn: false,
    selectedOptionId: null,
  });
  assert.equal(snap.serverNow, NOW.toISOString());
  assert.equal(snap.expiresAt, EXPIRES.toISOString());
  assert.equal(snap.currentItem.position, 2, "the first unanswered");
  assert.equal(snap.currentItem.selectedOptionId, null);
  // Not a field of the output names a key, an outcome or a score.
  const text = JSON.stringify(snap);
  assert.doesNotMatch(text, /correct|skipped|explanation|excerpt|score|EXPLAIN|EXCERPT/);
  // `position` selects the card; everything answered, the first one is shown.
  assert.equal(
    projectMockSnapshot({
      session: sessionRow(),
      items: items7({
        0: ans("a", true),
        1: ans("a", true),
        2: ans("a", true),
        3: ans("a", true),
        4: ans("a", true),
        5: ans("a", true),
        6: ans("a", true),
      }),
      bank: bank0,
      now: NOW,
    }).currentItem.position,
    0,
  );
  assert.equal(
    projectMockSnapshot({ session: sessionRow(), items: items7(), bank: bank0, now: NOW, position: 4 })
      .currentItem.position,
    4,
  );
  assert.throws(
    () => projectMockSnapshot({ session: sessionRow(), items: items7(), bank: bank0, now: NOW, position: 7 }),
    (/** @type {any} */ e) => e.code === "invalid_input",
  );
});

test("projection: a mock past its deadline that nobody finalized is reported finished and expired with no outcome", () => {
  const snap = projectMockSnapshot({
    session: sessionRow(),
    items: items7({ 0: ans("a", true) }),
    bank: bank0,
    now: EXPIRES,
  });
  assert.equal(snap.status, "finished");
  assert.equal(snap.finishedReason, "expired");
  assert.equal(snap.currentItem, null);
  assert.equal("correct" in snap.counts, false);
});

test("projection: a withdrawn unanswered item is reported withdrawn and has no card; its neighbours are unaffected", () => {
  const edited = mockBankOf([courseM()]);
  const rows = items7({ 2: { questionRevision: "e".repeat(64) } });
  const snap = projectMockSnapshot({ session: sessionRow(), items: rows, bank: edited, now: NOW });
  assert.equal(snap.items[2].withdrawn, true);
  assert.deepEqual(snap.counts, { total: 7, answered: 0, withdrawn: 1, remaining: 6 });
  assert.equal(snap.currentItem.position, 0);
  assert.equal(
    projectMockSnapshot({ session: sessionRow(), items: rows, bank: edited, now: NOW, position: 2 })
      .currentItem,
    null,
  );
});

const finishedSession = (/** @type {any} */ over = {}) =>
  sessionRow({
    status: "finished",
    finishedReason: "ended_by_learner",
    version: 2,
    finishedAt: NOW,
    scoreCorrect: 1,
    scoreDenominator: 7,
    withdrawnCount: 0,
    ...over,
  });
const finishedItems = (/** @type {Record<number, any>} */ over = {}) =>
  items7({
    0: { ...ans("a", true), attemptedAt: NOW },
    ...Object.fromEntries([1, 2, 3, 4, 5, 6].map((n) => [n, { finalizedWithdrawn: false }])),
    ...over,
  });

test("results: a finished mock's summary holds the stored score and the per-domain result; an active one holds none", () => {
  const summary = projectMockSummary({
    session: finishedSession(),
    items: finishedItems(),
    bank: bank0,
    now: NOW,
  });
  assert.deepEqual(summary.score, { correct: 1, denominator: 7 });
  assert.deepEqual(
    /** @type {any} */ (summary).domains.map((d) => [
      d.domainId,
      d.title,
      d.correct,
      d.incorrect,
      d.unanswered,
      d.total,
      d.withdrawn,
    ]),
    [
      ["domain-1", "Domain 1", 1, 0, 2, 3, 0],
      ["domain-2", "Domain 2", 0, 0, 2, 2, 0],
      ["domain-3", "Domain 3", 0, 0, 2, 2, 0],
    ],
  );
  assert.equal(summary.finishedAt, NOW.toISOString());
  const active = projectMockSummary({
    session: sessionRow(),
    items: items7({ 0: ans("a", true) }),
    bank: bank0,
    now: NOW,
  });
  assert.equal(active.score, null);
  assert.equal(active.finishedAt, null);
  assert.equal("domains" in active, false);
  assert.equal("items" in active || "currentItem" in active, false);
  // A stored score that does not fit its items is state that cannot be trusted.
  assert.throws(
    () =>
      projectMockSummary({
        session: finishedSession({ scoreCorrect: 2 }),
        items: finishedItems(),
        bank: bank0,
        now: NOW,
      }),
    (/** @type {any} */ e) => e.code === "temporarily_unavailable",
  );
  assert.throws(
    () =>
      projectMockSummary({
        session: finishedSession({ scoreDenominator: 6, withdrawnCount: 1 }),
        items: finishedItems(),
        bank: bank0,
        now: NOW,
      }),
    (/** @type {any} */ e) => e.code === "temporarily_unavailable",
  );
});

test("results: the pages of an active mock hold the learner's own marks only; a finished mock's hold the full items by the A4 table", () => {
  const active = pageMockResults({
    session: sessionRow(),
    items: items7({ 0: ans("a", true) }),
    bank: bank0,
    now: NOW,
    cursor: 0,
    limit: 3,
  });
  assert.equal(active.nextCursor, 3);
  assert.deepEqual(Object.keys(active.items[0]).sort(), [
    "answered",
    "flagged",
    "position",
    "selectedOptionId",
    "withdrawn",
  ]);
  assert.doesNotMatch(JSON.stringify(active), /correct|explanation/);
  const done = pageMockResults({
    session: finishedSession(),
    items: finishedItems(),
    bank: bank0,
    now: NOW,
    cursor: 0,
    limit: 10,
  });
  assert.equal(done.nextCursor, null);
  assert.equal(done.items[0].correct, true);
  assert.equal(
    done.items[0].correctOptionId,
    bank0.getQuestion(items7()[0].questionId).question.options.find((o) => o.correct).id,
  );
  assert.equal(done.items[1].status, "unanswered");
  const tail = pageMockResults({
    session: finishedSession(),
    items: finishedItems(),
    bank: bank0,
    now: NOW,
    cursor: 5,
    limit: 10,
  });
  assert.deepEqual(
    tail.items.map((i) => i.position),
    [5, 6],
  );
  assert.deepEqual(
    pageMockResults({
      session: finishedSession(),
      items: finishedItems(),
      bank: bank0,
      now: NOW,
      cursor: 9,
      limit: 10,
    }),
    { items: [], nextCursor: null },
  );
  assert.throws(
    () =>
      pageMockResults({
        session: sessionRow(),
        items: items7(),
        bank: bank0,
        now: NOW,
        cursor: -1,
        limit: 3,
      }),
    TypeError,
  );
  assert.throws(
    () =>
      pageMockResults({
        session: sessionRow(),
        items: items7(),
        bank: bank0,
        now: NOW,
        cursor: 0,
        limit: 11,
      }),
    TypeError,
  );
});

test("results: after the finalization an unanswered item says what the finalization decided, not what the bundle says today", () => {
  const edited = mockBankOf([courseM()]);
  const rows = finishedItems({
    1: { finalizedWithdrawn: true },
    2: { questionRevision: "e".repeat(64), finalizedWithdrawn: false },
  });
  const session = finishedSession({ scoreDenominator: 6, withdrawnCount: 1 });
  const page = pageMockResults({ session, items: rows, bank: edited, now: NOW, cursor: 0, limit: 10 });
  assert.equal(page.items[1].status, "withdrawn");
  assert.equal(page.items[1].contentChanged, true);
  assert.equal(page.items[2].status, "unanswered");
  assert.equal(page.items[2].contentChanged, true);
  assert.equal(page.items[3].contentChanged, undefined);
});

// ----------------------------------------------------------- unreadable state

test("unreadable: every column that was not read, and every state that does not fit, is temporarily_unavailable, never an empty list or a pass", () => {
  const fails = (/** @type {() => any} */ fn) =>
    assert.throws(fn, (/** @type {any} */ e) => e.code === "temporarily_unavailable");
  const rows = (/** @type {Record<number, any>} */ over) => items7(over);
  const s = sessionRow();
  fails(() => readMockItems([], s));
  fails(() => readMockItems(undefined, s));
  for (const field of [
    "domainId",
    "flagged",
    "skippedAt",
    "actionKey",
    "actionHash",
    "finalizedWithdrawn",
    "attemptedAt",
    "selectedOptionId",
    "correct",
  ]) {
    fails(() => readMockItems(rows({ 0: { [field]: undefined } }), s));
  }
  fails(() => readMockItems(rows({ 0: { selectedOptionId: "a" } }), s)); // an answer with no stored outcome
  fails(() => readMockItems(rows({ 0: { selectedOptionId: "z", correct: true } }), s)); // not one of its options
  fails(() => readMockItems(rows({ 0: { correct: true } }), s)); // an outcome with no answer
  fails(() => readMockItems(rows({ 0: { skippedAt: NOW } }), s));
  fails(() => readMockItems(rows({ 0: { actionKey: key(1), actionHash: "0".repeat(64) } }), s));
  fails(() => readMockItems(rows({ 0: { finalizedWithdrawn: false } }), s)); // a finalization on an active mock
  fails(() => readMockItems(rows({ 0: { attemptedAt: NOW } }), s));
  fails(() => readMockItems(rows({ 1: { position: 0 } }), s)); // a position twice
  fails(() => readMockItems(rows({ 1: { questionId: items7()[0].questionId } }), s)); // a question twice
  const fin = finishedSession();
  fails(() => readMockItems(rows({ 1: { finalizedWithdrawn: null } }), fin)); // a finished mock with an unmarked item
  fails(() => readMockItems(rows({ 0: { ...ans("a", true), attemptedAt: null } }), fin)); // an answer with no attempt
  fails(() =>
    checkMockStoredScore(
      fin,
      readMockItems(finishedItems({ 0: { ...ans("a", false), attemptedAt: NOW } }), fin),
    ),
  );
  // A row of another mode or a mock with a domain is not a mock.
  for (const bad of [{ mode: "practice" }, { domainId: "domain-1" }, { filter: "remaining" }]) {
    fails(() => projectMockSnapshot({ session: sessionRow(bad), items: items7(), bank: bank0, now: NOW }));
  }
  // The decisions turn it into the refusal, they do not throw it.
  assert.equal(decide({ items: [] }).code, "temporarily_unavailable");
  assert.equal(decide({ session: sessionRow({ version: undefined }) }).code, "temporarily_unavailable");
});
