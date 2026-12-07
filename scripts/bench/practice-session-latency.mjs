/**
 * Server time of a web answer submit, `POST /api/practice-sessions/submit` (issue #707, task T14, slice 2b),
 * by the method fixed here before anything was measured. It is the merge gate of the routes of slice 2a: the
 * requirement is p95 <= 200 ms from request to response, network excluded, on 200,000 synthetic attempts with
 * 15 concurrent learners.
 *
 * Method (every number is in METHOD; none can be changed from outside, there is no option and no environment
 * knob):
 *
 * - the real router of server/routes/practice-sessions.mjs (the real limiters, the same-origin check, the
 *   body bound, the error log and the security headers of server/app.mjs) over the real service and the
 *   question bank that loadSessionRuntime builds from a freshly built content bundle, the real better-auth
 *   session reader on a signed cookie, the app's own pool of server/db.mjs (6 connections) and the auth pool
 *   of server/auth.mjs (4), all in this process, against a local PostgreSQL. `ACADEMY_SESSIONS=on` exists only
 *   in this process and its throwaway database ("Open for the owner", item 3: no deployment);
 * - synthetic data: 200,000 attempts spread over ceil(200,000 / (3 * published questions)) learners and every
 *   published question, about three attempts per learner and question as progress-plan-latency.mjs seeds,
 *   interleaved by time like a log written by many learners, then ANALYZE. The measured learners are some of
 *   those learners, each with its own history;
 * - the limiter stays in the measured path with limits that cannot be reached (Number.MAX_SAFE_INTEGER per
 *   address and per learner, through the injected `limits` of the router; no production value changes);
 * - 15 workers, one learner each, submit back to back: answer the current item, and when a session is
 *   complete start the next one (filter `all`, size 10, so that no start ever finds nothing to select, and
 *   with the session size the one of the default). After every start, one `get` of that session. Daily caps
 *   are avoided by design, not by editing a constant: a worker moves on to a fresh learner of its run after 20
 *   sessions (200 items), well under 40 sessions and 1,000 items a day, and every run draws on learners of
 *   its own that no earlier run touched;
 * - per run, 300 warm-up submits (and the starts and gets among them) are discarded, then 3,000 measured
 *   submits are timed, with all 15 workers busy until the last one is issued; five runs. The run records the
 *   most requests and the most distinct learners that were in flight at one moment and fails unless both are 15;
 * - every sample is an accepted answer: the status is 200, the submit is not a replay and moves the
 *   session's answered count by exactly one, a start is a new active session with a current item, a get
 *   returns that session. Anything else, a 429, `daily_limit_reached`, `item_already_answered`, a 5xx or a
 *   changed shape, ends the run and the bench with no verdict: it is never counted as a fast response;
 * - what is measured is checked, not only said: after ANALYZE the statistics of `attempts` must report about
 *   200,000 rows, and after every run the app pool must have lent a client to each submit of the run and the
 *   auth pool as many (by the pools' own `acquire` events, which add no wrapper to the measured path), so a
 *   service wired to another pool ends the bench with no verdict;
 * - p95 by nearest rank per run; the compared value is the median of the five (the same rule as
 *   progress-plan-latency.mjs). Start and get are reported the same way (p50 and p95) and are not judged;
 * - the statements of one submit, one start and one get are counted in a separate sequential phase after the
 *   timed runs, on a learner of their own, by a wrapper around the lent client's `query` (see
 *   createStatementCounter). The count is exact because the service reaches the database only through
 *   clients lent by `pool.connect()`, a text with parameters is one statement (the extended protocol takes
 *   no more), and a text without parameters is split at its top-level semicolons, which is how the three
 *   `BEGIN; SET LOCAL ...` texts of store.mjs hold more than one. pg_stat_statements is not preloaded on the
 *   servers this runs against, so it cannot be the source here; it was used once, on a private cluster, to
 *   check the wrapper: its top-level statements per start, get and submit were equal to the wrapper's. What
 *   the server runs inside a statement (the foreign-key checks of an insert) is not a statement the service
 *   sends and is not counted. The statements of the web session read go through the auth pool and are
 *   counted apart.
 *
 * Met: the median of the five p95 values of the submit is at most 200 ms. If those five values differ among
 * themselves by more than 50 ms the result is inconclusive and counts as not met. The load average at the
 * start and the end of every run is printed (it is information, not a condition of the verdict).
 *
 *   DATABASE_URL=postgresql://... BETTER_AUTH_SECRET=... node scripts/bench/practice-session-latency.mjs
 *
 * It runs under Node and under Bun (production runs `bun run server/index.mjs`; use the runtime you want to
 * speak for), and prints which one it was.
 *
 * The database of DATABASE_URL is never written to: a throwaway one is created next to it (the user needs
 * CREATEDB) and dropped at the end, and the bench refuses to go on unless the pools it measures with report
 * that database by name: the auth pool before the first migration, both after it. A SIGINT or a SIGTERM drops
 * the throwaway database and removes the temporary directory before the process exits (130 or 143; a SIGHUP
 * is 129), also when it arrives while CREATE DATABASE is still in flight and after the verdict is printed.
 * Exit status: 0 met, 1 not met or inconclusive, 2 nothing could be measured (including a run that met a
 * refusal, a bench that was started through a path that is not its own file, and a result with no verdict).
 *
 * `ACADEMY_SESSIONS=on` is set in this process because the boot of the real app reads it; the bench builds
 * the router itself and nothing it measures is gated by that flag, so it is not a measured condition.
 *
 * The command line has no option. `measure({ method, log })` takes a smaller method for the tests of this
 * file (tests/practice-session-bench.test.mjs); the command line always runs METHOD.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { constants as osConstants, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { apiErrorLog } from "../../server/middleware/request-log.mjs";
import { securityHeaders } from "../../server/middleware/security-headers.mjs";
import { createPracticeSessionsRouter } from "../../server/routes/practice-sessions.mjs";

export const METHOD = Object.freeze({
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
});

/**
 * The limits of the router for the bench: no learner and no address can reach them, so the limiter is in the
 * path and never refuses.
 */
