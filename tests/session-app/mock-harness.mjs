/**
 * The A8a harness of the mock exam (issue #711, task 4). TEST ONLY: nothing under server/, shared/, migrations/ or
 * scripts/ may import this file (tests/session-app-production-unchanged.test.mjs fails if it does, and it proves that
 * a production router never lists what this file registers).
 *
 * What it is. The test-only write tools of the mock exam, mounted on a router of their own with the real
 * `registerTools` seam of createPersonalMcpRouter (both protocol eras and the request guards are the real ones),
 * over the REAL A7 mock domain: createSessionService with `mockEnabled`, so every start, action, finish, read and
 * result runs the locks, the transactions, the receipts, the quotas and the finalization of server/academy/session
 * (mock-service.mjs, mock-policy.mjs, mock-store.mjs, store.mjs) on a real PostgreSQL database. It replaces the
 * DB-free stand-in of tests/session-app/mock-memory.mjs wherever the database matters.
 *
 * The controllable clock. The deadline of a mock is judged by the service on a clock it is given
 * (`mockClock`, a seam that exists for tests; production uses the database clock). The harness gives it
 * `clock.now()`, and the practice clock (`now`, which only the purge uses) the same one, so a test moves the whole
 * timeline with `advance`. Nothing patches Date.now or a timer, and no row is rewritten to fake an expiry.
 *
 * The mock additions to the deferred MCP write schemas (design.md, "Mock additions to the deferred MCP write
 * schemas"), design input under D2 that exists in this file only:
 *   academy_start_session   `mode: "mock_exam"`; `filter`, `size` and `domainId` stay in the schema so that the
 *                           SERVICE refuses them for a mock (`invalid_input`); `mock_unavailable` carries `deficits`
 *   academy_submit_answer   `action` gains `clear`, `flag`, `unflag`; `optionId` only with `answer`; `skip` is
 *                           refused for a mock by the service; any item of the mock may be the target
 *   academy_finish_session  unchanged
 * plus `academy_course`, which answers the entry screen with the public `mockAvailability` counts.
 *
 * Two differences from production, both named and both D2/A7-D3 consequences:
 *   1. The real service refuses a mock on the `mcp` channel (D2: no scored write over MCP). The harness tools
 *      therefore call it on the `web` channel for a mock (`mockChannel`, default "web"). Setting it to "mcp" shows
 *      the refusal still holds in the service.
 *   2. The real service finalizes an expired mock when it is READ on the web channel. The A7-D3 rule for the future
 *      MCP read is that a read never finalizes. By default (`readFinalizes: false`) the harness read of a mock that
 *      is stored active and past its deadline therefore projects it from the stored rows WITHOUT writing: the shape
 *      the policy documents ("finished, expired, no outcome"), which the real service never emits on a read. The
 *      learner's own web read (`finalizeOnWeb`) is what records the result. With `readFinalizes: true` every read
 *      goes through the service as the web does.
 *
 * Questions are synthetic only (tests/helpers/mock-fixture.mjs: generated markers, no file of content/): a result of
 * this harness is never bank payload (D3). Identity is the stub bearer of session-harness.mjs: no OAuth, no consent
 * lock, no scope, so nothing here says anything about the authorization steps of #746.
 */
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import * as z from "zod";
import { authInfoOf } from "../../server/academy/mcp-protocol.mjs";
import { createPersonalMcpRouter } from "../../server/academy/mcp-me.mjs";
import { READ_ONLY, ok } from "../../server/academy/mcp-result.mjs";
import { SessionError } from "../../server/academy/session/errors.mjs";
import {
  isMockExpired,
  pageMockResults,
  projectMockSnapshot,
  projectMockSummary,
  readMockSession,
  validateMockPosition,
} from "../../server/academy/session/mock-policy.mjs";
import * as mockStore from "../../server/academy/session/mock-store.mjs";
import { createSessionService } from "../../server/academy/session/service.mjs";
import * as store from "../../server/academy/session/store.mjs";
import { projectMockAvailability } from "../../server/academy/mock-availability.mjs";
import { lcg } from "../helpers/session-fixture.mjs";
import {
  ANSWERABLE_KEY,
  COURSE_KEY,
  HARNESS_TOKEN_PREFIX,
  SESSION_APP_MIME,
  SESSION_SCHEMAS,
  SESSION_UI_META,
  tokenFor,
} from "./session-harness.mjs";

export { tokenFor };
export const MOCK_APP_URI = "ui://academy/session/2.0.0";
export const MOCK_VIEW_URL = new URL("./session-widget-2.0.0.html", import.meta.url);
export const MOCK_APP_HTML = readFileSync(MOCK_VIEW_URL, "utf8");

