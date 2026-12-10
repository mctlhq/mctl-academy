/**
 * The recovery table of the web practice session (issue #709, A6), as a pure reducer: what the client does
 * with one answer of /api/practice-sessions. It does no I/O and holds no state, so the same table can be
 * checked by a plain test and reused by the practice card (A5): every row of `design.md` "Client recovery
 * table" is one entry of shared/practice-recovery-table.json, which both this reducer's tests and any view
 * test import.
 *
 * Rules that hold for every row:
 *  - Nothing derived from an action's idempotency key or selection survives a conflict: `dropAction`.
 *  - "Could not observe" is never "observed absent": a failed, partial or unreadable answer is `unknown`
 *    (keep the screen, retry by hand with the same key), never "no session", zero or finished.
 *  - A typed refusal that should carry a snapshot but does not is not adoptable: the client reloads.
 *  - Nothing is resent by this reducer: it only says what to do.
 */

export interface SessionCard {
  position: number;
  questionId: string;
  questionRevision: string;
  domainTitle: string;
  stem: string;
  options: Array<{ id: string; text: string }>;
}

export interface SessionCounts {
  total: number;
  answered: number;
  correct: number;
  skipped: number;
  withdrawn: number;
  remaining: number;
}

export type SessionStatus = "active" | "finished";
export type FinishedReason =
  "completed" | "ended_by_learner" | "content_unavailable" | "replaced" | "expired";

export interface SessionSnapshot {
  sessionId: string;
  mode: string;
  courseId: string;
  domainId: string | null;
  filter: "remaining" | "mistakes" | "all";
  status: SessionStatus;
  finishedReason?: FinishedReason;
  blocked?: string;
  sessionVersion: number;
  expiresAt: string;
  counts: SessionCounts;
  currentItem: SessionCard | null;
}

/** The feedback of one answer or skip: the table of "Content change" of the A4 design. */
export interface SessionFeedback {
  position: number;
  questionId: string;
  status?: "skipped" | "unanswered" | "withdrawn";
  contentChanged?: boolean;
  stem?: string;
  options?: Array<{ id: string; text: string; explanation: string }>;
  selectedOptionId?: string | null;
  correct?: boolean | null;
  correctOptionId?: string;
  sources?: Array<{ title: string; url: string; excerpt: string }>;
  attemptedAt?: string;
}

export type SessionOp = "start" | "get" | "submit" | "finish" | "results";

/** What was received: the HTTP status (null: no answer at all, a network failure or a timeout) and the JSON body (undefined: unreadable). */
export interface ServerAnswer {
  op: SessionOp;
  status: number | null;
  body?: unknown;
}

export type RecoveryKind =
  | "applied"
  | "replay"
  | "conflict"
  | "terminal"
  | "blocked"
  | "reload"
  | "gone"
  | "signed_out"
  | "unknown"
  | "empty"
  | "limit"
  | "unavailable"
  | "failed";

export type NoticeId =
  | "session_moved"
  | "question_changed"
  | "session_finished"
  | "key_conflict"
  | "session_gone"
  | "signed_out"
  | "unconfirmed"
  | "request_refused"
  | "daily_limit";

export type NextStep =
  | "continue"
  | "show_feedback"
  | "wait_for_choice"
  | "show_terminal"
  | "end_or_replace"
  | "reload"
  | "drop_session"
  | "clear_and_sign_in"
  | "manual_retry"
  | "show_empty"
  | "show_limit"
  | "show_unavailable"
  | "show_error";

export interface Recovery {
  kind: RecoveryKind;
  /** What the request left on the server: nothing, an unknown outcome (retry with the same key) or a committed write. */
  writes: "none" | "unknown" | "committed";
  /** Replace the client's session state with the snapshot of the body. */
  adoptSnapshot: boolean;
  /** Discard the selected option and the idempotency key of the action. */
  dropAction: boolean;
  notice: NoticeId | null;
  next: NextStep;
}

