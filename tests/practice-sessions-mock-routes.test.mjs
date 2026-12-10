// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

/**
 * Issue #710, PR2a (A7): the mock exam on the web adapter /api/practice-sessions, through the real app with
 * ACADEMY_SESSIONS=on and ACADEMY_MOCK_SESSIONS=on over a real database and real web sessions. The routes are those
 * of A4 (the same limits, CSRF check, auth and body bound); what is tested here is what the mock adds to them:
 *
 *   contract   the keys of each answer, `position`, the actions, `mock_unavailable` with its counts, the
 *              availability read, `Cache-Control: no-store`, no key signal before the finalization
 *   T12        IDOR (another learner's session id answers byte-identically to an unknown one, on every route, and
 *              writes nothing) and CSRF (every write route refuses a cross-origin request and writes nothing)
 *   T14        no double attempt: a mock writes none while active and, at its finalization, exactly once per
 *              recorded item, through every route that can reach the finalization and under concurrency
 *   channel    the routes serve the web channel only; a request cannot name another, and the MCP channel cannot
 *              reach a mock row
 *
 * Expected values are written out from the fixture rule (tests/helpers/mock-fixture.mjs): course-m has three
 * domains with the quotas 3, 2, 2 out of banks of 6, 5, 4 and a ten minute limit; course-short has a domain
 * that is two questions short. Synthetic data only. The database is a throwaway one migrated by the app's own
 * boot; the file skips without one, and throws under CI (helpers/oauth-db.mjs).
 */
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_SESSIONS = "on";
process.env.ACADEMY_MOCK_SESSIONS = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
delete process.env.ACADEMY_MCP;
delete process.env.ACADEMY_MCP_AUTH;

const { courseM, mockCourse, keyOf, dumpAll, setDeadline, rowsOf } =
  await import("./helpers/mock-fixture.mjs");
const { cleanBanks, key } = await import("./helpers/session-fixture.mjs");
const M = courseM();
const SHORT = mockCourse(
  "course-short",
  [
    { need: 3, bank: 2 },
    { need: 2, bank: 5 },
  ],
  { timeLimitMinutes: 20 },
);
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture({
  bundle: [...M.questions, ...SHORT.questions],
  catalog: [M.catalog, SHORT.catalog],
});

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { loadSessionRuntime } = await import("../server/academy/session/runtime.mjs");
const { SessionError } = await import("../server/academy/session/service.mjs");

const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  pool = new pg.Pool({ connectionString: db.url, max: 10 });
});
after(async () => {
  await pool?.end();
  await authPool.end().catch(() => {});
  await db.drop();
  cleanBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP }, fn);

const ORIGIN = "http://localhost:8080";
const CROSS_ORIGIN = '{"error":"Cross-origin request rejected."}';
const NEED_AUTH = '{"error":"Authentication required"}';
const P = "/api/practice-sessions";
let keys = 7000;
const nextKey = () => key(keys++);
let ips = 1;
let users = 1;
const learner = () => authedUser({ githubLogin: `mock-routes-${users++}` });

/**
 * @param {string | undefined} cookie
 * @param {"GET" | "POST"} method
 * @param {string} path
 * @param {any} [body]
 * @param {{ origin?: string | null, headers?: Record<string, string> }} [o]
 */
