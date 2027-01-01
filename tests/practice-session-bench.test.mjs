import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { Hono } from "hono";
import pg from "pg";
import {
  BenchRefusal,
  METHOD,
  SERVICE_LABEL,
  SESSION_LABEL,
  UNREACHABLE_LIMITS,
  acceptedSnapshot,
  assertAnalyzed,
  assertPoolsUsed,
  assertThrowaway,
  buildApplication,
  countStatements,
  createStatementCounter,
  describeCounts,
  driveRun,
  exitAfterCleanup,
  exitCodeOf,
  isEntryPoint,
  judge,
  largestCourse,
  median,
  nearestRank,
  nearestRankP95,
  planLearners,
  report,
  runRow,
  seedAttempts,
  statementsIn,
  stopOnSignal,
  trackAcquires,
} from "../scripts/bench/practice-session-latency.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { DAILY_CAPS } from "../server/academy/session/policy.mjs";
import { createPracticeSessionsRouter } from "../server/routes/practice-sessions.mjs";
import { withWriteTransaction } from "../server/academy/session/store.mjs";

/**
 * The logic of scripts/bench/practice-session-latency.mjs (issue #707, T14, slice 2b), without the 200,000-row
 * measurement: the percentile and the median, the verdict and its exit status, the constants, the limiter that
 * cannot refuse, the rule that no refusal is ever a sample, the statement counter, and the rule that the bench
 * writes only to the database it created. The first part needs no database. The last one runs the whole bench,
 * on a small method, in processes of its own, over a throwaway database: the exit status, the cleanup, the
 * guard and the wiring of what measure() does are only visible there.
 */

// ----------------------------------------------------------- percentile, median

test("nearest rank: the smallest sample with at least p per cent at or below it", () => {
  const hundred = Array.from({ length: 100 }, (_, i) => 100 - i); // unsorted on purpose
  assert.equal(nearestRankP95(hundred), 95);
  assert.equal(nearestRank(hundred, 50), 50);
  assert.equal(nearestRankP95(Array.from({ length: 20 }, (_, i) => i + 1)), 19);
  assert.equal(nearestRankP95(Array.from({ length: 21 }, (_, i) => i + 1)), 20);
  assert.equal(nearestRankP95([7]), 7);
  assert.equal(nearestRankP95([3, 1, 2]), 3);
  // The 95th percentile of 3000 samples is the 2850th: 150 are above it.
  const samples = Array.from({ length: 3000 }, (_, i) => i + 1);
  assert.equal(nearestRankP95(samples), 2850);
  // 29.45 and 15 are not whole numbers or are on the line: the rank rounds up, never to the nearest.
  assert.equal(nearestRankP95(Array.from({ length: 31 }, (_, i) => i + 1)), 30);
  assert.equal(
    nearestRank(
      Array.from({ length: 30 }, (_, i) => i + 1),
      50,
    ),
    15,
  );
});

test("a percentile of no usable sample is an error, never a number", () => {
  assert.throws(() => nearestRankP95([]), /no usable samples/);
  assert.throws(() => nearestRankP95([1, Number.NaN]), /no usable samples/);
  assert.throws(() => median([]), /no usable samples/);
});

test("median of the runs: the middle value, the mean of the middle two for an even count", () => {
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(median([9]), 9);
});

// ------------------------------------------------------------------- the verdict

test("the verdict is on the median of the runs, not their mean, their maximum or their minimum", () => {
  // The mean (187) and the minimum say met, the median (205) says not met.
  assert.equal(judge([160, 160, 205, 205, 205]).verdict, "not_met");
  // The maximum (205) says not met, the median (160) says met.
  assert.equal(judge([160, 160, 160, 205, 205]).verdict, "met");
  assert.equal(judge([170, 180, 199, 201, 205]).median, 199);
  assert.equal(judge([170, 180, 199, 201, 205]).verdict, "met");
  assert.equal(judge([200, 200, 200, 200, 200]).verdict, "met");
  assert.equal(judge([200.5, 200.5, 200.5, 200.5, 200.5]).verdict, "not_met");
});

test("runs that differ among themselves by more than 50 ms are inconclusive, and that counts as not met", () => {
  assert.equal(judge([30, 30, 30, 30, 80]).verdict, "met");
  assert.equal(judge([30, 30, 30, 30, 80]).spread, 50);
  assert.equal(judge([30, 30, 30, 30, 80.5]).verdict, "inconclusive");
  // The spread is the largest p95 minus the smallest of the five: not the largest minus the median, nor minus
  // the second smallest, which are 0 here, and not the second largest minus the smallest, which is 0 too.
  assert.equal(judge([10, 61, 61, 61, 61]).spread, 51);
  assert.equal(judge([10, 61, 61, 61, 61]).verdict, "inconclusive");
  assert.equal(judge([10, 10, 10, 10, 61]).spread, 51);
  assert.equal(judge([10, 10, 10, 10, 61]).verdict, "inconclusive");
  assert.equal(judge([10, 10, 61, 61, 61]).spread, 51);
  // Inconclusive also when the median alone would have been above the limit.
  assert.equal(judge([220, 260, 300, 340, 380]).verdict, "inconclusive");
  assert.equal(exitCodeOf("met"), 0);
  assert.equal(exitCodeOf("not_met"), 1);
  assert.equal(exitCodeOf("inconclusive"), 1);
});

test("a missing run is an error, never a verdict", () => {
  assert.throws(() => judge([30, 30, 30, 30]), /5 runs are needed/);
  assert.throws(() => judge([30, 30, 30, 30, 30, 30]), /5 runs are needed/);
});

// -------------------------------------------------------------------- constants

test("the method is fixed: frozen, and the numbers of the requirement", () => {
  assert.ok(Object.isFrozen(METHOD));
  assert.ok(Object.isFrozen(UNREACHABLE_LIMITS));
  assert.throws(() => {
    /** @type {any} */ (METHOD).limitMs = 1000;
  }, TypeError);
  assert.throws(() => {
    /** @type {any} */ (METHOD).concurrency = 1;
  }, TypeError);
  assert.equal(METHOD.attempts, 200_000);
  assert.equal(METHOD.concurrency, 15);
  assert.equal(METHOD.limitMs, 200);
  assert.equal(METHOD.runs, 5);
  assert.equal(METHOD.filter, "all");
  // Every number of the method as the docblock fixes it: a change of any is a change of the method.
  assert.deepEqual(
    { ...METHOD },
    {
      attempts: 200_000,
      attemptsPerLearnerQuestion: 3,
      concurrency: 15,
      runs: 5,
      warmupSubmits: 300,
      measuredSubmits: 3000,
      sessionSize: 10,
      filter: "all",
      sessionsPerLearner: 20,
      limitMs: 200,
      spreadMs: 50,
    },
  );
});

test("a learner of a run stays under the daily caps by design, with room", () => {
  const sessionsOfLearner = METHOD.sessionsPerLearner;
  assert.ok(sessionsOfLearner * 2 <= DAILY_CAPS.web.sessions, "sessions a learner starts in a run");
  assert.ok(sessionsOfLearner * METHOD.sessionSize * 2 <= DAILY_CAPS.web.items, "items a learner is given");
  assert.ok(METHOD.sessionSize <= 50);
});

test("the learners are enough for the most a run can use, and a run draws on its own", () => {
  assert.deepEqual(planLearners(312), { total: 214, perRun: 42, needed: 32, counting: 213 });
  assert.ok(planLearners(312).perRun * METHOD.runs + 1 <= planLearners(312).total);
  assert.throws(() => planLearners(5000), /too few/);
  assert.throws(() => planLearners(0), /no published question/);
});

// ------------------------------------------------------- the limiter cannot refuse

