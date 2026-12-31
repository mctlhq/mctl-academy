/**
 * The practice session tools of /mcp/me (issue #746). The read phase: `academy_get_session`, model- and app-visible and
 * linked to the session view, `academy_session_results`, app-only, and the view itself. The write phase adds the three
 * app-only tools of mcp-write-tools.mjs, which holds what is theirs alone. They exist only for a request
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
 * The read phase registers no write tool, and its answers are the same bytes whether the write tools exist in the build
 * or not: the two `_meta` keys an answering card needs, `answerable` and the view receipt, are there only while the
 * write phase is in effect and the effective scopes hold `academy:practice.write`. What leaves the server (D3-P): the
 * current question with its options; in the results the stem and the outcome of each item; after an answer, its
 * feedback (mcp-write-tools.mjs). Never a source excerpt, never an option list or key in the
 * results, never any bank text in the `content` of a result: `content` is one fixed line per tool. Identity comes only
 * from the verified token, and the service is called on the `mcp` channel, so a mock exam is refused (D2, A7-D3).
 *
 * One timing line per pilot tool call, `{"event":"academy_mcp_pilot","tool":…,"outcome":…,"ms":…}`, and nothing else:
 * no learner id, client id, argument, question, answer, receipt or token (R28). It is written by the handler, by the
 * router's step-up (`insufficient_scope`), when the step-up cannot read the consent (`unavailable`), and by the step-up
 * for a call whose arguments fail the tool's input schema (`invalid_params`): the SDK refuses such a call before the
 * handler runs, so the step-up checks the same schema object against the same arguments to write its line. A line with
 * outcome `error` (an unmapped failure) also carries `errorClass` and, when there is one, `errorCode` (see errorFields):
 * enough to tell a database fault from a bug, and never the message, which may quote data.
 */
import * as z from "zod";
import { COURSE_ID_PATTERN } from "../catalog.mjs";
import { authInfoOf } from "../mcp-protocol.mjs";
import { MCP_AUTH_INVARIANTS } from "../mcp-auth.mjs";
import { MOCK_ON_WEBSITE, READ_ONLY } from "../mcp-result.mjs";
import { SessionError } from "./errors.mjs";
import { ContentNotPermitted } from "./content-gate.mjs";
import { SESSION_APP_URI, registerSessionWidget } from "./session-widget.mjs";
import {
  VOICE_GET_SESSION_HINT,
  VOICE_RECEIPT_FIELD,
  WRITE_CONTENT_TEMPLATES,
  WRITE_REQUIRED_SCOPES,
  WRITE_SCHEMAS,
  WRITE_SCOPE,
  WriteNotAuthorized,
  registerWriteTools,
} from "./mcp-write-tools.mjs";

export const COURSE_KEY = "ai.mctl.academy/course";
export const ANSWERABLE_KEY = "ai.mctl.academy/answerable";
export const RECEIPT_KEY = "ai.mctl.academy/viewReceipt";
export const READ_SCOPE = "academy:practice.read";
/** The scopes the read tools and the view need, beyond nothing: R13. */
export const READ_REQUIRED_SCOPES = Object.freeze(["academy:progress.read", READ_SCOPE]);
export const PILOT_TIMING_EVENT = "academy_mcp_pilot";

/** The `content` line of each tool's result (T13). A refusal's line is its error code alone, as JSON. */
export const CONTENT_TEMPLATES = Object.freeze({
  academy_get_session: "Practice session state. Open it in the practice card.",
  academy_session_results: "Practice session results.",
});
/**
 * The line of academy_get_session when its answer is `snapshot: null`. The template above says there is a state to
 * open, and a model told that reported an open session with a question on screen while the card offered Start.
 */
export const NO_OPEN_SESSION_CONTENT =
  "No practice session is open. The learner can start one in the practice card.";
