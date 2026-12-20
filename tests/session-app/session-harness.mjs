/**
 * The local harness of the session view (issue #708, slice A5a). TEST ONLY: nothing under server/ or
 * scripts/ may import this file (tests/session-app-production-unchanged.test.mjs fails if it does).
 *
 * It registers the session tools of the #746 design over the real A4 service (server/academy/session/
 * service.mjs) on a router of its own, built with the `registerTools` seam of createPersonalMcpRouter, so
 * that both protocol eras and the guards of /mcp/me are the real ones. The production /mcp and /mcp/me
 * routers never see these tools, and the view is registered here, not in the server. Identity is a stub
 * bearer `harness-<userId>`: no OAuth, no consent lock and no scope check, which is why a result of this
 * harness says nothing about #746's authorization steps (the report of the latency run lists them).
 *
 * Questions are synthetic only (./synthetic-bank.mjs). `submit` is marked `visibility: ["app"]`, which is a
 * UI hint and no authorization (A4, "Learner authority").
 */
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import * as z from "zod";
import { COURSE_ID_PATTERN } from "../../server/academy/catalog.mjs";
import { authInfoOf } from "../../server/academy/mcp-protocol.mjs";
import { createPersonalMcpRouter } from "../../server/academy/mcp-me.mjs";
import { READ_ONLY, ok } from "../../server/academy/mcp-result.mjs";
import { SessionError } from "../../server/academy/session/service.mjs";

export const SESSION_APP_URI = "ui://academy/session/1.10.0";
export const SESSION_APP_MIME = "text/html;profile=mcp-app";
export const ANSWERABLE_KEY = "ai.mctl.academy/answerable";
export const COURSE_KEY = "ai.mctl.academy/course";
export const SESSION_VIEW_URL = new URL("./session-widget-1.10.0.html", import.meta.url);
export const SESSION_APP_HTML = readFileSync(SESSION_VIEW_URL, "utf8");

/** Empty allowlists: the host applies its default-src 'none' baseline. */
export const SESSION_UI_META = Object.freeze({
  ui: {
    prefersBorder: true,
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
  },
});

export const SESSION_TOOLS = Object.freeze([
  "academy_get_session",
  "academy_session_results",
  "academy_start_session",
  "academy_submit_answer",
  "academy_finish_session",
]);

const ORIGIN = "http://localhost:8080";
/** The synthetic OAuth client the harness records with an MCP answer: the service requires one (#746 R21). */
const HARNESS_CLIENT_ID = `${ORIGIN}/harness/client.json`;
const uuid = z.string().uuid();
const courseId = z.string().regex(COURSE_ID_PATTERN);
const MODES = ["practice", "mock_exam"];

// The #746 schemas (A4 design, "MCP tools"): strict, no user field, no top-level oneOf. Cross-field rules
// (exactly one of sessionId and courseId) are the service's and answer `invalid_input`.
const SCHEMAS = {
  academy_get_session: z
    .object({ sessionId: uuid.optional(), courseId: courseId.optional(), mode: z.enum(MODES).optional() })
    .strict(),
  academy_session_results: z
    .object({
      sessionId: uuid,
      cursor: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(10).optional(),
    })
    .strict(),
  academy_start_session: z
    .object({
      courseId,
      idempotencyKey: uuid,
      mode: z.enum(MODES).optional(),
      domainId: z
        .string()
        .regex(/^domain-[1-9][0-9]*$/)
        .optional(),
      filter: z.enum(["remaining", "mistakes", "all"]).optional(),
      size: z.number().int().min(1).max(50).optional(),
    })
    .strict(),
  academy_submit_answer: z
    .object({
      sessionId: uuid,
      expectedSessionVersion: z.number().int().min(1),
      questionId: z.string().regex(/^q-[a-z0-9]{12}$/),
      questionRevision: z.string().regex(/^[0-9a-f]{64}$/),
      action: z.enum(["answer", "skip"]),
      optionId: z.enum(["a", "b", "c", "d"]).optional(),
      idempotencyKey: uuid,
      viewReceipt: z.string().max(256).optional(),
    })
    .strict(),
  academy_finish_session: z
    .object({ sessionId: uuid, expectedSessionVersion: z.number().int().min(1) })
    .strict(),
};

/** The strict schemas, for the A8a mock harness (tests/session-app/mock-harness.mjs), which extends one of them. */
export const SESSION_SCHEMAS = SCHEMAS;

const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** The error result of a typed refusal: the code, and the caller's snapshot for the five codes that carry one. */
function refusal(error, meta) {
  const payload = { error: { code: error.code }, ...(error.snapshot ? { snapshot: error.snapshot } : {}) };
  return {
    isError: true,
    content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify(payload) }],
    structuredContent: payload,
    ...(meta ? { _meta: meta } : {}),
  };
}

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {object} deps
 * @param {{ start: Function, get: Function, submit: Function, finish: Function, results: Function }} deps.service
 * @param {{ getCourse: (id: string) => { title: string } | undefined }} deps.bank
 * @param {boolean} [deps.answerable] sets the answerable flag on get, start and submit results; false (or
 *   omitted flag) is what a mount without write tools sends, which is the server default
 * @param {{ viewReceipt?: (userId: string) => string }} [deps.extras] a test hook for result `_meta`
 */