const stubService = () => {
  const ok = async () => ({
    snapshot: { sessionId: "stub" },
    resumed: false,
    feedback: {},
    replayed: false,
    summary: {},
    items: [],
    nextCursor: null,
  });
  return { start: ok, get: ok, submit: ok, finish: ok, results: ok };
};

/** @param {any} limits */
async function floodStatuses(limits) {
  const router = createPracticeSessionsRouter({
    service: /** @type {any} */ (stubService()),
    getUser: async (headers) => ({ id: headers.get("cookie") ?? "x" }),
    limits,
    now: () => 1_000_000, // one window: nothing ever resets
    logger: { warn: () => {} },
  });
  const app = new Hono();
  app.route("/api/practice-sessions", router);
  const statuses = new Set();
  // 15 learners behind one address make 900 requests in the window: over 600 per address, over 60 per learner.
  for (let i = 0; i < 900; i += 1) {
    const res = await app.request("http://localhost:8080/api/practice-sessions/session?courseId=c", {
      headers: { cookie: `learner-${i % 15}`, "cf-connecting-ip": "198.51.100.1" },
    });
    statuses.add(res.status);
  }
  return statuses;
}

test("the limits of the bench cannot refuse, and the same traffic is refused at the production values", async () => {
  assert.deepEqual([...(await floodStatuses(UNREACHABLE_LIMITS))], [200]);
  assert.ok((await floodStatuses(undefined)).has(429), "the flood does reach the production limits");
});

test("the application of the bench has the limiter in its path and cannot be made to refuse", async () => {
  const app = buildApplication({
    service: /** @type {any} */ (stubService()),
    getUser: async (headers) => ({ id: headers.get("cookie") ?? "x" }),
  });
  const statuses = new Set();
  // The traffic that reaches the production limits (the flood above): 900 requests, 15 learners, one address.
  for (let i = 0; i < 900; i += 1) {
    const res = await app.request("http://localhost:8080/api/practice-sessions/session?courseId=c", {
      headers: { cookie: `learner-${i % 15}`, "cf-connecting-ip": "198.51.100.1" },
    });
    statuses.add(res.status);
    if (i === 0) assert.equal(res.headers.get("cache-control"), "no-store", "the real router answers");
  }
  assert.deepEqual([...statuses], [200]);
  // The router is the real one: a request with no signed-in learner is the 401 of its own order of checks.
  const anonymous = await buildApplication({
    service: /** @type {any} */ (stubService()),
    getUser: async () => null,
  }).request("http://localhost:8080/api/practice-sessions/session?courseId=c");
  assert.equal(anonymous.status, 401);
});

test("the injected limits are unreachable by any count a run can make", () => {
  const requestsInARun = METHOD.warmupSubmits + METHOD.measuredSubmits + 2 * 400;
  assert.ok(UNREACHABLE_LIMITS.ipMax > requestsInARun * 1_000_000);
  assert.ok(UNREACHABLE_LIMITS.learnerMax > requestsInARun * 1_000_000);
  assert.ok(Number.isSafeInteger(UNREACHABLE_LIMITS.ipMax));
});

// ------------------------------------------------- no refusal is ever a sample

/**
 * A server that answers as the routes do for a well-behaved learner: sessions of `size` items, a snapshot after
 * each answer. `override(op, n)` may answer the n-th call (from 1) of an op instead.
 */
function mockServer(
  /** @type {{ size?: number, override?: (op: string, n: number) => { status: number, body: any } | undefined }} */ {
    size = 3,
    override = () => undefined,
  } = {},
) {
  /** @type {Map<string, { id: string, answered: number }>} */
  const sessions = new Map();
  const calls = { start: 0, get: 0, submit: 0 };
  const snapshotOf = (/** @type {{ id: string, answered: number }} */ s) => ({
    sessionId: s.id,
    status: s.answered >= size ? "finished" : "active",
    sessionVersion: s.answered + 1,
    counts: { total: size, answered: s.answered },
    currentItem:
      s.answered >= size
        ? null
        : {
            position: s.answered,
            questionId: `q${s.answered}`,
            questionRevision: "r1",
            options: [{ id: "a" }, { id: "b" }],
          },
  });
  /** @type {Record<string, number>} */
  const startsOf = {};
  const send = async (
    /** @type {"start" | "get" | "submit"} */ op,
    /** @type {any} */ learner,
    /** @type {any} */ payload,
  ) => {
    calls[op] += 1;
    const forced = override(op, calls[op]);
    if (forced !== undefined) return forced;
    if (op === "start") {
      startsOf[learner.id] = (startsOf[learner.id] ?? 0) + 1;
      const s = { id: `s${calls.start}`, answered: 0 };
      sessions.set(s.id, s);
      return { status: 200, body: { snapshot: snapshotOf(s), resumed: false } };
    }
    const s = /** @type {any} */ (sessions.get(payload.sessionId));
    if (op === "get") return { status: 200, body: { snapshot: snapshotOf(s) } };
    s.answered += 1;
    return {
      status: 200,
      body: { feedback: { position: s.answered - 1 }, snapshot: snapshotOf(s), replayed: false },
    };
  };
  return { send, calls, startsOf };
}

const smallRun = {
  concurrency: 3,
  warmupSubmits: 4,
  measuredSubmits: 12,
  sessionSize: 3,
  sessionsPerLearner: 2,
};
const learnersOf = (/** @type {number} */ n) => Array.from({ length: n }, (_, i) => ({ id: `l${i}` }));

test("a run of accepted answers returns exactly the measured submits", async () => {
  const server = mockServer();
  const run = await driveRun({ ...smallRun, send: server.send, learners: learnersOf(20), courseId: "c" });
  assert.equal(run.submit.length, 12);
  assert.equal(run.issued, 16);
  assert.ok(run.start.length > 0 && run.get.length > 0);
});

test("15 learners really are in flight: the run records the most at once, and the pool is as large as it says", async () => {
  let live = 0;
  let peak = 0;
  /** @type {Map<any, number>} */
  const liveLearners = new Map();
  let peakLearners = 0;
  const server = mockServer();
  const send = async (
    /** @type {"start" | "get" | "submit"} */ op,
    /** @type {any} */ learner,
    /** @type {any} */ payload,
  ) => {
    live += 1;
    liveLearners.set(learner, (liveLearners.get(learner) ?? 0) + 1);
    peak = Math.max(peak, live);
    peakLearners = Math.max(peakLearners, liveLearners.size);
    await new Promise((resolve) => setImmediate(resolve));
    live -= 1;
    const left = /** @type {number} */ (liveLearners.get(learner)) - 1;
    if (left === 0) liveLearners.delete(learner);
    else liveLearners.set(learner, left);
    return server.send(op, learner, payload);
  };
  const run = await driveRun({
    ...smallRun,
    concurrency: 5,
    measuredSubmits: 40,
    send,
    learners: learnersOf(60),
    courseId: "c",
  });
  assert.equal(peak, 5, "what the stub itself saw in flight");
  assert.equal(peakLearners, 5);
  assert.equal(run.maxInFlight, 5);
  assert.equal(run.maxLearnersInFlight, 5);
});

test("a run in which several workers speak for one learner fails instead of printing a number", async () => {
  // Requests are concurrent but the workers share one learner: 3 requests, not 3 learners.
  const one = { id: "only" };
  const shared = mockServer();
  await assert.rejects(
    driveRun({
      ...smallRun,
      concurrency: 3,
      send: async (op, learner, payload) => {
        await new Promise((resolve) => setImmediate(resolve));
        return shared.send(op, learner, payload);
      },
      learners: [one, one, one, one, one, one, one, one, one, one, one, one],
      courseId: "c",
    }),
    /3 requests and 1 learners were in flight at most, not 3/,
  );
});

