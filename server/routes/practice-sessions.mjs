/**
 * The web adapter of the practice-session runtime (issue #707, slice 2a): five fixed method and path pairs
 * under /api/practice-sessions, mounted by server/app.mjs only when ACADEMY_SESSIONS is `on`.
 *
 *   POST /start     start (with replace)           GET /session   get, by sessionId or courseId
 *   POST /submit    answer or skip                 GET /results   one page of results
 *   POST /finish    the learner's explicit end
 *
 * No path carries an id: a session id travels in the JSON body of a write or in the query string of a read,
 * never in the path, because the request log keeps the path and drops the query ("Implementation
 * clarifications", line 2). The adapter holds no rule: it authenticates, limits, bounds, parses and maps.
 * Every rule is the service's (server/academy/session/service.mjs).
 *
 * A request passes, in this order (line 1): the limit per client address, which counts every request on the
 * five routes; the same-origin check of a write; the web session; the limit per learner; input validation,
 * of which the 8 KiB bound of the body is part. The first check that fails decides the answer.
 *
 * With the mock-exam policy built into the service (ACADEMY_MOCK_SESSIONS, issue #710) the same five routes carry
 * a mock (`mode: "mock_exam"`, the extra actions, `position` on a get) and one more read is mounted,
 * GET /mock-availability?courseId=..., counts only. Nothing of this exists with the policy off: the sixth route
 * is not registered, a `position` is not read and no answer changes by a byte.
 *
 * Every response of the five routes, a limiter's 429 and a 500 included, carries `Cache-Control: no-store`.
 * A typed refusal is `{"error":"<code>"}` with the snapshot where the contract gives one; its status derives
 * from the code alone (STATUS_OF). The 401, 403 and the limiter's 429 are the untyped bodies of the existing
 * routes. Nothing else of a session is ever put into a body here: each success is built key by key.
 */
import { Hono } from "hono";
import { requireSameOrigin } from "../middleware/csrf.mjs";
import { rateLimit } from "../middleware/rate-limit.mjs";
import { MAX_BODY_BYTES, readBounded } from "../academy/mcp-guards.mjs";
import { ERROR_CODES, SNAPSHOT_ERROR_CODES } from "../academy/session/policy.mjs";
import { MOCK_ERROR_CODES } from "../academy/session/mock-policy.mjs";
import { SessionError } from "../academy/session/service.mjs";
import { isUnavailableDbError } from "../academy/session/store.mjs";

/**
 * [AM-6] The limits of the five routes, counted together: a flood bound per client address (shared by
 * everyone behind it) and a quota per signed-in learner, per minute. The two numbers of `/mcp/me`, applied
 * as new limits on new routes; no existing limit changes.
 */
export const PRACTICE_RATE = Object.freeze({ windowMs: 60 * 1000, perAddress: 600, perLearner: 60 });

/** The body bound of the writes, that of `/mcp/me` (line 1). */
export const MAX_REQUEST_BODY_BYTES = MAX_BODY_BYTES;

/** The status of each typed code (line 1). A client tells the codes apart by the code, not by the status. */
export const STATUS_OF = Object.freeze({
  version_conflict: 409,
  stale_item: 409,
  question_unavailable: 409,
  session_finished: 409,
  item_already_answered: 409,
  idempotency_conflict: 409,
  session_busy: 409,
  mode_not_available: 409,
  no_eligible_questions: 409,
  not_found: 404,
  invalid_input: 400,
  unknown_option: 400,
  daily_limit_reached: 429,
  temporarily_unavailable: 503,
});
for (const code of ERROR_CODES) {
  if (!Object.hasOwn(STATUS_OF, code)) throw new Error(`practice-sessions: no HTTP status for ${code}`);
}

/**
 * The status of the codes only a mock has (issue #710). Kept apart from STATUS_OF, which is the table of the
 * codes of main, so that nothing about the practice routes moves; it is read only by a router whose service has
 * the mock policy.
 */
export const MOCK_STATUS_OF = Object.freeze({ mock_unavailable: 409 });
for (const code of MOCK_ERROR_CODES) {
  if (!Object.hasOwn(MOCK_STATUS_OF, code)) throw new Error(`practice-sessions: no HTTP status for ${code}`);
}

const NO_STORE = "no-store";

/**
 * @param {import("hono").Context} c
 * @param {string} code
 */
const typed = (c, code) => c.json({ error: code }, /** @type {any} */ (STATUS_OF)[code]);

/**
 * Whether a failure is one of the unavailable database (a lost connection, a pool timeout, a lock timeout)
 * rather than a bug. The web session reader of better-auth wraps every database failure in an error of its
 * own ("Failed to get session", no code) and keeps the original as `cause`, so the whole chain of causes is
 * read, a few links deep: judging only the outer error would make a real outage a 500.
 *
 * @param {unknown} err
 */
