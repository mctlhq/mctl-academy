/**
 * The three write tools of the practice pilot on /mcp/me (issue #746, D2-P): `academy_start_session`,
 * `academy_submit_answer` and `academy_finish_session`, all app-only. They exist only in the write phase: the read
 * phase of mcp-tools.mjs, plus ACADEMY_MCP_SESSION_WRITE exactly `on` and the write date W reached, inside the window.
 * Outside it they are not registered, so a direct call is answered as an unknown tool (R9).
 *
 * What a write is checked against, besides what every practice call is (mcp-tools.mjs):
 *
 *   - the effective scopes hold `academy:practice.write` too (R13), else the HTTP 403 step-up;
 *   - inside the write transaction, before the first session row lock, the consent is locked for the fixed required
 *     scope set and the token row is read again (`createWriteAuthorizer`, R19), so a revocation, a narrowing or an
 *     /oauth2/revoke that committed after the bearer check records nothing: `invalid_token`;
 *   - every item passes the content gate, and a new session is drawn only from items that do (R23, R25);
 *   - a submit that is not an exact replay brings a genuine, unexpired view receipt for what it names
 *     (`requireReceipt`, R20), else `stale_item` with the current snapshot, and nothing is recorded.
 *
 * None of this shows that a person chose the answer (R21): app-only visibility is a request to the host, and the
 * receipt shows only that the caller held a result's `_meta`.
 *
 * What leaves the server after an answer (D3-P): the options with their explanations, the key, and the title and link
 * of each source. Never an excerpt (`projectFeedbackForMcp`), and never bank text in `content`.
 *
 * Voice answers (issue #971, owner decision D2-V of 2026-12-20; docs/mcp-voice-answer.md): for a learner listed in
 * ACADEMY_MCP_VOICE_SUBMIT_USERS, `academy_submit_answer` is visible to the model as well as to the card, so the model
 * can record the option the learner chose aloud or in the chat. Every other learner's tool list is what it was. The model holds no `_meta`, so get, start and submit results also carry a voice
 * receipt, `answerReceipt`, in `structuredContent`, minted with its own key (view-receipt.mjs, purpose `voice`). A
 * submit that brings a voice receipt is the model's: it may only answer (`action` "answer" with an `optionId`), never
 * skip, and its timing line says `via: "voice"`. Start and finish stay app-only. Nothing here shows that the learner,
 * not the model, chose the option; the owner accepted that in D2-V as in D2-P.
 */
import * as z from "zod";
import { tokenRowIsLive } from "../bearer.mjs";
import { COURSE_ID_PATTERN } from "../catalog.mjs";
import { SessionError } from "./errors.mjs";
import { projectSnapshot } from "./policy.mjs";

export const WRITE_SCOPE = "academy:practice.write";
/** The fixed scope set a write needs (R13, R19): one list for the effective scopes and for the consent lock. */
export const WRITE_REQUIRED_SCOPES = Object.freeze([
  "academy:progress.read",
  "academy:practice.read",
  WRITE_SCOPE,
]);

/** The `content` line of each write tool's result (R11). */
export const WRITE_CONTENT_TEMPLATES = Object.freeze({
  academy_start_session: "Practice session ready. Answer in the practice card.",
  academy_submit_answer: "Practice response recorded. See the practice card.",
  academy_finish_session: "Practice session ended.",
});
/** @typedef {keyof typeof WRITE_CONTENT_TEMPLATES} WriteTool */

const uuid = z.string().uuid();
const version = z.number().int().min(1);
/** The schemas of issue-707 design.md, "MCP tools": strict, no user field, and `mode` can only be `practice` (R10). */
export const WRITE_SCHEMAS = Object.freeze({
  academy_start_session: z
    .object({
      courseId: z.string().regex(COURSE_ID_PATTERN),
      idempotencyKey: uuid,
      mode: z.enum(["practice"]).optional(),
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
      expectedSessionVersion: version,
      questionId: z.string().regex(/^q-[a-z0-9]{12}$/),
      questionRevision: z.string().regex(/^[0-9a-f]{64}$/),
      action: z.enum(["answer", "skip"]),
      optionId: z.enum(["a", "b", "c", "d"]).optional(),
      idempotencyKey: uuid,
      viewReceipt: z.string().max(256).optional(),
    })
    .strict(),
  academy_finish_session: z.object({ sessionId: uuid, expectedSessionVersion: version }).strict(),
});

