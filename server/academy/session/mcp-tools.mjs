/**
 * The practice session tools of /mcp/me (issue #746, the read phase): `academy_get_session`, model- and app-visible and
 * linked to the session view, `academy_session_results`, app-only, and the view itself. They exist only for a request
 * that passed the pilot's eligibility (the pilot pair inside the window, with the question list loaded; see
 * ../pilot-config.mjs and mcp-practice.mjs), and even then every call checks again, because a tool list is advice, not
 * authorization: the window must be open, the effective scopes (the token's scopes that the stored consent also holds)
 * must include `academy:progress.read` and `academy:practice.read`, and every item of the session must be permitted by
 * the content gate.
 *
 * Step-up (design.md "Scopes and consent"): an eligible request that calls a practice tool or reads the view without
 * the required effective scopes is answered by the router with HTTP 403 and a `Bearer error="insufficient_scope"`
 * challenge whose scope list is the union of the baseline, the consented and the required scopes (`challengeFor`).
 *
 * The read phase registers no write tool. What leaves the server (D3-P): the current question with its options; in
 * the results the stem and the outcome of each item. Never a source excerpt, never an option list or key in the
 * results, never any bank text in the `content` of a result: `content` is one fixed line per tool. Identity comes only
 * from the verified token, and the service is called on the `mcp` channel, so a mock exam is refused (D2, A7-D3).
 *
 * One timing line per pilot tool call, `{"event":"academy_mcp_pilot","tool":…,"outcome":…,"ms":…}`, and nothing else:
 * no learner id, client id, argument, question, answer, receipt or token (R28). It is written by the handler, by the
 * router's step-up (`insufficient_scope`), when the step-up cannot read the consent (`unavailable`), and by the step-up
 * for a call whose arguments fail the tool's input schema (`invalid_params`): the SDK refuses such a call before the
 * handler runs, so the step-up checks the same schema object against the same arguments to write its line.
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
/** The scopes the read tools and the view need, beyond nothing: R13. */
export const READ_REQUIRED_SCOPES = Object.freeze(["academy:progress.read", READ_SCOPE]);
export const PILOT_TIMING_EVENT = "academy_mcp_pilot";

/** The `content` line of each tool's result (T13). A refusal's line is its error code alone, as JSON. */
export const CONTENT_TEMPLATES = Object.freeze({
  academy_get_session: "Practice session state. Open it in the practice card.",
  academy_session_results: "Practice session results.",
});
export const PILOT_TOOLS = Object.freeze(
  /** @type {Array<keyof typeof CONTENT_TEMPLATES>} */ (Object.keys(CONTENT_TEMPLATES)),
);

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

/**
 * The window of the per-learner limit on session tools, and its size. Not in the proposal: kept as the owner's default
 * (stricter than R29 alone, harmless), recorded on #746 as an amendment note before activation.
 */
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
 * Whether `uri` names `target` as the SDK resolves a resources/read: it looks the URI up after `new URL(uri)`, so a
 * variant spelling (`UI://…`, surrounding whitespace) reaches the same resource and must meet the same step-up.
 * @param {unknown} uri @param {string} target
 */
function sameUri(uri, target) {
  if (typeof uri !== "string") return false;
  try {
    return new URL(uri).toString() === target;
  } catch {
    return false;
  }
}

/**
 * The pilot targets of one JSON-RPC body (a message or a batch): tool names, the names of the calls whose arguments
 * the SDK will refuse on the tool's input schema, and whether the view is read.
 */
function targetsOf(/** @type {any} */ body) {
  const messages = Array.isArray(body) ? body : [body];
  /** @type {Array<keyof typeof CONTENT_TEMPLATES>} */
  const tools = [];
  /** @type {Array<keyof typeof CONTENT_TEMPLATES>} */
  const invalid = [];
  let view = false;
  for (const m of messages) {
    if (m?.method === "tools/call" && PILOT_TOOLS.includes(m?.params?.name)) {
      const name = /** @type {keyof typeof CONTENT_TEMPLATES} */ (m.params.name);
      tools.push(name);
      if (!SCHEMAS[name].safeParse(m.params.arguments ?? {}).success) invalid.push(name);
    }
    if (m?.method === "resources/read" && sameUri(m?.params?.uri, SESSION_APP_URI)) view = true;
  }
  return { tools, invalid, view };
}