/**
 * The line of academy_get_session when the learner's open session no longer matches the bank and the card can start a
 * new one. Without it the learner had a card with no way on, and the model had a refusal that named no cause (#1003).
 */
export const OUTDATED_SESSION_CONTENT =
  "The unfinished practice session is out of date because the course questions changed. A new session started in " +
  "the practice card replaces it.";
/** The tools of the read phase. */
export const PILOT_TOOLS = Object.freeze(
  /** @type {Array<keyof typeof CONTENT_TEMPLATES>} */ (Object.keys(CONTENT_TEMPLATES)),
);
/** The tools the write phase adds. */
export const WRITE_TOOLS = Object.freeze(
  /** @type {Array<keyof typeof WRITE_CONTENT_TEMPLATES>} */ (Object.keys(WRITE_CONTENT_TEMPLATES)),
);
/** @typedef {keyof typeof CONTENT_TEMPLATES | keyof typeof WRITE_CONTENT_TEMPLATES} PracticeTool */
const TEMPLATES = Object.freeze({ ...CONTENT_TEMPLATES, ...WRITE_CONTENT_TEMPLATES });
const isWrite = (/** @type {PracticeTool} */ name) => Object.hasOwn(WRITE_CONTENT_TEMPLATES, name);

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
  ...WRITE_SCHEMAS,
};

/**
 * The window of the per-learner limit on session tools, and its size. Not in the proposal: kept as the owner's default
 * (stricter than R29 alone, harmless), recorded on #746 as an amendment note before activation.
 */
export const LEARNER_LIMIT = Object.freeze({ windowMs: 60 * 1000, max: 60 });

/**
 * The refusals that stay error results (design.md, amendment of 2026-12-13): authorization, so a host still sees a
 * failed call that it may answer by reconnecting.
 */
export const AUTH_REFUSAL_CODES = Object.freeze(["unauthorized", "insufficient_scope", "invalid_token"]);

/**
 * A typed refusal: `structuredContent` `{ error: { code } }`, plus the snapshot where the code carries one, and the
 * one fixed refusal line in `content` (R11). Only an authorization refusal is an error result. Every other refusal is a
 * result without `isError`: ChatGPT hands the view no `structuredContent` of an error result, so the card could not
 * tell a refused write from a lost one (design.md, amendment of 2026-12-13; mctlhq/mctl-academy#747). The `content`
 * line still names the code, so a model reading the result reads a refusal.
 * @param {string} code @param {any} [extra]
 */
function refusal(code, extra = {}) {
  const payload = { error: { code }, ...(extra.snapshot ? { snapshot: extra.snapshot } : {}) };
  return {
    ...(AUTH_REFUSAL_CODES.includes(code) ? { isError: true } : {}),
    content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify({ error: { code } }) }],
    structuredContent: payload,
    ...(extra.meta ? { _meta: extra.meta } : {}),
  };
}

/**
 * Whether a refusal of academy_get_session means only that the learner has no open session of the pilot course:
 * `not_found` on a lookup by that course, with no snapshot. A lookup by session id that finds nothing, or by another
 * course, is not this: the card would offer Start for the pilot course while the caller asked about another one.
 * With practice open to everyone any course of the bank is "the course": `course` is then a predicate.
 * @param {unknown} err @param {any} args
 * @param {string | ((courseId: unknown) => boolean)} course the course of the question list, or which courses it serves
 */
export function isNoOpenSession(err, args, course) {
  const served = typeof course === "function" ? course(args?.courseId) : args?.courseId === course;
  return (
    err instanceof SessionError &&
    err.code === "not_found" &&
    err.snapshot === undefined &&
    served &&
    args?.sessionId === undefined
  );
}

/** The shape the view reads for an unreadable limit: a failed result with only text, which it shows as busy. */
const busy = () => ({
  isError: true,
  content: [{ type: /** @type {const} */ ("text"), text: "429 Too Many Requests" }],
});