async function api(cookie, method, path, body, { origin = ORIGIN, headers = {} } = {}) {
  /** @type {Record<string, string>} */
  const h = { "cf-connecting-ip": `198.51.100.${(ips++ % 250) + 1}`, ...headers };
  if (cookie) h.cookie = cookie;
  if (method === "POST") {
    if (origin !== null) h.origin = origin;
    if (body !== undefined) h["content-type"] = "application/json";
  }
  const res = await app.request(path, {
    method,
    headers: h,
    body: method === "POST" && body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json, headers: res.headers };
}
const startM = (cookie, courseId = "course-m", over = {}) =>
  api(cookie, "POST", `${P}/start`, { idempotencyKey: nextKey(), courseId, mode: "mock_exam", ...over });
const getSnap = async (cookie, snap, position) =>
  (
    await api(
      cookie,
      "GET",
      `${P}/session?sessionId=${snap.sessionId}${position === undefined ? "" : `&position=${position}`}`,
    )
  ).json.snapshot;
const act = (snap, action, item, over = {}) => ({
  sessionId: snap.sessionId,
  expectedSessionVersion: snap.sessionVersion,
  questionId: item.questionId,
  questionRevision: item.questionRevision,
  action,
  ...(action === "answer" ? { optionId: over.optionId ?? "a" } : {}),
  idempotencyKey: nextKey(),
  ...over,
});
/** Answers the item at `position` with its key (or `optionId`); returns the response and the new snapshot. */
async function answerAt(cookie, snap, position, optionId) {
  const card = (await getSnap(cookie, snap, position)).currentItem;
  const res = await api(
    cookie,
    "POST",
    `${P}/submit`,
    act(snap, "answer", card, { optionId: optionId ?? keyOf(card.questionId) }),
  );
  assert.equal(res.status, 200, res.text);
  return { card, res, snap: res.json.snapshot };
}
/** A learner with a started mock. */
async function begin(courseId = "course-m") {
  const l = await learner();
  const res = await startM(l.cookie, courseId);
  assert.equal(res.status, 200, res.text);
  return { ...l, snap: res.json.snapshot };
}
const attemptCount = async (userId) =>
  Number((await pool.query(`SELECT count(*) FROM attempts WHERE user_id = $1`, [userId])).rows[0].count);
const attemptsByQuestion = async (userId) =>
  (
    await pool.query(`SELECT question_id, count(*)::int AS n FROM attempts WHERE user_id = $1 GROUP BY 1`, [
      userId,
    ])
  ).rows;

/** Every key of a JSON value, at any depth. */
function keysOf(value, out = new Set()) {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  return out;
}
const KEY_SIGNALS = [
  "correct",
  "correctOptionId",
  "correctCount",
  "explanation",
  "explanations",
  "excerpt",
  "skipped",
];
/** No key of an active mock's answer is a function of the answer key. */
function assertNoKeySignal(res, what) {
  assert.equal(res.status, 200, `${what}: ${res.text}`);
  const found = [...keysOf(res.json)].filter((k) => KEY_SIGNALS.includes(k));
  assert.deepEqual(found, [], `${what} carries ${found}`);
  assert.doesNotMatch(
    res.text,
    /EXPLAIN|EXCERPT|SRC-TITLE/,
    `${what} carries question-bank text of the answers`,
  );
}

// ----------------------------------------------------------------- the contract

/** The keys of the card a mock serves for one question (the unanswered/answered state is `selectedOptionId`). */
const EXPECTED_CARD_KEYS = [
  "domainTitle",
  "flagged",
  "options",
  "position",
  "questionId",
  "questionRevision",
  "selectedOptionId",
  "stem",
];
/** The keys of the snapshot of an active mock. */
const EXPECTED_SNAPSHOT_KEYS = [
  "counts",
  "courseId",
  "currentItem",
  "domainId",
  "expiresAt",
  "filter",
  "items",
  "mode",
  "serverNow",
  "sessionId",
  "sessionVersion",
  "status",
];

it("start: the keys of the answer, the items of a mock, no-store, no key signal", async () => {
  const l = await learner();
  const res = await startM(l.cookie);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(Object.keys(res.json).sort(), ["resumed", "snapshot"]);
  assert.equal(res.json.resumed, false);
  const s = res.json.snapshot;
  assert.equal(s.mode, "mock_exam");
  assert.equal(s.filter, "all");
  assert.equal(s.domainId, null);
  assert.equal(s.status, "active");
  assert.deepEqual(s.counts, { total: 7, answered: 0, withdrawn: 0, remaining: 7 });
  assert.equal(s.items.length, 7);
  assert.deepEqual(Object.keys(s.items[0]).sort(), [
    "answered",
    "flagged",
    "position",
    "selectedOptionId",
    "withdrawn",
  ]);
  assert.equal(typeof s.serverNow, "string");
  assert.ok(
    new Date(s.expiresAt).getTime() - new Date(s.serverNow).getTime() > 599_000,
    "ten minutes from the start",
  );
  assertNoKeySignal(res, "start");
});

it("start is idempotent by key and resumes the learner's active mock", async () => {
  const l = await learner();
  const k = nextKey();
  const a = await startM(l.cookie, "course-m", { idempotencyKey: k });
  const b = await startM(l.cookie, "course-m", { idempotencyKey: k });
  assert.equal(b.status, 200);
  assert.equal(b.json.snapshot.sessionId, a.json.snapshot.sessionId);
  const c = await startM(l.cookie);
  assert.equal(c.json.resumed, true);
  assert.equal(c.json.snapshot.sessionId, a.json.snapshot.sessionId);
});

it("start refuses `filter`, `size` and `domainId` for a mock and writes nothing", async () => {
  const l = await learner();
  const before = await dumpAll(pool, l.userId);
  for (const extra of [{ filter: "all" }, { size: 7 }, { domainId: "domain-1" }]) {
    const res = await startM(l.cookie, "course-m", extra);
    assert.equal(res.status, 400, res.text);
    assert.equal(res.text, '{"error":"invalid_input"}');
  }
  assert.deepEqual(await dumpAll(pool, l.userId), before);
});

it("get with `position` returns that item's card; without it the first unanswered; a bad position is invalid_input", async () => {
  const { cookie, snap } = await begin();
  const first = (await getSnap(cookie, snap)).currentItem;
  const third = (await getSnap(cookie, snap, 2)).currentItem;
  assert.notEqual(third.questionId, first.questionId);
  assert.equal(third.selectedOptionId, null);
  // The first unanswered moves on once position 0 is answered; an explicit position still wins.
  const { snap: after } = await answerAt(cookie, snap, 0);
  assert.equal(
    (await getSnap(cookie, after)).currentItem.questionId,
    (await getSnap(cookie, after, 1)).currentItem.questionId,
  );
  assert.equal((await getSnap(cookie, after, 0)).currentItem.selectedOptionId, keyOf(first.questionId));
  for (const bad of ["7", "-1", "x", "1.0", "01", "", "99999999999999999999"]) {
    const res = await api(cookie, "GET", `${P}/session?sessionId=${snap.sessionId}&position=${bad}`);
    assert.equal(res.status, 400, `position=${JSON.stringify(bad)}: ${res.text}`);
    assert.equal(res.text, '{"error":"invalid_input"}');
  }
  const twice = await api(cookie, "GET", `${P}/session?sessionId=${snap.sessionId}&position=1&position=2`);
  assert.equal(twice.status, 400);
  assert.equal(twice.text, '{"error":"invalid_input"}');
});

it("get /session of an active mock: `snapshot` and nothing else, no key signal at any depth, for every position, by id and by course", async () => {
  const { cookie, snap } = await begin();
  let s = snap;
  const reads = async (what) => {
    /** @type {Array<[string, string]>} */
    const urls = [
      ["by id", `sessionId=${s.sessionId}`],
      ["by course and mode", "courseId=course-m&mode=mock_exam"],
      ...[0, 1, 2, 3, 4, 5, 6].map(
        (p) => /** @type {[string, string]} */ ([`position ${p}`, `sessionId=${s.sessionId}&position=${p}`]),
      ),
    ];
    for (const [how, query] of urls) {
      const res = await api(cookie, "GET", `${P}/session?${query}`);
      const label = `${what}, ${how}`;
      assertNoKeySignal(res, label);
      assert.deepEqual(Object.keys(res.json), ["snapshot"], `${label}: the answer's keys`);
      assert.equal(res.headers.get("cache-control"), "no-store", label);
      assert.deepEqual(
        Object.keys(res.json.snapshot).sort(),
        EXPECTED_SNAPSHOT_KEYS,
        `${label}: the snapshot's keys`,
      );
      // The card: the question and what the learner chose, never the key.
      const card = res.json.snapshot.currentItem;
      assert.ok(card, `${label}: a card`);
      assert.deepEqual(
        Object.keys(card).sort(),
        EXPECTED_CARD_KEYS,
        `${label}: the card's keys are those of the design, none is a function of the key`,
      );
      for (const o of card.options) assert.deepEqual(Object.keys(o).sort(), ["id", "text"], label);
    }
  };
  await reads("fresh");
  s = (await answerAt(cookie, s, 0)).snap;
  s = (await answerAt(cookie, s, 1, "b")).snap;
  await reads("two answered (one right, one wrong)");
  const card = (await getSnap(cookie, s, 2)).currentItem;
  s = (await api(cookie, "POST", `${P}/submit`, act(s, "flag", card))).json.snapshot;
  s = (await api(cookie, "POST", `${P}/submit`, act(s, "clear", card))).json.snapshot;
  await reads("flagged and cleared");
});

it("get by course and mode finds the learner's active mock", async () => {
  const { cookie, snap } = await begin();
  const res = await api(cookie, "GET", `${P}/session?courseId=course-m&mode=mock_exam`);
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.snapshot.sessionId, snap.sessionId);
  assert.equal(
    (await api(cookie, "GET", `${P}/session?courseId=course-m`)).status,
    404,
    "practice is another mode",
  );
});