test("a 429, a daily_limit_reached or an item_already_answered fails the run: it is never a fast sample", async () => {
  const snapshot = { sessionId: "s1", status: "active", counts: { answered: 0 } };
  /** @type {Array<[string, "start" | "get" | "submit", { status: number, body: any }, RegExp]>} */
  const cases = [
    [
      "a limiter 429 on a submit",
      "submit",
      { status: 429, body: { error: "Too many requests. Please try again later." } },
      /429/,
    ],
    [
      "daily_limit_reached on a start",
      "start",
      { status: 429, body: { error: "daily_limit_reached" } },
      /daily_limit_reached/,
    ],
    [
      "daily_limit_reached on a submit",
      "submit",
      { status: 429, body: { error: "daily_limit_reached" } },
      /daily_limit_reached/,
    ],
    [
      "item_already_answered",
      "submit",
      { status: 409, body: { error: "item_already_answered", snapshot } },
      /item_already_answered/,
    ],
    ["a 500", "submit", { status: 500, body: { error: "internal" } }, /500/],
    ["a 503", "get", { status: 503, body: { error: "temporarily_unavailable" } }, /temporarily_unavailable/],
  ];
  for (const [name, op, answer, pattern] of cases) {
    // The refusal is the first call of its op (in the warm-up) and, a second time, one in the measured part.
    for (const at of op === "submit" ? [1, 9] : [1, 4]) {
      const server = mockServer({ override: (o, n) => (o === op && n === at ? answer : undefined) });
      await assert.rejects(
        driveRun({ ...smallRun, send: server.send, learners: learnersOf(20), courseId: "c" }),
        (err) => err instanceof BenchRefusal && pattern.test(err.message),
        `${name} (call ${at})`,
      );
    }
  }
});

test("a replay, a submit that did not move the answered count and a malformed answer are refusals too", async () => {
  const good = {
    sessionId: "s1",
    status: "active",
    counts: { answered: 1 },
    currentItem: { questionId: "q" },
  };
  const feedback = { position: 0 };
  assert.throws(
    () =>
      acceptedSnapshot(
        "submit",
        { status: 200, body: { feedback, snapshot: good, replayed: true } },
        { sessionId: "s1", answered: 1 },
      ),
    /a replay/,
  );
  assert.throws(
    () =>
      acceptedSnapshot(
        "submit",
        { status: 200, body: { feedback, snapshot: good, replayed: false } },
        { sessionId: "s1", answered: 2 },
      ),
    /did not move by one/,
  );
  assert.throws(
    () =>
      acceptedSnapshot(
        "submit",
        { status: 200, body: { snapshot: good, replayed: false } },
        { sessionId: "s1", answered: 1 },
      ),
    /no feedback/,
  );
  assert.throws(
    () => acceptedSnapshot("start", { status: 200, body: { snapshot: good, resumed: true } }),
    /resumed/,
  );
  assert.throws(
    () => acceptedSnapshot("get", { status: 200, body: { snapshot: good } }, { sessionId: "other" }),
    /another session/,
  );
  assert.throws(() => acceptedSnapshot("get", { status: 200, body: {} }), /unexpected shape/);
  // Exactly 200: another 2xx is not what the routes answer.
  assert.throws(
    () => acceptedSnapshot("get", { status: 201, body: { snapshot: good } }),
    /was not accepted: 201/,
  );
  // The answered count is a number, a replay flag is false (not absent), the feedback an object (not null).
  const noCount = { ...good, counts: {} };
  assert.throws(
    () => acceptedSnapshot("get", { status: 200, body: { snapshot: noCount } }),
    /unexpected shape/,
  );
  assert.throws(
    () =>
      acceptedSnapshot(
        "submit",
        { status: 200, body: { feedback, snapshot: good } },
        { sessionId: "s1", answered: 1 },
      ),
    /a replay/,
  );
  assert.throws(
    () =>
      acceptedSnapshot(
        "submit",
        { status: 200, body: { feedback: null, snapshot: good, replayed: false } },
        { sessionId: "s1", answered: 1 },
      ),
    /no feedback/,
  );
  // The answered count moves by exactly one: neither none, nor two.
  for (const answered of [0, 3]) {
    assert.throws(
      () =>
        acceptedSnapshot(
          "submit",
          { status: 200, body: { feedback, snapshot: good, replayed: false } },
          { sessionId: "s1", answered },
        ),
      /did not move by one/,
    );
  }
  // A start or a get is of an active session with an item to answer.
  for (const op of /** @type {const} */ (["start", "get"])) {
    const body = (/** @type {any} */ snapshot) => ({ snapshot, resumed: false });
    assert.throws(
      () => acceptedSnapshot(op, { status: 200, body: body({ ...good, status: "finished" }) }),
      /without a current item/,
    );
    assert.throws(
      () => acceptedSnapshot(op, { status: 200, body: body({ ...good, currentItem: null }) }),
      /without a current item/,
    );
  }
  assert.throws(() => acceptedSnapshot("get", { status: 200, body: null }), /unexpected shape/);
  assert.equal(
    acceptedSnapshot(
      "submit",
      { status: 200, body: { feedback, snapshot: good, replayed: false } },
      { sessionId: "s1", answered: 1 },
    ),
    good,
  );
});

test("one worker's refusal stops the others and nothing is returned for the run", async () => {
  const server = mockServer({
    override: (op, n) =>
      op === "submit" && n === 5 ? { status: 429, body: { error: "daily_limit_reached" } } : undefined,
  });
  await assert.rejects(
    driveRun({ ...smallRun, send: server.send, learners: learnersOf(20), courseId: "c" }),
    BenchRefusal,
  );
  // The others stopped at the next loop: far fewer submits than a full run of 16 plus the others' in-flight one.
  assert.ok(
    server.calls.submit <= 5 + smallRun.concurrency,
    `${server.calls.submit} submits after the refusal`,
  );
});

test("the warm-up is discarded: submits, and the starts and gets before the first measured ticket", async () => {
  let t = 0;
  const server = mockServer();
  const timed = async (/** @type {any} */ op, /** @type {any} */ learner, /** @type {any} */ payload) => {
    // The n-th submit takes n ms, a start 100 ms and a get 1000 ms; the clock is the sum of what ran.
    t += op === "submit" ? server.calls.submit + 1 : op === "start" ? 100 : 1000;
    return server.send(op, learner, payload);
  };
  const run = await driveRun({
    ...smallRun,
    concurrency: 1,
    send: timed,
    learners: learnersOf(20),
    courseId: "c",
    now: () => t,
  });
  // Submits 1 to 4 are warm-up: the samples are the durations of submits 5 to 16.
  assert.deepEqual(
    run.submit,
    Array.from({ length: 12 }, (_, i) => i + 5 + 0),
  );
  // The first start and get come before any ticket: not sampled. Later ones are.
  assert.ok(run.start.every((ms) => ms === 100));
  assert.ok(run.get.every((ms) => ms === 1000));
  assert.equal(run.start.length, 4, "sessions of 3 items: starts 2 to 6, the first being warm-up");
  assert.equal(run.get.length, 4, "a get after each start that is sampled");
});

test("a start at exactly the first measured ticket is sampled, with its get", async () => {
  const server = mockServer();
  // Sessions of 3, warm-up 3, one worker: the starts come at ticket 0 (warm-up), 3, 6 and 9.
  const run = await driveRun({
    ...smallRun,
    concurrency: 1,
    warmupSubmits: 3,
    measuredSubmits: 9,
    send: server.send,
    learners: learnersOf(20),
    courseId: "c",
  });
  assert.equal(run.start.length, 3);
  assert.equal(run.get.length, 3);
});

