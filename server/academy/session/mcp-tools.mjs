/**
 * The practice session tools of /mcp/me (issue #746, the read phase): `academy_get_session`, model-visible and linked to
 * the session view, and `academy_session_results`, app-only. They exist only for a request that passed the pilot's
 * eligibility (account, client, term; see ../practice-eligibility.mjs), and even then every call checks again, because
 * a tool list is advice, not authorization: the token and the learner's consent must carry `academy:practice.read`,
 * the term must be running, and every item of the session must be permitted by the content gate.
 *
 * Writes are not here. Start, submit and finish are a later pull request that needs the owner's D2 exception in writing.
 *
 * What leaves the server (D3): the current question with its options; after an answer the key, the explanations and the
 * source titles and links; in the results the stem and the outcome of each item. Never a source excerpt, never an
 * option list or key in the results, never any bank text in the `content` of a result. Identity comes only from the
 * verified token, and the service is called on the `mcp` channel, so a mock exam is refused (D2, A7-D3).
 */
import * as z from "zod";
import { COURSE_ID_PATTERN } from "../catalog.mjs";
import { authInfoOf } from "../mcp-protocol.mjs";
import { MCP_AUTH_INVARIANTS } from "../mcp-auth.mjs";
import { READ_ONLY } from "../mcp-result.mjs";
import { SessionError } from "./errors.mjs";
import { ContentNotPermitted } from "./content-gate.mjs";
import { SESSION_APP_URI, registerSessionWidget } from "./session-widget.mjs";

export const COURSE_KEY = "ai.mctl.academy/course";
export const READ_SCOPE = "academy:practice.read";

const uuid = z.string().uuid();
const SCHEMAS = {
  academy_get_session: z
    .object({
      sessionId: uuid.optional(),
      courseId: z.string().regex(COURSE_ID_PATTERN).optional(),
      mode: z.enum(["practice"]).optional(),
    })
    .strict(),
  academy_session_results: z
    .object({
      sessionId: uuid,
      cursor: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(10).optional(),
    })
    .strict(),
};

/** The window of the per-learner limit on session tools, and its size. */
export const LEARNER_LIMIT = Object.freeze({ windowMs: 60 * 1000, max: 60 });

/** @param {string} code @param {any} [extra] */
function refusal(code, extra = {}) {
  const payload = { error: { code }, ...(extra.snapshot ? { snapshot: extra.snapshot } : {}) };
  return {
    isError: true,
    content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify({ error: { code } }) }],
    structuredContent: payload,
    ...(extra.meta ? { _meta: extra.meta } : {}),
  };
}

/** The shape the view reads for an unreadable limit: a failed result with only text, which it shows as busy. */
const busy = () => ({
  isError: true,
  content: [{ type: /** @type {const} */ ("text"), text: "429 Too Many Requests" }],
});

/**
 * The results the view draws: the summary, and per item its position, status, outcome and stem. The options, the key,
 * the explanations and the sources of the full projection are dropped.
 *
 * @param {{ summary: any, items: any[], nextCursor: number | null }} r
 */
export function trimResults(r) {
  return {
    summary: r.summary,
    items: r.items.map((i) => ({
      position: i.position,
      questionId: i.questionId,
      ...(typeof i.status === "string" ? { status: i.status } : {}),
      ...(typeof i.correct === "boolean" ? { correct: i.correct } : {}),
      ...(i.contentChanged === true ? { contentChanged: true } : {}),
      ...(typeof i.stem === "string" ? { stem: i.stem } : {}),
    })),
    nextCursor: r.nextCursor,
  };
}

/**
 * @param {object} deps
 * @param {() => { service: any, bank: any } | undefined} deps.runtime the session runtime, once it exists
 * @param {ReturnType<typeof import("../practice-eligibility.mjs").readPracticeEligibility>} deps.eligibility
 * @param {(userId: string) => Promise<{ id: string, githubLogin: string | null } | null>} deps.readUser the account
 * @param {(userId: string, clientId: string, scope: string) => Promise<boolean>} deps.hasConsent a consent that names the scope
 * @param {(tx: any, ctx: { session: any, items: any[], replayed: boolean }) => void} deps.gate the content gate (the
 *   `gate` hook of the session service)
 * @param {{ publicBaseUrl: string }} deps.config for the step-up challenge
 * @param {boolean} [deps.app] link and serve the session view (ACADEMY_MCP_PRACTICE_APP)
 * @param {() => Date} [deps.now]
 */