export function isUnavailable(err) {
  let link = err;
  for (let depth = 0; depth < 5 && link !== null && typeof link === "object"; depth++) {
    if (isUnavailableDbError(link)) return true;
    link = /** @type {any} */ (link).cause;
  }
  return false;
}

/**
 * A query value that is a canonical decimal integer becomes the number; anything else stays the string, which
 * the service's input validation then refuses. `007`, `+1`, ` 1`, `1.0` and `1e2` are not integers here.
 *
 * @param {string | undefined} value
 */
function asInteger(value) {
  // `-0` is not canonical: it stays the string and is refused.
  if (value === undefined || !/^(0|-?[1-9][0-9]*)$/.test(value)) return value;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : value;
}

/**
 * The listed parameters of the query string, each at most once: a repeated name is not one value, so it is
 * `invalid_input`, never "the first". Names that are not listed are not read.
 *
 * @param {import("hono").Context} c
 * @param {string[]} names
 * @returns {Record<string, string> | null} null when a name is repeated
 */
function queryOf(c, names) {
  const params = new URL(c.req.url).searchParams;
  /** @type {Record<string, string>} */
  const out = {};
  for (const name of names) {
    const all = params.getAll(name);
    if (all.length > 1) return null;
    if (all.length === 1) out[name] = all[0];
  }
  return out;
}

/**
 * @param {object} deps
 * @param {{ start: Function, get: Function, submit: Function, finish: Function, results: Function,
 *   mockAvailability?: Function }} deps.service `mockAvailability` exists only on a service built with the mock
 *   policy; it decides whether the mock-only parts of this router exist
 * @param {(headers: Headers) => Promise<{ id: string } | null | undefined>} deps.getUser the web session of a
 *   request; null or undefined means there is none. The adapter never reads a user from the request itself.
 * @param {{ windowMs?: number, ipMax?: number, learnerMax?: number }} [deps.limits] production values by default
 * @param {() => number} [deps.now] the clock of both limiters
 * @param {Map<any, any>} [deps.ipStore] the store of the limit per client address
 * @param {Map<any, any>} [deps.learnerStore] the store of the limit per learner
 * @param {number} [deps.maxEntries] the capacity of each store (the limiter's default when unset)
 * @param {{ warn: (message: string) => void }} [deps.logger]
 */