/**
 * An unmapped failure inside a session tool. The SDK would put the exception's own message (a trigger's, a
 * constraint's) into `content`, where R11 allows only a fixed line. There is no error code, so the view takes the
 * outcome as unknown and offers the same request again.
 */
const failed = () => ({
  isError: true,
  content: [{ type: /** @type {const} */ ("text"), text: "The request could not be completed." }],
});

/** An error class name: letters only, ending in Error or Exception (TypeError, DatabaseError, AbortError). */
const ERROR_CLASS = /^([A-Z][A-Za-z]{0,48})?(Error|Exception)$/;
/**
 * The codes of the three vocabularies the server's dependencies throw: a SQLSTATE (pg, five characters of digits and
 * capitals, `40001`, `57P01`), a POSIX errno name (Node's system errors, `ECONNRESET`), and Node's own `ERR_` codes.
 */
const ERROR_CODE = /^([0-9A-Z]{5}|E[A-Z]{2,15}|ERR_[A-Z][A-Z0-9_]{0,60})$/;

/**
 * What the timing line may say about an unmapped failure.
 *
 *   errorClass  the class name when it reads as an error class (ERROR_CLASS); `other` for any other class, so a
 *               constructor named from data cannot pass; for a thrown primitive, its `typeof`; `unknown` when the
 *               object cannot be read (a throwing getter or Proxy, which must not turn the fixed refusal into a crash)
 *   errorCode   the exception's `code` only when it belongs to one of the ERROR_CODE vocabularies; else absent
 *
 * Never the message, a detail, or any other field: those may quote data (R28).
 * @param {unknown} err
 * @returns {{ errorClass: string, errorCode?: string }}
 */
export function errorFields(err) {
  let errorClass = "unknown";
  /** @type {string | undefined} */
  let errorCode;
  try {
    if (err === null || typeof err !== "object") {
      errorClass = typeof err;
    } else {
      const name = err.constructor?.name;
      errorClass = typeof name === "string" && ERROR_CLASS.test(name) ? name : "other";
    }
    const code = /** @type {any} */ (err)?.code;
    if (typeof code === "string" && ERROR_CODE.test(code)) errorCode = code;
  } catch {
    // Leave what was read.
  }
  return errorCode === undefined ? { errorClass } : { errorClass, errorCode };
}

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
 * @param {any} body
 * @param {readonly PracticeTool[]} served the tools this request has; a call of any other is an unknown tool's
 */