test("a learner serves at most sessionsPerLearner sessions, and a run that uses its learners up fails", async () => {
  const server = mockServer();
  // One worker: all of its sessions are in a row, so rotation is the only thing that moves it to another learner.
  const run = await driveRun({
    ...smallRun,
    concurrency: 1,
    send: server.send,
    learners: learnersOf(20),
    courseId: "c",
  });
  assert.ok(Object.values(server.startsOf).every((n) => n <= smallRun.sessionsPerLearner));
  assert.equal(run.learnersUsed, Object.keys(server.startsOf).length);
  assert.ok(run.learnersUsed >= 3, "6 sessions at 2 a learner need 3 learners");
  await assert.rejects(
    driveRun({ ...smallRun, send: mockServer().send, learners: learnersOf(2), courseId: "c" }),
    /used up/,
  );
});

// ------------------------------------------------------------ the statement count

test("a statement is counted as the database counts it", () => {
  assert.equal(statementsIn("SELECT 1"), 1);
  assert.equal(statementsIn("SELECT 1", []), 1);
  assert.equal(statementsIn("SELECT $1::text", ["a;b"]), 1);
  assert.equal(statementsIn("BEGIN; SET LOCAL statement_timeout = '2s'; SET LOCAL lock_timeout = '1s'"), 3);
  assert.equal(statementsIn("BEGIN; SET LOCAL statement_timeout = '2s'; SET LOCAL lock_timeout = '1s';"), 3);
  assert.equal(statementsIn("SELECT ';'"), 1, "a semicolon inside a literal separates nothing");
  assert.equal(statementsIn("COMMIT"), 1);
  assert.equal(statementsIn({ text: "SELECT 1; SELECT 2" }), 2);
  // A text with parameters is one statement of the extended protocol, whatever it contains.
  assert.equal(statementsIn("SELECT $1; SELECT 2", [1]), 1);
  assert.equal(statementsIn({ text: "SELECT $1; SELECT 2", values: [1] }), 1);
});

/** A pool of clients that only record what they are asked. */
function stubPool() {
  /** @type {string[]} */
  const sent = [];
  const client = {
    query: async (/** @type {string} */ text) => {
      sent.push(text);
      return { rows: [], rowCount: 0 };
    },
    on() {},
    removeListener() {},
    release() {},
  };
  return { sent, pool: { connect: async () => client, query: client.query } };
}

test("the counter is exact on the real transaction wrapper of the store", async () => {
  const { pool, sent } = stubPool();
  const counter = createStatementCounter();
  const counted = counter.wrap(pool, "service");
  counter.begin("submit");
  await withWriteTransaction(counted, async (client) => {
    for (let i = 0; i < 9; i += 1) await client.query("SELECT $1::int", [i]);
  });
  const done = counter.end();
  // BEGIN; SET LOCAL; SET LOCAL (3), nine statements with parameters, COMMIT (1): 13, in one transaction.
  assert.equal(sent.length, 11, "the stub saw 11 calls");
  assert.equal(done.by.service.calls, 11);
  assert.equal(done.by.service.statements, 13);
  assert.deepEqual(done.by.service.txs, [13]);
});

test("two transactions of one operation are told apart, and a call outside an operation is stray", async () => {
  const { pool } = stubPool();
  const counter = createStatementCounter();
  const counted = counter.wrap(pool, "service");
  counter.begin("start");
  await withWriteTransaction(counted, async (client) => {
    await client.query("SELECT 1 WHERE $1", [1]);
  });
  await withWriteTransaction(counted, async (client) => {
    await client.query("SELECT 2 WHERE $1", [1]);
    await client.query("SELECT 3 WHERE $1", [1]);
  });
  await counted.query("SELECT 4");
  const done = counter.end();
  assert.deepEqual(done.by.service.txs, [5, 6, 1]);
  assert.equal(done.by.service.statements, 12);
  assert.equal(counter.stray, 0);
  const client = await counted.connect();
  await client.query("SELECT 5");
  assert.equal(counter.stray, 1);
  const bare = createStatementCounter();
  const strayPool = bare.wrap(stubPool().pool, "service");
  await strayPool.query("SELECT 1; SELECT 2; SELECT 3");
  assert.equal(bare.stray, 3, "a stray text counts as the statements it holds");
  assert.throws(() => counter.end(), /no operation/);
  counter.begin("x");
  assert.throws(() => counter.begin("y"), /already/);
});

test("a transaction left open by one operation does not leak into the next", async () => {
  const { pool } = stubPool();
  const counter = createStatementCounter();
  const counted = counter.wrap(pool, "service");
  counter.begin("a");
  const client = await counted.connect();
  await client.query("BEGIN");
  counter.end();
  counter.begin("b");
  await client.query("SELECT 1");
  assert.deepEqual(counter.end().by.service.txs, [1]);
});

test("the counts of an operation are summarised by their most common value and their range", () => {
  // A tie goes to the smaller count.
  assert.equal(describeCounts([14, 13]).common, 13);
  assert.equal(describeCounts([13, 14]).common, 13);
  assert.equal(describeCounts([14, 14, 13, 13]).common, 13);
  assert.deepEqual(describeCounts([13, 13, 14, 13]), { min: 13, max: 14, common: 13, samples: 4 });
  assert.deepEqual(describeCounts([5]), { min: 5, max: 5, common: 5, samples: 1 });
  assert.throws(() => describeCounts([]), /no usable samples/);
});

// --------------------------------------------- the bench writes only where it made

test("the bench refuses a pool that is not on the throwaway database", async () => {
  const on = (/** @type {string} */ name) => ({
    query: async () => ({ rows: [{ current_database: name }] }),
  });
  await assertThrowaway("academy_oauth_abc", [
    ["app", on("academy_oauth_abc")],
    ["auth", on("academy_oauth_abc")],
  ]);
  await assert.rejects(
    assertThrowaway("academy_oauth_abc", [
      ["app", on("academy_oauth_abc")],
      ["auth", on("academy")],
    ]),
    /the auth pool is on academy, not on the throwaway academy_oauth_abc/,
  );
  await assert.rejects(assertThrowaway("academy_oauth_abc", []), /no throwaway/);
  await assert.rejects(assertThrowaway("", [["app", on("")]]), /no throwaway/);
});

test("with no database or no secret configured the bench measures nothing and exits 2", () => {
  const script = fileURLToPath(new URL("../scripts/bench/practice-session-latency.mjs", import.meta.url));
  for (const missing of ["DATABASE_URL", "BETTER_AUTH_SECRET"]) {
    const env = { ...process.env, DATABASE_URL: "postgresql://x@127.0.0.1:1/x", BETTER_AUTH_SECRET: "s" };
    delete env[missing];
    const run = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
    assert.equal(run.status, 2, missing);
    assert.match(run.stderr, /bench: DATABASE_URL and BETTER_AUTH_SECRET must be set/);
  }
});

test("the seeding fails on a row count other than the one the method names", async () => {
  const pool = (/** @type {number} */ rowCount) => ({ query: async () => ({ rowCount }) });
  const questions = [{ id: "q", domain: "d" }];
  const plan = { total: 3 };
  assert.equal(await seedAttempts(pool(METHOD.attempts), plan, questions), METHOD.attempts);
  await assert.rejects(seedAttempts(pool(METHOD.attempts - 1), plan, questions), /seeded 199999 attempts/);
  await assert.rejects(seedAttempts(pool(0), plan, questions), /seeded 0 attempts/);
});