export const MOCK_TOOLS = Object.freeze([
  "academy_course",
  "academy_get_session",
  "academy_session_results",
  "academy_start_session",
  "academy_submit_answer",
  "academy_finish_session",
]);

/** The actions of the mock additions, in addition to answer and skip. */
export const MOCK_ACTIONS = Object.freeze(["answer", "skip", "clear", "flag", "unflag"]);

const ORIGIN = "http://localhost:8080";
const MOCK_MODE = "mock_exam";

/**
 * The #746 schemas with the mock additions: still strict, still no user field. Only `action` changes; the
 * cross-field rules (`optionId` only with `answer`, no `skip` for a mock, no `filter`/`size`/`domainId` for a mock)
 * are the service's and answer `invalid_input`.
 */
export const MOCK_SCHEMAS = {
  ...SESSION_SCHEMAS,
  academy_course: z.object({ courseId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/) }).strict(),
  // The optional `position` of the mock read shape (design.md, "MCP mock read shape"): mock only, judged by the service.
  academy_get_session: SESSION_SCHEMAS.academy_get_session
    .extend({ position: z.number().int().min(0).optional() })
    .strict(),
  // The fixture questions of tests/helpers/mock-fixture.mjs have readable ids (`q-course-m-d1-02`), not the
  // production shape `q-` plus 12 characters, so the id pattern is relaxed here and only here.
  academy_submit_answer: SESSION_SCHEMAS.academy_submit_answer
    .extend({ action: z.enum(MOCK_ACTIONS), questionId: z.string().min(1).max(64) })
    .strict(),
};

/**
 * A clock a test moves. It is handed to the service as `mockClock` (a function of the transaction's client, which it
 * ignores) and as the practice `now`.
 *
 * @param {Date} [start] defaults to the real time at creation, so that the rows' own `created_at` (the database
 *   default) and the clock agree to within the test's duration; it never moves by itself.
 */
export function controllableClock(start = new Date()) {
  let ms = Math.floor(start.getTime());
  return {
    now: () => new Date(ms),
    /** The `mockClock` of createSessionService. */
    forService: async (/** @type {unknown} */ _client) => new Date(ms),
    advance(/** @type {number} */ by) {
      ms += by;
    },
    set(/** @type {Date} */ date) {
      ms = date.getTime();
    },
  };
}

/** The error result of a typed refusal: the code, the caller's snapshot, and a mock's `deficits` and `reason`. */
function refusal(/** @type {any} */ error, /** @type {Record<string, unknown> | undefined} */ meta) {
  const payload = {
    error: { code: error.code },
    ...(error.snapshot ? { snapshot: error.snapshot } : {}),
    ...(error.deficits ? { deficits: error.deficits, reason: error.reason ?? null } : {}),
  };
  return {
    isError: true,
    content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(meta ? { _meta: meta } : {}),
  };
}

/**
 * The service of the harness: the real one, mock policy on, on the controllable clock, seeded.
 *
 * @param {object} options
 * @param {{ connect: () => Promise<any> }} options.pool
 * @param {any} options.bank
 * @param {ReturnType<typeof controllableClock>} options.clock
 * @param {number} [options.seed] seeds the selection and the option order of a new mock
 */
export function mockHarnessService({ pool, bank, clock, seed = 11 }) {
  return createSessionService({
    pool,
    bank,
    mockEnabled: true,
    mockRandom: lcg(seed),
    random: lcg(7),
    now: clock.now,
    mockClock: clock.forService,
  });
}

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {object} deps
 * @param {ReturnType<typeof createSessionService>} deps.service
 * @param {{ query: Function, connect: () => Promise<any> }} deps.pool
 * @param {any} deps.bank
 * @param {ReturnType<typeof controllableClock>} deps.clock
 * @param {boolean} [deps.answerable]
 * @param {"web" | "mcp"} [deps.mockChannel] the channel the service sees for a mock (see the file header)
 * @param {boolean} [deps.readFinalizes] a read of an expired mock finalizes it, as the web service does
 * @param {{ name: string, userId: string, args: any }[]} [deps.calls] every tools/call is appended here
 */