it("actions: answer, change, clear, flag, unflag; each answers `action` and a snapshot, never a feedback or a key", async () => {
  const { cookie, snap } = await begin();
  const card = (await getSnap(cookie, snap)).currentItem;
  let s = snap;
  /** @param {string} action @param {any} [over] */
  const send = async (action, over = {}) => {
    const body = act(s, action, card, over);
    const res = await api(cookie, "POST", `${P}/submit`, body);
    assertNoKeySignal(res, action);
    assert.deepEqual(Object.keys(res.json).sort(), ["action", "replayed", "snapshot"], action);
    assert.equal(res.json.replayed, false);
    assert.deepEqual(res.json.action, {
      position: 0,
      questionId: card.questionId,
      action,
      optionId: action === "answer" ? body.optionId : null,
      sessionVersion: s.sessionVersion + 1,
    });
    s = res.json.snapshot;
    return { body, res };
  };
  await send("answer", { optionId: "b" });
  assert.deepEqual(s.items[0], {
    position: 0,
    answered: true,
    flagged: false,
    withdrawn: false,
    selectedOptionId: "b",
  });
  const { body: rightBody } = await send("answer", { optionId: keyOf(card.questionId) });
  assert.equal(s.items[0].selectedOptionId, keyOf(card.questionId), "a mock answer can be revised");
  await send("flag");
  assert.equal(s.items[0].flagged, true);
  await send("unflag");
  assert.equal(s.items[0].flagged, false);
  await send("clear");
  assert.deepEqual(s.items[0], {
    position: 0,
    answered: false,
    flagged: false,
    withdrawn: false,
    selectedOptionId: null,
  });
  assert.equal(s.counts.answered, 0);
  assert.deepEqual(Object.keys(s.counts).sort(), ["answered", "remaining", "total", "withdrawn"]);
  // A replayed key answers its recorded action, writes nothing and carries the current snapshot.
  const l = await pool.query(`SELECT user_id FROM academy_session WHERE id = $1`, [snap.sessionId]);
  const before = await dumpAll(pool, l.rows[0].user_id);
  const replay = await api(cookie, "POST", `${P}/submit`, rightBody);
  assert.equal(replay.status, 200, replay.text);
  assert.equal(replay.json.replayed, true);
  assert.equal(replay.json.action.action, "answer");
  assertNoKeySignal(replay, "replay");
  assert.deepEqual(await dumpAll(pool, l.rows[0].user_id), before);
});

it("submit: `skip` is refused for a mock, an answer needs its option, an option is refused on the other actions, a stale version conflicts", async () => {
  const { cookie, snap } = await begin();
  const card = (await getSnap(cookie, snap)).currentItem;
  const bad = [
    act(snap, "skip", card),
    { ...act(snap, "answer", card), optionId: undefined },
    act(snap, "flag", card, { optionId: "a" }),
    act(snap, "nope", card),
  ];
  for (const body of bad) {
    const res = await api(cookie, "POST", `${P}/submit`, body);
    assert.equal(res.status, 400, `${body.action}: ${res.text}`);
    assert.equal(res.text, '{"error":"invalid_input"}');
  }
  const first = await api(cookie, "POST", `${P}/submit`, act(snap, "flag", card));
  assert.equal(first.status, 200);
  const stale = await api(cookie, "POST", `${P}/submit`, act(snap, "unflag", card));
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, "version_conflict");
  assertNoKeySignal({ ...stale, status: 200 }, "conflict");
  assert.ok(stale.json.snapshot, "a conflict carries the snapshot");
  // The practice-only action stays refused on a practice session, and the mock-only ones are invalid there.
  const p = await api(cookie, "POST", `${P}/start`, { idempotencyKey: nextKey(), courseId: "course-m" });
  assert.equal(p.status, 200);
  const pc = p.json.snapshot.currentItem;
  const clear = await api(cookie, "POST", `${P}/submit`, act(p.json.snapshot, "clear", pc));
  assert.equal(clear.status, 400);
});