test(
  "the synthetic attempts are spread over every learner and every question, interleaved by time",
  { skip: !process.env.DATABASE_URL },
  async () => {
    const db = await createThrowawayDb();
    if (db.skip) return;
    const pool = new pg.Pool({ connectionString: /** @type {string} */ (db.url), max: 2 });
    try {
      await migrateMain(/** @type {string} */ (db.url));
      const learners = 10;
      const questions = Array.from({ length: 7 }, (_, i) => ({ id: `q${i}`, domain: `d${i % 3}` }));
      const method = { ...METHOD, attempts: 3000 };
      await pool.query(
        `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         select 'bench-' || g, 'n', 'bench-' || g || '@x.test', true, now(), now() from generate_series(0, $1::int - 1) g`,
        [learners],
      );
      await seedAttempts(pool, { total: learners }, questions, method);
      const one = async (/** @type {string} */ sql) => (await pool.query(sql)).rows[0];
      const spread = await one(`select count(distinct user_id)::int as users,
                                       count(distinct question_id)::int as questions,
                                       count(*)::int as rows from attempts`);
      assert.deepEqual(spread, { users: learners, questions: questions.length, rows: 3000 });
      // Every learner has the same history size, and every learner answered every question about equally often.
      const perLearner = await one(`select min(n)::int as lo, max(n)::int as hi
                                      from (select count(*) n from attempts group by user_id) t`);
      assert.deepEqual(perLearner, { lo: 300, hi: 300 });
      const perPair = await one(`select min(n)::int as lo, max(n)::int as hi, count(*)::int as pairs
                                   from (select count(*) n from attempts group by user_id, question_id) t`);
      assert.equal(perPair.pairs, learners * questions.length);
      assert.ok(perPair.lo >= 42 && perPair.hi - perPair.lo <= 1, JSON.stringify(perPair));
      // Interleaved by time like a log written by many learners: no two neighbours in time share a learner.
      const runs = await one(`select count(*)::int as same from (
                                select user_id, lag(user_id) over (order by attempted_at) as before from attempts) t
                               where user_id = before`);
      assert.equal(runs.same, 0);
      // Every row has a time of its own, written in the order the rows were generated: the heap is in time order,
      // as a log is, and the neighbouring-learner check above is about the time column and not the heap alone.
      const times = await one(`select count(distinct attempted_at)::int as distinct_times,
                                      (select count(*)::int from (
                                         select attempted_at, lag(attempted_at) over (order by ctid) as before
                                           from attempts) t where attempted_at <= before) as out_of_order
                                 from attempts`);
      assert.deepEqual(times, { distinct_times: 3000, out_of_order: 0 });
      // The domain of a row is the domain of its question.
      const domains = await one(`select count(*)::int as wrong from attempts
                                  where domain <> 'd' || ((substring(question_id from 2)::int) % 3)`);
      assert.equal(domains.wrong, 0);
      // A third of the answers are correct, as the neighbouring bench seeds them.
      assert.equal((await one("select count(*) filter (where correct)::int as n from attempts")).n, 1000);
    } finally {
      await pool.end();
      await db.drop();
    }
  },
);

test("the measured course is the one with the most published questions, wherever it stands in the catalogue", () => {
  const course = (/** @type {string} */ id, /** @type {number} */ publishedQuestionCount) => ({
    id,
    publishedQuestionCount,
  });
  assert.equal(largestCourse([course("a", 5), course("b", 90), course("c", 40)]).id, "b");
  assert.equal(largestCourse([course("a", 5), course("b", 40), course("c", 90)]).id, "c");
  assert.equal(largestCourse([course("a", 90), course("b", 40)]).id, "a");
  assert.equal(largestCourse([course("a", 7), course("b", 7)]).id, "a", "of equals, the first");
  assert.throws(() => largestCourse([]), /no course/);
});

test("the table statistics must report about the seeded rows, or the bench says ANALYZE did not run", async () => {
  const stats = (/** @type {number | null} */ n) => ({ query: async () => ({ rows: [{ n }] }) });
  await assertAnalyzed(stats(200_000), 200_000);
  await assertAnalyzed(stats(196_000), 200_000);
  await assert.rejects(assertAnalyzed(stats(-1), 200_000), /ANALYZE did not run/);
  await assert.rejects(assertAnalyzed(stats(0), 200_000), /ANALYZE did not run/);
  await assert.rejects(assertAnalyzed(stats(150_000), 200_000), /ANALYZE did not run/);
  await assert.rejects(assertAnalyzed(stats(260_000), 200_000), /ANALYZE did not run/);
  await assert.rejects(assertAnalyzed({ query: async () => ({ rows: [] }) }, 200_000), /ANALYZE did not run/);
});

test(
  "on a real table, ANALYZE is what makes the statistics say how many rows there are",
  { skip: !process.env.DATABASE_URL },
  async () => {
    const db = await createThrowawayDb();
    if (db.skip) return;
    const pool = new pg.Pool({ connectionString: /** @type {string} */ (db.url), max: 2 });
    try {
      await migrateMain(/** @type {string} */ (db.url));
      // No autovacuum, so that nothing but the bench's own statement can analyse the table.
      await pool.query("alter table attempts set (autovacuum_enabled = false)");
      await pool.query(
        `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         select 'bench-' || g, 'n', 'bench-' || g || '@x.test', true, now(), now() from generate_series(0, 9) g`,
      );
      await seedAttempts(pool, { total: 10 }, [{ id: "q0", domain: "d0" }], { ...METHOD, attempts: 3000 });
      await assert.rejects(assertAnalyzed(pool, 3000), /ANALYZE did not run/);
      await pool.query("ANALYZE");
      await assertAnalyzed(pool, 3000);
    } finally {
      await pool.end();
      await db.drop();
    }
  },
);

test("every pool that is measured must have lent a client to every submit, or the run is not the system's", () => {
  assertPoolsUsed({ app: { count: 330 }, auth: { count: 990 }, submits: 330 });
  assertPoolsUsed({ app: { count: 331 }, auth: { count: 330 }, submits: 330 });
  // The service ran on the auth pool: the app pool lent nothing.
  assert.throws(
    () => assertPoolsUsed({ app: { count: 0 }, auth: { count: 2000 }, submits: 330 }),
    /lent 0 app-pool clients to 330 submits/,
  );
  assert.throws(
    () => assertPoolsUsed({ app: { count: 329 }, auth: { count: 990 }, submits: 330 }),
    /app-pool clients/,
  );
  assert.throws(
    () => assertPoolsUsed({ app: { count: 990 }, auth: { count: 329 }, submits: 330 }),
    /lent 329 auth-pool clients to 330 submits/,
  );
});

test("the checkouts of a pool are counted by its own acquire event, nothing else", () => {
  const pool = new EventEmitter();
  const tracked = trackAcquires(pool);
  assert.equal(tracked.count, 0);
  pool.emit("acquire", {});
  pool.emit("connect", {});
  pool.emit("acquire", {});
  assert.equal(tracked.count, 2);
});

test("a signal exits with its own code once the cleanup is done, fails, or runs out of patience", async () => {
  /** @param {() => Promise<void>} cleanup @param {number} [patienceMs] */
  const run = async (cleanup, patienceMs = 5000) => {
    /** @type {number[]} */
    const exits = [];
    await exitAfterCleanup({ cleanup, code: 130, exit: (c) => exits.push(c), patienceMs });
    return exits;
  };
  assert.deepEqual(await run(async () => {}), [130]);
  assert.deepEqual(await run(() => Promise.reject(new Error("drop refused"))), [130]);
  assert.deepEqual(await run(() => new Promise(() => {}), 20), [130]);
  // It waits for the cleanup: the exit comes after it, not before.
  /** @type {string[]} */
  const order = [];
  await exitAfterCleanup({
    cleanup: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      order.push("cleaned");
    },
    code: 143,
    exit: (c) => order.push(`exit ${c}`),
  });
  assert.deepEqual(order, ["cleaned", "exit 143"]);
});

