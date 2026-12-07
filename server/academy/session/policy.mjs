/**
 * The policy of the practice-session domain (issue #707, slice 1c): pure,
 * synchronous, database-free. Nothing imports it yet, so it changes nothing in
 * production; the store and the service (slice 1d on) call it and add the SQL,
 * the locks and the transactions around it.
 *
 * Three parts, each a function of its arguments and nothing else:
 *
 *   state machine  TRANSITIONS and the decisions built on it: what a submit, a
 *                  finish and a start do to a session, and which typed error
 *                  refuses them, in the order of the design ("Implementation
 *                  clarifications", lines 3, 4, 5, 12, 17, 19, 23). A decision
 *                  returns a value and never throws for anything a request or
 *                  the store can cause: { ok: true, ... } or a refusal
 *                  { ok: false, code, withSnapshot, persistExpiry }.
 *   projection     what a snapshot, a feedback and an item of results may
 *                  contain ("Content change"). Before an answer nothing that
 *                  is a function of the key is built, so no answer key, no
 *                  explanation and no MAC can reach the output.
 *   selection      which eligible questions a start picks (course, optional
 *                  domain, filter), the order of the picks, and the daily caps
 *                  per channel (D7, D12).
 *
 * "Could not observe" is never "observed absent". A request that is malformed
 * is `invalid_input`; stored state that is malformed or was never read (a
 * missing column, an empty item list, `undefined` where `null` means "looked
 * up, nothing there") is `temporarily_unavailable`, also as a thrown
 * SessionPolicyError from the projections. Wrong calls that neither a request
 * nor the store can cause (no clock, no bank, an unknown channel, a random
 * source out of range) throw TypeError.
 *
 * Stored rows come in as the camelCase objects described by the typedefs
 * below; the store maps its columns to them. What the store keeps for itself
 * (locks, ownership, every read and every write, the purge, every SQL
 * statement) is not here: the policy judges what a read returned (a receipt,
 * the active session, the items, the quota rows, the latest attempt per
 * question) and says what the write is. A wrong call, as opposed to a bad
 * request or a bad read, is reported before either is looked at.
 */
import { createHash } from "node:crypto";
import { isAttemptLog } from "../../../shared/progress.mjs";
import { canonicalJson } from "./question-bank.mjs";

// ------------------------------------------------------------------ constants

export const MODES = Object.freeze(["practice", "mock_exam"]);
/** `mock_exam` is reserved until A7 and is refused with `mode_not_available`. */
export const IMPLEMENTED_MODES = Object.freeze(["practice"]);
export const FILTERS = Object.freeze(["remaining", "mistakes", "all"]);
export const CHANNELS = Object.freeze(["web", "mcp"]);
export const FINISH_REASONS = Object.freeze([
  "completed",
  "ended_by_learner",
  "content_unavailable",
  "replaced",
  "expired",
]);
/** `blocked` of a snapshot: items are pending but none is available in this bundle. */
export const BLOCKED = "all_remaining_withdrawn";

export const DEFAULT_SIZE = 10;
/** The bounds of a results page ("Implementation clarifications", line 15); `limit` omitted is the maximum. */
export const RESULTS_LIMIT = Object.freeze({ min: 1, max: 10, default: 10 });
export const MIN_SIZE = 1;
export const MAX_SIZE = 50;

/** New sessions and new items per learner per UTC day, per channel (D12 web, D7 mcp). */
export const DAILY_CAPS = Object.freeze({
  web: Object.freeze({ sessions: 40, items: 1000 }),
  mcp: Object.freeze({ sessions: 20, items: 200 }),
});

/** `expires_at` = last write + 30 days (D9; "Implementation clarifications", line 8). */
export const IDLE_MS = 30 * 24 * 60 * 60 * 1000;

/** The typed errors that carry the caller's snapshot ("Session operations and conflict contract"). */
export const SNAPSHOT_ERROR_CODES = Object.freeze([
  "version_conflict",
  "stale_item",
  "question_unavailable",
  "session_finished",
  "item_already_answered",
]);
/** The typed errors that carry none. */
export const PLAIN_ERROR_CODES = Object.freeze([
  "not_found",
  "invalid_input",
  "unknown_option",
  "mode_not_available",
  "no_eligible_questions",
  "daily_limit_reached",
  "idempotency_conflict",
  "session_busy",
  "temporarily_unavailable",
]);
export const ERROR_CODES = Object.freeze([...SNAPSHOT_ERROR_CODES, ...PLAIN_ERROR_CODES]);

/**
 * The state machine of "State machine" and "Implementation clarifications",
 * line 17, one row per arrow. `from` null is "no session". `when` is the guard
 * over what the action leaves behind (`pending_left`, `no_pending_left`) or
 * over the session (`blocked`, `not_blocked`). `version` is `=1` (a new
 * session), `+1` (every stored change of a session) or `same`. A row with a
 * `refusal` changes nothing and answers with that typed error.
 */
export const TRANSITIONS = Object.freeze(
  [
    { from: null, event: "start", when: null, to: "active", reason: null, version: "=1", refusal: null },
    {
      from: "active",
      event: "submit",
      when: "pending_left",
      to: "active",
      reason: null,
      version: "+1",
      refusal: null,
    },
    {
      from: "active",
      event: "submit",
      when: "no_pending_left",
      to: "finished",
      reason: "completed",
      version: "+1",
      refusal: null,
    },
    {
      from: "active",
      event: "finish",
      when: "blocked",
      to: "finished",
      reason: "content_unavailable",
      version: "+1",
      refusal: null,
    },
    {
      from: "active",
      event: "finish",
      when: "not_blocked",
      to: "finished",
      reason: "ended_by_learner",
      version: "+1",
      refusal: null,
    },
    {
      from: "active",
      event: "replace",
      when: null,
      to: "finished",
      reason: "replaced",
      version: "+1",
      refusal: null,
    },
    {
      from: "active",
      event: "expire",
      when: null,
      to: "finished",
      reason: "expired",
      version: "+1",
      refusal: null,
    },
    {
      from: "finished",
      event: "submit",
      when: null,
      to: null,
      reason: null,
      version: "same",
      refusal: "session_finished",
    },
    {
      from: "finished",
      event: "finish",
      when: null,
      to: null,
      reason: null,
      version: "same",
      refusal: "session_finished",
    },
    {
      from: "finished",
      event: "replace",
      when: null,
      to: null,
      reason: null,
      version: "same",
      refusal: "session_finished",
    },
  ].map((row) => Object.freeze(row)),
);

// -------------------------------------------------------------------- helpers

/**
 * Thrown for what the store handed over and the policy cannot read (code
 * `temporarily_unavailable`), and by a projection asked about a mode this
 * release does not implement (code `mode_not_available`). The decisions turn
 * it into a refusal; the projections let it out.
 */
export class SessionPolicyError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = "SessionPolicyError";
    this.code = code;
  }
}

/** @param {string} what */
const unreadable = (what) =>
  new SessionPolicyError("temporarily_unavailable", `stored state unreadable: ${what}`);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
const isUuid = (v) => typeof v === "string" && UUID_PATTERN.test(v);
const isDate = (v) => v instanceof Date && Number.isFinite(v.getTime());
const isCount = (v) => Number.isInteger(v) && v >= 0;
const isNullOr = (v, test) => v === null || test(v);
/** An attempt time as `isAttemptLog` of shared/progress.mjs reads it: a Date or a string, and a finite time. */
const isAttemptTime = (v) =>
  (typeof v === "string" || v instanceof Date) && Number.isFinite(new Date(v).getTime());

/**
 * @typedef {object} Refusal
 * @property {false} ok
 * @property {string} code a member of ERROR_CODES
 * @property {boolean} withSnapshot the answer carries the caller's snapshot
 * @property {boolean} persistExpiry the caller stored an expiry of this session: the stored `active`
 *   row is past `expires_at` and the write that refuses the request must also store it
 * @property {string} [detail] the offending field or the unreadable value, for logs and tests; never sent
 */