/**
 * @param {object} deps
 * @param {() => { service: any, bank: any } | undefined} deps.runtime the session runtime, once it exists
 * @param {ReturnType<typeof import("../pilot-config.mjs").readPilotConfig>} deps.pilot
 * @param {import("./content-gate.mjs").Allowlist} deps.allowlist the question list as loaded at boot
 * @param {(userId: string, clientId: string) => Promise<string[][]>} deps.consentRows the scopes of each stored consent
 *   row of the pair, one array per row; throws when it cannot be read
 * @param {(tx: any, ctx: { session: any, items: any[], replayed: boolean }) => void} deps.gate the content gate (the
 *   `gate` hook of the session service)
 * @param {(line: string) => void} [deps.log] the timing line
 * @param {() => Date} [deps.now]
 */
export function createPracticeMcp({
  runtime,
  pilot,
  allowlist,
  consentRows,
  gate,
  log = (line) => console.log(line),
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

  /** @param {string} tool @param {string} outcome @param {number} started */
  const timing = (tool, outcome, started) =>
    log(
      JSON.stringify({
        event: PILOT_TIMING_EVENT,
        tool,
        outcome,
        ms: Math.round(performance.now() - started),
      }),
    );

  /**
   * The read phase for this request at this instant, from the verified token alone: the list is loaded, the session
   * runtime exists, and the token's pair is the pilot pair inside the window. No lookup, so nothing is cached.
   * @param {any} authInfo
   */
  function eligible(authInfo) {
    if (allowlist.state !== "loaded" || runtime() === undefined) return false;
    return pilot.isPilotPair({ userId: authInfo?.extra?.userId, clientId: authInfo?.clientId }, now());
  }

  /**
   * Whether the effective scopes cover the read phase, and the consented scopes. The effective scopes are the token's
   * scopes that one stored consent row also holds: the required scopes are covered only when a single row holds all
   * of them, as the database's consent rule reads a consent, never when they are split across two rows of the pair.
   * The union of the rows is only the challenge's scope list. Read on every call; a failed read throws.
   * @param {any} authInfo
   * @returns {Promise<{ consented: string[], covered: boolean }>}
   */
  async function scopesOf(authInfo) {
    const rows = await consentRows(String(authInfo.extra.userId), String(authInfo.clientId));
    const token = Array.isArray(authInfo.scopes) ? authInfo.scopes : [];
    const covered = rows.some((row) =>
      READ_REQUIRED_SCOPES.every((s) => row.includes(s) && token.includes(s)),
    );
    return { consented: [...new Set(rows.flat())], covered };
  }

  /**
   * @param {any} extra
   * @param {{ limit?: boolean }} [options] count the call against the per-learner limit (tool calls, not view reads)
   * @returns {Promise<{ userId: string, clientId: string } | { fail: any }>}
   */
  async function guard(extra, { limit = true } = {}) {
    const authInfo = authInfoOf(extra);
    const userId = authInfo?.extra?.userId;
    if (typeof userId !== "string" || userId === "") return { fail: refusal("unauthorized") };
    // Not eligible (or the window ended): the same answer as for a tool that does not exist.
    if (!eligible(authInfo)) return { fail: refusal("not_available") };
    /** @type {boolean} */
    let covered;
    try {
      ({ covered } = await scopesOf(authInfo));
    } catch {
      // Could not read the consent: a failure, never "no consent".
      return { fail: refusal("unavailable") };
    }
    // The router answers this with the HTTP 403 challenge before the call is dispatched; this is the same check again,
    // for a consent that changed in between.
    if (!covered) return { fail: refusal("insufficient_scope") };
    if (limit && !allowed(userId)) return { fail: busy() };
    return { userId, clientId: String(authInfo.clientId) };
  }

  const surface = (/** @type {string} */ name) => ({
    securitySchemes: [{ type: "oauth2", scopes: [...MCP_AUTH_INVARIANTS.scopes, READ_SCOPE] }],
    ui:
      name === "academy_get_session"
        ? { resourceUri: SESSION_APP_URI, visibility: ["model", "app"] }
        : { visibility: ["app"] },
  });

  /** The pilot course of the list, as course metadata the view starts a first session from. @param {any} rt */
  const courseMeta = (rt) => {
    const title = rt.bank.getCourse(allowlist.course)?.title;
    return typeof title === "string" ? { [COURSE_KEY]: { id: allowlist.course, title } } : undefined;
  };

  /**
   * @param {keyof typeof CONTENT_TEMPLATES} name
   * @param {(svc: any, userId: string, args: any, hooks: any) => Promise<any>} run
   * @param {(payload: any) => any} shape
   * @param {boolean} withCourse put the course key on every answer of the service (get only, design.md)
   */
  const handler = (name, run, shape, withCourse) => {
    /** @param {any} args @param {any} extra */
    const inner = async (args, extra) => {
      const g = await guard(extra);
      if ("fail" in g) return g.fail;
      const rt = runtime();
      if (rt === undefined) return refusal("not_available");
      const meta = withCourse ? courseMeta(rt) : undefined;
      try {
        const payload = shape(await run(rt.service, g.userId, args, { gate }));
        return {
          content: [{ type: /** @type {const} */ ("text"), text: CONTENT_TEMPLATES[name] }],
          structuredContent: payload,
          ...(meta ? { _meta: meta } : {}),
        };
      } catch (err) {
        if (err instanceof ContentNotPermitted) return refusal("content_not_permitted", { meta });
        if (err instanceof SessionError) {
          const snapshot = err.snapshot ? shape({ snapshot: err.snapshot }).snapshot : undefined;
          return refusal(err.code, { snapshot, meta });
        }
        throw err;
      }
    };
    return async (/** @type {any} */ args, /** @type {any} */ extra) => {
      const started = performance.now();
      try {
        const result = await inner(args, extra);
        const code = result.isError ? (result.structuredContent?.error?.code ?? "busy") : "ok";
        timing(name, code, started);
        return result;
      } catch (err) {
        timing(name, "error", started);
        throw err;
      }
    };
  };

  return Object.freeze({
    /** Whether this request gets the session tools at all. @param {any} authInfo */
    resolve: async (/** @type {any} */ authInfo) => eligible(authInfo),
    /**
     * The step-up of an eligible request: the scope list of the HTTP 403 `insufficient_scope` challenge when the body
     * calls a pilot tool or reads the view without the required effective scopes, else null. Throws when the consent
     * cannot be read (the router answers that as a failure, not as a challenge).
     *
     * @param {any} authInfo
     * @param {any} body the parsed JSON-RPC body
     * @param {number} started performance.now() at the start of the request, for the timing line
     * @returns {Promise<string[] | null>}
     */
    async challengeFor(authInfo, body, started) {
      const { tools, invalid, view } = targetsOf(body);
      if ((tools.length === 0 && !view) || !eligible(authInfo)) return null;
      /** @type {Awaited<ReturnType<typeof scopesOf>>} */
      let read;
      try {
        read = await scopesOf(authInfo);
      } catch (err) {
        // The router answers 503; the calls it refuses still get their timing line (R28).
        for (const tool of tools) timing(tool, "unavailable", started);
        throw err;
      }
      const { consented, covered } = read;
      if (covered) {
        // The SDK refuses these on their input schema before any handler runs; this is their one timing line (R28).
        for (const tool of invalid) timing(tool, "invalid_params", started);
        return null;
      }
      for (const tool of tools) timing(tool, "insufficient_scope", started);
      return [...new Set([...MCP_AUTH_INVARIANTS.scopes, ...consented, ...READ_REQUIRED_SCOPES])];
    },
    /** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server */
    register(server) {
      // The view is read through the same per-call check as the tools (R18): a read it refuses is an error, never
      // the document. The router has already answered a missing scope with the 403 challenge.
      registerSessionWidget(server, async (/** @type {any} */ extra) => {
        const g = await guard(extra, { limit: false });
        return "fail" in g ? String(g.fail.structuredContent?.error?.code ?? "unavailable") : null;
      });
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
          true,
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
          false,
        ),
      );
    },
  });
}