it("results of an active mock: the learner's own marks, no outcome of any kind; paged", async () => {
  const { cookie, snap } = await begin();
  const { snap: s1 } = await answerAt(cookie, snap, 2);
  const res = await api(cookie, "GET", `${P}/results?sessionId=${s1.sessionId}&limit=3`);
  assertNoKeySignal(res, "results");
  assert.deepEqual(Object.keys(res.json).sort(), ["items", "nextCursor", "summary"]);
  assert.equal(res.json.summary.score, null);
  assert.equal(res.json.summary.finishedAt, null);
  assert.equal(res.json.summary.domains, undefined);
  assert.equal(res.json.items.length, 3);
  assert.equal(res.json.nextCursor, 3);
  assert.deepEqual(res.json.items[2], {
    position: 2,
    answered: true,
    flagged: false,
    withdrawn: false,
    selectedOptionId: keyOf((await getSnap(cookie, s1, 2)).currentItem.questionId),
  });
  const rest = await api(cookie, "GET", `${P}/results?sessionId=${s1.sessionId}&cursor=3&limit=10`);
  assert.equal(rest.json.items.length, 4);
  assert.equal(rest.json.nextCursor, null);
});

it("finish: the final snapshot, the per-domain result, the full results; a second finish is session_finished and writes nothing", async () => {
  const { cookie, userId, snap } = await begin();
  // Positions 0 and 1 right, 2 wrong (domain-1 has quota 3); 3 right (domain-2); the rest unanswered.
  let s = snap;
  for (const [position, right] of [
    [0, true],
    [1, true],
    [2, false],
    [3, true],
  ]) {
    const card = (await getSnap(cookie, s, position)).currentItem;
    const wrong = ["a", "b", "c", "d"].find((o) => o !== keyOf(card.questionId));
    const res = await api(
      cookie,
      "POST",
      `${P}/submit`,
      act(s, "answer", card, { optionId: right ? keyOf(card.questionId) : wrong }),
    );
    s = res.json.snapshot;
  }
  const fin = await api(cookie, "POST", `${P}/finish`, {
    sessionId: s.sessionId,
    expectedSessionVersion: s.sessionVersion,
  });
  assert.equal(fin.status, 200, fin.text);
  assert.deepEqual(Object.keys(fin.json), ["snapshot"]);
  assert.equal(fin.json.snapshot.status, "finished");
  assert.equal(fin.json.snapshot.finishedReason, "ended_by_learner");
  assert.equal(fin.json.snapshot.counts.correct, 3);
  const results = await api(cookie, "GET", `${P}/results?sessionId=${s.sessionId}&limit=10`);
  assert.equal(results.status, 200);
  assert.deepEqual(results.json.summary.score, { correct: 3, denominator: 7 });
  assert.deepEqual(
    results.json.summary.domains.map((d) => [
      d.domainId,
      d.correct,
      d.incorrect,
      d.unanswered,
      d.total,
      d.withdrawn,
    ]),
    [
      ["domain-1", 2, 1, 0, 3, 0],
      ["domain-2", 1, 0, 1, 2, 0],
      ["domain-3", 0, 0, 2, 2, 0],
    ],
  );
  assert.equal(results.json.items.length, 7);
  const before = await dumpAll(pool, userId);
  const again = await api(cookie, "POST", `${P}/finish`, {
    sessionId: s.sessionId,
    expectedSessionVersion: fin.json.snapshot.sessionVersion,
  });
  assert.equal(again.status, 409);
  assert.equal(again.json.error, "session_finished");
  assert.equal(again.json.snapshot.status, "finished");
  assert.deepEqual(await dumpAll(pool, userId), before);
});

it("an unavailable mock: 409 mock_unavailable with the counts and the reason, nothing written; practice and other courses unaffected", async () => {
  const l = await learner();
  const before = await dumpAll(pool, l.userId);
  const res = await startM(l.cookie, "course-short");
  assert.equal(res.status, 409);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.deepEqual(res.json, {
    error: "mock_unavailable",
    reason: "deficit",
    deficits: [{ domainId: "domain-1", need: 3, eligible: 2 }],
  });
  assert.doesNotMatch(res.text, /q-course-short|STEM|snapshot/);
  assert.deepEqual(await dumpAll(pool, l.userId), before, "no session, no quota, no receipt");
  const practice = await api(l.cookie, "POST", `${P}/start`, {
    idempotencyKey: nextKey(),
    courseId: "course-short",
  });
  assert.equal(practice.status, 200, "practice keeps working on the course whose mock is unavailable");
  assert.equal((await startM(l.cookie)).status, 200);
  assert.equal((await startM(l.cookie, "no-such-course")).status, 400);
});

// ------------------------------------------------------------------ availability

it("GET /mock-availability: the counts of a course, the deficits of another, refusals, no write", async () => {
  const l = await learner();
  const before = await dumpAll(pool, l.userId);
  const m = await api(l.cookie, "GET", `${P}/mock-availability?courseId=course-m`);
  assert.equal(m.status, 200, m.text);
  assert.equal(m.headers.get("cache-control"), "no-store");
  assert.deepEqual(m.json, {
    courseId: "course-m",
    available: true,
    reason: null,
    questionCount: 7,
    timeLimitMinutes: 10,
    discloseBankSize: true,
    bankSize: 15,
    domains: [
      { domainId: "domain-1", title: "Domain 1", need: 3, eligible: 6 },
      { domainId: "domain-2", title: "Domain 2", need: 2, eligible: 5 },
      { domainId: "domain-3", title: "Domain 3", need: 2, eligible: 4 },
    ],
    deficits: [],
  });
  const s = await api(l.cookie, "GET", `${P}/mock-availability?courseId=course-short`);
  assert.equal(s.json.available, false);
  assert.equal(s.json.reason, "deficit");
  assert.equal(s.json.bankSize, 7);
  assert.deepEqual(s.json.deficits, [{ domainId: "domain-1", need: 3, eligible: 2 }]);
  assert.doesNotMatch(m.text + s.text, /q-course|STEM|TEXT|EXPLAIN|revision/i, "counts only");
  for (const [query, status] of /** @type {Array<[string, number]>} */ ([
    ["", 400],
    ["?courseId=", 400],
    ["?courseId=nope", 400],
    ["?courseId=course-m&courseId=course-m", 400],
  ])) {
    const res = await api(l.cookie, "GET", `${P}/mock-availability${query}`);
    assert.equal(res.status, status, query);
    assert.equal(res.text, '{"error":"invalid_input"}', query);
  }
  assert.deepEqual(await dumpAll(pool, l.userId), before);
  const anon = await api(undefined, "GET", `${P}/mock-availability?courseId=course-m`);
  assert.equal(anon.status, 401);
  assert.equal(anon.text, NEED_AUTH);
  assert.equal((await api(l.cookie, "POST", `${P}/mock-availability`, {})).status, 404, "a read only");
});