/**
 * @param {string} code
 * @param {{ persistExpiry?: boolean, detail?: string }} [options]
 * @returns {Refusal}
 */
function refuse(code, { persistExpiry = false, detail } = {}) {
  if (!ERROR_CODES.includes(code)) throw new TypeError(`unknown error code ${code}`);
  /** @type {Refusal} */
  const refusal = { ok: false, code, withSnapshot: SNAPSHOT_ERROR_CODES.includes(code), persistExpiry };
  if (detail !== undefined) refusal.detail = detail;
  return refusal;
}

/**
 * What a decision, a check or a validation returns: a refusal, or an `ok: true`
 * with the fields that its own doc comment lists. Kept loose on purpose: the
 * checker cannot narrow a union on a boolean without strictNullChecks.
 *
 * @typedef {{ ok: boolean, code?: string, withSnapshot?: boolean, persistExpiry?: boolean, detail?: string, [field: string]: any }} Decision
 */

/** @param {string} detail */
const invalid = (detail) => refuse("invalid_input", { detail });

/**
 * Runs one decision. A SessionPolicyError inside it is the answer, not a crash.
 *
 * @template T
 * @param {() => T} run
 * @returns {T | Refusal}
 */
function decide(run) {
  try {
    return run();
  } catch (err) {
    if (err instanceof SessionPolicyError) return refuse(err.code, { detail: err.message });
    throw err;
  }
}

/** @param {Date} now */
function assertNow(now) {
  if (!isDate(now)) throw new TypeError("now must be a valid Date");
  return now;
}

/** @typedef {ReturnType<typeof import("./question-bank.mjs").loadQuestionBank>} QuestionBank */

/** @param {QuestionBank} bank */
function assertBank(bank) {
  for (const method of ["getCourse", "listQuestions", "getQuestion", "isUnchanged"]) {
    if (typeof bank?.[method] !== "function") throw new TypeError(`bank.${method} is missing`);
  }
  return bank;
}

/** @param {string} channel */
function assertChannel(channel) {
  if (!CHANNELS.includes(channel)) throw new TypeError(`unknown channel ${channel}`);
  return channel;
}

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

// ----------------------------------------------------------- time and quotas

/** The `expires_at` that a write at `now` stores (answer, skip, creation). Compute it here, not in SQL. */
export const nextExpiry = (/** @type {Date} */ now) => new Date(assertNow(now).getTime() + IDLE_MS);

/** The UTC day a quota row is keyed by, `YYYY-MM-DD`. */
export const utcDay = (/** @type {Date} */ now) => assertNow(now).toISOString().slice(0, 10);

// -------------------------------------------------------------- stored state

/**
 * @typedef {object} SessionRow
 * @property {string} id
 * @property {"practice" | "mock_exam"} mode
 * @property {string} courseId
 * @property {string | null} domainId
 * @property {"remaining" | "mistakes" | "all"} filter
 * @property {"active" | "finished"} status
 * @property {string | null} finishedReason
 * @property {number} version
 * @property {Date} expiresAt
 * @property {Date | null} finishedAt
 * @property {number | null} scoreCorrect
 * @property {number | null} scoreDenominator
 * @property {number | null} withdrawnCount
 */

/**
 * @typedef {object} ItemRow
 * @property {number} position
 * @property {string} questionId
 * @property {string} questionRevision
 * @property {string} contentMac
 * @property {string[]} optionOrder
 * @property {string | null} selectedOptionId
 * @property {boolean | null} correct
 * @property {Date | string | null} attemptedAt the `attempted_at` of the item's attempt, passed through as
 *   `GET /api/attempts` passes it; null unless answered
 * @property {Date | null} skippedAt
 * @property {string | null} actionKey
 * @property {string | null} actionHash
 */

/** @typedef {ItemRow & { state: "answered" | "skipped" | "pending" }} Item */

/**
 * The stored mode, which is read before anything else of the row: a row of a
 * mode this release does not implement is refused whatever else it holds.
 *
 * @param {any} session
 */
function readMode(session) {
  if (!isObject(session) || !MODES.includes(session.mode)) throw unreadable("session mode");
  return /** @type {"practice" | "mock_exam"} */ (session.mode);
}

/**
 * The columns of `academy_session` as the DDL ties them together (the checks
 * of "Data model"): finished and its reason, time and three score columns go
 * together.
 *
 * @param {any} s
 * @returns {SessionRow}
 */
function readSession(s) {
  readMode(s);
  if (!isNonEmptyString(s.id)) throw unreadable("session id");
  if (!isNonEmptyString(s.courseId)) throw unreadable("session course");
  if (!isNullOr(s.domainId, isNonEmptyString)) throw unreadable("session domain");
  if (!FILTERS.includes(s.filter)) throw unreadable("session filter");
  if (s.status !== "active" && s.status !== "finished") throw unreadable("session status");
  if (!Number.isInteger(s.version) || s.version < 1) throw unreadable("session version");
  if (!isDate(s.expiresAt)) throw unreadable("session expiry");
  const finished = s.status === "finished";
  const all = [s.finishedReason, s.finishedAt, s.scoreCorrect, s.scoreDenominator, s.withdrawnCount];
  if (all.some((v) => v === undefined)) throw unreadable("session finish columns");
  if (all.some((v) => (v !== null) !== finished))
    throw unreadable("session finish columns do not match status");
  if (finished) {
    if (!FINISH_REASONS.includes(s.finishedReason)) throw unreadable("session finish reason");
    if (!isDate(s.finishedAt)) throw unreadable("session finish time");
    if (![s.scoreCorrect, s.scoreDenominator, s.withdrawnCount].every(isCount))
      throw unreadable("session score");
    if (s.scoreCorrect > s.scoreDenominator) throw unreadable("session score above its denominator");
  }
  return s;
}

/**
 * The session row that a request names, after the store's ownership check:
 * the stored mode first (a mode this release does not implement is refused
 * with nothing else read), then the id the request named, then the whole row.
 * Returns a refusal or the row.
 *
 * @param {any} session
 * @param {string} requestedId
 * @returns {Refusal | SessionRow}
 */
function readNamedSession(session, requestedId) {
  readMode(session);
  if (!isNonEmptyString(session.id)) throw unreadable("session id");
  if (session.id.toLowerCase() !== requestedId) return refuse("not_found");
  const modeCheck = checkModeImplemented(session.mode);
  if (!modeCheck.ok) return /** @type {Refusal} */ (modeCheck);
  return readSession(session);
}

/**
 * One item row. A column that is `undefined` was not read, and is not the
 * same as `null`.
 *
 * @param {any} raw
 * @returns {Item}
 */
function readItem(raw) {
  if (!isObject(raw)) throw unreadable("item");
  const i = raw;
  if (!isCount(i.position)) throw unreadable("item position");
  if (!isNonEmptyString(i.questionId)) throw unreadable("item question id");
  if (!isNonEmptyString(i.questionRevision) || !isNonEmptyString(i.contentMac))
    throw unreadable("item revision");
  const order = i.optionOrder;
  if (
    !Array.isArray(order) ||
    order.length === 0 ||
    !order.every(isNonEmptyString) ||
    new Set(order).size !== order.length
  ) {
    throw unreadable("item option order");
  }
  if (!isNullOr(i.selectedOptionId, isNonEmptyString)) throw unreadable("item selection");
  if (!isNullOr(i.correct, (v) => typeof v === "boolean")) throw unreadable("item outcome");
  if (!isNullOr(i.skippedAt, isDate)) throw unreadable("item skip time");
  if (!isNullOr(i.attemptedAt, isAttemptTime)) throw unreadable("item attempt time");
  if (!isNullOr(i.actionKey, isUuid)) throw unreadable("item action key");
  if (!isNullOr(i.actionHash, (v) => typeof v === "string" && HEX64_PATTERN.test(v))) {
    throw unreadable("item action hash");
  }
  if ((i.actionKey === null) !== (i.actionHash === null)) throw unreadable("item action key and hash");

  /** @type {Item["state"]} */
  let state;
  if (i.selectedOptionId !== null) {
    state = "answered";
    if (!order.includes(i.selectedOptionId)) throw unreadable("item selection is not one of its options");
    if (i.correct === null || i.attemptedAt === null || i.skippedAt !== null)
      throw unreadable("answered item");
  } else if (i.skippedAt !== null) {
    state = "skipped";
    if (i.correct !== null || i.attemptedAt !== null) throw unreadable("skipped item");
  } else {
    state = "pending";
    if (i.correct !== null || i.attemptedAt !== null || i.actionKey !== null)
      throw unreadable("pending item");
  }
  return { ...i, state };
}