test("the handler of a signal exits with 128 plus that signal's number, after the cleanup", async () => {
  for (const [signal, code] of /** @type {const} */ ([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ])) {
    /** @type {number[]} */
    const exits = [];
    await stopOnSignal(signal, { cleanup: async () => {}, exit: (c) => exits.push(c) });
    assert.deepEqual(exits, [code], signal);
  }
});

// ----------------------------------------- the figures, the verdict and the exit status

/** A run as runRow builds it, with the p95 of the three operations given. */
const row = (/** @type {number} */ submit, start = 999, get = 999) => ({
  submit: { p50: submit / 2, p95: submit },
  start: { p50: start / 2, p95: start, n: 1 },
  get: { p50: get / 2, p95: get, n: 1 },
  learnersUsed: 4,
  issued: 40,
  maxInFlight: 3,
  before: "1.00",
  after: "1.50",
});
const countsOf = {
  start: { service: [22], txs: ["16+6"], session: [2] },
  get: { service: [5], txs: ["5"], session: [2] },
  submit: { service: [13], txs: ["13"], session: [2] },
};
const reportOf = (/** @type {any[]} */ runs) => report({ runs, perOp: countsOf, header: ["data: x"] });

test("the verdict is on the submit p95 of the runs, and on no other figure", () => {
  // A slow start and a slow submit p50 do not make a met submit p95 not met, and the reverse.
  const met = reportOf([100, 110, 120, 130, 140].map((p) => row(p, 500, 500)));
  assert.equal(met.result.median, 120);
  assert.equal(met.result.verdict, "met");
  assert.equal(met.exitCode, 0);
  const slow = reportOf([210, 211, 212, 213, 214].map((p) => row(p, 5, 5)));
  assert.equal(slow.result.median, 212);
  assert.equal(slow.result.verdict, "not_met");
  assert.equal(slow.exitCode, 1);
  const spread = reportOf([10, 70, 70, 70, 70].map((p) => row(p)));
  assert.equal(spread.result.verdict, "inconclusive");
  assert.equal(spread.exitCode, 1);
  assert.throws(() => reportOf([100, 100, 100, 100].map((p) => row(p))), /5 runs are needed/);
});

test("the table carries the verdict, the statements per operation and what was in flight", () => {
  const out = reportOf([100, 110, 120, 130, 140].map((p) => row(p))).lines.join("\n");
  assert.match(out, /^data: x$/m);
  assert.match(out, /^verdict: met$/m);
  assert.match(out, /^p95 of the submit: 120\.00 ms \(limit 200\)$/m);
  assert.match(out, /^\| start \| 22 \| 16\+6 \| 2 \|$/m);
  assert.match(out, /^\| submit \| 13 \| 13 \| 2 \|$/m);
  assert.match(out, /\| 1 \| 50\.00 \| 100\.00 \| 499\.50 \/ 999\.00 \|/);
  assert.match(out, /\| 4 \| 3 \| 1\.00 -> 1\.50 \|/);
});

test("the figures of a run are read from its samples", () => {
  const samples = Array.from({ length: 100 }, (_, i) => i + 1);
  const figures = runRow(
    {
      submit: samples,
      start: samples.map((x) => x * 2),
      get: [5],
      learnersUsed: 7,
      issued: 99,
      maxInFlight: 15,
    },
    "1.00",
    "2.00",
  );
  assert.deepEqual(figures.submit, { p50: 50, p95: 95 });
  assert.deepEqual(figures.start, { p50: 100, p95: 190, n: 100 });
  assert.deepEqual(figures.get, { p50: 5, p95: 5, n: 1 });
  assert.equal(figures.learnersUsed, 7);
  assert.equal(figures.issued, 99);
  assert.equal(figures.maxInFlight, 15);
  assert.equal(figures.before, "1.00");
  assert.equal(figures.after, "2.00");
});

// ---------------------------------------------------- the counting phase, on a stub

/** A server whose every operation sends known statements through wrapped pools. */
function countingStub() {
  const counter = createStatementCounter();
  const service = counter.wrap(stubPool().pool, SERVICE_LABEL);
  const sessionRead = counter.wrap(stubPool().pool, SESSION_LABEL);
  const server = mockServer({ size: 2 });
  /** @type {any[]} */
  const learners = [];
  const send = async (
    /** @type {"start" | "get" | "submit"} */ op,
    /** @type {any} */ learner,
    /** @type {any} */ payload,
  ) => {
    learners.push(learner);
    await sessionRead.query("SELECT 1");
    if (op === "get") await /** @type {any} */ (service).query("SELECT $1", [1]);
    else {
      await withWriteTransaction(service, async (client) => {
        await client.query("SELECT $1", [1]);
        if (op === "submit") await client.query("SELECT $1", [2]);
      });
    }
    return server.send(op, learner, payload);
  };
  return { counter, service, send, learners };
}

test("the statements of an operation are counted per operation, per transaction and per pool", async () => {
  const stub = countingStub();
  const perOp = await countStatements({
    counter: stub.counter,
    send: stub.send,
    learner: { id: "counted" },
    courseId: "c",
    method: { sessionSize: 2, filter: "all" },
  });
  // A start is BEGIN, two SET LOCAL, one statement and COMMIT; a submit has one more; a get is one statement.
  assert.deepEqual(perOp.start, { service: [5, 5, 5], txs: ["5", "5", "5"], session: [1, 1, 1] });
  assert.deepEqual(perOp.get, { service: [1, 1, 1], txs: ["1", "1", "1"], session: [1, 1, 1] });
  assert.deepEqual(perOp.submit, {
    service: [6, 6, 6, 6, 6, 6],
    txs: ["6", "6", "6", "6", "6", "6"],
    session: [1, 1, 1, 1, 1, 1],
  });
  assert.ok(stub.learners.every((l) => l.id === "counted"));
});

test("a statement outside an operation, or a refusal, fails the counting phase", async () => {
  const stray = countingStub();
  await stray.service.query("SELECT 1; SELECT 2");
  await assert.rejects(
    countStatements({
      counter: stray.counter,
      send: stray.send,
      learner: { id: "l" },
      courseId: "c",
      method: { sessionSize: 2, filter: "all" },
    }),
    /2 statements outside an operation/,
  );
  const refused = countingStub();
  await assert.rejects(
    countStatements({
      counter: refused.counter,
      send: async (op, learner, payload) =>
        op === "submit"
          ? { status: 429, body: { error: "daily_limit_reached" } }
          : refused.send(op, learner, payload),
      learner: { id: "l" },
      courseId: "c",
      method: { sessionSize: 2, filter: "all" },
    }),
    BenchRefusal,
  );
});

// ------------------------------------------ the whole bench, on a small method

/**
 * The bench is run for real, with a method of 40,000 attempts, 3 workers and 40 submits a run, in a process of its
 * own, over a throwaway database of its own. Nothing here changes what the command line measures.
 */
const HAVE_DB = Boolean(process.env.DATABASE_URL);
// The limits are as wide as can be: this measures the logic of the bench, not the speed of the machine it runs on.
const SMALL = {
  attempts: 40_000,
  concurrency: 3,
  warmupSubmits: 10,
  measuredSubmits: 30,
  sessionsPerLearner: 2,
  limitMs: 1e9,
  spreadMs: 1e9,
};
// Long signal runs need seven learners per run. Keep enough seed rows as the
// catalogue grows (nine per run at 402 questions, with one learner reserved).
const SIGNAL_RUN = { ...SMALL, attempts: 60_000, measuredSubmits: 300, sessionsPerLearner: 10 };
const BENCH_URL = pathToFileURL(
  fileURLToPath(new URL("../scripts/bench/practice-session-latency.mjs", import.meta.url)),
).href;
const REPO = fileURLToPath(new URL("..", import.meta.url));
const AUTH_URL = pathToFileURL(fileURLToPath(new URL("../server/auth.mjs", import.meta.url))).href;