it("GET /mock-availability: a bank or a configuration that cannot be read is 503 temporarily_unavailable, never a deficit, never available, never an empty answer", async () => {
  const { createPracticeSessionsRouter } = await import("../server/routes/practice-sessions.mjs");
  const { createSessionService } = await import("../server/academy/session/service.mjs");
  const l = await learner();
  const real = loadSessionRuntime({ pool, mockEnabled: true }).bank;
  const whole = real.listQuestions("course-m");
  assert.equal(whole.length, 15, "the control reads a real course");
  // Each of these is a bank that cannot answer for a course it lists: the policy reads it as "could not observe".
  /** @type {Array<[string, Record<string, Function>]>} */
  const BROKEN = [
    [
      "a domain the bank cannot list",
      { listQuestions: (c, d) => (d == null ? real.listQuestions(c) : undefined) },
    ],
    [
      "a course the bank cannot list",
      { listQuestions: (c, d) => (d == null ? undefined : real.listQuestions(c, d)) },
    ],
    [
      "domains that do not add up to the course",
      {
        listQuestions: (c, d) =>
          d == null ? [...real.listQuestions(c), whole[0]] : real.listQuestions(c, d),
      },
    ],
    ["no mock block for a listed course", { getMockConfig: () => undefined }],
    [
      "a disclosure flag that is not a boolean",
      { getMockConfig: (c) => ({ ...real.getMockConfig(c), discloseBankSize: "yes" }) },
    ],
    [
      "a quota that is not a count",
      {
        getMockConfig: (c) => {
          const cfg = real.getMockConfig(c);
          return { ...cfg, domains: cfg.domains.map((d) => ({ ...d, mockQuestions: "1" })) };
        },
      },
    ],
  ];
  /** @param {Record<string, Function>} over */
  const routerOver = (over) => {
    const service = createSessionService({ pool, bank: { ...real, ...over }, mockEnabled: true });
    const router = createPracticeSessionsRouter({
      service,
      getUser: async () => ({ id: l.userId }),
      logger: { warn() {} },
    });
    return { service, router };
  };
  const before = await dumpAll(pool, l.userId);
  const control = routerOver({});
  const ok = await control.router.request("/mock-availability?courseId=course-m");
  assert.equal(ok.status, 200, "the same wiring over a readable bank answers");
  assert.equal((await ok.json()).available, true);
  for (const [name, over] of BROKEN) {
    const { service, router } = routerOver(over);
    const err = await service.mockAvailability(l.userId, { courseId: "course-m" }).then(
      () => assert.fail(`${name}: the service answered`),
      (e) => e,
    );
    assert.ok(err instanceof SessionError, `${name}: ${err?.stack}`);
    assert.equal(err.code, "temporarily_unavailable", name);
    const res = await router.request("/mock-availability?courseId=course-m");
    assert.equal(res.status, 503, name);
    assert.equal(res.headers.get("cache-control"), "no-store", name);
    const text = await res.text();
    assert.equal(text, '{"error":"temporarily_unavailable"}', `${name}: an error, not an answer`);
    assert.doesNotMatch(text, /"available"|"deficits"|"bankSize"|"domains"/, name);
  }
  assert.deepEqual(await dumpAll(pool, l.userId), before, "nothing was written");
});

it("the availability read and the session routes share one limit per learner (60 a minute)", async () => {
  const l = await learner();
  let last;
  for (let n = 0; n < 60; n += 1) {
    last = await api(l.cookie, "GET", `${P}/mock-availability?courseId=course-m`);
    assert.equal(last.status, 200, `request ${n + 1}`);
  }
  const over = await api(l.cookie, "GET", `${P}/session?courseId=course-m&mode=mock_exam`);
  assert.equal(over.status, 429);
  assert.equal(over.text, '{"error":"Too many requests. Please try again later."}');
  assert.equal((await api(l.cookie, "GET", `${P}/mock-availability?courseId=course-m`)).status, 429);
});

// ------------------------------------------------------------------- T12: IDOR