/**
 * The items of one session, in position order. An empty list is not "a
 * session with no items", it is a read that returned nothing.
 *
 * @param {any} items
 * @returns {Item[]}
 */
function readItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw unreadable("items");
  const read = items.map(readItem).sort((a, b) => a.position - b.position);
  for (let n = 1; n < read.length; n += 1) {
    if (read[n].position === read[n - 1].position) throw unreadable("item position repeated");
  }
  if (new Set(read.map((i) => i.questionId)).size !== read.length) throw unreadable("question repeated");
  return read;
}

/**
 * An item is available when its question is eligible in this pod's bundle and
 * both the public revision and the keyed MAC still match (question-bank.mjs).
 *
 * @param {Item} item
 * @param {QuestionBank} bank
 */
const isAvailable = (item, bank) => bank.isUnchanged(item.questionId, item.questionRevision, item.contentMac);

/**
 * @param {Item[]} items in position order
 * @param {QuestionBank} bank
 */
function tally(items, bank) {
  let answered = 0;
  let correct = 0;
  let skipped = 0;
  let pending = 0;
  let available = 0;
  let withdrawn = 0;
  /** @type {Item | null} */
  let current = null;
  for (const item of items) {
    if (item.state === "answered") {
      answered += 1;
      if (item.correct) correct += 1;
    } else if (item.state === "skipped") {
      skipped += 1;
    } else {
      pending += 1;
      if (isAvailable(item, bank)) {
        available += 1;
        current ??= item;
      } else {
        withdrawn += 1;
      }
    }
  }
  return {
    total: items.length,
    answered,
    correct,
    skipped,
    pending,
    available,
    withdrawn,
    current,
    blocked: pending > 0 && available === 0,
  };
}

/**
 * A session stored `active` has a pending item: the write that answers or
 * skips the last one finishes it in the same statement. Nothing pending on
 * an active row is a row that could not be read, not a finished session.
 *
 * @param {Item[]} items in position order
 * @param {QuestionBank} bank
 */
function assertHasPending(items, bank) {
  if (tally(items, bank).pending === 0) throw unreadable("an active session with no pending item");
}

/**
 * The status a reader reports ("State machine", "Implementation clarifications",
 * line 20): a row stored `active` whose `expires_at` has passed is reported
 * finished as expired and nothing is written. Past means strictly after.
 *
 * @param {SessionRow} session
 * @param {Date} now
 * @returns {{ status: "active" | "finished", finishedReason: string | null, stored: boolean }}
 */
export function effectiveState(session, now) {
  assertNow(now);
  const s = readSession(session);
  if (s.status === "finished") return { status: "finished", finishedReason: s.finishedReason, stored: true };
  if (now.getTime() > s.expiresAt.getTime())
    return { status: "finished", finishedReason: "expired", stored: false };
  return { status: "active", finishedReason: null, stored: true };
}

/** True when the row is stored `active` and past `expires_at`: the next write persists `finished(expired)`. */
export const isExpired = (/** @type {SessionRow} */ session, /** @type {Date} */ now) =>
  !effectiveState(session, now).stored;

// ------------------------------------------------------------- state machine

/**
 * The row of TRANSITIONS for an event, or the refusal of a finished session.
 *
 * @param {"active" | "finished" | null} from
 * @param {string} event
 * @param {{ pendingLeft?: boolean, blocked?: boolean }} [facts]
 */
export function nextState(from, event, facts = {}) {
  const rows = TRANSITIONS.filter((row) => row.from === from && row.event === event);
  if (rows.length === 0) throw new RangeError(`no transition from ${from} on ${event}`);
  const row = rows.find((candidate) => {
    switch (candidate.when) {
      case null:
        return true;
      case "pending_left":
        return facts.pendingLeft === true;
      case "no_pending_left":
        return facts.pendingLeft === false;
      case "blocked":
        return facts.blocked === true;
      case "not_blocked":
        return facts.blocked === false;
    }
  });
  if (!row) throw new TypeError(`transition from ${from} on ${event} needs its guard facts`);
  return row;
}

/**
 * The version that a write stores. A `same` row of TRANSITIONS is a refusal, which writes nothing,
 * so it has no version to apply.
 *
 * @param {string} rule a `version` of TRANSITIONS
 * @param {number | null} version
 */
function versionAfter(rule, version) {
  if (rule === "=1") return 1;
  if (rule === "+1" && version !== null) return version + 1;
  throw new TypeError(`cannot apply version rule ${rule}`);
}

/**
 * @typedef {object} SessionAfter what the write that ends or advances a session stores
 * @property {"active" | "finished"} status
 * @property {string | null} finishedReason
 * @property {number} version
 * @property {Date} expiresAt
 * @property {Date | null} finishedAt
 * @property {{ correct: number, denominator: number, withdrawn: number } | null} score
 */

/**
 * The columns an accepted write sets, from the row of the table. The statement
 * that sets `status='finished'` writes the finish time and the three score
 * columns, whatever the reason ([AM-12]). The score is stored once: the
 * denominator is the items not withdrawn at that moment, so answered items
 * always count, and the withdrawn count is the pending items that are not
 * available in the serving bundle ("Implementation clarifications", line 20, 23).
 *
 * @param {SessionRow} session
 * @param {Item[]} items the items as the write leaves them
 * @param {QuestionBank} bank
 * @param {Date} now
 * @param {string} event
 * @param {{ pendingLeft?: boolean, blocked?: boolean }} facts
 * @returns {SessionAfter}
 */
function sessionAfter(session, items, bank, now, event, facts) {
  const row = nextState("active", event, facts);
  const k = tally(items, bank);
  const finished = row.to === "finished";
  return {
    status: /** @type {"active" | "finished"} */ (row.to),
    finishedReason: row.reason,
    version: versionAfter(row.version, session.version),
    // Only an accepted answer or skip is a write that moves it; finish and replace end the session.
    expiresAt: event === "submit" ? nextExpiry(now) : new Date(session.expiresAt.getTime()),
    finishedAt: finished ? new Date(now.getTime()) : null,
    score: finished
      ? { correct: k.correct, denominator: k.total - k.withdrawn, withdrawn: k.withdrawn }
      : null,
  };
}

/**
 * What ending an active session writes, for the paths that are not a submit:
 * `finish` (reason `content_unavailable` when the session is blocked, else
 * `ended_by_learner`), `replace` (reason `replaced`) and `expire` (the
 * expiry that the next write persists, however late). `expire` is only for a
 * row that is past `expires_at`, and the others only for one that is not.
 *
 * @param {object} args
 * @param {SessionRow} args.session
 * @param {ItemRow[]} args.items
 * @param {QuestionBank} args.bank
 * @param {Date} args.now
 * @param {"finish" | "replace" | "expire"} args.event
 * @returns {SessionAfter}
 */
export function finishEffect({ session, items, bank, now, event }) {
  assertBank(bank);
  assertNow(now);
  if (!["finish", "replace", "expire"].includes(event))
    throw new TypeError(`cannot end a session by ${event}`);
  const s = readSession(session);
  if (s.status !== "active") throw new TypeError("a finished session has no further transition");
  if (isExpired(s, now) !== (event === "expire")) {
    throw new TypeError(event === "expire" ? "the session has not expired" : "the session has expired");
  }
  const read = readItems(items);
  assertHasPending(read, bank);
  return sessionAfter(s, read, bank, now, event, { blocked: tally(read, bank).blocked });
}

// --------------------------------------------------------- request validation