export function createPracticeSessionsRouter({
  service,
  getUser,
  limits = {},
  now = Date.now,
  ipStore = new Map(),
  learnerStore = new Map(),
  maxEntries,
  logger = console,
}) {
  /** @type {Hono<{ Variables: { learnerId: string } }>} */
  const router = new Hono();
  const windowMs = limits.windowMs ?? PRACTICE_RATE.windowMs;
  const common = { windowMs, now, logger, ...(maxEntries === undefined ? {} : { maxEntries }) };
  const addressLimit = rateLimit({
    ...common,
    max: limits.ipMax ?? PRACTICE_RATE.perAddress,
    store: ipStore,
  });
  const learnerLimit = rateLimit({
    ...common,
    max: limits.learnerMax ?? PRACTICE_RATE.perLearner,
    store: learnerStore,
    keyOf: (c) => /** @type {any} */ (c).get("learnerId"),
    bucketLabel: "a per-learner bucket",
  });

  /** Set before anything can answer, so that every response, a refusal and an error included, carries it. */
  /** @type {import("hono").MiddlewareHandler} */
  const noStore = (c, next) => {
    c.header("Cache-Control", NO_STORE);
    return next();
  };

  /** @type {import("hono").MiddlewareHandler} */
  const webSession = async (c, next) => {
    /** @type {{ id: string } | null | undefined} */
    let user;
    try {
      user = await getUser(c.req.raw.headers);
    } catch (err) {
      // A session that could not be read is not "no session" ("could not observe is never observed absent").
      if (isUnavailable(err)) return typed(c, "temporarily_unavailable");
      throw err;
    }
    if (!user) return c.json({ error: "Authentication required" }, 401);
    c.set("learnerId", user.id);
    return next();
  };

  /**
   * The body of a write: at most 8 KiB, and JSON. Either failing is `invalid_input`, like every other shape
   * violation; it is judged after the learner limit, as input validation is.
   *
   * @param {import("hono").Context} c
   * @returns {Promise<{ body: any } | null>} null: refuse
   */
  async function readJson(c) {
    const text = await readBounded(c.req.raw, MAX_REQUEST_BODY_BYTES);
    if (text === null) return null;
    try {
      return { body: JSON.parse(text) };
    } catch {
      return null;
    }
  }

  // The mock-exam parts exist only on a service that has the policy (the flag is the service's, not the router's).
  const mock = typeof service.mockAvailability === "function";
  /** @param {string} code the status of a typed code of this router, or undefined: not an answer */
  const statusOf = (code) =>
    Object.hasOwn(STATUS_OF, code)
      ? /** @type {any} */ (STATUS_OF)[code]
      : mock && Object.hasOwn(MOCK_STATUS_OF, code)
        ? /** @type {any} */ (MOCK_STATUS_OF)[code]
        : undefined;

  /**
   * Runs one operation and answers: a typed refusal as its status, a success as 200 built by `pick`, and
   * anything else (a database error the design does not map, a bug) is rethrown to the app's error handler.
   *
   * @param {import("hono").Context} c
   * @param {() => Promise<any>} run
   * @param {(result: any) => Record<string, unknown>} pick the keys of the success, one by one
   */
  async function answer(c, run, pick) {
    let result;
    try {
      result = await run();
    } catch (err) {
      // A code with no status of line 1 is a bug, not an answer: it reaches the error handler as a 500.
      if (err instanceof SessionError && statusOf(err.code) !== undefined) {
        // `mock_unavailable` carries the per-domain counts (need and eligible) and the reason, nothing else.
        const body = SNAPSHOT_ERROR_CODES.includes(err.code)
          ? { error: err.code, snapshot: err.snapshot }
          : err.code === "mock_unavailable"
            ? {
                error: err.code,
                reason: /** @type {any} */ (err).reason,
                deficits: /** @type {any} */ (err).deficits,
              }
            : { error: err.code };
        return c.json(body, statusOf(err.code));
      }
      throw err;
    }
    return c.json(pick(result), 200);
  }

  const learner = (/** @type {import("hono").Context} */ c) => /** @type {any} */ (c).get("learnerId");

  /**
   * One write route: the checks in the order of line 1, then the body, then the operation.
   *
   * @param {string} path
   * @param {(userId: string, body: any) => Promise<any>} operation
   * @param {(result: any) => Record<string, unknown>} pick
   */
  const write = (path, operation, pick) =>
    router.post(path, noStore, addressLimit, requireSameOrigin, webSession, learnerLimit, async (c) => {
      const parsed = await readJson(c);
      if (parsed === null) return typed(c, "invalid_input");
      return answer(c, () => operation(learner(c), parsed.body), pick);
    });

  /**
   * One read route: its parameters come from the query string; a body on a GET is not read.
   *
   * @param {string} path
   * @param {string[]} names
   * @param {(params: Record<string, any>) => Record<string, any>} shape
   * @param {(userId: string, params: any) => Promise<any>} operation
   * @param {(result: any) => Record<string, unknown>} pick
   */
  const read = (path, names, shape, operation, pick) =>
    router.get(path, noStore, addressLimit, webSession, learnerLimit, async (c) => {
      const params = queryOf(c, names);
      if (params === null) return typed(c, "invalid_input");
      return answer(c, () => operation(learner(c), shape(params)), pick);
    });

  write(
    "/start",
    (userId, body) => service.start(userId, body),
    (r) => ({ snapshot: r.snapshot, resumed: r.resumed }),
  );
  write(
    "/submit",
    (userId, body) => service.submit(userId, body),
    // A mock action answers `action` (the position, the question and the learner's own choice) and never a
    // feedback; a practice answer keeps exactly its own keys.
    (r) =>
      r.action !== undefined
        ? { action: r.action, snapshot: r.snapshot, replayed: r.replayed }
        : { feedback: r.feedback, snapshot: r.snapshot, replayed: r.replayed },
  );
  write(
    "/finish",
    (userId, body) => service.finish(userId, body),
    (r) => ({ snapshot: r.snapshot }),
  );
  read(
    "/session",
    mock ? ["sessionId", "courseId", "mode", "position"] : ["sessionId", "courseId", "mode"],
    ({ position, ...rest }) => ({
      ...rest,
      ...(position === undefined ? {} : { position: asInteger(position) }),
    }),
    (userId, params) => service.get(userId, params),
    (r) => ({ snapshot: r.snapshot }),
  );
  read(
    "/results",
    ["sessionId", "cursor", "limit"],
    ({ cursor, limit, ...rest }) => ({
      ...rest,
      ...(cursor === undefined ? {} : { cursor: asInteger(cursor) }),
      ...(limit === undefined ? {} : { limit: asInteger(limit) }),
    }),
    (userId, params) => service.results(userId, params),
    (r) => ({ summary: r.summary, items: r.items, nextCursor: r.nextCursor }),
  );

  if (mock) {
    read(
      "/mock-availability",
      ["courseId"],
      (params) => params,
      (userId, params) => /** @type {Function} */ (service.mockAvailability)(userId, params),
      (r) => r,
    );
  }

  return router;
}