/**
 * @typedef {object} WriteDeps
 * @property {ReturnType<typeof createWriteAuthorizer>} authorize
 * @property {ReturnType<typeof import("./view-receipt.mjs").createViewReceipts>} receipts
 * @property {ReturnType<typeof import("./view-receipt.mjs").createViewReceipts>} [voiceReceipts] the model's receipts;
 *   present only when ACADEMY_MCP_VOICE_SUBMIT_USERS lists someone (D2-V)
 * @property {ReadonlySet<string>} [voiceUsers] the learners for whom the model may submit (D2-V); with voiceReceipts
 * @property {(courseId: string) => any} bankFor the candidate filter of a start (content-gate.mjs)
 */

/** The `structuredContent` key of the model's receipt (D2-V). */
export const VOICE_RECEIPT_FIELD = "answerReceipt";

/**
 * The description of academy_submit_answer when the model may call it (D2-V). The rules a server cannot check are
 * stated here: only an option the learner named, never one the model picked, and a question back when it is unclear.
 * The read tool is passed in by name, so that only the read-phase modules spell it.
 * @param {string} readTool the name of the session read tool
 */
export const voiceSubmitDescription = (readTool) =>
  "Records the learner's answer to the current practice question. Call it only after the learner, in this " +
  "conversation, has said or typed which option they choose for the question you read to them. Never choose an " +
  "option yourself and never answer for the learner. If you cannot tell which option the learner means, ask them " +
  `again and do not call this tool. Pass from the latest ${readTool} or academy_submit_answer result: ` +
  "sessionId, expectedSessionVersion (the snapshot's sessionVersion), questionId and questionRevision of " +
  'snapshot.currentItem, and viewReceipt set to its answerReceipt. Pass action "answer", the optionId the learner ' +
  "chose, and a new idempotencyKey (a UUID) for each new answer; reuse a key only to retry the same answer. Skipping " +
  "a question, starting and ending a session are done in the practice card. After a recorded answer, tell the " +
  "learner whether it was correct and why, then read the next question from snapshot.currentItem. On stale_item or " +
  `version_conflict, call ${readTool}, read the current question again and ask the learner for their choice.`;

/** The sentence the session read tool's description gains for a listed learner (D2-V). */
export const VOICE_GET_SESSION_HINT =
  "When the learner says or types which option they choose, record it with academy_submit_answer.";

/** A write the transaction did not authorize. It rolls the transaction back, so nothing is written. */
export class WriteNotAuthorized extends Error {
  constructor() {
    super("invalid_token");
    this.name = "WriteNotAuthorized";
    this.code = "invalid_token";
  }
}

/**
 * The `authorizeWrite` hook of one request (R19). It takes the consent lock of the OAuth write path (user, client, the
 * pair's advisory lock, the consent rows), which a concurrent revocation or narrowing of the pair waits for or holds,
 * for the fixed required scopes and never the token's own; then it reads the token row again.
 *
 * Only the database's own answers refuse: the lock function's P0001 (no consent row holds the scopes), and a token row
 * that is not live. Any other failure is a failed read and is thrown as it is: the service answers a lock or statement
 * timeout as `temporarily_unavailable`, never as `invalid_token`.
 *
 * @param {{ resource: string, allowDiscovered?: boolean, allowDynamic?: boolean }} deps the values the bearer verifier was built with
 * @returns {(who: { userId: string, clientId: string, tokenRowId: unknown }) => (tx: any) => Promise<void>}
 */
export function createWriteAuthorizer({ resource, allowDiscovered = false, allowDynamic = false }) {
  return ({ userId, clientId, tokenRowId }) =>
    async (tx) => {
      if (typeof tokenRowId !== "string" || tokenRowId === "") throw new WriteNotAuthorized();
      try {
        await tx.query(`SELECT academy_oauth_lock_consent($1, $2, $3::jsonb)`, [
          userId,
          clientId,
          JSON.stringify(WRITE_REQUIRED_SCOPES),
        ]);
      } catch (err) {
        if (/** @type {any} */ (err)?.code === "P0001") throw new WriteNotAuthorized();
        throw err;
      }
      const live = await tokenRowIsLive(tx, {
        rowId: tokenRowId,
        userId,
        clientId,
        scopes: WRITE_REQUIRED_SCOPES,
        resource,
        allowDiscovered,
        allowDynamic,
      });
      if (!live) throw new WriteNotAuthorized();
    };
}