/**
 * Input validation judges shape only ("Implementation clarifications", line 3,
 * 5, 19). A violation is `invalid_input`; what is not a shape question (an
 * unknown option, a size out of bounds, an unknown course) is judged later.
 * Fields that are not listed are ignored. UUIDs are returned lower-case, as
 * the database stores them, so a key sent in two cases is one key.
 *
 * @param {any} raw
 * @returns {Decision} a refusal, or { ok: true, request: { sessionId, expectedSessionVersion, questionId,
 *   questionRevision, action, optionId (null for a skip), idempotencyKey } }
 */
export function validateSubmit(raw) {
  if (!isObject(raw)) return invalid("body");
  if (!isUuid(raw.sessionId)) return invalid("sessionId");
  if (!Number.isInteger(raw.expectedSessionVersion)) return invalid("expectedSessionVersion");
  if (!isNonEmptyString(raw.questionId)) return invalid("questionId");
  if (!isNonEmptyString(raw.questionRevision)) return invalid("questionRevision");
  if (raw.action !== "answer" && raw.action !== "skip") return invalid("action");
  // With `answer` an option id is required; with `skip` it is absent or null, which are one payload.
  if (raw.action === "answer" && !isNonEmptyString(raw.optionId)) return invalid("optionId");
  if (raw.action === "skip" && raw.optionId !== undefined && raw.optionId !== null)
    return invalid("optionId");
  if (!isUuid(raw.idempotencyKey)) return invalid("idempotencyKey");
  return {
    ok: true,
    request: {
      sessionId: raw.sessionId.toLowerCase(),
      expectedSessionVersion: raw.expectedSessionVersion,
      questionId: raw.questionId,
      questionRevision: raw.questionRevision,
      action: raw.action,
      optionId: raw.action === "answer" ? raw.optionId : null,
      idempotencyKey: raw.idempotencyKey.toLowerCase(),
    },
  };
}

/**
 * Finish takes the session id and the expected version and no reason: the
 * server decides it, and a `reason` that is sent is not read.
 *
 * @param {any} raw
 * @returns {Decision} a refusal, or { ok: true, request: { sessionId, expectedSessionVersion } }
 */
export function validateFinish(raw) {
  if (!isObject(raw)) return invalid("body");
  if (!isUuid(raw.sessionId)) return invalid("sessionId");
  if (!Number.isInteger(raw.expectedSessionVersion)) return invalid("expectedSessionVersion");
  return {
    ok: true,
    request: { sessionId: raw.sessionId.toLowerCase(), expectedSessionVersion: raw.expectedSessionVersion },
  };
}

/**
 * `get` takes exactly one of `sessionId` or `courseId`; `mode` (default
 * `practice`) belongs to the lookup by `courseId` only, and a `mode` sent with
 * `sessionId` is `invalid_input`, like sending both ids ("Session operations
 * and conflict contract"; "Implementation clarifications", line 20). A `mode`
 * that is `mock_exam` is valid here and is refused later, first, by
 * `checkModeImplemented`.
 *
 * @param {any} raw
 * @returns {Decision} a refusal, or { ok: true, request: { sessionId } | { courseId, mode } }
 */
export function validateGet(raw) {
  if (!isObject(raw)) return invalid("body");
  const bySession = raw.sessionId !== undefined;
  const byCourse = raw.courseId !== undefined;
  if (bySession === byCourse) return invalid(bySession ? "sessionId and courseId" : "sessionId or courseId");
  if (bySession) {
    if (!isUuid(raw.sessionId)) return invalid("sessionId");
    if (raw.mode !== undefined) return invalid("mode");
    return { ok: true, request: { sessionId: raw.sessionId.toLowerCase() } };
  }
  if (!isNonEmptyString(raw.courseId)) return invalid("courseId");
  const mode = raw.mode === undefined ? "practice" : raw.mode;
  if (!MODES.includes(mode)) return invalid("mode");
  return { ok: true, request: { courseId: raw.courseId, mode } };
}

/**
 * Results take a session id and an optional position `cursor` (an integer
 * from 0, default 0) and `limit` (an integer 1 to 10, default 10); a value
 * outside the bounds, or one that is not an integer, is `invalid_input`
 * ("Implementation clarifications", line 15). A `null` is not "omitted".
 *
 * @param {any} raw
 * @returns {Decision} a refusal, or { ok: true, request: { sessionId, cursor, limit } }
 */
export function validateResults(raw) {
  if (!isObject(raw)) return invalid("body");
  if (!isUuid(raw.sessionId)) return invalid("sessionId");
  const cursor = raw.cursor === undefined ? 0 : raw.cursor;
  if (!isCount(cursor)) return invalid("cursor");
  const limit = raw.limit === undefined ? RESULTS_LIMIT.default : raw.limit;
  if (!Number.isInteger(limit) || limit < RESULTS_LIMIT.min || limit > RESULTS_LIMIT.max)
    return invalid("limit");
  return { ok: true, request: { sessionId: raw.sessionId.toLowerCase(), cursor, limit } };
}

/**
 * @typedef {object} StartRequest a start with its defaults filled in
 * @property {string} idempotencyKey
 * @property {string} courseId
 * @property {"practice" | "mock_exam"} mode
 * @property {"remaining" | "mistakes" | "all"} filter
 * @property {number} size an integer; its bounds are a later check (`checkSize`)
 * @property {string | null} domainId
 * @property {{ sessionId: string, expectedSessionVersion: number } | null} replace
 */

/**
 * @param {any} raw
 * @returns {Decision} a refusal, or { ok: true, request: StartRequest }
 */
export function validateStart(raw) {
  if (!isObject(raw)) return invalid("body");
  if (!isUuid(raw.idempotencyKey)) return invalid("idempotencyKey");
  if (!isNonEmptyString(raw.courseId)) return invalid("courseId");
  const mode = raw.mode === undefined ? "practice" : raw.mode;
  if (!MODES.includes(mode)) return invalid("mode");
  const filter = raw.filter === undefined ? "remaining" : raw.filter;
  if (!FILTERS.includes(filter)) return invalid("filter");
  const size = raw.size === undefined ? DEFAULT_SIZE : raw.size;
  if (!Number.isInteger(size)) return invalid("size");
  const domainId = raw.domainId === undefined ? null : raw.domainId;
  if (!isNullOr(domainId, isNonEmptyString)) return invalid("domainId");
  /** @type {StartRequest["replace"]} */
  let replace = null;
  if (raw.replace !== undefined && raw.replace !== null) {
    if (!isObject(raw.replace) || !isUuid(raw.replace.sessionId)) return invalid("replace.sessionId");
    if (!Number.isInteger(raw.replace.expectedSessionVersion))
      return invalid("replace.expectedSessionVersion");
    replace = {
      sessionId: raw.replace.sessionId.toLowerCase(),
      expectedSessionVersion: raw.replace.expectedSessionVersion,
    };
  }
  return {
    ok: true,
    request: {
      idempotencyKey: raw.idempotencyKey.toLowerCase(),
      courseId: raw.courseId,
      mode,
      filter,
      size,
      domainId,
      replace,
    },
  };
}

/**
 * A mode this release does not implement (`mock_exam`) is refused with
 * `mode_not_available`, right after input validation and before anything is read.
 *
 * @param {string} mode
 * @returns {Decision} { ok: true } or a refusal
 */
export function checkModeImplemented(mode) {
  return IMPLEMENTED_MODES.includes(mode) ? { ok: true } : refuse("mode_not_available");
}

/**
 * A size outside 1 to 50 is refused, not clamped ("Implementation clarifications", line 19).
 *
 * @param {number} size
 * @returns {Decision} { ok: true } or a refusal
 */
export function checkSize(size) {
  return Number.isInteger(size) && size >= MIN_SIZE && size <= MAX_SIZE ? { ok: true } : invalid("size");
}

// ---------------------------------------------------------------- idempotency