export function registerMockHarness(
  server,
  { service, pool, bank, clock, answerable = true, mockChannel = "web", readFinalizes = false, calls = [] },
) {
  server.registerResource(
    "academy-session-view-2",
    MOCK_APP_URI,
    {
      title: "Practice session and mock exam",
      description: "Inline practice and mock exam card (local harness).",
      mimeType: SESSION_APP_MIME,
      _meta: SESSION_UI_META,
    },
    async () => ({
      contents: [
        { uri: MOCK_APP_URI, mimeType: SESSION_APP_MIME, text: MOCK_APP_HTML, _meta: SESSION_UI_META },
      ],
    }),
  );

  /** @param {any} extra */
  const learner = (extra) => {
    const id = authInfoOf(extra)?.extra?.userId;
    return typeof id === "string" && id.length > 0 ? id : null;
  };
  const metaOf = (/** @type {string | undefined} */ courseId) => {
    const meta = /** @type {Record<string, unknown>} */ ({});
    if (answerable) meta[ANSWERABLE_KEY] = true;
    if (typeof courseId === "string") {
      const title = bank.getCourse(courseId)?.title;
      if (title) meta[COURSE_KEY] = { id: courseId, title };
    }
    return Object.keys(meta).length > 0 ? meta : undefined;
  };

  /** The stored mode of a session of this learner: the channel of a call that names only a session id. */
  async function modeOf(/** @type {string} */ userId, /** @type {string} */ sessionId) {
    const { rows } = await pool.query(`SELECT mode FROM academy_session WHERE id = $1 AND user_id = $2`, [
      sessionId,
      userId,
    ]);
    return rows[0]?.mode ?? null;
  }
  const channelFor = (/** @type {string | null} */ mode) => (mode === MOCK_MODE ? mockChannel : "mcp");
  /** The options of a submit: an answer over `mcp` names its client (#746 R21), here the synthetic harness one. */
  const submitOptions = (/** @type {string} */ channel) =>
    channel === "mcp" ? { channel, hooks: { clientId: `${ORIGIN}/harness/client.json` } } : { channel };

  /**
   * The mock this read would otherwise finalize: stored active and at or past its deadline on the harness clock.
   * Read-only; null for anything else (the service answers those).
   */
  function unfinalizedExpired(/** @type {string} */ userId, /** @type {any} */ args) {
    if (readFinalizes) return Promise.resolve(null);
    return store.withReadTransaction(pool, async (/** @type {any} */ client) => {
      /** @type {any} */
      let row = null;
      if (typeof args.sessionId === "string")
        row = await store.readSessionById(client, userId, args.sessionId);
      else if (typeof args.courseId === "string" && args.mode === MOCK_MODE)
        row = await store.readActiveSession(client, userId, args.courseId, MOCK_MODE);
      if (row === null || row.mode !== MOCK_MODE) return null;
      const s = readMockSession(row);
      if (!isMockExpired(s, clock.now())) return null;
      return { session: row, items: await mockStore.readMockItems(client, row.id) };
    });
  }

  /** The harness's reads: the service, except an unfinalized expired mock, which is projected and not written. */
  const reads = {
    async get(/** @type {string} */ userId, /** @type {any} */ args) {
      const stale = await unfinalizedExpired(userId, args);
      if (stale === null)
        return service.get(userId, args, { channel: channelFor(await modeForGet(userId, args)) });
      const checked = validateMockPosition(args.position);
      if (!checked.ok) throw new SessionError(/** @type {string} */ (checked.code));
      return {
        snapshot: projectMockSnapshot({ ...stale, bank, now: clock.now(), position: checked.position }),
      };
    },
    async results(/** @type {string} */ userId, /** @type {any} */ args) {
      const stale = await unfinalizedExpired(userId, args);
      if (stale === null)
        return service.results(userId, args, { channel: channelFor(await modeOf(userId, args.sessionId)) });
      const now = clock.now();
      const page = pageMockResults({
        ...stale,
        bank,
        now,
        cursor: args.cursor ?? 0,
        limit: args.limit ?? 10,
      });
      return {
        summary: projectMockSummary({ ...stale, bank, now }),
        items: page.items,
        nextCursor: page.nextCursor,
      };
    },
  };
  async function modeForGet(/** @type {string} */ userId, /** @type {any} */ args) {
    if (typeof args.sessionId === "string") return modeOf(userId, args.sessionId);
    return args.mode === MOCK_MODE ? MOCK_MODE : null;
  }

  /**
   * @param {string} name
   * @param {object} def
   * @param {(userId: string, args: any) => Promise<any>} run
   * @param {{ meta: boolean, courseOf?: (args: any) => string | undefined }} how
   */
  const register = (name, def, run, { meta, courseOf = () => undefined }) => {
    server.registerTool(
      name,
      { ...def, inputSchema: /** @type {any} */ (MOCK_SCHEMAS)[name] },
      async (args, extra) => {
        const userId = learner(extra);
        if (userId === null) return refusal({ code: "unauthorized" }, undefined);
        calls.push({ name, userId, args });
        try {
          const payload = await run(userId, args);
          const m = meta ? metaOf(payload?.snapshot?.courseId ?? courseOf(args)) : undefined;
          return { ...ok(payload), ...(m ? { _meta: m } : {}) };
        } catch (err) {
          if (err instanceof SessionError) {
            return refusal(err, meta ? metaOf(err.snapshot?.courseId ?? courseOf(args)) : undefined);
          }
          throw err;
        }
      },
    );
  };

  register(
    "academy_course",
    {
      title: "Course",
      description: "The course and what it can say about its mock exam, in counts.",
      annotations: READ_ONLY,
    },
    async (userId, args) => {
      const course = bank.getCourse(args.courseId);
      if (course === undefined) throw new SessionError("not_found");
      // A service without the mock policy has no availability: the course answers without it, never "available".
      const result =
        typeof service.mockAvailability === "function"
          ? await service.mockAvailability(userId, { courseId: args.courseId })
          : null;
      if (result === null) return { id: args.courseId, title: course.title };
      const { courseId: _id, ...counts } = /** @type {any} */ (result);
      return { id: args.courseId, title: course.title, mockAvailability: counts };
    },
    { meta: false },
  );
  register(
    "academy_get_session",
    {
      title: "Your session",
      description: "The current state of one session: where it stands and the current question.",
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: MOCK_APP_URI } },
    },
    (userId, args) => reads.get(userId, args),
    { meta: true, courseOf: (args) => args.courseId },
  );
  register(
    "academy_session_results",
    {
      title: "Session results",
      description: "One page of the results of a session, 10 items at most.",
      annotations: READ_ONLY,
    },
    (userId, args) => reads.results(userId, args),
    { meta: false },
  );
  register(
    "academy_start_session",
    { title: "Start", description: "Starts or resumes a session.", annotations: WRITE() },
    (userId, args) => service.start(userId, args, { channel: channelFor(args.mode ?? null) }),
    { meta: true, courseOf: (args) => args.courseId },
  );
  register(
    "academy_submit_answer",
    {
      title: "Submit an action",
      description: "Records the learner's answer, clear or flag. Used by the card.",
      annotations: WRITE(),
      _meta: { ui: { visibility: ["app"] } },
    },
    async (userId, args) =>
      service.submit(userId, args, submitOptions(channelFor(await modeOf(userId, args.sessionId)))),
    { meta: true },
  );
  register(
    "academy_finish_session",
    {
      title: "End",
      description: "Ends a session at the learner's request.",
      annotations: { ...WRITE(), destructiveHint: true },
    },
    async (userId, args) =>
      service.finish(userId, args, { channel: channelFor(await modeOf(userId, args.sessionId)) }),
    { meta: false },
  );
}