/**
 * The receipt part of a submit's `gate` hook (R20). The receipt is checked against what the request names: the
 * session, the version it expects, the question's revision, and that question's position in the session. The service
 * then records an answer only when those are the session's current ones, so a recorded answer always had a receipt for
 * exactly the state it was recorded in, while a genuine receipt for a state that has passed still gets the service's
 * own precise refusal (`version_conflict`, `session_finished`). An exact replay is not checked: it writes nothing.
 *
 * @param {object} deps
 * @param {ReturnType<typeof import("./view-receipt.mjs").createViewReceipts>} deps.receipts
 * @param {any} deps.bank
 * @param {() => Date} deps.now
 * @param {{ userId: string, clientId: string }} deps.who
 * @param {any} deps.args the tool's arguments
 * @param {ReturnType<typeof import("./view-receipt.mjs").createViewReceipts>} [deps.voiceReceipts] the model's
 *   receipts (D2-V); without them only a card's receipt is accepted
 * @param {() => void} [deps.onVoice] called when the receipt is the model's
 * @returns {(ctx: { session: any, items: any[], replayed: boolean }) => void}
 */
export function requireReceipt({ receipts, bank, now, who, args, voiceReceipts, onVoice }) {
  return ({ session, items, replayed }) => {
    if (replayed) return;
    const named = items.find((item) => item.questionId === args.questionId);
    const bound =
      named === undefined
        ? undefined
        : {
            userId: who.userId,
            clientId: who.clientId,
            sessionId: session.id,
            sessionVersion: args.expectedSessionVersion,
            position: named.position,
            questionRevision: args.questionRevision,
          };
    if (bound !== undefined && receipts.verify(args.viewReceipt, bound)) return;
    if (bound !== undefined && voiceReceipts !== undefined && voiceReceipts.verify(args.viewReceipt, bound)) {
      // The model's submit (D2-V): an answer the learner named, never a skip.
      if (args.action !== "answer" || typeof args.optionId !== "string") {
        throw new SessionError("invalid_input", { detail: "voice answers only" });
      }
      onVoice?.();
      return;
    }
    throw new SessionError("stale_item", {
      snapshot: projectSnapshot({ session, items, bank, now: now() }),
      detail: "view receipt",
    });
  };
}

/**
 * The feedback an AI host may receive: the named fields of the service's projection and no other, with each source cut
 * to its title and link, each pair once (R24, D3-P). The time of the answer is not one of them: PRIVACY.md names what an app receives
 * after each recorded answer, and the answer's timestamp is not on that list.
 *
 * @param {any} f the `feedback` of a submit
 */
export function projectFeedbackForMcp(f) {
  return {
    position: f.position,
    questionId: f.questionId,
    ...(typeof f.status === "string" ? { status: f.status } : {}),
    ...(typeof f.stem === "string" ? { stem: f.stem } : {}),
    ...(Array.isArray(f.options)
      ? {
          options: f.options.map((/** @type {any} */ o) => ({
            id: o.id,
            text: o.text,
            explanation: o.explanation,
          })),
        }
      : {}),
    ...(typeof f.selectedOptionId === "string" ? { selectedOptionId: f.selectedOptionId } : {}),
    ...(typeof f.correct === "boolean" ? { correct: f.correct } : {}),
    ...(typeof f.correctOptionId === "string" ? { correctOptionId: f.correctOptionId } : {}),
    ...(Array.isArray(f.sources) ? { sources: distinctSources(f.sources) } : {}),
    ...(f.contentChanged === true ? { contentChanged: true } : {}),
  };
}

/**
 * Each source cut to its title and link, once per distinct pair. A question may cite several excerpts of one page;
 * without the excerpt they are the same entry, and the card listed one page three times.
 *
 * @param {any[]} sources
 */