/**
 * The hash of a submit: SHA-256 of the canonical JSON of the payload without
 * the key and the receipt ("Web write transaction", step 6; line 10).
 *
 * @param {{ sessionId: string, expectedSessionVersion: number, questionId: string, questionRevision: string,
 *   action: string, optionId: string | null }} request a request that validateSubmit returned
 */
export function actionHash(request) {
  return sha256Hex(
    canonicalJson({
      sessionId: request.sessionId,
      expectedSessionVersion: request.expectedSessionVersion,
      questionId: request.questionId,
      questionRevision: request.questionRevision,
      action: request.action,
      optionId: request.optionId ?? null,
    }),
  );
}

/**
 * The hash of a start, defaults filled in, key excluded.
 *
 * @param {StartRequest} request a request that validateStart returned
 */
export function startHash(request) {
  return sha256Hex(
    canonicalJson({
      courseId: request.courseId,
      mode: request.mode,
      filter: request.filter,
      size: request.size,
      domainId: request.domainId ?? null,
      replace:
        request.replace === null || request.replace === undefined
          ? null
          : {
              sessionId: request.replace.sessionId,
              expectedSessionVersion: request.replace.expectedSessionVersion,
            },
    }),
  );
}

/**
 * A key that has a receipt: the same hash is a replay of the recorded result,
 * another hash is `idempotency_conflict`. A stored hash that is not a SHA-256
 * is a receipt that could not be read, not a receipt that differs.
 *
 * @param {unknown} storedHash
 * @param {string} hash
 * @returns {Decision} { ok: true, replayed: true } or a refusal
 */
export function replayVerdict(storedHash, hash) {
  if (typeof hash !== "string" || !HEX64_PATTERN.test(hash))
    throw new TypeError("hash must be a SHA-256 hex");
  if (typeof storedHash !== "string" || !HEX64_PATTERN.test(storedHash)) {
    return refuse("temporarily_unavailable", { detail: "stored hash" });
  }
  return storedHash === hash ? { ok: true, replayed: true } : refuse("idempotency_conflict");
}

// --------------------------------------------------------------------- submit

/**
 * "The item checks" of "Implementation clarifications", line 4, once the
 * version has matched: what `questionId` names decides which of three codes.
 *
 * @param {Item[]} items
 * @param {QuestionBank} bank
 * @param {string} questionId
 * @param {string} questionRevision
 * @returns {{ code: string } | { item: Item }}
 */
function classifyNamedItem(items, bank, questionId, questionRevision) {
  const named = items.find((i) => i.questionId === questionId);
  if (!named) return { code: "stale_item" };
  if (named.state === "answered") return { code: "item_already_answered" };
  if (named.state === "skipped") return { code: "stale_item" };
  if (!isAvailable(named, bank)) return { code: "question_unavailable" };
  if (tally(items, bank).current !== named) return { code: "stale_item" };
  if (questionRevision !== named.questionRevision) return { code: "stale_item" };
  return { item: named };
}

/**
 * A submit, once the store has locked the learner and found the session of
 * its owner (`not_found` is the store's). The first check that fails decides:
 * input, stored mode, replay by key, finished or expired, version, the item,
 * the option ("Implementation clarifications", line 3). A row stored active
 * with nothing pending is a read that went wrong, as for a finish.
 *
 * @param {object} args
 * @param {SessionRow} args.session
 * @param {ItemRow[]} args.items every item of the session
 * @param {any} args.request the body as the client sent it
 * @param {QuestionBank} args.bank
 * @param {Date} args.now
 * @returns {Decision} a refusal; { ok: true, replayed: true, persistExpiry: false, item } for a key already
 *   recorded here; or { ok: true, replayed: false, request, effect: { action, position, questionId,
 *   selectedOptionId, correct, attempt (null for a skip), actionKey, actionHash, session: SessionAfter } }
 */
export function decideSubmit({ session, items, request, bank, now }) {
  assertBank(bank);
  assertNow(now);
  return decide(() => {
    const checked = validateSubmit(request);
    if (!checked.ok) return checked;
    const req = checked.request;

    // The row is the one the request names, and of a mode this release implements.
    const s = readNamedSession(session, req.sessionId);
    if ("ok" in s) return s;
    const read = readItems(items);

    // Replay comes before every state check, so a repeated key still gets its recorded result.
    const replayed = read.find(
      (i) => i.actionKey !== null && i.actionKey.toLowerCase() === req.idempotencyKey,
    );
    if (replayed) {
      const verdict = replayVerdict(replayed.actionHash, actionHash(req));
      return verdict.ok ? { ok: true, replayed: true, persistExpiry: false, item: replayed } : verdict;
    }

    const state = effectiveState(s, now);
    // As in decideFinish: a row stored active with nothing pending was not read right, whatever the item
    // named and whether or not it has expired (the expiry that is stored needs a pending item to score).
    // A row stored finished has none left, which is the ordinary end of a session.
    if (s.status === "active") assertHasPending(read, bank);
    if (state.status === "finished") return refuse("session_finished", { persistExpiry: !state.stored });
    if (req.expectedSessionVersion !== s.version) return refuse("version_conflict");

    const named = classifyNamedItem(read, bank, req.questionId, req.questionRevision);
    if ("code" in named) return refuse(named.code);

    // The option is the last check alone. What the learner was shown is the stored order, so it must be
    // a permutation of the options graded against, as for every projection: one unreadable row is
    // unreadable for a read and for a write.
    const question = bank.getQuestion(named.item.questionId)?.question;
    if (!question) throw unreadable("an available item has no question");
    const options = optionsById(question, named.item);
    /** @type {boolean | null} */
    let correct = null;
    if (req.action === "answer") {
      const option = options.get(req.optionId);
      if (!option) return refuse("unknown_option");
      correct = option.correct;
    }

    const after = read.map((i) =>
      i === named.item
        ? {
            ...i,
            state: /** @type {"answered" | "skipped"} */ (req.action === "answer" ? "answered" : "skipped"),
            selectedOptionId: req.optionId,
            correct,
          }
        : i,
    );
    const pendingLeft = tally(after, bank).pending > 0;
    return {
      ok: true,
      replayed: false,
      persistExpiry: false,
      request: req,
      effect: {
        action: req.action,
        position: named.item.position,
        questionId: named.item.questionId,
        selectedOptionId: req.optionId,
        correct,
        // What the store inserts for an answer; a skip writes no attempt.
        attempt:
          req.action === "answer"
            ? { questionId: named.item.questionId, domain: bankDomain(bank, named.item), correct }
            : null,
        actionKey: req.idempotencyKey,
        actionHash: actionHash(req),
        session: sessionAfter(s, after, bank, now, "submit", { pendingLeft }),
      },
    };
  });
}

/**
 * @param {QuestionBank} bank
 * @param {Item} item
 */
function bankDomain(bank, item) {
  const entry = bank.getQuestion(item.questionId);
  if (!entry) throw unreadable("an available item has no question");
  return entry.domain;
}

// --------------------------------------------------------------------- finish

/**
 * A finish, after the store's lock and ownership check: input, stored mode,
 * finished or expired, version ("Implementation clarifications", line 5). The
 * reason is the server's: `content_unavailable` when the session is blocked,
 * `ended_by_learner` otherwise.
 *
 * @param {object} args
 * @param {SessionRow} args.session
 * @param {ItemRow[]} args.items
 * @param {any} args.request
 * @param {QuestionBank} args.bank
 * @param {Date} args.now
 * @returns {Decision} a refusal, or { ok: true, persistExpiry: false, request, effect: { session: SessionAfter } }
 */
export function decideFinish({ session, items, request, bank, now }) {
  assertBank(bank);
  assertNow(now);
  return decide(() => {
    const checked = validateFinish(request);
    if (!checked.ok) return checked;
    const req = checked.request;

    const s = readNamedSession(session, req.sessionId);
    if ("ok" in s) return s;
    const read = readItems(items);

    const state = effectiveState(s, now);
    // A row stored active has a pending item, expired or not; one stored finished may have none left.
    if (s.status === "active") assertHasPending(read, bank);
    if (state.status === "finished") return refuse("session_finished", { persistExpiry: !state.stored });
    if (req.expectedSessionVersion !== s.version) return refuse("version_conflict");

    return {
      ok: true,
      persistExpiry: false,
      request: req,
      effect: { session: sessionAfter(s, read, bank, now, "finish", { blocked: tally(read, bank).blocked }) },
    };
  });
}