/**
 * @param {object} args
 * @param {Record<string, number | string>} [args.overrides] over METHOD
 * @param {Record<string, string>} [args.env]
 * @param {string} [args.pre] code run before measure()
 * @param {{ pattern: RegExp, signal: NodeJS.Signals }} [args.signalOn] a signal sent when the output matches
 * @param {string} [args.onLog] code run on every line the bench logs, as `l`
 */
function runBench({ overrides = SMALL, env = {}, pre = "", signalOn, onLog = "" } = {}) {
  const source = `
    import { measure, METHOD } from ${JSON.stringify(BENCH_URL)};
    ${pre}
    try {
      const r = await measure({ method: { ...METHOD, ...${JSON.stringify(overrides)} }, log: (l) => { console.log(l); ${onLog} } });
      console.log("RESULT " + JSON.stringify({ exitCode: r.exitCode, throwaway: r.throwaway, seeded: r.seeded,
        course: r.course, courseQuestions: r.courseQuestions,
        perOp: r.perOp,
        issued: r.runs.map((x) => x.issued), inFlight: r.runs.map((x) => x.maxInFlight) }));
      process.exit(r.exitCode);
    } catch (e) {
      console.log("ERROR " + e.message);
      process.exit(e.code ?? 2);
    }`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    cwd: REPO,
    env: {
      ...process.env,
      BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "bench-test-secret-0123456789abcdef0123",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  let signalled = false;
  child.stdout.on("data", (chunk) => {
    out += chunk;
    if (signalOn && !signalled && signalOn.pattern.test(out)) {
      signalled = true;
      child.kill(signalOn.signal);
    }
  });
  child.stderr.on("data", (chunk) => {
    err += chunk;
  });
  return /** @type {Promise<{ code: number | null, signal: string | null, out: string, err: string }>} */ (
    new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, out, err })))
  );
}

/** @param {string} name */
async function databaseExists(name) {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("select 1 from pg_database where datname = $1", [name]);
    return rowCount === 1;
  } finally {
    await admin.end();
  }
}

/**
 * Waits until the server has no statement running that mentions `name`: a CREATE DATABASE whose client has gone
 * away still finishes, and a check made before then sees no database that is about to exist.
 *
 * @param {string} name
 */