export function createPracticeMcp({
  runtime,
  eligibility,
  readUser,
  hasConsent,
  gate,
  config,
  app = false,
  now = () => new Date(),
}) {
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const windows = new Map();
  /** One counter per learner; swept when it grows, so an idle learner costs nothing. @param {string} userId */
  function allowed(userId) {
    const t = now().getTime();
    if (windows.size > 5000) for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
    const w = windows.get(userId);
    if (!w || w.resetAt <= t) {
      windows.set(userId, { count: 1, resetAt: t + LEARNER_LIMIT.windowMs });
      return true;
    }
    w.count += 1;
    return w.count <= LEARNER_LIMIT.max;
  }

  /** @param {any} authInfo */
  async function eligible(authInfo) {
    const userId = authInfo?.extra?.userId;
    if (typeof userId !== "string" || userId === "") return false;
    if (!eligibility.configured || !eligibility.mayRead(now())) return false;
    if (runtime() === undefined) return false;
    const user = await readUser(userId).catch(() => null);
    return user !== null && eligibility.pairEligible(user, authInfo?.clientId);
  }

  const stepUp = () => {
    const scope = [...MCP_AUTH_INVARIANTS.scopes, READ_SCOPE].join(" ");
    const resourceMetadata = `${config.publicBaseUrl}${MCP_AUTH_INVARIANTS.prmPath}`;
    const challenge = `Bearer error="insufficient_scope", error_description="Practice access needs your consent", scope="${scope}", resource_metadata="${resourceMetadata}"`;
    return refusal("insufficient_scope", { meta: { "mcp/www_authenticate": [challenge] } });
  };

  /** @param {any} extra @returns {Promise<{ userId: string, clientId: string } | { fail: any }>} */
  async function guard(extra) {
    const authInfo = authInfoOf(extra);
    const userId = authInfo?.extra?.userId;
    if (typeof userId !== "string" || userId === "") return { fail: refusal("unauthorized") };
    // Not eligible (or the term ended): the same answer as for a tool that does not exist.
    if (!(await eligible(authInfo))) return { fail: refusal("not_available") };
    const clientId = String(authInfo.clientId);
    const hasScope = Array.isArray(authInfo.scopes) && authInfo.scopes.includes(READ_SCOPE);
    if (!hasScope || !(await hasConsent(userId, clientId, READ_SCOPE).catch(() => false))) {
      return { fail: stepUp() };
    }
    if (!allowed(userId)) return { fail: busy() };
    return { userId, clientId };
  }

  const surface = (/** @type {string} */ name) => ({
    securitySchemes: [{ type: "oauth2", scopes: [...MCP_AUTH_INVARIANTS.scopes, READ_SCOPE] }],
    ...(name === "academy_get_session" && app
      ? { ui: { resourceUri: SESSION_APP_URI } }
      : name === "academy_session_results"
        ? { ui: { visibility: ["app"] } }
        : {}),
  });

  /**
   * @param {string} name
   * @param {(svc: any, userId: string, args: any, hooks: any) => Promise<any>} run
   * @param {(payload: any) => any} shape
   * @param {string} summary
   */
  const handler =
    (name, run, shape, summary) => async (/** @type {any} */ args, /** @type {any} */ extra) => {
      const g = await guard(extra);
      if ("fail" in g) return g.fail;
      const rt = runtime();
      if (rt === undefined) return refusal("not_available");
      const courseMeta = (/** @type {string | undefined} */ id) => {
        const title = typeof id === "string" ? rt.bank.getCourse(id)?.title : undefined;
        return title ? { [COURSE_KEY]: { id, title } } : undefined;
      };
      try {
        const payload = shape(await run(rt.service, g.userId, args, { gate }));
        const meta = courseMeta(payload.snapshot?.courseId ?? payload.summary?.courseId ?? args.courseId);
        return {
          content: [{ type: /** @type {const} */ ("text"), text: summary }],
          structuredContent: payload,
          ...(meta ? { _meta: meta } : {}),
        };
      } catch (err) {
        if (err instanceof ContentNotPermitted) return refusal("content_not_permitted");
        if (err instanceof SessionError) {
          const snapshot = err.snapshot ? shape({ snapshot: err.snapshot }).snapshot : undefined;
          const meta = courseMeta(snapshot?.courseId ?? args.courseId);
          return refusal(err.code, { snapshot, meta });
        }
        throw err;
      }
    };

  return Object.freeze({
    /** Whether this request gets the session tools at all. @param {any} authInfo */
    resolve: eligible,
    /** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server */
    register(server) {
      if (app) registerSessionWidget(server);
      server.registerTool(
        "academy_get_session",
        {
          title: "Your practice session",
          description: "The current state of one practice session: where it stands and the current question.",
          annotations: READ_ONLY,
          inputSchema: /** @type {any} */ (SCHEMAS.academy_get_session),
          _meta: surface("academy_get_session"),
        },
        handler(
          "academy_get_session",
          (svc, userId, args, hooks) => svc.get(userId, args, { channel: "mcp", hooks }),
          (p) => ({ snapshot: p.snapshot }),
          "Practice session state. Open it in the practice card.",
        ),
      );
      server.registerTool(
        "academy_session_results",
        {
          title: "Practice session results",
          description: "One page of the results of a practice session, 10 items at most.",
          annotations: READ_ONLY,
          inputSchema: /** @type {any} */ (SCHEMAS.academy_session_results),
          _meta: surface("academy_session_results"),
        },
        handler(
          "academy_session_results",
          (svc, userId, args, hooks) => svc.results(userId, args, { channel: "mcp", hooks }),
          (p) => (p.items ? trimResults(p) : p),
          "Practice session results.",
        ),
      );
    },
  });
}