it("T12 IDOR: another learner's session id answers byte-identically to an unknown one, on every route, and writes nothing", async () => {
  const a = await begin();
  const { snap } = await answerAt(a.cookie, a.snap, 0);
  const b = await learner();
  const unknown = "cccccccc-0000-4000-8000-00000000dead";
  const card = (await getSnap(a.cookie, snap, 1)).currentItem;
  const aBefore = await dumpAll(pool, a.userId);
  const bBefore = await dumpAll(pool, b.userId);
  /** @param {string} id the session id the request names */
  /** @returns {Array<[string, () => Promise<any>]>} */
  const probes = (id) => [
    ["get", () => api(b.cookie, "GET", `${P}/session?sessionId=${id}`)],
    ["get position", () => api(b.cookie, "GET", `${P}/session?sessionId=${id}&position=1`)],
    ["get bad position", () => api(b.cookie, "GET", `${P}/session?sessionId=${id}&position=99`)],
    ["results", () => api(b.cookie, "GET", `${P}/results?sessionId=${id}`)],
    ["results page", () => api(b.cookie, "GET", `${P}/results?sessionId=${id}&cursor=3&limit=2`)],
    [
      "submit answer",
      () =>
        api(b.cookie, "POST", `${P}/submit`, {
          ...act({ sessionId: id, sessionVersion: snap.sessionVersion }, "answer", card, { optionId: "a" }),
          expectedSessionVersion: snap.sessionVersion,
        }),
    ],
    [
      "submit flag",
      () =>
        api(b.cookie, "POST", `${P}/submit`, {
          ...act({ sessionId: id }, "flag", card),
          expectedSessionVersion: snap.sessionVersion,
        }),
    ],
    [
      "submit clear",
      () =>
        api(b.cookie, "POST", `${P}/submit`, {
          ...act({ sessionId: id }, "clear", card),
          expectedSessionVersion: snap.sessionVersion,
        }),
    ],
    [
      "finish",
      () =>
        api(b.cookie, "POST", `${P}/finish`, { sessionId: id, expectedSessionVersion: snap.sessionVersion }),
    ],
  ];
  const foreign = probes(snap.sessionId);
  const absent = probes(unknown);
  for (let n = 0; n < foreign.length; n += 1) {
    const f = await foreign[n][1]();
    const u = await absent[n][1]();
    assert.equal(f.status, 404, `${foreign[n][0]}: ${f.text}`);
    assert.equal(f.text, '{"error":"not_found"}', foreign[n][0]);
    assert.equal(f.text, u.text, `${foreign[n][0]}: foreign equals unknown`);
    assert.deepEqual(
      [...f.headers.entries()].filter(([k]) => k !== "date"),
      [...u.headers.entries()].filter(([k]) => k !== "date"),
      `${foreign[n][0]}: headers`,
    );
  }
  // The other learner's active mock is not found by course either.
  const byCourse = await api(b.cookie, "GET", `${P}/session?courseId=course-m&mode=mock_exam`);
  assert.equal(byCourse.status, 404);
  assert.deepEqual(await dumpAll(pool, a.userId), aBefore, "the owner's rows did not move");
  assert.deepEqual(await dumpAll(pool, b.userId), bBefore, "the intruder wrote nothing");
});

it("T12 IDOR: the owner's idempotency keys are not the intruder's: no replay, no read of the owner's receipt", async () => {
  const a = await begin();
  const aStart = await pool.query(`SELECT start_key FROM academy_session_start WHERE session_id = $1`, [
    a.snap.sessionId,
  ]);
  const b = await learner();
  // B starts with the very key A started with (a random key would do; this one is known to exist).
  assert.equal(aStart.rows.length, 1, "the owner's start receipt exists");
  const key0 = aStart.rows[0].start_key;
  const bStart = await api(b.cookie, "POST", `${P}/start`, {
    idempotencyKey: key0,
    courseId: "course-m",
    mode: "mock_exam",
  });
  assert.equal(bStart.status, 200, bStart.text);
  assert.notEqual(bStart.json.snapshot.sessionId, a.snap.sessionId, "a key is per learner");
  assert.equal(bStart.json.resumed, false);
  // A submits with a key; B submits the SAME key on B's own session: it is not a replay of A's action.
  const aCard = (await getSnap(a.cookie, a.snap, 0)).currentItem;
  const k = nextKey();
  const aBody = { ...act(a.snap, "answer", aCard, { optionId: "a" }), idempotencyKey: k };
  assert.equal((await api(a.cookie, "POST", `${P}/submit`, aBody)).status, 200);
  const bSnap = bStart.json.snapshot;
  const bCard = (await getSnap(b.cookie, bSnap, 0)).currentItem;
  const bRes = await api(b.cookie, "POST", `${P}/submit`, {
    ...act(bSnap, "answer", bCard, { optionId: "b" }),
    idempotencyKey: k,
  });
  assert.equal(bRes.status, 200, bRes.text);
  assert.equal(bRes.json.replayed, false);
  assert.equal(bRes.json.snapshot.items[0].selectedOptionId, "b");
  assert.equal((await getSnap(a.cookie, a.snap, 0)).items[0].selectedOptionId, "a", "A's answer is A's");
});

// -------------------------------------------------------------------- T12: CSRF

it("T12 CSRF: every write route refuses a cross-origin request, with a valid session, and writes nothing", async () => {
  const a = await begin();
  const card = (await getSnap(a.cookie, a.snap)).currentItem;
  const bodies = {
    start: { idempotencyKey: nextKey(), courseId: "course-m", mode: "mock_exam" },
    submit: act(a.snap, "answer", card, { optionId: "a" }),
    finish: { sessionId: a.snap.sessionId, expectedSessionVersion: a.snap.sessionVersion },
  };
  const before = await dumpAll(pool, a.userId);
  const hostile = [
    { origin: "http://evil.test" },
    { origin: "null" },
    { origin: "http://localhost:8081" },
    { origin: "https://localhost:8080" },
    { origin: ORIGIN, headers: { "sec-fetch-site": "cross-site" } },
    { origin: null, headers: { "sec-fetch-site": "cross-site" } },
  ];
  for (const [route, body] of Object.entries(bodies)) {
    for (const o of hostile) {
      const res = await api(a.cookie, "POST", `${P}/${route}`, body, o);
      assert.equal(res.status, 403, `${route} ${JSON.stringify(o)}: ${res.text}`);
      assert.equal(res.text, CROSS_ORIGIN);
      assert.equal(res.headers.get("cache-control"), "no-store");
    }
  }
  assert.deepEqual(await dumpAll(pool, a.userId), before, "a refused request writes nothing");
  // The same bodies from the site's own origin are served (the check is the only difference). The finish is built
  // from the snapshot that the submit answered, because the submit moved the version.
  const started = await api(a.cookie, "POST", `${P}/start`, bodies.start, { origin: ORIGIN });
  assert.equal(started.status, 200, started.text);
  const submitted = await api(a.cookie, "POST", `${P}/submit`, bodies.submit, { origin: ORIGIN });
  assert.equal(submitted.status, 200, submitted.text);
  const finished = await api(
    a.cookie,
    "POST",
    `${P}/finish`,
    { sessionId: a.snap.sessionId, expectedSessionVersion: submitted.json.snapshot.sessionVersion },
    { origin: ORIGIN },
  );
  assert.equal(finished.status, 200, finished.text);
});