async function serverIdleOn(name) {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await admin.connect();
  try {
    for (let i = 0; i < 300; i += 1) {
      const { rowCount } = await admin.query(
        "select 1 from pg_stat_activity where pid <> pg_backend_pid() and state = 'active' and query like $1",
        [`%"${name}"%`],
      );
      if (rowCount === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`the server is still busy with ${name}`);
  } finally {
    await admin.end();
  }
}

const resultOf = (/** @type {string} */ out) =>
  JSON.parse(/** @type {string} */ (out.match(/^RESULT (.*)$/m)?.[1]));

test(
  "a whole bench on a small method is met, issues what the method says, keeps every worker busy and cleans up",
  {
    skip: !HAVE_DB,
  },
  async () => {
    const secret = "sentinel-SECRETVALUE-0123456789";
    const run = await runBench({
      env: { BETTER_AUTH_SECRET: secret },
      pre: `import { readFileSync } from "node:fs"; let dir;`,
      onLog: `if (l.startsWith("work directory: ")) dir = l.slice(16);
        if (l === "migrations done") console.log("CATALOG " + readFileSync(dir + "/web/course-catalog.json", "utf8").replace(/\\s+/g, " "));`,
    });
    assert.equal(run.code, 0, run.out + run.err);
    const result = resultOf(run.out);
    assert.equal(result.exitCode, 0);
    // Neither the secret nor a connection string (user and password) is printed, by the bench or by what it loads.
    assert.ok(!(run.out + run.err).includes(secret), "the secret is not printed");
    assert.doesNotMatch(run.out + run.err, /postgres(ql)?:\/\//, "no connection string is printed");
    // The measured course is the one with the most published questions of the catalogue the bench built.
    const catalog = JSON.parse(/** @type {string} */ (run.out.match(/^CATALOG (.*)$/m)?.[1]));
    const most = Math.max(...catalog.map((/** @type {any} */ c) => c.publishedQuestionCount));
    assert.equal(result.courseQuestions, most);
    assert.equal(
      catalog.find((/** @type {any} */ c) => c.id === result.course)?.publishedQuestionCount,
      most,
    );
    assert.equal(result.seeded, SMALL.attempts);
    // Warm-up and measured submits are all issued, and all three workers were in flight in every run.
    assert.deepEqual(result.issued, Array(5).fill(SMALL.warmupSubmits + SMALL.measuredSubmits));
    assert.deepEqual(result.inFlight, Array(5).fill(SMALL.concurrency));
    assert.match(run.out, /^verdict: met$/m);
    // The statement count reaches the table from the real wiring: the service's own pool and the auth pool of
    // the session read are both wrapped, so every operation shows statements in a transaction on both.
    for (const op of ["start", "get", "submit"]) {
      const counted = result.perOp[op];
      assert.ok(counted.service.length >= 1, `${op} was counted`);
      assert.ok(
        counted.service.every((/** @type {number} */ n) => n >= 1),
        `${op}: statements of the service ${counted.service}`,
      );
      assert.ok(
        counted.txs.every((/** @type {string} */ t) => t !== ""),
        `${op}: transactions ${counted.txs}`,
      );
      assert.ok(
        counted.session.every((/** @type {number} */ n) => n >= 1),
        `${op}: statements of the session read ${counted.session}`,
      );
    }
    assert.match(run.out, /^\| submit \| \d+/m);
    assert.equal(await databaseExists(result.throwaway), false, "the throwaway database is dropped");
    const dir = /** @type {string} */ (run.out.match(/^work directory: (.*)$/m)?.[1]);
    assert.equal(existsSync(dir), false, "the temporary directory is removed");
  },
);

test("a bench that does not meet its limit exits 1, and still cleans up", { skip: !HAVE_DB }, async () => {
  const run = await runBench({ overrides: { ...SMALL, limitMs: 0.000001 } });
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(resultOf(run.out).exitCode, 1);
  assert.match(run.out, /^verdict: not_met$/m);
  assert.equal(await databaseExists(resultOf(run.out).throwaway), false);
});

test(
  "a bench whose pool is on another database refuses before it writes, and says which",
  {
    skip: !HAVE_DB,
  },
  async () => {
    const other = await createThrowawayDb();
    try {
      // The auth pool is built, on `other`, before measure() has redirected DATABASE_URL: it is not the throwaway.
      const run = await runBench({
        env: { DATABASE_URL: /** @type {string} */ (other.url) },
        pre: `await import(${JSON.stringify(AUTH_URL)});`,
      });
      assert.equal(run.code, 2, run.out + run.err);
      assert.match(
        run.out,
        /ERROR the auth pool is on academy_oauth_[0-9a-f]+, not on the throwaway academy_oauth_/,
      );
      assert.doesNotMatch(run.out, /migrations done/, "refused before the first migration");
      const client = new pg.Client({ connectionString: other.url });
      await client.connect();
      try {
        const { rows } = await client.query(
          "select count(*)::int as n from information_schema.tables where table_schema = 'public'",
        );
        assert.equal(rows[0].n, 0, "nothing was written to the other database");
      } finally {
        await client.end();
      }
    } finally {
      await other.drop();
    }
  },
);

for (const [signal, pattern, code, when] of /** @type {const} */ ([
  ["SIGINT", /^throwaway database: /m, 130, "just after the database is created"],
  ["SIGTERM", /^measuring on PostgreSQL/m, 143, "while the runs are going"],
])) {
  test(
    `${signal} ${when} drops the throwaway database and removes the directory (exit ${code})`,
    {
      skip: !HAVE_DB,
    },
    async () => {
      // Runs long enough that the signal always arrives before the end of the bench.
      const run = await runBench({
        overrides: SIGNAL_RUN,
        signalOn: { pattern, signal },
      });
      assert.equal(run.signal, null, "the bench ended itself, it was not killed by the signal");
      assert.equal(run.code, code, run.out + run.err);
      const name = /** @type {string} */ (run.out.match(/^throwaway database: (.*)$/m)?.[1]);
      assert.equal(await databaseExists(name), false, "the throwaway database is dropped");
      const dir = /** @type {string} */ (run.out.match(/^work directory: (.*)$/m)?.[1]);
      assert.equal(existsSync(dir), false, "the temporary directory is removed");
      assert.doesNotMatch(run.out, /^RESULT /m);
    },
  );
}

test(
  "a SIGINT while CREATE DATABASE is still in flight does not leave the database behind (exit 130)",
  { skip: !HAVE_DB },
  async () => {
    // The statement is held back for a moment after the server has it, so that the signal lands while it is in
    // flight and before the bench knows the name: only what the bench waits for can drop it.
    const pre = `
      import pg from "pg";
      const query = pg.Client.prototype.query;
      pg.Client.prototype.query = function (text, ...rest) {
        if (typeof text === "string" && text.startsWith("CREATE DATABASE")) {
          console.log("CREATING " + text.match(/"(.*)"/)[1]);
          process.kill(process.pid, "SIGINT");
          return query.call(this, text, ...rest).then(async (r) => {
            await new Promise((resolve) => setTimeout(resolve, 500));
            return r;
          });
        }
        return query.call(this, text, ...rest);
      };`;
    const run = await runBench({ pre });
    assert.equal(run.signal, null, "the bench ended itself, it was not killed by the signal");
    assert.equal(run.code, 130, run.out + run.err);
    const name = /** @type {string} */ (run.out.match(/^CREATING (.*)$/m)?.[1]);
    assert.ok(name, run.out);
    await serverIdleOn(name);
    assert.equal(await databaseExists(name), false, "the database that was being created is dropped");
    const dir = /** @type {string} */ (run.out.match(/^work directory: (.*)$/m)?.[1]);
    assert.equal(existsSync(dir), false, "the temporary directory is removed");
    assert.doesNotMatch(run.out, /^RESULT /m);
  },
);

test(
  "a SIGINT after the verdict, during the final cleanup, still drops the database and the directory",
  { skip: !HAVE_DB },
  async () => {
    // The signal comes a few milliseconds after the verdict is printed, while the database is being dropped.
    const run = await runBench({
      onLog: `if (/^verdict:/m.test(l)) setTimeout(() => process.kill(process.pid, "SIGINT"), 10);`,
    });
    assert.equal(run.signal, null, "the bench ended itself, it was not killed by the signal");
    assert.ok([0, 130].includes(/** @type {number} */ (run.code)), `exit ${run.code}\n${run.out}${run.err}`);
    const name = /** @type {string} */ (run.out.match(/^throwaway database: (.*)$/m)?.[1]);
    assert.equal(await databaseExists(name), false, "the throwaway database is dropped");
    const dir = /** @type {string} */ (run.out.match(/^work directory: (.*)$/m)?.[1]);
    assert.equal(existsSync(dir), false, "the temporary directory is removed");
  },
);

test("a SIGHUP is handled like the other two (exit 129)", { skip: !HAVE_DB }, async () => {
  const run = await runBench({
    overrides: SIGNAL_RUN,
    signalOn: { pattern: /^measuring on PostgreSQL/m, signal: "SIGHUP" },
  });
  assert.equal(run.signal, null, "the bench ended itself, it was not killed by the signal");
  assert.equal(run.code, 129, run.out + run.err);
  const name = /** @type {string} */ (run.out.match(/^throwaway database: (.*)$/m)?.[1]);
  assert.equal(await databaseExists(name), false);
});

// --------------------------------------------- the command line and its exit status

const SCRIPT = fileURLToPath(new URL("../scripts/bench/practice-session-latency.mjs", import.meta.url));

/**
 * Runs the real `main()` of the bench, over a `measure` that is replaced by `stub`, in a process of its own, and
 * returns the exit status the shell would see.
 *
 * @param {string} stub source of the replacement, an async function
 */
function exitOfMain(stub) {
  const source = `
    import { main } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
    await main(${stub});
    console.log("main returned");`;
  return spawnSync(process.execPath, ["--input-type=module", "-e", source], { cwd: REPO, encoding: "utf8" });
}

test("the exit status the shell sees is the verdict's: 0 met, 1 not met, 2 for everything else", () => {
  assert.equal(exitOfMain("async () => ({ exitCode: 0 })").status, 0);
  assert.equal(exitOfMain("async () => ({ exitCode: 1 })").status, 1);
  const noVerdict = exitOfMain("async () => ({})");
  assert.equal(noVerdict.status, 2, "a result without a verdict is nothing measured");
  assert.match(noVerdict.stderr, /bench: the bench ended with no verdict/);
  const other = exitOfMain("async () => ({ exitCode: 3 })");
  assert.equal(other.status, 2);
  const thrown = exitOfMain(`async () => { throw new Error("boom"); }`);
  assert.equal(thrown.status, 2);
  assert.match(thrown.stderr, /bench: boom/);
  assert.doesNotMatch(thrown.stdout, /main returned/);
});

test("an interrupted bench exits with 128 plus the signal, through main()", () => {
  const source = `
    import { main, BenchInterrupted } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
    await main(async () => { throw new BenchInterrupted("SIGTERM"); });`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", source], {
    cwd: REPO,
    encoding: "utf8",
  });
  assert.equal(run.status, 143);
});

test("started through a symlink, the bench still runs: nothing measured is exit 2, never a silent 0", () => {
  const dir = mkdtempSync(join(tmpdir(), "bench-link-"));
  try {
    // A link to the file, and a link to the checkout (the way a worktree or macOS's /tmp is reached).
    const link = join(dir, "bench.mjs");
    symlinkSync(SCRIPT, link);
    const tree = join(dir, "checkout");
    symlinkSync(REPO, tree);
    /** @type {Record<string, string | undefined>} */
    const env = { ...process.env, DATABASE_URL: "postgresql://x@127.0.0.1:1/x" };
    delete env.BETTER_AUTH_SECRET;
    for (const path of [link, join(tree, "scripts", "bench", "practice-session-latency.mjs")]) {
      const run = spawnSync(process.execPath, [path], { env, encoding: "utf8" });
      assert.equal(run.status, 2, `${path}: ${run.stdout}${run.stderr}`);
      assert.match(run.stderr, /bench: DATABASE_URL and BETTER_AUTH_SECRET must be set/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file that is imported, not run, is not the entry point; a path that resolves to this file is", () => {
  const url = pathToFileURL(SCRIPT).href;
  assert.equal(isEntryPoint(undefined, url), false, "no argv[1], as under node -e");
  assert.equal(isEntryPoint(fileURLToPath(import.meta.url), url), false, "another file is the program");
  assert.equal(isEntryPoint(SCRIPT, url), true);
  const dir = mkdtempSync(join(tmpdir(), "bench-link-"));
  try {
    const link = join(dir, "bench.mjs");
    symlinkSync(SCRIPT, link);
    assert.equal(isEntryPoint(link, url), true, "a symlink to this file");
    assert.equal(
      isEntryPoint(join(dir, "missing.mjs"), url),
      true,
      "a path that cannot be resolved is not 'imported'",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