function targetsOf(body, served) {
  const messages = Array.isArray(body) ? body : [body];
  /** @type {PracticeTool[]} */
  const tools = [];
  /** @type {PracticeTool[]} */
  const invalid = [];
  let view = false;
  for (const m of messages) {
    if (m?.method === "tools/call" && served.includes(m?.params?.name)) {
      const name = /** @type {PracticeTool} */ (m.params.name);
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
 * @param {(items: any[]) => boolean} deps.outdated whether a stored session no longer matches the bank (the
 *   `outdated` hook of the session service)
 * @param {import("./mcp-write-tools.mjs").WriteDeps} [deps.write] what the write tools need. Present only with
 *   ACADEMY_MCP_SESSION_WRITE on; without it there is no write phase at any instant
 * @param {(line: string) => void} [deps.log] the timing line
 * @param {() => Date} [deps.now]
 */
export function createPracticeMcp({
  runtime,
  pilot,
  allowlist,
  consentRows,
  gate,
  outdated,
  write,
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

  /**
   * @param {string} tool @param {string} outcome @param {number} started
   * @param {Partial<ReturnType<typeof errorFields>> & { reason?: string, via?: string }} [fault] the error fields of
   *   outcome `error`, or the content gate's reason (a fixed word, never data), or `via: "voice"` for a submit the
   *   model made with a voice receipt (D2-V), so those can be counted
   */
  const timing = (tool, outcome, started, fault) =>
    log(
      JSON.stringify({
        event: PILOT_TIMING_EVENT,
        tool,
        outcome,
        ms: Math.round(performance.now() - started),
        ...fault,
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

  /** The write phase for this request at this instant: the read phase, the WRITE flag, and W reached. @param {any} authInfo */
  const writable = (authInfo) => write !== undefined && eligible(authInfo) && pilot.writeOpen(now());

  /** Whether a learner is listed for voice answers (D2-V). Nobody when the list is missing or invalid. @param {unknown} userId */
  const listedForVoice = (userId) =>
    write?.voiceReceipts !== undefined &&
    typeof userId === "string" &&
    write.voiceUsers?.has(userId) === true;

  /** The write phase, for a learner listed for voice answers: the model may submit (D2-V). @param {any} authInfo */
  const voiced = (authInfo) => writable(authInfo) && listedForVoice(authInfo?.extra?.userId);

  /**
   * The consented scopes, and whether the effective scopes cover a required set. The effective scopes are the token's
   * scopes that one stored consent row also holds: the required scopes are covered only when a single row holds all
   * of them, as the database's consent rule reads a consent, never when they are split across two rows of the pair.
   * The union of the rows is only the challenge's scope list. Read on every call; a failed read throws.
   * @param {any} authInfo
   * @returns {Promise<{ consented: string[], covers: (required: readonly string[]) => boolean }>}
   */
  async function scopesOf(authInfo) {
    const rows = await consentRows(String(authInfo.extra.userId), String(authInfo.clientId));
    const token = Array.isArray(authInfo.scopes) ? authInfo.scopes : [];
    const covers = (/** @type {readonly string[]} */ required) =>
      rows.some((row) => required.every((s) => row.includes(s) && token.includes(s)));
    return { consented: [...new Set(rows.flat())], covers };
  }

  /**
   * @typedef {{ userId: string, clientId: string, tokenRowId: unknown, answerable: boolean, voice: boolean,
   *   via?: string }} Caller `answerable`: the write phase is in effect and the effective scopes cover a write, so a
   *   card may offer an answer; `voice`: answerable, and the learner is listed for voice answers (D2-V); `via`: set to
   *   `voice` by a submit that brought the model's receipt
   */

  /**
   * @param {any} extra
   * @param {{ limit?: boolean, writes?: boolean }} [options] `limit`: count the call against the per-learner limit
   *   (tool calls, not view reads); `writes`: the call is one of the write tools
   * @returns {Promise<Caller | { fail: any }>}
   */
  async function guard(extra, { limit = true, writes = false } = {}) {
    const authInfo = authInfoOf(extra);
    const userId = authInfo?.extra?.userId;
    if (typeof userId !== "string" || userId === "") return { fail: refusal("unauthorized") };
    // Not eligible (or the window ended): the same answer as for a tool that does not exist.
    const open = writable(authInfo);
    if (writes ? !open : !eligible(authInfo)) return { fail: refusal("not_available") };
    /** @type {Awaited<ReturnType<typeof scopesOf>>["covers"]} */
    let covers;
    try {
      ({ covers } = await scopesOf(authInfo));
    } catch {
      // Could not read the consent: a failure, never "no consent".
      return { fail: refusal("unavailable") };
    }
    // The router answers this with the HTTP 403 challenge before the call is dispatched; this is the same check again,
    // for a consent that changed in between.
    const answerable = open && covers(WRITE_REQUIRED_SCOPES);
    if (writes ? !answerable : !covers(READ_REQUIRED_SCOPES)) return { fail: refusal("insufficient_scope") };
    if (limit && !allowed(userId)) return { fail: busy() };
    return {
      userId,
      clientId: String(authInfo.clientId),
      tokenRowId: authInfo.extra.tokenRowId,
      answerable,
      voice: answerable && listedForVoice(userId),
    };
  }

  const securitySchemes = (/** @type {string[]} */ ...scopes) => [
    { type: "oauth2", scopes: [...MCP_AUTH_INVARIANTS.scopes, ...scopes] },
  ];
  const surface = (/** @type {string} */ name) => ({
    securitySchemes: securitySchemes(READ_SCOPE),
    ui:
      name === "academy_get_session"
        ? { resourceUri: SESSION_APP_URI, visibility: ["model", "app"] }
        : { visibility: ["app"] },
  });

  /**
   * Whether a course id is one the tools serve: the pilot course of the list, or, with practice open to everyone, any
   * course of the bank's catalogue. @param {any} rt @param {unknown} courseId
   */
  const serves = (rt, courseId) =>
    allowlist.open === true
      ? typeof courseId === "string" && rt.bank.getCourse(courseId) !== undefined
      : courseId === allowlist.course;

  /**
   * A course as course metadata the view starts a first session from: the pilot course of the list, or, with practice
   * open to everyone, the course of the answer. @param {any} rt @param {unknown} [courseId]
   */
  const courseMeta = (rt, courseId = allowlist.course) => {
    if (typeof courseId !== "string" || !serves(rt, courseId)) return undefined;
    const title = rt.bank.getCourse(courseId)?.title;
    return typeof title === "string" ? { [COURSE_KEY]: { id: courseId, title } } : undefined;
  };

  /**
   * The `_meta` of an answer of get, start or submit: the course key; and, only for a caller that may answer, the
   * `answerable` flag and a fresh view receipt for the question the snapshot shows.
   * @param {any} rt @param {Caller} who @param {any} [snapshot] @param {unknown} [courseId] the course of the request
   */
  const metaOf = (rt, who, snapshot, courseId) => {
    const course = allowlist.open === true ? courseMeta(rt, snapshot?.courseId ?? courseId) : courseMeta(rt);
    if (!who.answerable || write === undefined) return course;
    const item = snapshot?.currentItem;
    return {
      ...course,
      [ANSWERABLE_KEY]: true,
      ...(item
        ? {
            [RECEIPT_KEY]: write.receipts.mint({
              userId: who.userId,
              clientId: who.clientId,
              sessionId: snapshot.sessionId,
              sessionVersion: snapshot.sessionVersion,
              position: item.position,
              questionRevision: item.questionRevision,
            }),
          }
        : {}),
    };
  };

  /**
   * The model's receipt for the question a snapshot shows (D2-V), as a `structuredContent` field: only with
   * ACADEMY_MCP_VOICE_SUBMIT on, for a caller that may answer, and only when there is a current question. It is minted
   * with its own key, so it never passes as a card's receipt. @param {Caller} who @param {any} snapshot
   */
  const voiceReceiptOf = (who, snapshot) => {
    const item = snapshot?.currentItem;
    if (write?.voiceReceipts === undefined || !who.voice || !item) return {};
    return {
      [VOICE_RECEIPT_FIELD]: write.voiceReceipts.mint({
        userId: who.userId,
        clientId: who.clientId,
        sessionId: snapshot.sessionId,
        sessionVersion: snapshot.sessionVersion,
        position: item.position,
        questionRevision: item.questionRevision,
      }),
    };
  };

  /**
   * @param {PracticeTool} name
   * @param {(svc: any, userId: string, args: any, hooks: { gate: typeof gate, outdated: typeof outdated },
   *   who: Caller, bank: any) => Promise<any>} run
   *   calls the service with at least the content gate among its hooks. A `line` or `reason` on what it returns
   *   replaces the `content` line or goes to the timing line; neither is sent in `structuredContent`
   * @param {(payload: any) => any} shape
   * @param {boolean} withMeta put the keys of `metaOf` on every answer of the service (get, start and submit, design.md)
   */
  const handler = (name, run, shape, withMeta) => {
    /**
     * @param {any} args @param {any} extra
     * @param {{ reason?: string, via?: string }} note what the timing line adds: the gate's reason, and `via`
     */
    const inner = async (args, extra, note) => {
      const g = await guard(extra, { writes: isWrite(name) });
      if ("fail" in g) return g.fail;
      const rt = runtime();
      if (rt === undefined) return refusal("not_available");
      // A lookup by another course gets no course key and no answerable flag: a card drawn from its refusal would
      // otherwise offer Start for the pilot course to a caller who asked about a different one. With practice open to
      // everyone, "another course" is one the catalogue does not list.
      const other = typeof args?.courseId === "string" && !serves(rt, args.courseId);
      const meta = (/** @type {any} */ snapshot) =>
        withMeta && !other ? metaOf(rt, g, snapshot, args?.courseId) : undefined;
      try {
        const answer = await run(rt.service, g.userId, args, { gate, outdated }, g, rt.bank);
        if (answer?.reason !== undefined) note.reason = answer.reason;
        if (g.via !== undefined) note.via = g.via;
        const payload = shape(answer);
        const _meta = meta(payload.snapshot);
        // The model's receipt sits beside the payload, for the same answers that carry the card's (get, start, submit).
        const voiceReceipt = withMeta && !other ? voiceReceiptOf(g, payload.snapshot) : {};
        return {
          content: [
            {
              type: /** @type {const} */ ("text"),
              text: answer?.line ?? (payload.snapshot === null ? NO_OPEN_SESSION_CONTENT : TEMPLATES[name]),
            },
          ],
          structuredContent: { ...payload, ...voiceReceipt },
          ...(_meta ? { _meta } : {}),
        };
      } catch (err) {
        if (err instanceof ContentNotPermitted) {
          note.reason = err.reason;
          return refusal("content_not_permitted", { meta: meta() });
        }
        if (err instanceof WriteNotAuthorized) return refusal("invalid_token");
        if (err instanceof SessionError) {
          return refusal(err.code, { snapshot: err.snapshot, meta: meta(err.snapshot) });
        }
        throw err;
      }
    };
    return async (/** @type {any} */ args, /** @type {any} */ extra) => {
      const started = performance.now();
      /** @type {{ reason?: string, via?: string }} */
      const note = {};
      try {
        const result = await inner(args, extra, note);
        // A refusal answered as a result still logs its code, never `ok`.
        const code = result.structuredContent?.error?.code ?? (result.isError ? "busy" : "ok");
        timing(name, code, started, note);
        return result;
      } catch (err) {
        timing(name, "error", started, errorFields(err));
        return failed();
      }
    };
  };

  return Object.freeze({
    /** Whether this request gets the session tools at all. @param {any} authInfo */
    resolve: async (/** @type {any} */ authInfo) => eligible(authInfo),
    /** Whether the write tools are among them. @param {any} authInfo */
    writes: (/** @type {any} */ authInfo) => writable(authInfo),
    /** Whether the submit tool is the model's too: a learner listed for voice answers (D2-V). @param {any} authInfo */
    voice: (/** @type {any} */ authInfo) => voiced(authInfo),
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
      const served = writable(authInfo) ? [...PILOT_TOOLS, ...WRITE_TOOLS] : PILOT_TOOLS;
      const { tools, invalid, view } = targetsOf(body, served);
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
      const { consented, covers } = read;
      const required = tools.some(isWrite) ? WRITE_REQUIRED_SCOPES : READ_REQUIRED_SCOPES;
      if (covers(required)) {
        // The SDK refuses these on their input schema before any handler runs; this is their one timing line (R28).
        for (const tool of invalid) timing(tool, "invalid_params", started);
        return null;
      }
      for (const tool of tools) timing(tool, "insufficient_scope", started);
      return [...new Set([...MCP_AUTH_INVARIANTS.scopes, ...consented, ...required])];
    },
    /**
     * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
     * @param {{ writes?: boolean, voice?: boolean }} [options] `writes`: the write phase's tools too; without it, the
     *   read phase. `voice`: with the writes, the submit tool visible to the model too, for a listed learner (D2-V)
     */
    register(server, { writes = false, voice = false } = {}) {
      const voiceOn = writes && voice && write?.voiceReceipts !== undefined;
      // The view is read through the same per-call check as the tools (R18): a read it refuses is an error, never
      // the document. The router has already answered a missing scope with the 403 challenge.
      registerSessionWidget(server, async (/** @type {any} */ extra) => {
        const g = await guard(extra, { limit: false });
        return "fail" in g ? String(g.fail.structuredContent?.error?.code ?? "unavailable") : null;
      });
      // `validateGet` takes exactly one of the two ids, while the schema leaves both optional: only these texts tell a
      // model that, and which course id to send when it knows no session (#933).
      const get = SCHEMAS.academy_get_session.shape;
      const open = allowlist.open === true;
      const courseText = open
        ? `Course to look up: a course id from academy_catalog, for example "${allowlist.course}".`
        : `Course to look up: "${allowlist.course}".`;
      const getInput = SCHEMAS.academy_get_session.extend({
        sessionId: get.sessionId.describe("Id of a known session. Send this or courseId, never both."),
        courseId: get.courseId.describe(`${courseText} Send this or sessionId, never both.`),
        mode: get.mode.describe("Only with courseId; omit it with sessionId."),
      });
      server.registerTool(
        "academy_get_session",
        {
          title: "Your practice session",
          description:
            "The current state of one practice session: where it stands and the current question. " +
            `${MOCK_ON_WEBSITE} ` +
            (open
              ? "Pass exactly one of sessionId or courseId; without a known sessionId, pass the courseId of the " +
                "course (academy_catalog lists them)."
              : `Pass exactly one of sessionId or courseId; without a known sessionId, pass courseId "${allowlist.course}".`) +
            (voiceOn ? ` ${VOICE_GET_SESSION_HINT}` : ""),
          annotations: READ_ONLY,
          inputSchema: /** @type {any} */ (getInput),
          _meta: surface("academy_get_session"),
        },
        handler(
          "academy_get_session",
          (svc, userId, args, hooks, who, bank) =>
            svc.get(userId, args, { channel: "mcp", hooks }).catch((/** @type {unknown} */ err) => {
              // No open session of the pilot course is an answer, not a failure: `snapshot: null`, so a host that
              // renders no view for an error (ChatGPT) still shows the card and its Start. An unknown session id,
              // another course, and every other refusal stay typed refusals (see `refusal`).
              const course = open
                ? (/** @type {unknown} */ id) => typeof id === "string" && bank.getCourse(id) !== undefined
                : allowlist.course;
              if (isNoOpenSession(err, args, course)) return { snapshot: null };
              // An outdated session found by its course, for a caller whose card can start: `snapshot: null`, so the
              // card offers Start, which ends it. By id it stays a refusal: the caller asked for that session.
              const byCourse =
                typeof course === "function" ? course(args?.courseId) : args?.courseId === course;
              if (err instanceof ContentNotPermitted && err.outdated && who.answerable && byCourse) {
                return { snapshot: null, line: OUTDATED_SESSION_CONTENT, reason: err.reason };
              }
              throw err;
            }),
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
          trimResults,
          false,
        ),
      );
      if (writes && write !== undefined) {
        registerWriteTools(server, {
          handler,
          write,
          now,
          meta: { securitySchemes: securitySchemes(READ_SCOPE, WRITE_SCOPE), ui: { visibility: ["app"] } },
          // D2-V: the submit tool alone is the model's too. Start and finish stay app-only.
          ...(voiceOn
            ? {
                readTool: "academy_get_session",
                voiceMeta: {
                  securitySchemes: securitySchemes(READ_SCOPE, WRITE_SCOPE),
                  ui: { visibility: ["model", "app"] },
                },
              }
            : {}),
        });
      }
    },
  });
}