it("T12 CSRF: the origin is judged before the session (403 beats 401), the session before the body", async () => {
  const body = { idempotencyKey: nextKey(), courseId: "course-m", mode: "mock_exam" };
  for (const route of ["start", "submit", "finish"]) {
    const cross = await api(undefined, "POST", `${P}/${route}`, body, { origin: "http://evil.test" });
    assert.equal(cross.status, 403, route);
    assert.equal(cross.text, CROSS_ORIGIN);
    const anon = await api(undefined, "POST", `${P}/${route}`, body);
    assert.equal(anon.status, 401, route);
    assert.equal(anon.text, NEED_AUTH);
  }
});

// ---------------------------------------------------------------------- channel

it("the mock is served on the web channel only: a request cannot name another, and the MCP channel cannot reach a mock row", async () => {
  const a = await begin();
  // A `channel` in a body or a query is not read: the start is a web start and counts on the web quota.
  const l = await learner();
  const res = await startM(l.cookie, "course-m", { channel: "mcp" });
  assert.equal(res.status, 200);
  const quota = (
    await pool.query(`SELECT channel, sessions, items FROM academy_session_quota WHERE user_id = $1`, [
      l.userId,
    ])
  ).rows;
  assert.deepEqual(quota, [{ channel: "web", sessions: 1, items: 7 }]);
  // The same service on the MCP channel (what a future MCP adapter would call): every operation on a mock row is
  // refused before the deadline is judged, so even an expired mock is not finalized on its behalf.
  const { service } = loadSessionRuntime({ pool, mockEnabled: true });
  await setDeadline(pool, a.snap.sessionId, -1000);
  const before = await dumpAll(pool, a.userId);
  const calls = {
    get: () => service.get(a.userId, { sessionId: a.snap.sessionId }, { channel: "mcp" }),
    results: () => service.results(a.userId, { sessionId: a.snap.sessionId }, { channel: "mcp" }),
    submit: () =>
      service.submit(a.userId, act(a.snap, "flag", { questionId: "q", questionRevision: "r" }), {
        channel: "mcp",
        hooks: { clientId: "https://chatgpt.com/oauth/client.json" },
      }),
    finish: () =>
      service.finish(
        a.userId,
        { sessionId: a.snap.sessionId, expectedSessionVersion: a.snap.sessionVersion },
        { channel: "mcp" },
      ),
    start: () =>
      service.start(
        a.userId,
        { idempotencyKey: nextKey(), courseId: "course-m", mode: "mock_exam" },
        { channel: "mcp" },
      ),
  };
  for (const [name, call] of Object.entries(calls)) {
    const err = await call().then(
      () => assert.fail(`${name} was served`),
      (e) => e,
    );
    assert.ok(err instanceof SessionError, `${name}: ${err?.stack}`);
    assert.equal(err.code, "mode_not_available", name);
  }
  assert.deepEqual(await dumpAll(pool, a.userId), before, "nothing was written, nothing finalized");
  assert.equal((await rowsOf.sessions(pool, a.userId))[0].status, "active");
});