function WRITE() {
  return { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };
}

/**
 * An application that serves the harness at /mcp/me with the real personal router and a bearer stub.
 *
 * @param {Parameters<typeof registerMockHarness>[1] & { limits?: { ipMax?: number, tokenMax?: number, windowMs?: number } }} deps
 */
export function createMockHarness({ limits, ...deps }) {
  const calls = deps.calls ?? [];
  const verifier = {
    verify: async (/** @type {string} */ token) =>
      token.startsWith(HARNESS_TOKEN_PREFIX) && token.length > HARNESS_TOKEN_PREFIX.length
        ? {
            ok: true,
            rowId: token,
            authInfo: {
              token: "x",
              clientId: "mock-harness",
              scopes: [],
              extra: { userId: token.slice(HARNESS_TOKEN_PREFIX.length) },
            },
          }
        : { ok: false, status: 401, error: "invalid_token" },
  };
  const router = createPersonalMcpRouter({
    verifier,
    config: { publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` },
    registerTools: (server) => registerMockHarness(server, { ...deps, calls }),
    limits: limits ?? { ipMax: Number.MAX_SAFE_INTEGER, tokenMax: Number.MAX_SAFE_INTEGER },
  });
  const app = new Hono();
  app.route("/mcp/me", router);
  return { app, origin: ORIGIN, url: `${ORIGIN}/mcp/me`, calls };
}

/**
 * The learner's own read on the web, which records an expired mock's result (what a click on "open the web" does).
 * Not a tool: the service directly, on the web channel.
 *
 * @param {ReturnType<typeof createSessionService>} service
 * @param {string} userId
 * @param {string} sessionId
 */
export const finalizeOnWeb = (service, userId, sessionId) =>
  service.get(userId, { sessionId }, { channel: "web" });

/** The whole world of a test: clock, service and harness over one database and one bank. */
export function mockWorld({
  pool,
  bank,
  clock = controllableClock(),
  answerable = true,
  seed = 11,
  limits = undefined,
  ...rest
}) {
  const service = mockHarnessService({ pool, bank, clock, seed });
  const harness = createMockHarness({ service, pool, bank, clock, answerable, limits, ...rest });
  return { clock, service, harness, bank };
}

export { projectMockAvailability };