const SNAPSHOT_CODES = new Set([
  "version_conflict",
  "stale_item",
  "question_unavailable",
  "session_finished",
  "item_already_answered",
]);
const PLAIN_CODES = new Set([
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
const FINISHED_REASONS = new Set([
  "completed",
  "ended_by_learner",
  "content_unavailable",
  "replaced",
  "expired",
]);

/**
 * What differs between the modes of the one session API (issue #710, A7). The practice dialect is the default
 * and is what every caller of `recover` before the mock used; the mock's is in client/src/exam/mockSession.ts.
 */
export interface RecoveryDialect {
  /** A snapshot as this mode builds it, or null: a body that is not one is an unreadable answer. */
  readSnapshot: (v: unknown) => { status: SessionStatus; blocked?: string } | null;
  /** The part of a submit success that is not the snapshot: `replayed`, or null when it is not readable. */
  readSubmitted: (body: Record<string, unknown>) => { replayed: boolean } | null;
  /** The typed codes of this mode that answer with the reason and the counts instead of a snapshot. */
  unavailableCodes: ReadonlySet<string>;
}

const PRACTICE_DIALECT: RecoveryDialect = {
  readSnapshot: (v) => readSnapshot(v),
  readSubmitted: (body) =>
    typeof body.replayed === "boolean" && readFeedback(body.feedback) !== null
      ? { replayed: body.replayed }
      : null,
  unavailableCodes: new Set(),
};

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isString = (v: unknown): v is string => typeof v === "string";

function readCard(v: unknown): SessionCard | null {
  if (!isObject(v)) return null;
  const { position, questionId, questionRevision, domainTitle, stem, options } = v;
  if (!isCount(position) || !isString(questionId) || !isString(questionRevision)) return null;
  if (!isString(domainTitle) || !isString(stem) || !Array.isArray(options) || options.length === 0)
    return null;
  if (!options.every((o) => isObject(o) && isString(o.id) && isString(o.text))) return null;
  // Copied field by field: nothing else the server sent (a key, an explanation) reaches the screen before an
  // answer, whatever a response carries.
  return {
    position,
    questionId,
    questionRevision,
    domainTitle,
    stem,
    options: options.map((o) => ({ id: o.id as string, text: o.text as string })),
  };
}

/** A snapshot as the server builds it, or null: a body that is not one is an unreadable answer, never an empty session. */
export function readSnapshot(v: unknown): SessionSnapshot | null {
  if (!isObject(v)) return null;
  if (!isString(v.sessionId) || !isString(v.courseId) || !isString(v.mode)) return null;
  if (v.domainId !== null && !isString(v.domainId)) return null;
  if (v.filter !== "remaining" && v.filter !== "mistakes" && v.filter !== "all") return null;
  if (v.status !== "active" && v.status !== "finished") return null;
  if (
    v.finishedReason !== undefined &&
    !(isString(v.finishedReason) && FINISHED_REASONS.has(v.finishedReason))
  ) {
    return null;
  }
  if (v.status === "finished" && v.finishedReason === undefined) return null;
  if (v.blocked !== undefined && !isString(v.blocked)) return null;
  if (!Number.isInteger(v.sessionVersion) || !isString(v.expiresAt)) return null;
  const c = v.counts;
  if (!isObject(c)) return null;
  for (const k of ["total", "answered", "correct", "skipped", "withdrawn", "remaining"]) {
    if (!isCount(c[k])) return null;
  }
  if (v.currentItem !== null && readCard(v.currentItem) === null) return null;
  // An active session shows an item or says it is blocked; a finished one shows none.
  if (v.status === "finished" && v.currentItem !== null) return null;
  if (v.status === "active" && v.currentItem === null && v.blocked === undefined) return null;
  const item = v.currentItem === null ? null : readCard(v.currentItem);
  return {
    sessionId: v.sessionId,
    mode: v.mode,
    courseId: v.courseId,
    domainId: v.domainId as string | null,
    filter: v.filter,
    status: v.status,
    ...(v.finishedReason === undefined ? {} : { finishedReason: v.finishedReason as FinishedReason }),
    ...(v.blocked === undefined ? {} : { blocked: v.blocked as string }),
    sessionVersion: v.sessionVersion as number,
    expiresAt: v.expiresAt,
    counts: {
      total: c.total as number,
      answered: c.answered as number,
      correct: c.correct as number,
      skipped: c.skipped as number,
      withdrawn: c.withdrawn as number,
      remaining: c.remaining as number,
    },
    currentItem: item,
  };
}

/** The feedback of a submit, or null when it is not readable. A feedback with `attemptedAt` must carry a readable time. */
export function readFeedback(v: unknown): SessionFeedback | null {
  if (!isObject(v) || !isCount(v.position) || !isString(v.questionId)) return null;
  if (
    v.attemptedAt !== undefined &&
    !(isString(v.attemptedAt) && Number.isFinite(Date.parse(v.attemptedAt)))
  ) {
    return null;
  }
  if (v.options !== undefined) {
    if (
      !Array.isArray(v.options) ||
      !v.options.every((o) => isObject(o) && isString(o.id) && isString(o.text))
    ) {
      return null;
    }
  }
  return v as unknown as SessionFeedback;
}

const UNKNOWN: Recovery = {
  kind: "unknown",
  writes: "unknown",
  adoptSnapshot: false,
  dropAction: false,
  notice: "unconfirmed",
  next: "manual_retry",
};

/** An answer that could not be read or confirmed: the outcome of a write is unknown, a read just failed. */
function unknown(op: SessionOp): Recovery {
  return op === "get" || op === "results" ? { ...UNKNOWN, writes: "none" } : UNKNOWN;
}

function conflict(notice: NoticeId): Recovery {
  return {
    kind: "conflict",
    writes: "none",
    adoptSnapshot: true,
    dropAction: true,
    notice,
    next: "wait_for_choice",
  };
}

/** A refusal that should have carried a snapshot and did not: nothing to adopt, so read the session again. */
const RELOAD_NO_SNAPSHOT: Recovery = {
  kind: "reload",
  writes: "none",
  adoptSnapshot: false,
  dropAction: true,
  notice: "session_moved",
  next: "reload",
};

function success(answer: ServerAnswer, dialect: RecoveryDialect): Recovery {
  const body = answer.body;
  if (answer.op === "results") {
    const ok = isObject(body) && isObject(body.summary) && Array.isArray(body.items);
    return ok
      ? {
          kind: "applied",
          writes: "none",
          adoptSnapshot: false,
          dropAction: false,
          notice: null,
          next: "continue",
        }
      : unknown("results");
  }
  if (!isObject(body)) return unknown(answer.op);
  const snapshot = dialect.readSnapshot(body.snapshot);
  if (snapshot === null) return unknown(answer.op);
  if (answer.op === "start" && typeof body.resumed !== "boolean") return unknown("start");
  // Nothing new is stored by a read, a replay or a start that returned the session already there.
  let wrote = answer.op !== "get";
  if (answer.op === "start" && body.resumed === true) wrote = false;
  let replayed = false;
  if (answer.op === "submit") {
    const submitted = dialect.readSubmitted(body);
    if (submitted === null) return unknown("submit");
    replayed = submitted.replayed;
  }
  if (snapshot.status === "active" && snapshot.blocked !== undefined) {
    return {
      kind: "blocked",
      writes: wrote && !replayed ? "committed" : "none",
      adoptSnapshot: true,
      dropAction: answer.op === "submit",
      notice: null,
      next: "end_or_replace",
    };
  }
  if (answer.op === "submit") {
    return replayed
      ? {
          kind: "replay",
          writes: "none",
          adoptSnapshot: true,
          dropAction: true,
          notice: null,
          next: "show_feedback",
        }
      : {
          kind: "applied",
          writes: "committed",
          adoptSnapshot: true,
          dropAction: true,
          notice: null,
          next: "show_feedback",
        };
  }
  return {
    kind: "applied",
    writes: wrote ? "committed" : "none",
    adoptSnapshot: true,
    dropAction: answer.op === "finish",
    notice: null,
    next: "continue",
  };
}

/** What to do with one answer of the server. Pure: the same answer always gives the same recovery. */
export function recover(answer: ServerAnswer, dialect: RecoveryDialect = PRACTICE_DIALECT): Recovery {
  const { status, body } = answer;
  if (status === null) return unknown(answer.op);
  if (status === 200) return success(answer, dialect);
  if (status === 401 || status === 403) {
    return {
      kind: "signed_out",
      writes: "none",
      adoptSnapshot: false,
      dropAction: true,
      notice: "signed_out",
      next: "clear_and_sign_in",
    };
  }
  const code = isObject(body) && isString(body.error) ? body.error : null;
  if (code !== null && dialect.unavailableCodes.has(code)) {
    // The mode cannot offer what was asked (a mock with too few questions): nothing was written, and the
    // answer says why. It is neither a refusal of this client's request nor an unknown outcome.
    return {
      kind: "unavailable",
      writes: "none",
      adoptSnapshot: false,
      dropAction: true,
      notice: null,
      next: "show_unavailable",
    };
  }
  if (code !== null && (SNAPSHOT_CODES.has(code) || PLAIN_CODES.has(code))) {
    if (SNAPSHOT_CODES.has(code)) {
      const snapshot = isObject(body) ? dialect.readSnapshot(body.snapshot) : null;
      if (snapshot === null) return RELOAD_NO_SNAPSHOT;
      if (code === "session_finished") {
        return {
          kind: "terminal",
          writes: "none",
          adoptSnapshot: true,
          dropAction: true,
          notice: "session_finished",
          next: "show_terminal",
        };
      }
      return conflict(code === "question_unavailable" ? "question_changed" : "session_moved");
    }
    switch (code) {
      case "idempotency_conflict":
        return {
          kind: "reload",
          writes: "none",
          adoptSnapshot: false,
          dropAction: true,
          notice: "key_conflict",
          next: "reload",
        };
      case "not_found":
        return {
          kind: "gone",
          writes: "none",
          adoptSnapshot: false,
          dropAction: true,
          notice: "session_gone",
          next: "drop_session",
        };
      case "no_eligible_questions":
        return {
          kind: "empty",
          writes: "none",
          adoptSnapshot: false,
          dropAction: true,
          notice: null,
          next: "show_empty",
        };
      case "daily_limit_reached":
        return {
          kind: "limit",
          writes: "none",
          adoptSnapshot: false,
          dropAction: true,
          notice: "daily_limit",
          next: "show_limit",
        };
      case "session_busy":
      case "temporarily_unavailable":
        return unknown(answer.op);
      default:
        // invalid_input, unknown_option, mode_not_available: this client sent something the server refuses.
        return {
          kind: "failed",
          writes: "none",
          adoptSnapshot: false,
          dropAction: true,
          notice: "request_refused",
          next: "show_error",
        };
    }
  }
  // Any other answer (a 5xx, the limiter's untyped 429, an unknown code, a body that is not JSON) says nothing
  // about what happened: an unknown outcome, not a refusal.
  return unknown(answer.op);
}