export const UNREACHABLE_LIMITS = Object.freeze({
  windowMs: 60 * 1000,
  ipMax: Number.MAX_SAFE_INTEGER,
  learnerMax: Number.MAX_SAFE_INTEGER,
});

/** @param {number[]} values */
const ascending = (values) => {
  if (values.length === 0 || !values.every(Number.isFinite)) throw new Error("no usable samples");
  return [...values].sort((a, b) => a - b);
};

/**
 * The p-th percentile by nearest rank: the smallest sample with at least p per cent of the samples at or
 * below it.
 *
 * @param {number[]} samples
 * @param {number} p 1 to 100
 */
export function nearestRank(samples, p) {
  const sorted = ascending(samples);
  return sorted[Math.ceil((p * sorted.length) / 100) - 1];
}

/** @param {number[]} samples */
export const nearestRankP95 = (samples) => nearestRank(samples, 95);

/** @param {number[]} values */
export function median(values) {
  const sorted = ascending(values);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * The verdict on the submit p95 of every run, in milliseconds. A missing run is an error, never a verdict.
 *
 * @param {number[]} p95s one p95 per run
 * @param {typeof METHOD} [method] only the tests of this file pass another one
 */
export function judge(p95s, method = METHOD) {
  if (p95s.length !== method.runs) throw new Error(`${method.runs} runs are needed, got ${p95s.length}`);
  const sorted = ascending(p95s);
  const spread = sorted[sorted.length - 1] - sorted[0];
  const med = median(p95s);
  /** @type {"met" | "not_met" | "inconclusive"} */
  let verdict = med <= method.limitMs ? "met" : "not_met";
  if (spread > method.spreadMs) verdict = "inconclusive";
  return { median: med, spread, verdict };
}

/** @param {"met" | "not_met" | "inconclusive"} verdict */
export const exitCodeOf = (verdict) => (verdict === "met" ? 0 : 1);

/**
 * How many learners the data holds and how they are shared out: `perRun` for each run, and one more, the last,
 * for counting statements. The learners of a run are enough for the most that its workers can use: the
 * sessions of the run, each learner serving at most `sessionsPerLearner`, and one half-used learner per worker.
 *
 * @param {number} publishedQuestions
 * @param {typeof METHOD} [method]
 */
export function planLearners(publishedQuestions, method = METHOD) {
  if (!Number.isInteger(publishedQuestions) || publishedQuestions < 1)
    throw new Error("no published question");
  const total = Math.ceil(method.attempts / (method.attemptsPerLearnerQuestion * publishedQuestions));
  const perRun = Math.floor((total - 1) / method.runs);
  const sessionsInRun = Math.ceil((method.warmupSubmits + method.measuredSubmits) / method.sessionSize);
  const needed = Math.ceil(sessionsInRun / method.sessionsPerLearner) + method.concurrency;
  if (perRun < needed) throw new Error(`${perRun} learners a run are too few, ${needed} are needed`);
  return { total, perRun, needed, counting: total - 1 };
}

// ------------------------------------------------------------------ the drive

/** A refusal or an unexpected answer: the run ends, the bench ends, nothing is counted. */
export class BenchRefusal extends Error {
  /**
   * @param {string} op
   * @param {number | undefined} status
   * @param {string} what
   */
  constructor(op, status, what) {
    super(`${op} was not accepted: ${status === undefined ? "no answer" : status} ${what}`);
    this.name = "BenchRefusal";
  }
}

const codeOf = (/** @type {any} */ body) =>
  typeof body?.error === "string" ? body.error : "an answer of an unexpected shape";

/**
 * Whether an answer to `op` is an accepted one. Throws BenchRefusal for anything else.
 *
 * @param {"start" | "get" | "submit"} op
 * @param {{ status: number, body: any }} answer
 * @param {{ sessionId?: string, answered?: number }} [expected]
 */
export function acceptedSnapshot(op, answer, expected = {}) {
  const { status, body } = answer;
  if (status !== 200) throw new BenchRefusal(op, status, codeOf(body));
  const snapshot = body?.snapshot;
  if (typeof snapshot?.sessionId !== "string" || typeof snapshot.counts?.answered !== "number") {
    throw new BenchRefusal(op, status, "an answer of an unexpected shape");
  }
  if (expected.sessionId !== undefined && snapshot.sessionId !== expected.sessionId) {
    throw new BenchRefusal(op, status, "another session");
  }
  if (op === "start") {
    if (body.resumed !== false) throw new BenchRefusal(op, status, "a resumed session, not a new one");
  } else if (op === "submit") {
    if (body.replayed !== false) throw new BenchRefusal(op, status, "a replay");
    if (typeof body.feedback !== "object" || body.feedback === null) {
      throw new BenchRefusal(op, status, "no feedback");
    }
    if (snapshot.counts.answered !== expected.answered) {
      throw new BenchRefusal(op, status, "the answered count did not move by one");
    }
  }
  if (op !== "submit" && (snapshot.status !== "active" || snapshot.currentItem == null)) {
    throw new BenchRefusal(op, status, "a session without a current item");
  }
  return snapshot;
}

/**
 * One run: `concurrency` workers submit back to back until `warmupSubmits + measuredSubmits` submits have been
 * issued, with a ticket taken before each, so that every worker is busy until the last ticket is gone. The
 * first `warmupSubmits` tickets, and the starts and gets issued before them, are not sampled.
 *
 * `send(op, learner, payload)` performs the request and resolves `{ status, body }`; it is the one place a
 * network, a clock-free stub or the in-process app stands. The first refusal of any worker stops them all and
 * the run rejects with it: nothing is returned for a run that met one.
 *
 * @param {object} args
 * @param {(op: "start" | "get" | "submit", learner: any, payload: any) => Promise<{ status: number, body: any }>} args.send
 * @param {any[]} args.learners the learners of this run, in the order they are handed out
 * @param {string} args.courseId
 * @param {() => number} [args.now] milliseconds
 * @param {() => string} [args.newKey] an idempotency key
 * @param {number} [args.concurrency]
 * @param {number} [args.warmupSubmits]
 * @param {number} [args.measuredSubmits]
 * @param {number} [args.sessionsPerLearner]
 * @param {number} [args.sessionSize]
 * @param {string} [args.filter]
 * It also records the most requests, and the most distinct learners, that were in flight at one moment, and the
 * run fails unless that is `concurrency` for both: 15 learners really answering at once is the claim of T14,
 * and a worker pool that is smaller than it says would otherwise still print a verdict.
 *
 * @returns {Promise<{ submit: number[], start: number[], get: number[], issued: number, learnersUsed: number, maxInFlight: number, maxLearnersInFlight: number }>}
 */
export async function driveRun({
  send,
  learners,
  courseId,
  now = () => performance.now(),
  newKey = randomUUID,
  concurrency = METHOD.concurrency,
  warmupSubmits = METHOD.warmupSubmits,
  measuredSubmits = METHOD.measuredSubmits,
  sessionsPerLearner = METHOD.sessionsPerLearner,
  sessionSize = METHOD.sessionSize,
  filter = METHOD.filter,
}) {
  const total = warmupSubmits + measuredSubmits;
  const queue = [...learners];
  /** @type {{ submit: number[], start: number[], get: number[] }} */
  const samples = { submit: [], start: [], get: [] };
  let issued = 0;
  let learnersUsed = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let maxLearnersInFlight = 0;
  /** @type {Map<any, number>} */
  const inFlightOf = new Map();
  /** @type {{ error: unknown } | null} */
  let failure = null;

  /** @param {"start" | "get" | "submit"} op @param {any} learner @param {any} payload */
  async function timed(op, learner, payload) {
    inFlight += 1;
    inFlightOf.set(learner, (inFlightOf.get(learner) ?? 0) + 1);
    maxInFlight = Math.max(maxInFlight, inFlight);
    maxLearnersInFlight = Math.max(maxLearnersInFlight, inFlightOf.size);
    const began = now();
    try {
      const answer = await send(op, learner, payload);
      return { answer, ms: now() - began };
    } finally {
      inFlight -= 1;
      const left = (inFlightOf.get(learner) ?? 1) - 1;
      if (left === 0) inFlightOf.delete(learner);
      else inFlightOf.set(learner, left);
    }
  }

  async function worker() {
    /** @type {any} */
    let learner = null;
    let sessionsOfLearner = 0;
    /** @type {any} */
    let snapshot = null;
    while (failure === null) {
      if (snapshot === null || snapshot.status !== "active") {
        if (issued >= total) return;
        if (learner === null || sessionsOfLearner >= sessionsPerLearner) {
          learner = queue.shift();
          if (learner === undefined) throw new Error("the learners of the run are used up");
          learnersUsed += 1;
          sessionsOfLearner = 0;
        }
        sessionsOfLearner += 1;
        const sampled = issued >= warmupSubmits;
        const started = await timed("start", learner, {
          idempotencyKey: newKey(),
          courseId,
          filter,
          size: sessionSize,
        });
        snapshot = acceptedSnapshot("start", started.answer);
        if (sampled) samples.start.push(started.ms);
        const got = await timed("get", learner, { sessionId: snapshot.sessionId });
        acceptedSnapshot("get", got.answer, { sessionId: snapshot.sessionId });
        if (sampled) samples.get.push(got.ms);
        continue;
      }
      if (issued >= total) return;
      const ticket = issued;
      issued += 1;
      const item = snapshot.currentItem;
      const options = item.options;
      const submitted = await timed("submit", learner, {
        sessionId: snapshot.sessionId,
        expectedSessionVersion: snapshot.sessionVersion,
        questionId: item.questionId,
        questionRevision: item.questionRevision,
        action: "answer",
        optionId: options[ticket % options.length].id,
        idempotencyKey: newKey(),
      });
      const next = acceptedSnapshot("submit", submitted.answer, {
        sessionId: snapshot.sessionId,
        answered: snapshot.counts.answered + 1,
      });
      if (ticket >= warmupSubmits) samples.submit.push(submitted.ms);
      snapshot = next;
    }
  }

  await Promise.all(
    Array.from({ length: concurrency }, () =>
      worker().catch((error) => {
        failure ??= { error };
      }),
    ),
  );
  if (failure !== null) throw /** @type {{ error: unknown }} */ (failure).error;
  if (samples.submit.length !== measuredSubmits) {
    throw new Error(`${samples.submit.length} measured submits, not ${measuredSubmits}`);
  }
  if (maxInFlight !== concurrency || maxLearnersInFlight !== concurrency) {
    throw new Error(
      `${maxInFlight} requests and ${maxLearnersInFlight} learners were in flight at most, not ${concurrency}`,
    );
  }
  return { ...samples, issued, learnersUsed, maxInFlight, maxLearnersInFlight };
}

// -------------------------------------------------------- the statement count

/**
 * The statements one `query` call sends. A text with parameters runs on the extended protocol, which takes
 * one statement; a text without any is on the simple protocol, where each top-level semicolon separates one.
 *
 * @param {string | { text: string, values?: any[] }} text
 * @param {any[]} [values]
 */
export function statementsIn(text, values) {
  const sql = typeof text === "string" ? text : text.text;
  const params = typeof text === "string" ? values : text.values;
  if (Array.isArray(params) && params.length > 0) return 1;
  const bare = sql.replace(/'(?:[^']|'')*'/g, "''");
  return bare.split(";").filter((part) => part.trim() !== "").length;
}