// ---------------------------------------------------------------------- start

/**
 * The decisions of a start that concern the key's receipt, the learner's
 * active session and `replace`, in the order of "Implementation clarifications",
 * lines 12, 13 and 19: input, mode, the receipt of the key (a replay, or
 * `idempotency_conflict`, whatever the size says), size, the active session (an
 * expired one is stored first), then `replace` or the resumed session. A
 * refusal after the expiry was found carries `persistExpiry`: the transaction
 * commits the expiry and creates nothing. The checks that only apply when a
 * session is created come from `planNewSession`, which is handed the same
 * flag and echoes it on its own refusals.
 *
 * `receipt`, `active` and `target` are what the store read with the row lock:
 * `null` is "looked up, there is none", `undefined` is "not read" and is
 * refused. The receipt is the hash stored with the key (`start_hash`); it is
 * the store's to find, and it is judged here so that no size check can come
 * before it.
 *
 * @param {object} args
 * @param {any} args.request the body as the client sent it
 * @param {{ hash: string } | null} args.receipt the receipt of the request's key, or null when there is none
 * @param {SessionRow | null} args.active the learner's active session of the course and mode
 * @param {SessionRow | null} [args.target] the session that `replace` names; read only when `replace` is sent
 * @param {Date} args.now
 * @returns {Decision} a refusal (`persistExpiry` set when the expired active session must be stored), or
 *   { ok: true, kind: "replay", persistExpiry: false, request } for a key whose receipt has this payload, or
 *   { ok: true, kind: "resume", session, request } for the active session that is returned as it is, or
 *   { ok: true, kind: "create", persistExpiry, replaces (the id that the new session replaces, or null), request }
 */
export function decideStart({ request, receipt, active, target, now }) {
  assertNow(now);
  return decide(() => {
    const checked = validateStart(request);
    if (!checked.ok) return checked;
    const req = checked.request;
    const modeCheck = checkModeImplemented(req.mode);
    if (!modeCheck.ok) return modeCheck;

    // A key that has a receipt is a replay or a conflict, a size out of bounds included.
    if (receipt === undefined) throw unreadable("the receipt of the start key was not read");
    if (receipt !== null) {
      if (!isObject(receipt)) throw unreadable("receipt");
      const verdict = replayVerdict(receipt.hash, startHash(req));
      return verdict.ok ? { ok: true, kind: "replay", persistExpiry: false, request: req } : verdict;
    }
    const sizeCheck = checkSize(req.size);
    if (!sizeCheck.ok) return sizeCheck;

    if (active === undefined) throw unreadable("the active session was not read");
    /** @type {SessionRow | null} */
    let current = null;
    let persistExpiry = false;
    if (active !== null) {
      current = readSession(active);
      if (current.mode !== req.mode || current.courseId !== req.courseId || current.status !== "active") {
        throw unreadable("the active session is not the learner's active session of this course and mode");
      }
      persistExpiry = isExpired(current, now);
    }

    if (req.replace !== null) {
      if (target === undefined) throw unreadable("the session to replace was not read");
      if (target === null) return refuse("not_found", { persistExpiry });
      // Like every named session: the id, the stored mode, then the course, finished, the version.
      const mode = readMode(target);
      if (!isNonEmptyString(target.id)) throw unreadable("session id");
      if (target.id.toLowerCase() !== req.replace.sessionId) return refuse("not_found", { persistExpiry });
      const targetModeCheck = checkModeImplemented(mode);
      if (!targetModeCheck.ok) return { ...targetModeCheck, persistExpiry };
      const t = readSession(target);
      if (t.courseId !== req.courseId) {
        return refuse("invalid_input", { persistExpiry, detail: "replace.courseId" });
      }
      if (effectiveState(t, now).status === "finished") return refuse("session_finished", { persistExpiry });
      if (t.version !== req.replace.expectedSessionVersion)
        return refuse("version_conflict", { persistExpiry });
      // The one active session of the learner, course and mode is the one that was named.
      if (current === null || current.id !== t.id) {
        throw unreadable("the active session and the session to replace disagree");
      }
      return { ok: true, kind: "create", persistExpiry: false, replaces: t.id, request: req };
    }

    // Without `replace` an active session is returned as it is, whatever filter, domain or size the start names.
    if (current !== null && !persistExpiry) {
      return { ok: true, kind: "resume", persistExpiry: false, session: current, request: req };
    }
    return { ok: true, kind: "create", persistExpiry, replaces: null, request: req };
  });
}

// ----------------------------------------------------------------- projection

/**
 * The options of a question by id, after checking that the order stored for
 * the session is a permutation of them.
 *
 * @param {any} question
 * @param {Item} item
 * @returns {Map<string, any>}
 */
function optionsById(question, item) {
  const byId = new Map(question.options.map((o) => [o.id, o]));
  if (byId.size !== item.optionOrder.length || !item.optionOrder.every((id) => byId.has(id))) {
    throw unreadable("the stored option order is not a permutation of the options");
  }
  return byId;
}

/**
 * The public card of an available pending item: stem and options in the order
 * stored for this session, and the title of its domain. It is built from the
 * public fields only; nothing here reads `correct`, an explanation, a source
 * or the MAC.
 *
 * @param {Item} item
 * @param {QuestionBank} bank
 */
function currentCard(item, bank) {
  const entry = bank.getQuestion(item.questionId);
  if (!entry) throw unreadable("the current item has no question");
  const byId = optionsById(entry.question, item);
  const domain = bank.getCourse(entry.courseId)?.domains.find((d) => d.id === entry.domain);
  if (!domain) throw unreadable("the question's domain is not in the course catalogue");
  return {
    position: item.position,
    questionId: item.questionId,
    questionRevision: item.questionRevision,
    domainTitle: domain.title,
    stem: entry.question.stem,
    options: item.optionOrder.map((id) => {
      const option = /** @type {{ id: string, text: string }} */ (byId.get(id));
      return { id: option.id, text: option.text };
    }),
  };
}

/**
 * One item of feedback or of results, by the table of "Content change".
 *
 *   answered, unchanged  everything that follows the answer: stem, options
 *                        (in the item's order, each with its explanation),
 *                        selection, outcome, the key, sources, `attemptedAt`
 *   answered, changed    {position, questionId, selectedOptionId, correct, attemptedAt, contentChanged}
 *   skipped              {position, questionId, status:"skipped"} (+ contentChanged once changed)
 *   pending              {position, questionId, status:"unanswered"}, or
 *                        {position, questionId, status:"withdrawn", contentChanged} once changed or gone
 *
 * "Changed" is any difference of the public revision or of the key, or an
 * item that is no longer eligible, and it never says which way a key moved.
 * An unanswered item never carries text here: only `currentItem` of an active
 * session does.
 *
 * @param {ItemRow} row
 * @param {QuestionBank} bank
 */