export function registerSessionHarness(server, { service, bank, answerable = true, extras = {} }) {
  server.registerResource(
    "academy-session-view",
    SESSION_APP_URI,
    {
      title: "Practice session",
      description: "Inline practice card (local harness).",
      mimeType: SESSION_APP_MIME,
      _meta: SESSION_UI_META,
    },
    async () => ({
      contents: [
        { uri: SESSION_APP_URI, mimeType: SESSION_APP_MIME, text: SESSION_APP_HTML, _meta: SESSION_UI_META },
      ],
    }),
  );

  /** @param {any} extra */
  const learner = (extra) => {
    const id = authInfoOf(extra)?.extra?.userId;
    return typeof id === "string" && id.length > 0 ? id : null;
  };
  const metaOf = (userId, id, snapshot) => {
    const cid = snapshot?.courseId ?? id;
    const meta = /** @type {Record<string, unknown>} */ ({});
    if (answerable) meta[ANSWERABLE_KEY] = true;
    if (typeof cid === "string") {
      const title = bank.getCourse(cid)?.title;
      if (title) meta[COURSE_KEY] = { id: cid, title };
    }
    const receipt = extras.viewReceipt?.(userId);
    if (receipt) meta["ai.mctl.academy/viewReceipt"] = receipt;
    return Object.keys(meta).length > 0 ? meta : undefined;
  };

  /**
   * @param {string} name
   * @param {object} def
   * @param {(userId: string, args: any) => Promise<any>} run
   * @param {boolean} withMeta get, start and submit carry the flag; results does not
   * @param {(args: any) => string | undefined} [courseOf]
   */
  const register = (name, def, run, withMeta, courseOf = () => undefined) => {
    server.registerTool(
      name,
      { ...def, inputSchema: /** @type {any} */ (SCHEMAS)[name] },
      async (args, extra) => {
        const userId = learner(extra);
        if (userId === null) return refusal({ code: "unauthorized" });
        try {
          const payload = await run(userId, args);
          const meta = withMeta ? metaOf(userId, courseOf(args), payload.snapshot) : undefined;
          return { ...ok(payload), ...(meta ? { _meta: meta } : {}) };
        } catch (err) {
          if (err instanceof SessionError) {
            return refusal(err, withMeta ? metaOf(userId, courseOf(args), err.snapshot) : undefined);
          }
          throw err;
        }
      },
    );
  };

  register(
    "academy_get_session",
    {
      title: "Your practice session",
      description: "The current state of one practice session: where it stands and the current question.",
      annotations: READ_ONLY,
      _meta: { ui: { resourceUri: SESSION_APP_URI } },
    },
    (userId, args) => service.get(userId, args),
    true,
    (args) => args.courseId,
  );
  register(
    "academy_session_results",
    {
      title: "Practice session results",
      description: "One page of the results of a practice session, 10 items at most.",
      annotations: READ_ONLY,
    },
    (userId, args) => service.results(userId, args),
    false,
  );
  register(
    "academy_start_session",
    { title: "Start practice", description: "Starts or resumes a practice session.", annotations: WRITE },
    (userId, args) => service.start(userId, args, { channel: "mcp" }),
    true,
    (args) => args.courseId,
  );
  register(
    "academy_submit_answer",
    {
      title: "Submit an answer",
      description: "Records the learner's answer or skip. Used by the practice card.",
      annotations: WRITE,
      _meta: { ui: { visibility: ["app"] } },
    },
    (userId, args) =>
      service.submit(userId, args, { channel: "mcp", hooks: { clientId: HARNESS_CLIENT_ID } }),
    true,
  );
  register(
    "academy_finish_session",
    {
      title: "End practice",
      description: "Ends a practice session at the learner's request.",
      annotations: { ...WRITE, destructiveHint: true },
    },
    (userId, args) => service.finish(userId, args),
    false,
  );
}

export const HARNESS_TOKEN_PREFIX = "harness-";
export const tokenFor = (/** @type {string} */ userId) => `${HARNESS_TOKEN_PREFIX}${userId}`;

/**
 * An application that serves the harness at /mcp/me with the real personal router (both protocol eras and
 * the request guards) and a bearer stub, with limits that cannot be reached.
 *
 * @param {Parameters<typeof registerSessionHarness>[1]} deps
 */
export function createSessionHarness(deps) {
  const verifier = {
    verify: async (/** @type {string} */ token) =>
      token.startsWith(HARNESS_TOKEN_PREFIX) && token.length > HARNESS_TOKEN_PREFIX.length
        ? {
            ok: true,
            rowId: token,
            authInfo: {
              token: "x",
              clientId: "session-harness",
              scopes: [],
              extra: { userId: token.slice(HARNESS_TOKEN_PREFIX.length) },
            },
          }
        : { ok: false, status: 401, error: "invalid_token" },
  };
  const router = createPersonalMcpRouter({
    verifier,
    config: { publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` },
    registerTools: (server) => registerSessionHarness(server, deps),
    limits: { ipMax: Number.MAX_SAFE_INTEGER, tokenMax: Number.MAX_SAFE_INTEGER },
  });
  const app = new Hono();
  app.route("/mcp/me", router);
  return { app, origin: ORIGIN, url: `${ORIGIN}/mcp/me` };
}