/**
 * A counter for the statements that reach the database through pools it wraps. `wrap(pool, label)` returns a
 * pool whose lent clients count every `query` into the current operation (`begin(name)` .. `end()`); a call
 * outside an operation counts as stray, which a sequential phase must leave at zero. Transactions are told
 * apart by their BEGIN and their COMMIT or ROLLBACK; a statement outside one is a transaction of its own.
 */
export function createStatementCounter() {
  /** @type {{ name: string, by: Record<string, { statements: number, calls: number, txs: number[] }> } | null} */
  let current = null;
  let stray = 0;
  /** @type {Map<string, { open: boolean }>} */
  const open = new Map();

  /** @param {string} label @param {string | { text: string }} text @param {any[] | undefined} values */
  function record(label, text, values) {
    const count = statementsIn(text, values);
    if (current === null) {
      stray += count;
      return;
    }
    const slot = (current.by[label] ??= { statements: 0, calls: 0, txs: [] });
    const sql = (typeof text === "string" ? text : text.text).trim().toUpperCase();
    const isBegin = /^(BEGIN|START TRANSACTION)\b/.test(sql);
    const ends = /^(COMMIT|ROLLBACK|END)\b/.test(sql);
    const state = open.get(label) ?? { open: false };
    if (isBegin || !state.open) slot.txs.push(0);
    slot.txs[slot.txs.length - 1] += count;
    state.open = isBegin ? true : ends ? false : state.open;
    open.set(label, state);
    slot.statements += count;
    slot.calls += 1;
  }

  return {
    /**
     * @template {{ connect: Function, query?: Function }} P
     * @param {P} pool
     * @param {string} label
     * @returns {P}
     */
    wrap(pool, label) {
      const lend = (/** @type {any} */ client) =>
        new Proxy(client, {
          get(target, prop) {
            if (prop === "query") {
              return (/** @type {any} */ text, /** @type {any} */ values, /** @type {any[]} */ ...rest) => {
                record(label, text, Array.isArray(values) ? values : undefined);
                return target.query(text, values, ...rest);
              };
            }
            const value = target[prop];
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      return /** @type {P} */ (
        /** @type {unknown} */ ({
          connect: async (/** @type {any[]} */ ...args) => lend(await pool.connect(...args)),
          query: (/** @type {any} */ text, /** @type {any} */ values, /** @type {any[]} */ ...rest) => {
            record(label, text, Array.isArray(values) ? values : undefined);
            return /** @type {any} */ (pool).query(text, values, ...rest);
          },
        })
      );
    },
    /** @param {string} name */
    begin(name) {
      if (current !== null) throw new Error("an operation is already being counted");
      current = { name, by: {} };
      open.clear();
    },
    end() {
      if (current === null) throw new Error("no operation is being counted");
      const done = current;
      current = null;
      return done;
    },
    get stray() {
      return stray;
    },
  };
}

/** @param {number[]} counts */
export function describeCounts(counts) {
  const sorted = ascending(counts);
  /** @type {Map<number, number>} */
  const tally = new Map();
  for (const n of sorted) tally.set(n, (tally.get(n) ?? 0) + 1);
  const common = [...tally.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
  return { min: sorted[0], max: sorted[sorted.length - 1], common, samples: sorted.length };
}

// ----------------------------------------------------------------- the bench

/**
 * The end of a bench that a signal stopped: the cleanup, then the exit with 128 plus the signal's number.
 *
 * @param {string} signal
 * @param {{ cleanup: () => Promise<void>, exit?: (code: number) => void, patienceMs?: number }} args
 */
export function stopOnSignal(signal, { cleanup, exit, patienceMs }) {
  return exitAfterCleanup({ cleanup, code: new BenchInterrupted(signal).code, exit, patienceMs });
}

const CLEANUP_PATIENCE_MS = 15_000;
const POOL_PATIENCE_MS = 2_000;
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const BASE = "http://localhost:8080";
const PREFIX = "/api/practice-sessions";

/** The label of the statements the service sends, and of the ones of the web session read. */
export const SERVICE_LABEL = "service";
export const SESSION_LABEL = "session read";

/**
 * The app of the measurement: the real router with the limiter in the path and its limits unreachable, the
 * security headers and the error log of server/app.mjs. The limits are not an argument: nothing that builds this
 * application can make the limiter refuse.
 *
 * @param {{ service: any, getUser: (headers: Headers) => Promise<any> }} args
 */
export function buildApplication({ service, getUser }) {
  const app = new Hono();
  app.use("*", securityHeaders);
  app.use("/api/*", apiErrorLog({ write: () => {} }));
  app.route(
    PREFIX,
    createPracticeSessionsRouter({
      service,
      getUser,
      limits: UNREACHABLE_LIMITS,
      logger: { warn: () => {} },
    }),
  );
  app.onError((err, c) => c.json({ error: "internal", message: String(err?.message ?? err) }, 500));
  return app;
}

/**
 * @param {{ request: Function }} app
 * @param {number} slot the worker, for its own client address
 */
function sender(app, slot) {
  return async (/** @type {string} */ op, /** @type {any} */ learner, /** @type {any} */ payload) => {
    const headers = {
      host: "localhost:8080",
      origin: BASE,
      cookie: learner.cookie,
      "cf-connecting-ip": `198.51.100.${(slot % 250) + 1}`,
    };
    const res =
      op === "get"
        ? await app.request(`${BASE}${PREFIX}/session?sessionId=${payload.sessionId}`, { headers })
        : await app.request(`${BASE}${PREFIX}/${op}`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(payload),
          });
    const text = await res.text();
    /** @type {any} */
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      // A body that is not JSON is an unexpected shape: acceptedSnapshot refuses it.
    }
    return { status: res.status, body };
  };
}

/**
 * The synthetic attempts. Row g belongs to learner g mod L and to question (g div L) mod Q: about three attempts
 * per pair, interleaved by time like a log written by many learners. A count other than the one the method
 * names is an error.
 *
 * @param {{ query: (text: string, values: any[]) => Promise<{ rowCount: number | null }> }} pool
 * @param {{ total: number }} plan
 * @param {Array<{ id: string, domain: string }>} questions
 * @param {{ attempts: number }} [method]
 */
export async function seedAttempts(pool, plan, questions, method = METHOD) {
  const inserted = await pool.query(
    `insert into attempts (user_id, question_id, domain, correct, attempted_at)
     select 'bench-' || (g % $1::int), q.id, q.domain, g % 3 = 0,
            timestamptz '2026-01-01' + make_interval(secs => g)
       from generate_series(0, $2::int - 1) g
       join unnest($3::text[], $4::text[]) with ordinality as q(id, domain, n)
         on q.n = ((g / $1::int) % $5::int) + 1
      order by g`,
    [
      plan.total,
      method.attempts,
      questions.map((q) => q.id),
      questions.map((q) => q.domain),
      questions.length,
    ],
  );
  if (inserted.rowCount !== method.attempts) {
    throw new Error(`seeded ${inserted.rowCount} attempts, not ${method.attempts}`);
  }
  return inserted.rowCount;
}

/**
 * The figures of one run, from the samples of driveRun.
 *
 * @param {{ submit: number[], start: number[], get: number[], learnersUsed: number, issued: number, maxInFlight: number }} result
 * @param {string} before the load average when the run began
 * @param {string} after the load average when it ended
 */
export function runRow(result, before, after) {
  return {
    submit: { p50: nearestRank(result.submit, 50), p95: nearestRankP95(result.submit) },
    start: { p50: nearestRank(result.start, 50), p95: nearestRankP95(result.start), n: result.start.length },
    get: { p50: nearestRank(result.get, 50), p95: nearestRankP95(result.get), n: result.get.length },
    learnersUsed: result.learnersUsed,
    issued: result.issued,
    maxInFlight: result.maxInFlight,
    before,
    after,
  };
}

/**
 * The statements of one start, one get and one submit as the database counts them: a single learner, one
 * operation at a time (3 sessions, each started, read and answered to its end), through the counter's wrappers.
 * `send` must reach the database only through pools that `counter` wraps. A statement outside an operation, in
 * this phase, is an error: the count would not be the whole of it.
 *
 * @param {object} args
 * @param {ReturnType<typeof createStatementCounter>} args.counter
 * @param {(op: "start" | "get" | "submit", learner: any, payload: any) => Promise<{ status: number, body: any }>} args.send
 * @param {any} args.learner
 * @param {string} args.courseId
 * @param {{ sessionSize: number, filter: string }} [args.method]
 * @param {() => string} [args.newKey]
 * @param {number} [args.sessions]
 */
export async function countStatements({
  counter,
  send,
  learner,
  courseId,
  method = METHOD,
  newKey = randomUUID,
  sessions = 3,
}) {
  /** @type {Record<"start" | "get" | "submit", { service: number[], txs: string[], session: number[] }>} */
  const perOp = {
    start: { service: [], txs: [], session: [] },
    get: { service: [], txs: [], session: [] },
    submit: { service: [], txs: [], session: [] },
  };
  /** @param {"start" | "get" | "submit"} op @param {any} payload */
  const one = async (op, payload) => {
    counter.begin(op);
    const answer = await send(op, learner, payload);
    const done = counter.end();
    const slot = perOp[op];
    slot.service.push(done.by[SERVICE_LABEL]?.statements ?? 0);
    slot.txs.push((done.by[SERVICE_LABEL]?.txs ?? []).join("+"));
    slot.session.push(done.by[SESSION_LABEL]?.statements ?? 0);
    return answer;
  };
  for (let session = 0; session < sessions; session += 1) {
    const started = acceptedSnapshot(
      "start",
      await one("start", {
        idempotencyKey: newKey(),
        courseId,
        filter: method.filter,
        size: method.sessionSize,
      }),
    );
    acceptedSnapshot("get", await one("get", { sessionId: started.sessionId }), {
      sessionId: started.sessionId,
    });
    let snapshot = started;
    while (snapshot.status === "active") {
      const item = snapshot.currentItem;
      snapshot = acceptedSnapshot(
        "submit",
        await one("submit", {
          sessionId: snapshot.sessionId,
          expectedSessionVersion: snapshot.sessionVersion,
          questionId: item.questionId,
          questionRevision: item.questionRevision,
          action: "answer",
          optionId: item.options[0].id,
          idempotencyKey: newKey(),
        }),
        { sessionId: snapshot.sessionId, answered: snapshot.counts.answered + 1 },
      );
    }
  }
  if (counter.stray !== 0) throw new Error(`${counter.stray} statements outside an operation`);
  return perOp;
}

const ms = (/** @type {number} */ n) => n.toFixed(2);

/**
 * The verdict, the exit status and the table. The verdict is on the submit p95 of every run and on nothing else.
 *
 * @param {object} args
 * @param {Array<ReturnType<typeof runRow>>} args.runs
 * @param {Record<string, { service: number[], txs: string[], session: number[] }>} args.perOp
 * @param {string[]} args.header the lines that describe the data and the machine
 * @param {typeof METHOD} [args.method]
 */
export function report({ runs, perOp, header, method = METHOD }) {
  const result = judge(
    runs.map((r) => r.submit.p95),
    method,
  );
  const med = (/** @type {(r: ReturnType<typeof runRow>) => number} */ pick) => median(runs.map(pick));
  const range = (/** @type {number[]} */ counts) => {
    const d = describeCounts(counts);
    return d.min === d.max ? `${d.common}` : `${d.common} (range ${d.min} to ${d.max})`;
  };
  const lines = [
    ...header,
    "",
    "| Run | submit p50, ms | submit p95, ms | start p50 / p95, ms | get p50 / p95, ms | learners used | in flight | load before -> after |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...runs.map(
      (r, i) =>
        `| ${i + 1} | ${ms(r.submit.p50)} | ${ms(r.submit.p95)} | ${ms(r.start.p50)} / ${ms(r.start.p95)} | ${ms(r.get.p50)} / ${ms(r.get.p95)} | ${r.learnersUsed} | ${r.maxInFlight} | ${r.before} -> ${r.after} |`,
    ),
    `| median | ${ms(med((r) => r.submit.p50))} | ${ms(result.median)} | ${ms(med((r) => r.start.p50))} / ${ms(med((r) => r.start.p95))} | ${ms(med((r) => r.get.p50))} / ${ms(med((r) => r.get.p95))} | | | |`,
    "",
    "| Statements per operation | on the app connection (service) | transactions | web session read (auth pool) |",
    "| --- | --- | --- | --- |",
    ...Object.entries(perOp).map(
      ([op, v]) =>
        `| ${op} | ${range(v.service)} | ${[...new Set(v.txs)].join(" | ")} | ${range(v.session)} |`,
    ),
    "",
    `p95 of the submit: ${ms(result.median)} ms (limit ${method.limitMs})`,
    `spread of the five p95 values: ${ms(result.spread)} ms (limit ${method.spreadMs})`,
    `verdict: ${result.verdict}`,
  ];
  return { result, lines, exitCode: exitCodeOf(result.verdict) };
}

/**
 * The bench writes only to the database it created. Each pool it measures with is asked which database it is on,
 * and anything but the throwaway one ends the bench before a row is written.
 *
 * @param {string} name the throwaway database
 * @param {Array<[string, { query: (text: string) => Promise<{ rows: any[] }> }]>} pools
 */
export async function assertThrowaway(name, pools) {
  if (!name || pools.length === 0) throw new Error("no throwaway database to check against");
  for (const [label, pool] of pools) {
    const { rows } = await pool.query("select current_database()");
    const seen = rows[0]?.current_database;
    if (seen !== name) throw new Error(`the ${label} pool is on ${seen}, not on the throwaway ${name}`);
  }
}

/**
 * The course the bench measures on: the one with the most published questions (the first of equals), which has the
 * widest question bank to select from and so the least favourable selection.
 *
 * @param {Array<{ id: string, publishedQuestionCount: number }>} catalog
 */
export function largestCourse(catalog) {
  if (catalog.length === 0) throw new Error("no course in the catalogue");
  return catalog.reduce((a, b) => (b.publishedQuestionCount > a.publishedQuestionCount ? b : a));
}

/**
 * The data the planner will read has been analysed: the table statistics of `attempts` must say about as many rows
 * as were seeded. Without ANALYZE a fresh table reports none (reltuples -1 or 0), and the planner would choose
 * its plans for an empty table, which is not the situation the requirement describes. Whoever analysed it (this
 * bench, or autovacuum) the state is the one that is measured.
 *
 * @param {{ query: (text: string) => Promise<{ rows: any[] }> }} pool
 * @param {number} attempts how many rows were seeded
 */
export async function assertAnalyzed(pool, attempts) {
  const { rows } = await pool.query(
    "select reltuples::float8 as n from pg_class where oid = 'public.attempts'::regclass",
  );
  const n = Number(rows[0]?.n);
  if (!Number.isFinite(n) || Math.abs(n - attempts) > attempts * 0.05) {
    throw new Error(
      `the table statistics say ${rows[0]?.n} attempts, not about ${attempts}: ANALYZE did not run`,
    );
  }
}

/**
 * Counts the clients a pool lends, by its own `acquire` event (one per checkout, a `query` on the pool included).
 * It adds no wrapper to the measured path: one listener that increments a number.
 *
 * @param {{ on: Function }} pool
 */
export function trackAcquires(pool) {
  const tracked = { count: 0 };
  pool.on("acquire", () => {
    tracked.count += 1;
  });
  return tracked;
}

/**
 * The measured service ran on the pool the application gives it, and the session read on the auth pool: each pool
 * lent at least one client to every submit of the run. A service wired to the other pool (or to a pool of any
 * other size) leaves the app pool unused, and the number it printed would be the number of a different system.
 *
 * @param {object} args
 * @param {{ count: number }} args.app acquires of the app pool during the run
 * @param {{ count: number }} args.auth acquires of the auth pool during the run
 * @param {number} args.submits submits the run issued
 */
export function assertPoolsUsed({ app, auth, submits }) {
  if (app.count < submits) {
    throw new Error(
      `the service lent ${app.count} app-pool clients to ${submits} submits: it ran on another pool`,
    );
  }
  if (auth.count < submits) {
    throw new Error(
      `the session read lent ${auth.count} auth-pool clients to ${submits} submits: it ran on another pool`,
    );
  }
}

/**
 * What the bench does when a signal ends it: wait for the cleanup, but at most `patienceMs`, then exit with the
 * shell's 128 plus the signal, whatever the cleanup did. Exported so that the code it exits with is pinned.
 *
 * @param {object} args
 * @param {() => Promise<void>} args.cleanup
 * @param {number} args.code
 * @param {(code: number) => void} [args.exit]
 * @param {number} [args.patienceMs]
 */
export function exitAfterCleanup({
  cleanup,
  code,
  exit = (/** @type {number} */ status) => process.exit(status),
  patienceMs = CLEANUP_PATIENCE_MS,
}) {
  return Promise.race([cleanup().catch(() => {}), delay(patienceMs, undefined, { ref: false })]).finally(() =>
    exit(code),
  );
}

/** The eligible bundle and course catalogue of content/, as the image builds them. */
function buildCatalogue(dir) {
  execFileSync(process.execPath, [join(ROOT, "scripts", "build-content-bundle.mjs")], {
    env: {
      ...process.env,
      ACADEMY_BUNDLE_OUT: join(dir, "web", "content-bundle.json"),
      ACADEMY_CATALOG_OUT: join(dir, "web", "course-catalog.json"),
      ACADEMY_SERVER_GENERATED_DIR: join(dir, "generated"),
    },
    stdio: ["ignore", "ignore", "inherit"],
  });
  return join(dir, "generated");
}

/** The bench was stopped by a signal; it has cleaned up and `code` is the shell's 128 plus the signal. */
export class BenchInterrupted extends Error {
  /** @param {string} signal */
  constructor(signal) {
    super(`interrupted by ${signal}`);
    this.name = "BenchInterrupted";
    this.signal = signal;
    const numbers = /** @type {Record<string, number>} */ (osConstants.signals);
    this.code = 128 + (numbers[signal] ?? 0);
  }
}

/**
 * The whole bench. `method` and `log` are for the tests of this file: the command line has neither, and runs
 * METHOD. Returns what it measured; the exit status is `exitCode`.
 *
 * A SIGINT or SIGTERM drops the throwaway database and removes the temporary directory before the process
 * exits, because a `finally` does not run when a signal ends the process.
 *
 * @param {{ method?: typeof METHOD, log?: (line: string) => void }} [options]
 */
export async function measure({ method = METHOD, log = console.log } = {}) {
  if (!process.env.DATABASE_URL || !process.env.BETTER_AUTH_SECRET) {
    throw new Error("DATABASE_URL and BETTER_AUTH_SECRET must be set");
  }
  const load = () => loadavg()[0].toFixed(2);
  const { createThrowawayDb } = await import("../../tests/helpers/oauth-db.mjs");
  /** What this call has created, so that a failure or a signal removes all of it. */
  const held = {
    /** @type {string | null} */ dir: null,
    /** @type {any} */ db: null,
    // The CREATE DATABASE in flight: a signal that lands while it runs waits for it and drops its result.
    /** @type {Promise<any> | null} */ creating: null,
    /** @type {Array<{ end: () => Promise<void> }>} */ pools: [],
  };
  /** @type {Promise<void> | null} */
  let cleaning = null;
  const cleanup = () =>
    (cleaning ??= (async () => {
      await Promise.race([
        Promise.allSettled(held.pools.map((pool) => pool.end())),
        delay(POOL_PATIENCE_MS, undefined, { ref: false }),
      ]);
      if (held.dir !== null) rmSync(held.dir, { recursive: true, force: true });
      if (held.creating !== null) {
        const created = await held.creating.catch(() => null);
        if (created && !created.skip) held.db ??= created;
      }
      await held.db?.drop();
    })());
  /** @type {string | null} */
  let interrupted = null;
  const onSignal = (/** @type {string} */ signal) => {
    interrupted ??= signal;
    // Dropping the database ends the connections under whatever is running on them (a migration's client has
    // no error listener): while the bench is stopping, that is not a failure of the bench.
    process.on("uncaughtException", () => {});
    void stopOnSignal(signal, { cleanup });
  };
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  for (const signal of signals) process.on(signal, onSignal);

  try {
    held.dir = mkdtempSync(join(tmpdir(), "academy-bench-"));
    log(`work directory: ${held.dir}`);
    const generated = buildCatalogue(held.dir);
    held.creating = createThrowawayDb();
    const db = await held.creating;
    if (db.skip) throw new Error(db.skip);
    held.db = db;
    const throwaway = new URL(db.url).pathname.slice(1);
    log(`throwaway database: ${throwaway}`);
    // Before the server modules: their pools read it. Nothing below touches any other database.
    process.env.DATABASE_URL = db.url;
    process.env.PUBLIC_BASE_URL = BASE;
    process.env.ACADEMY_SESSIONS = "on";
    const { initDb, getAppPool } = await import("../../server/db.mjs");
    const auth = await import("../../server/auth.mjs");
    const authPool = auth.authPool;
    held.pools.push(authPool);
    // The first write is the migration of initDb, so the pool that exists by now is asked before it.
    await assertThrowaway(throwaway, [["auth", authPool]]);
    await initDb();
    log("migrations done");
    const appPool = getAppPool();
    if (!appPool) throw new Error("the app has no pool");
    held.pools.push(appPool);
    await assertThrowaway(throwaway, [
      ["app", appPool],
      ["auth", authPool],
    ]);

    const { makeSignature } = await import("better-auth/crypto");
    const { readVerifiedArtefacts } = await import("../../server/academy/catalog.mjs");
    const { loadSessionRuntime } = await import("../../server/academy/session/runtime.mjs");
    const { createSessionService } = await import("../../server/academy/session/service.mjs");

    const { bundle, catalog } = readVerifiedArtefacts(generated);
    const questions = bundle.map((/** @type {any} */ q) => ({ id: q.id, domain: q.domain }));
    const course = largestCourse(catalog);
    const plan = planLearners(questions.length, method);
    const secret = process.env.BETTER_AUTH_SECRET;

    const ids = Array.from({ length: plan.total }, (_, i) => `bench-${i}`);
    await authPool.query(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       select id, 'bench', id || '@example.test', true, now(), now() from unnest($1::text[]) as id`,
      [ids],
    );
    const tokens = ids.map(() => randomBytes(16).toString("hex"));
    await authPool.query(
      `insert into "session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt")
       select gen_random_uuid()::text, u.id, u.token, now() + interval '1 day', now(), now()
         from unnest($1::text[], $2::text[]) as u(id, token)`,
      [ids, tokens],
    );
    const learners = await Promise.all(
      ids.map(async (id, i) => ({
        id,
        cookie: `better-auth.session_token=${tokens[i]}.${await makeSignature(tokens[i], secret)}`,
      })),
    );
    const seeded = await seedAttempts(authPool, plan, questions, method);
    await authPool.query("ANALYZE");
    await assertAnalyzed(authPool, seeded);

    const getUser = async (/** @type {Headers} */ headers) =>
      (await auth.auth.api.getSession({ headers }))?.user ?? null;
    // The service of the boot, on the app's own pool.
    const runtime = loadSessionRuntime({ pool: appPool, dir: generated });
    const acquires = { app: trackAcquires(appPool), auth: trackAcquires(authPool) };
    const app = buildApplication({ service: runtime.service, getUser });
    // One address per learner, kept for good, so that each worker has its own.
    let nextSlot = 0;
    const send = async (/** @type {any} */ op, /** @type {any} */ learner, /** @type {any} */ payload) => {
      learner.slot ??= nextSlot++;
      return sender(app, learner.slot)(op, learner, payload);
    };

    const [{ server_version: postgres }] = (await authPool.query("show server_version")).rows;
    log(`measuring on PostgreSQL ${postgres.split(" ")[0]}, load average ${load()}`);

    const runs = [];
    for (let run = 0; run < method.runs; run += 1) {
      const mine = learners.slice(run * plan.perRun, (run + 1) * plan.perRun);
      const before = load();
      const seen = { app: acquires.app.count, auth: acquires.auth.count };
      const result = await driveRun({
        send,
        learners: mine,
        courseId: course.id,
        concurrency: method.concurrency,
        warmupSubmits: method.warmupSubmits,
        measuredSubmits: method.measuredSubmits,
        sessionsPerLearner: method.sessionsPerLearner,
        sessionSize: method.sessionSize,
        filter: method.filter,
      });
      assertPoolsUsed({
        app: { count: acquires.app.count - seen.app },
        auth: { count: acquires.auth.count - seen.auth },
        submits: result.issued,
      });
      const row = runRow(result, before, load());
      runs.push(row);
      log(`run ${run + 1}: submit p95 ${ms(row.submit.p95)} ms (load ${row.before} -> ${row.after})`);
    }

    // The statements, one learner, one operation at a time, through the wrappers. The auth pool is counted by
    // patching its own methods for this phase only; the wrapper is built over the methods as they were, bound,
    // so that it never calls the patch it is installed as.
    const counter = createStatementCounter();
    const counted = buildApplication({
      service: createSessionService({ pool: counter.wrap(appPool, SERVICE_LABEL), bank: runtime.bank }),
      getUser,
    });
    const authCounted = counter.wrap(
      { connect: authPool.connect.bind(authPool), query: authPool.query.bind(authPool) },
      SESSION_LABEL,
    );
    authPool.connect = authCounted.connect;
    authPool.query = authCounted.query;
    /** @type {Awaited<ReturnType<typeof countStatements>>} */
    let perOp;
    try {
      perOp = await countStatements({
        counter,
        send: sender(counted, 0),
        learner: learners[plan.counting],
        courseId: course.id,
        method,
      });
    } finally {
      delete authPool.connect;
      delete authPool.query;
    }

    const { result, lines, exitCode } = report({
      runs,
      perOp,
      method,
      header: [
        "",
        `runtime: ${process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.versions.node}`}`,
        `PostgreSQL: ${postgres.split(" ")[0]}`,
        `data: ${plan.total} learners, ${seeded} attempts; ${catalog.length} courses, ${questions.length} published questions`,
        `measured course: ${course.id} (${course.publishedQuestionCount} published questions); sessions of ${method.sessionSize}, filter ${method.filter}`,
        `per run: ${method.concurrency} workers, ${method.warmupSubmits} warm-up and ${method.measuredSubmits} measured submits; pools: app 6, auth 4`,
      ],
    });
    log(lines.join("\n"));
    return {
      exitCode,
      result,
      runs,
      perOp,
      seeded,
      throwaway,
      course: course.id,
      courseQuestions: course.publishedQuestionCount,
    };
  } catch (err) {
    // A signal closes the pools and drops the database under the run; what the run then fails with is not
    // the reason it stopped.
    if (interrupted !== null) throw new BenchInterrupted(interrupted);
    throw err;
  } finally {
    // The handlers stay until the cleanup is done: a signal during it must wait for it, not kill the process
    // with the database still there.
    try {
      await cleanup();
    } finally {
      for (const signal of signals) process.off(signal, onSignal);
    }
  }
}

/**
 * The command line: measure, and map the outcome to the exit status the shell sees. Only a result that carries
 * a verdict (0 met, 1 not met) can end in 0 or 1; everything else is 2, or the signal's 128 plus its number.
 *
 * @param {typeof measure} [run] only the tests of this file pass another one
 */
export async function main(run = measure) {
  try {
    const { exitCode } = await run();
    if (exitCode !== 0 && exitCode !== 1) throw new Error("the bench ended with no verdict");
    process.exit(exitCode);
  } catch (err) {
    console.error(`bench: ${/** @type {Error} */ (err).message}`);
    process.exit(err instanceof BenchInterrupted ? err.code : 2);
  }
}

/**
 * Whether this file is the program being run. The path the shell was given is resolved first: through a symlink
 * (macOS's /tmp is one) it differs from the file's own URL, and a bench that took that for "imported" would run
 * nothing and exit 0, which a gate reads as met. When the path cannot be resolved the answer is yes: a bench that
 * measures nothing and says nothing is the worse mistake.
 */
export function isEntryPoint(argv1 = process.argv[1], url = import.meta.url) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(url));
  } catch {
    return true;
  }
}

if (isEntryPoint()) await main();