export function projectItem(row, bank) {
  assertBank(bank);
  const item = readItem(row);
  const unchanged = isAvailable(item, bank);
  const { position, questionId } = item;
  if (item.state === "answered") {
    if (!unchanged) {
      return {
        position,
        questionId,
        selectedOptionId: item.selectedOptionId,
        correct: item.correct,
        attemptedAt: item.attemptedAt,
        contentChanged: true,
      };
    }
    const entry = bank.getQuestion(questionId);
    if (!entry) throw unreadable("an unchanged item has no question");
    const question = entry.question;
    const byId = optionsById(question, item);
    const selected = byId.get(/** @type {string} */ (item.selectedOptionId));
    if (!selected || selected.correct !== item.correct)
      throw unreadable("the stored outcome contradicts the key");
    // The bank holds exactly one key per question; a bank that does not is read as it is, not guessed at.
    const keys = question.options.filter((o) => o.correct);
    if (keys.length !== 1) throw unreadable("the question has no single key");
    const key = keys[0];
    return {
      position,
      questionId,
      stem: question.stem,
      options: item.optionOrder.map((id) => {
        const option = /** @type {{ id: string, text: string, explanation: unknown }} */ (byId.get(id));
        if (!isNonEmptyString(option.explanation)) throw unreadable("an option has no explanation");
        return { id: option.id, text: option.text, explanation: option.explanation };
      }),
      selectedOptionId: item.selectedOptionId,
      correct: item.correct,
      correctOptionId: key.id,
      sources: (Array.isArray(question.sources) ? question.sources : []).map((s) => ({
        title: s.title,
        url: s.url,
        excerpt: s.excerpt,
      })),
      attemptedAt: item.attemptedAt,
    };
  }
  if (item.state === "skipped") {
    return unchanged
      ? { position, questionId, status: "skipped" }
      : { position, questionId, status: "skipped", contentChanged: true };
  }
  return unchanged
    ? { position, questionId, status: "unanswered" }
    : { position, questionId, status: "withdrawn", contentChanged: true };
}

/**
 * The feedback of a submit, first response and replay alike: the table's row
 * of an answered or skipped item. A pending item has no feedback.
 *
 * @param {ItemRow} row
 * @param {QuestionBank} bank
 */
export function projectFeedback(row, bank) {
  assertBank(bank);
  if (readItem(row).state === "pending") throw unreadable("a pending item has no feedback");
  return projectItem(row, bank);
}

/**
 * The items of a whole session, in position order, each by the table. Takes
 * ALL the items of the session and never a page: an empty list is a read that
 * returned nothing (`readItems`), while an empty page is a valid answer, and
 * only `pageResults` knows the difference.
 *
 * @param {ItemRow[]} items
 * @param {QuestionBank} bank
 */
export function projectResultItems(items, bank) {
  assertBank(bank);
  return readItems(items).map((item) => projectItem(item, bank));
}

/**
 * One page of results ("Implementation clarifications", line 15). `items` are
 * ALL the items of the session, as stored; the page holds, in position order,
 * up to `limit` of those whose position is `cursor` or greater, each by the
 * table. `nextCursor` is the position of the first item after the page, null
 * when there is none; a cursor past the last position gives an empty page,
 * which is a success. A session that has no items is still unreadable, the
 * page being empty or not. `cursor` and `limit` are what `validateResults`
 * returned; anything else is a wrong call and throws TypeError.
 *
 * @param {object} args
 * @param {ItemRow[]} args.items
 * @param {QuestionBank} args.bank
 * @param {number} args.cursor
 * @param {number} args.limit
 * @returns {{ items: any[], nextCursor: number | null }}
 */
export function pageResults({ items, bank, cursor, limit }) {
  assertBank(bank);
  if (!isCount(cursor)) throw new TypeError("cursor must be an integer from 0");
  if (!Number.isInteger(limit) || limit < RESULTS_LIMIT.min || limit > RESULTS_LIMIT.max)
    throw new TypeError(`limit must be an integer from ${RESULTS_LIMIT.min} to ${RESULTS_LIMIT.max}`);
  const rest = readItems(items).filter((item) => item.position >= cursor);
  const page = rest.slice(0, limit);
  return {
    items: page.map((item) => projectItem(item, bank)),
    nextCursor: rest.length > limit ? rest[limit].position : null,
  };
}

/**
 * The snapshot of "Session operations and conflict contract": status,
 * counts and the current item, as the reader sees them at `now`.
 *
 *   - a row stored `active` and past `expires_at` is reported
 *     `finished`/`expired`, with no current item and no `blocked`, at its
 *     stored version, counts as the serving bundle gives them; it still has
 *     a pending item, as any row stored `active` does, or it is unreadable;
 *   - an active session shows the lowest pending available item, or none and
 *     `blocked` when items are pending and none is available;
 *   - a session stored `finished` keeps its stored withdrawn count and
 *     reports the other pending items as remaining.
 *
 * @param {object} args
 * @param {SessionRow} args.session
 * @param {ItemRow[]} args.items
 * @param {QuestionBank} args.bank
 * @param {Date} args.now
 */
export function projectSnapshot({ session, items, bank, now }) {
  assertBank(bank);
  assertNow(now);
  if (!IMPLEMENTED_MODES.includes(readMode(session))) {
    throw new SessionPolicyError(
      "mode_not_available",
      "a projection of a mode this release does not implement",
    );
  }
  const s = readSession(session);
  const read = readItems(items);
  const state = effectiveState(s, now);
  const k = tally(read, bank);

  let withdrawn = k.withdrawn;
  let remaining = k.available;
  if (s.status === "finished") {
    withdrawn = /** @type {number} */ (s.withdrawnCount);
    remaining = k.pending - withdrawn;
    if (remaining < 0) throw unreadable("the stored withdrawn count exceeds the pending items");
  }
  // Stored active means a pending item even when the expiry is only reported: finishEffect cannot store one without.
  if (s.status === "active") assertHasPending(read, bank);

  const snapshot = {
    sessionId: s.id,
    mode: s.mode,
    courseId: s.courseId,
    domainId: s.domainId,
    filter: s.filter,
    status: state.status,
    ...(state.finishedReason === null ? {} : { finishedReason: state.finishedReason }),
    ...(state.status === "active" && k.blocked ? { blocked: BLOCKED } : {}),
    sessionVersion: s.version,
    expiresAt: s.expiresAt.toISOString(),
    counts: {
      total: k.total,
      answered: k.answered,
      correct: k.correct,
      skipped: k.skipped,
      withdrawn,
      remaining,
    },
    currentItem: state.status === "active" && k.current ? currentCard(k.current, bank) : null,
  };
  return snapshot;
}

/**
 * `summary` of results: the snapshot without `currentItem`, plus `finishedAt`
 * and `score`. For a session stored `finished` they are its stored values;
 * otherwise, an expiry that is only reported included, both are null.
 *
 * @param {object} args
 * @param {SessionRow} args.session
 * @param {ItemRow[]} args.items
 * @param {QuestionBank} args.bank
 * @param {Date} args.now
 */
export function projectSummary({ session, items, bank, now }) {
  const rest = /** @type {Record<string, unknown>} */ ({ ...projectSnapshot({ session, items, bank, now }) });
  delete rest.currentItem;
  const s = readSession(session);
  const stored = s.status === "finished";
  return {
    ...rest,
    finishedAt: stored ? /** @type {Date} */ (s.finishedAt).toISOString() : null,
    score: stored
      ? {
          correct: /** @type {number} */ (s.scoreCorrect),
          denominator: /** @type {number} */ (s.scoreDenominator),
        }
      : null,
  };
}

// ------------------------------------------------------------------ selection

/**
 * Judged only when a session is to be created ("Implementation clarifications",
 * line 19): a course that the catalogue of the bank does not list, or a domain
 * that it does not list for that course, is `invalid_input`. A listed course or
 * domain with nothing eligible passes and ends in `no_eligible_questions`.
 *
 * @param {QuestionBank} bank
 * @param {string} courseId
 * @param {string | null} domainId
 * @returns {Decision} { ok: true } or a refusal
 */
export function checkCourseAndDomain(bank, courseId, domainId) {
  assertBank(bank);
  return bank.listQuestions(courseId, domainId) === undefined
    ? invalid(domainId === null || domainId === undefined ? "courseId" : "domainId")
    : { ok: true };
}

/**
 * @param {any} quota what the store read: sessions and items counted today on this channel
 */
function quotaProblem(quota) {
  return !isObject(quota) || !isCount(quota.sessions) || !isCount(quota.items);
}

/**
 * The daily session cap, judged before the selection: a start that would pass
 * it is refused, so a learner with `cap` sessions today has none left.
 *
 * @param {string} channel
 * @param {{ sessions: number, items: number }} quota
 * @returns {Decision} { ok: true } or a refusal
 */