it("the router calls the service with the learner and the body only: it never passes a channel", async () => {
  const { createPracticeSessionsRouter } = await import("../server/routes/practice-sessions.mjs");
  /** @type {any[][]} */
  const seen = [];
  const spy =
    (name) =>
    async (...args) => {
      seen.push([name, ...args]);
      return { snapshot: {}, resumed: false, summary: {}, items: [], nextCursor: null };
    };
  const router = createPracticeSessionsRouter({
    service: {
      start: spy("start"),
      get: spy("get"),
      submit: spy("submit"),
      finish: spy("finish"),
      results: spy("results"),
      mockAvailability: spy("mockAvailability"),
    },
    getUser: async () => ({ id: "u1" }),
    logger: { warn() {} },
  });
  const call = (method, path, body) =>
    router.request(path, {
      method,
      headers: { origin: ORIGIN, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  await call("POST", "/start", { mode: "mock_exam", channel: "mcp" });
  await call("POST", "/submit", { action: "flag", channel: "mcp" });
  await call("POST", "/finish", { channel: "mcp" });
  await call("GET", "/session?sessionId=x&channel=mcp");
  await call("GET", "/results?sessionId=x&channel=mcp");
  await call("GET", "/mock-availability?courseId=x&channel=mcp");
  assert.deepEqual(
    seen.map((s) => s[0]),
    ["start", "submit", "finish", "get", "results", "mockAvailability"],
  );
  for (const s of seen) assert.equal(s.length, 3, `${s[0]}: (userId, body) only`);
  for (const s of seen.filter((s) => ["get", "results", "mockAvailability"].includes(s[0]))) {
    assert.ok(!Object.hasOwn(s[2], "channel"), `${s[0]}: a query parameter that is not listed is not read`);
  }
});

// ------------------------------------------------------------------- T14: attempts

it("T14: a mock writes no attempt while active; at its finalization exactly one per recorded item, answered and unanswered", async () => {
  const { cookie, userId, snap } = await begin();
  let s = snap;
  // Answer positions 0..3 (some revised), clear one, flag one: no attempt exists yet.
  for (const position of [0, 1, 2, 3]) s = (await answerAt(cookie, s, position, "b")).snap;
  s = (await answerAt(cookie, s, 1, "c")).snap;
  const c1 = (await getSnap(cookie, s, 2)).currentItem;
  s = (await api(cookie, "POST", `${P}/submit`, act(s, "clear", c1))).json.snapshot;
  assert.equal(
    await attemptCount(userId),
    0,
    "no attempt before the finalization, however many answers and revisions",
  );
  const fin = await api(cookie, "POST", `${P}/finish`, {
    sessionId: s.sessionId,
    expectedSessionVersion: s.sessionVersion,
  });
  assert.equal(fin.status, 200);
  // Three answered (0, 1, 3) and four eligible unanswered recorded as incorrect: seven, each question once.
  assert.equal(await attemptCount(userId), 7);
  const per = await attemptsByQuestion(userId);
  assert.equal(per.length, 7);
  assert.ok(
    per.every((r) => r.n === 1),
    "each question once",
  );
  // Every route that can reach the finalization, again: nothing is added.
  await api(cookie, "POST", `${P}/finish`, {
    sessionId: s.sessionId,
    expectedSessionVersion: fin.json.snapshot.sessionVersion,
  });
  await api(cookie, "GET", `${P}/session?sessionId=${s.sessionId}`);
  await api(cookie, "GET", `${P}/results?sessionId=${s.sessionId}`);
  await api(cookie, "GET", `${P}/session?courseId=course-m&mode=mock_exam`);
  await api(cookie, "POST", `${P}/submit`, act(s, "answer", c1, { optionId: "a" }));
  assert.equal(await attemptCount(userId), 7);
  // A new mock of the same course finalizes nothing of the old one.
  assert.equal((await startM(cookie)).status, 200);
  assert.equal(await attemptCount(userId), 7);
});

it("T14: a mock abandoned with no answer records no attempt (A7-D2)", async () => {
  const { cookie, userId, snap } = await begin();
  const fin = await api(cookie, "POST", `${P}/finish`, {
    sessionId: snap.sessionId,
    expectedSessionVersion: snap.sessionVersion,
  });
  assert.equal(fin.status, 200);
  assert.equal(await attemptCount(userId), 0);
  const results = await api(cookie, "GET", `${P}/results?sessionId=${snap.sessionId}`);
  assert.deepEqual(results.json.summary.score, { correct: 0, denominator: 7 });
});

it("T14: concurrent finishes finalize once: one 200, the rest refused, one attempt per recorded item", async () => {
  const { cookie, userId, snap } = await begin();
  let s = snap;
  for (const position of [0, 1]) s = (await answerAt(cookie, s, position)).snap;
  const body = { sessionId: s.sessionId, expectedSessionVersion: s.sessionVersion };
  const results = await Promise.all(
    Array.from({ length: 6 }, () => api(cookie, "POST", `${P}/finish`, body)),
  );
  assert.equal(results.filter((r) => r.status === 200).length, 1, results.map((r) => r.status).join());
  assert.ok(
    results.every((r) => r.status === 200 || r.status === 409),
    results.map((r) => r.status).join(),
  );
  assert.equal(await attemptCount(userId), 7, "2 answered + 5 unanswered, each once");
  assert.ok((await attemptsByQuestion(userId)).every((r) => r.n === 1));
});

it("T14: an expired mock touched by every route at once is finalized exactly once; a late answer is never applied", async () => {
  const { cookie, userId, snap } = await begin();
  const s = (await answerAt(cookie, snap, 0)).snap;
  const card = (await getSnap(cookie, s, 1)).currentItem;
  await setDeadline(pool, s.sessionId, -2000);
  const touches = await Promise.all([
    api(cookie, "GET", `${P}/session?sessionId=${s.sessionId}`),
    api(cookie, "GET", `${P}/results?sessionId=${s.sessionId}`),
    api(cookie, "POST", `${P}/submit`, act(s, "answer", card, { optionId: keyOf(card.questionId) })),
    api(cookie, "POST", `${P}/finish`, { sessionId: s.sessionId, expectedSessionVersion: s.sessionVersion }),
    api(cookie, "POST", `${P}/start`, { idempotencyKey: nextKey(), courseId: "course-m", mode: "mock_exam" }),
    api(cookie, "GET", `${P}/session?courseId=course-m&mode=mock_exam`),
  ]);
  for (const t of touches) assert.ok([200, 404, 409].includes(t.status), `${t.status} ${t.text}`);
  // However the race went, one more read leaves it finalized, and the attempts are those of one finalization.
  const final = await api(cookie, "GET", `${P}/session?sessionId=${s.sessionId}`);
  assert.equal(final.status, 200, final.text);
  assert.equal(final.json.snapshot.status, "finished");
  assert.equal(final.json.snapshot.finishedReason, "expired");
  const first = (await attemptsByQuestion(userId)).filter((r) => r.question_id === card.questionId);
  assert.deepEqual(first, [{ question_id: card.questionId, n: 1 }]);
  const answered = (
    await pool.query(
      `SELECT selected_option_id FROM academy_session_item WHERE session_id = $1 AND position = 1`,
      [s.sessionId],
    )
  ).rows[0];
  assert.equal(answered.selected_option_id, null, "the late answer was not applied");
  const per = await attemptsByQuestion(userId);
  assert.ok(
    per.every((r) => r.n === 1),
    "no question twice",
  );
  // The expired mock's seven attempts (one answered, six unanswered) plus nothing else of that session.
  const sessionAttempts = (
    await pool.query(
      `SELECT count(*)::int AS n FROM attempts a WHERE a.user_id = $1 AND a.question_id IN (SELECT question_id FROM academy_session_item WHERE session_id = $2)`,
      [userId, s.sessionId],
    )
  ).rows[0].n;
  assert.equal(sessionAttempts, 7);
});

it("T14: a late action on an expired mock is refused with the final snapshot and commits the finalization", async () => {
  const { cookie, userId, snap } = await begin();
  const s = (await answerAt(cookie, snap, 0)).snap;
  const card = (await getSnap(cookie, s, 1)).currentItem;
  await setDeadline(pool, s.sessionId, -1);
  const late = await api(cookie, "POST", `${P}/submit`, act(s, "answer", card, { optionId: "a" }));
  assert.equal(late.status, 409);
  assert.equal(late.json.error, "session_finished");
  assert.equal(late.json.snapshot.status, "finished");
  assert.equal(late.json.snapshot.finishedReason, "expired");
  assert.equal(await attemptCount(userId), 7, "the finalization was committed with the refusal");
});