function distinctSources(sources) {
  const seen = new Set();
  const out = [];
  for (const s of sources) {
    const key = JSON.stringify([s?.title, s?.url]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ title: s?.title, url: s?.url });
  }
  return out;
}

const WRITES = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Registers the three tools. `handler` is the one of mcp-tools.mjs, so a write goes through the same guard, refusals,
 * result shape and timing line as a read.
 *
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {object} deps
 * @param {(name: WriteTool, run: (svc: any, userId: string, args: any, hooks: { gate: any, outdated: any },
 *   who: { userId: string, clientId: string, tokenRowId: unknown, voice?: boolean, via?: string },
 *   bank: any) => Promise<any>,
 *   shape: (payload: any) => any, withMeta: boolean) => any} deps.handler
 * @param {WriteDeps} deps.write
 * @param {() => Date} deps.now
 * @param {Record<string, unknown>} deps.meta the tools' `_meta`: app-only, with the scopes of a write
 * @param {Record<string, unknown>} [deps.voiceMeta] the `_meta` of academy_submit_answer when the model may call it
 *   (D2-V): visible to the model and the app. Given only for a server built for a listed learner
 * @param {string} [deps.readTool] the name of the session read tool, for the voice description
 */
export function registerWriteTools(server, { handler, write, now, meta, voiceMeta, readTool = "" }) {
  const voice = write.voiceReceipts !== undefined && voiceMeta !== undefined;
  server.registerTool(
    "academy_start_session",
    {
      title: "Start practice",
      description: "Starts or resumes a practice session. Used by the practice card.",
      annotations: WRITES,
      inputSchema: /** @type {any} */ (WRITE_SCHEMAS.academy_start_session),
      _meta: meta,
    },
    handler(
      "academy_start_session",
      (svc, userId, args, { gate, outdated }, who) =>
        svc.start(userId, args, {
          channel: "mcp",
          hooks: { gate, outdated, authorizeWrite: write.authorize(who), bankFor: write.bankFor },
        }),
      (p) => ({ snapshot: p.snapshot, resumed: p.resumed }),
      true,
    ),
  );
  server.registerTool(
    "academy_submit_answer",
    {
      title: "Submit an answer",
      description: voice
        ? voiceSubmitDescription(readTool)
        : "Records the learner's answer or skip. Used by the practice card.",
      annotations: WRITES,
      inputSchema: /** @type {any} */ (WRITE_SCHEMAS.academy_submit_answer),
      _meta: voice ? voiceMeta : meta,
    },
    handler(
      "academy_submit_answer",
      (svc, userId, args, { gate }, who, bank) => {
        const checkReceipt = requireReceipt({
          receipts: write.receipts,
          bank,
          now,
          who,
          args,
          ...(voice && who.voice === true
            ? {
                voiceReceipts: write.voiceReceipts,
                onVoice: () => {
                  who.via = "voice";
                },
              }
            : {}),
        });
        // The receipt is the gate's: it is no part of the action the service hashes and records.
        const body = { ...args };
        delete body.viewReceipt;
        return svc.submit(userId, body, {
          channel: "mcp",
          hooks: {
            // The content first: a session it refuses is answered with no snapshot, whatever the receipt.
            gate: async (/** @type {any} */ tx, /** @type {any} */ ctx) => {
              await gate(tx, ctx);
              checkReceipt(ctx);
            },
            authorizeWrite: write.authorize(who),
            clientId: who.clientId,
          },
        });
      },
      (p) => ({ feedback: projectFeedbackForMcp(p.feedback), snapshot: p.snapshot, replayed: p.replayed }),
      true,
    ),
  );
  server.registerTool(
    "academy_finish_session",
    {
      title: "End practice",
      description: "Ends a practice session at the learner's request. Used by the practice card.",
      annotations: { ...WRITES, destructiveHint: true },
      inputSchema: /** @type {any} */ (WRITE_SCHEMAS.academy_finish_session),
      _meta: meta,
    },
    handler(
      "academy_finish_session",
      (svc, userId, args, { gate }, who) =>
        svc.finish(userId, args, { channel: "mcp", hooks: { gate, authorizeWrite: write.authorize(who) } }),
      (p) => ({ snapshot: p.snapshot }),
      false,
    ),
  );
}