export function checkDailySessionCap(channel, quota) {
  const cap = DAILY_CAPS[assertChannel(channel)];
  if (quotaProblem(quota)) return refuse("temporarily_unavailable", { detail: "quota" });
  return quota.sessions + 1 > cap.sessions ? refuse("daily_limit_reached") : { ok: true };
}

/**
 * The daily item cap, judged after the selection with the number of items the
 * session would have: a session is never shortened to fit.
 *
 * @param {string} channel
 * @param {{ sessions: number, items: number }} quota
 * @param {number} count
 * @returns {Decision} { ok: true } or a refusal
 */
export function checkDailyItemCap(channel, quota, count) {
  const cap = DAILY_CAPS[assertChannel(channel)];
  if (!Number.isInteger(count) || count < 1) throw new TypeError("count must be a positive integer");
  if (quotaProblem(quota)) return refuse("temporarily_unavailable", { detail: "quota" });
  return quota.items + count > cap.items ? refuse("daily_limit_reached") : { ok: true };
}

/**
 * Fisher-Yates over a copy. `random` returns a number in [0, 1); a draw outside
 * it would corrupt the permutation silently, so it throws.
 *
 * @template T
 * @param {readonly T[]} list
 * @param {() => number} random
 * @returns {T[]}
 */
export function shuffle(list, random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const draw = random();
    if (typeof draw !== "number" || !(draw >= 0 && draw < 1))
      throw new TypeError("random must return a number in [0, 1)");
    const j = Math.floor(draw * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * A refusal of a start after its active session was read: it carries the flag
 * that the transaction needs to commit an expiry found on the way. A refusal
 * of a read that failed does not: that transaction aborts and stores nothing.
 *
 * @param {Decision} refusal
 * @param {boolean} persistExpiry
 * @returns {Decision}
 */
function afterActiveRead(refusal, persistExpiry) {
  return refusal.code === "temporarily_unavailable" ? refusal : { ...refusal, persistExpiry };
}

/**
 * Which questions a new session holds, and in which order. The candidates are
 * the eligible questions of the course and, if given, the domain ("Implementation
 * clarifications", line 18): `all` takes every one, `remaining` those with no
 * attempt or an incorrect latest one, `mistakes` those whose latest attempt is
 * incorrect. Questions with no attempt come first, then the others, each group
 * shuffled. The latest attempt per question is the store's read (the greatest
 * `attempted_at`, then the greatest `id`); this takes one row per question and
 * refuses a log that is not one, rather than choosing a row.
 *
 * Checks, in the order of line 19: input, mode, size, the course and domain
 * in the catalogue, the daily session cap, the selection, the daily item cap.
 * The session has min(size, selected) items. A replacing start is planned like
 * any other: it counts as a new session with new items. The new session is
 * `active` at version 1 and its `expires_at` is the creation time plus 30 days.
 *
 * @param {object} args
 * @param {QuestionBank} args.bank
 * @param {any} args.request the body as the client sent it
 * @param {string} args.channel `web` or `mcp`
 * @param {{ sessions: number, items: number }} args.quota the counts of today (UTC) on this channel; zeros
 *   when the learner has no row yet, which only the store can tell from a failed read
 * @param {Array<{ questionId: string, correct: boolean, attemptedAt: Date | string }>} args.latestAttempts
 *   the latest attempt of the learner at each question they have answered, one row per question
 * @param {Date} args.now the time of the creating write
 * @param {() => number} [args.random] [0, 1); defaults to Math.random
 * @param {boolean} args.persistExpiry required: a caller that forgets it is a wrong call (TypeError), not a
 *   start that leaves an expired session stored active. It is the `persistExpiry` of the `create` that
 *   `decideStart` returned: the learner's active session was found expired and the start stores it first.
 *   A refusal of the plan that comes after the active session was read (the catalogue, a cap, an empty
 *   selection) carries it, so that the transaction commits the expiry and creates nothing ("Implementation
 *   clarifications", line 13); so does the plan itself, for the write that creates the session. A refusal
 *   before the active session was read (input, mode, size) and one of an unreadable input
 *   (`temporarily_unavailable`, the transaction aborts) carry false, as `decideStart` has them.
 * @returns {Decision} a refusal, or { ok: true, persistExpiry, request, bankVersion, session (the creating write:
 *   mode, course, domain, filter, status, version, expiresAt), items ({ position, questionId, questionRevision,
 *   contentMac, optionOrder } each), quotaDelta: { sessions: 1, items } }
 */
export function planNewSession({
  bank,
  request,
  channel,
  quota,
  latestAttempts,
  now,
  random = Math.random,
  persistExpiry,
}) {
  assertBank(bank);
  assertChannel(channel);
  assertNow(now);
  if (typeof persistExpiry !== "boolean") throw new TypeError("persistExpiry must be a boolean");
  const checked = validateStart(request);
  if (!checked.ok) return checked;
  const req = checked.request;
  const modeCheck = checkModeImplemented(req.mode);
  if (!modeCheck.ok) return modeCheck;
  const sizeCheck = checkSize(req.size);
  if (!sizeCheck.ok) return sizeCheck;
  const listed = checkCourseAndDomain(bank, req.courseId, req.domainId);
  if (!listed.ok) return afterActiveRead(listed, persistExpiry);
  const sessionCap = checkDailySessionCap(channel, quota);
  if (!sessionCap.ok) return afterActiveRead(sessionCap, persistExpiry);

  // A log that cannot be read, or that holds two rows for one question, is not an empty history.
  if (!isAttemptLog(latestAttempts)) return refuse("temporarily_unavailable", { detail: "attempts" });
  const latest = new Map();
  for (const row of latestAttempts) {
    if (latest.has(row.questionId))
      return refuse("temporarily_unavailable", { detail: "attempts repeat a question" });
    latest.set(row.questionId, row.correct);
  }

  const candidates = /** @type {ReadonlyArray<import("./question-bank.mjs").BankEntry>} */ (
    bank.listQuestions(req.courseId, req.domainId)
  );
  const selected = candidates.filter((entry) => {
    if (req.filter === "all") return true;
    const seen = latest.has(entry.id);
    if (req.filter === "mistakes") return seen && latest.get(entry.id) === false;
    return !seen || latest.get(entry.id) === false;
  });
  const ordered = [
    ...shuffle(
      selected.filter((e) => !latest.has(e.id)),
      random,
    ),
    ...shuffle(
      selected.filter((e) => latest.has(e.id)),
      random,
    ),
  ];
  if (ordered.length === 0) return afterActiveRead(refuse("no_eligible_questions"), persistExpiry);

  const chosen = ordered.slice(0, Math.min(req.size, ordered.length));
  const itemCap = checkDailyItemCap(channel, quota, chosen.length);
  if (!itemCap.ok) return afterActiveRead(itemCap, persistExpiry);

  const start = nextState(null, "start");
  return {
    ok: true,
    persistExpiry,
    request: req,
    bankVersion: bank.bankVersion,
    session: {
      mode: req.mode,
      courseId: req.courseId,
      domainId: req.domainId,
      filter: req.filter,
      status: start.to,
      version: versionAfter(start.version, null),
      expiresAt: nextExpiry(now),
    },
    items: chosen.map((entry, position) => ({
      position,
      questionId: entry.id,
      questionRevision: entry.questionRevision,
      contentMac: entry.contentMac,
      optionOrder: shuffle(
        entry.question.options.map((o) => o.id),
        random,
      ),
    })),
    quotaDelta: { sessions: 1, items: chosen.length },
  };
}

// ------------------------------------------------- shared with the mock policy

/**
 * The pieces of this module that the mock policy (mock-policy.mjs, issue #710) builds on, so that it reuses
 * the refusal shape, the row readers, the hashes and the daily caps of the practice sessions instead of
 * keeping a second copy. Functions only: the frozen lists above are the module's exported data.
 */
export {
  assertBank,
  assertNow,
  currentCard,
  decide,
  invalid,
  isCount,
  isNonEmptyString,
  isNullOr,
  isObject,
  isUuid,
  optionsById,
  readMode,
  readSession,
  refuse,
  sha256Hex,
  unreadable,
};
