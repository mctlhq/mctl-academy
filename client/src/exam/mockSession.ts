import type { FinishedReason, RecoveryDialect } from "../practice/sessionRecovery";

/**
 * What the client reads of a server-held mock exam (issue #710, A7, PR2b): the shapes of
 * server/academy/session/mock-policy.mjs as the web adapter sends them, and the readers that turn a response
 * body into them.
 *
 * Every reader COPIES field by field. Nothing the server sent beyond the listed fields reaches the screen, the
 * cache or the storage, whatever a response carries: that is the client's own guard on "no correctness, no
 * count of correct answers, no explanation before the mock is finalized" (A7 requirements, "Answers and
 * disclosure"). The server never sends such a field for an active mock; a reader that kept one would be the
 * only place it could be shown from. An active snapshot's `counts` is read without `correct` even if a body
 * had one.
 *
 * "Could not observe" is never "observed absent": a body that is not what the server builds is `null`, which the
 * callers treat as an unreadable answer (an error with a retry), never as an empty session or an empty list.
 */

export interface MockCard {
  position: number;
  questionId: string;
  questionRevision: string;
  domainTitle: string;
  stem: string;
  options: Array<{ id: string; text: string }>;
}

/** One entry of `items[]`: the learner's own choice and marks, never a function of the key. */
export interface MockItemEntry {
  position: number;
  answered: boolean;
  flagged: boolean;
  withdrawn: boolean;
  selectedOptionId: string | null;
}

export interface MockCounts {
  total: number;
  answered: number;
  withdrawn: number;
  remaining: number;
  /** Only of a finished mock: the stored score. Never read from an active one. */
  correct?: number;
}

export interface MockSnapshot {
  sessionId: string;
  courseId: string;
  status: "active" | "finished";
  finishedReason?: FinishedReason;
  sessionVersion: number;
  expiresAt: string;
  serverNow: string;
  counts: MockCounts;
  items: MockItemEntry[];
  /** The card of the item the read named (or the first unanswered), with the learner's own selection and flag. */
  currentItem: (MockCard & { selectedOptionId: string | null; flagged: boolean }) | null;
}

const FINISHED_REASONS = new Set([
  "completed",
  "ended_by_learner",
  "content_unavailable",
  "replaced",
  "expired",
]);

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isString = (v: unknown): v is string => typeof v === "string";
const isTime = (v: unknown): v is string => isString(v) && Number.isFinite(Date.parse(v));

export function readMockCard(v: unknown): MockCard | null {
  if (!isObject(v)) return null;
  const { position, questionId, questionRevision, domainTitle, stem, options } = v;
  if (!isCount(position) || !isString(questionId) || !isString(questionRevision)) return null;
  if (!isString(domainTitle) || !isString(stem) || !Array.isArray(options) || options.length === 0)
    return null;
  if (!options.every((o) => isObject(o) && isString(o.id) && isString(o.text))) return null;
  return {
    position,
    questionId,
    questionRevision,
    domainTitle,
    stem,
    options: options.map((o) => ({ id: o.id as string, text: o.text as string })),
  };
}

function readEntry(v: unknown): MockItemEntry | null {
  if (!isObject(v)) return null;
  if (!isCount(v.position) || typeof v.answered !== "boolean") return null;
  if (typeof v.flagged !== "boolean" || typeof v.withdrawn !== "boolean") return null;
  if (v.selectedOptionId !== null && !isString(v.selectedOptionId)) return null;
  // An answered item has a selection and an unanswered one has none: anything else is not state to show.
  if (v.answered !== (v.selectedOptionId !== null)) return null;
  return {
    position: v.position,
    answered: v.answered,
    flagged: v.flagged,
    withdrawn: v.withdrawn,
    selectedOptionId: v.selectedOptionId as string | null,
  };
}

/** A snapshot of a mock as the server builds it, or null: a body that is not one is an unreadable answer. */
export function readMockSnapshot(v: unknown): MockSnapshot | null {
  if (!isObject(v)) return null;
  if (!isString(v.sessionId) || !isString(v.courseId) || v.mode !== "mock_exam") return null;
  if (v.status !== "active" && v.status !== "finished") return null;
  if (
    v.finishedReason !== undefined &&
    !(isString(v.finishedReason) && FINISHED_REASONS.has(v.finishedReason))
  )
    return null;
  if (v.status === "finished" && v.finishedReason === undefined) return null;
  if (v.status === "active" && v.finishedReason !== undefined) return null;
  if (!Number.isInteger(v.sessionVersion) || !isTime(v.expiresAt) || !isTime(v.serverNow)) return null;
  const c = v.counts;
  if (!isObject(c)) return null;
  for (const k of ["total", "answered", "withdrawn", "remaining"]) if (!isCount(c[k])) return null;
  const finished = v.status === "finished";
  if (finished && !isCount(c.correct)) return null;
  if (!Array.isArray(v.items) || v.items.length === 0) return null;
  const items: MockItemEntry[] = [];
  for (const raw of v.items) {
    const entry = readEntry(raw);
    if (entry === null) return null;
    items.push(entry);
  }
  // The positions are 0..total-1, once each: a partial list would show a shorter exam than the learner is taking.
  if (items.length !== c.total || !items.every((e, n) => e.position === n)) return null;
  let currentItem: MockSnapshot["currentItem"] = null;
  if (v.currentItem !== null) {
    const card = readMockCard(v.currentItem);
    const raw = v.currentItem as Record<string, unknown>;
    if (card === null) return null;
    if (raw.selectedOptionId !== null && !isString(raw.selectedOptionId)) return null;
    if (typeof raw.flagged !== "boolean") return null;
    if (finished) return null;
    currentItem = { ...card, selectedOptionId: raw.selectedOptionId as string | null, flagged: raw.flagged };
  }
  return {
    sessionId: v.sessionId,
    courseId: v.courseId,
    status: v.status,
    ...(v.finishedReason === undefined ? {} : { finishedReason: v.finishedReason as FinishedReason }),
    sessionVersion: v.sessionVersion as number,
    expiresAt: v.expiresAt,
    serverNow: v.serverNow,
    counts: {
      total: c.total as number,
      answered: c.answered as number,
      withdrawn: c.withdrawn as number,
      remaining: c.remaining as number,
      // Copied only for a finished mock: with free revision a count of correct answers of an active one is an oracle.
      ...(finished ? { correct: c.correct as number } : {}),
    },
    items,
    currentItem,
  };
}

export type MockActionName = "answer" | "clear" | "flag" | "unflag";

/** The dialect of the recovery reducer for a mock: its snapshot, its action answer, its refusal to offer. */
export const MOCK_DIALECT: RecoveryDialect = {
  readSnapshot: (v) => readMockSnapshot(v),
  readSubmitted: (body) => {
    const a = body.action;
    if (typeof body.replayed !== "boolean" || !isObject(a)) return null;
    if (!isCount(a.position) || !isString(a.questionId) || !isString(a.action)) return null;
    return { replayed: body.replayed };
  },
  unavailableCodes: new Set(["mock_unavailable"]),
};

// ------------------------------------------------------------------ availability

export interface MockAvailability {
  available: boolean;
  reason: "deficit" | "quota_mismatch" | null;
  questionCount: number;
  timeLimitMinutes: number;
  discloseBankSize: boolean;
  bankSize: number;
  domains: Array<{ domainId: string; title: string; need: number; eligible: number }>;
  deficits: Array<{ domainId: string; need: number; eligible: number }>;
}

function readDeficits(v: unknown): MockAvailability["deficits"] | null {
  if (!Array.isArray(v)) return null;
  const out: MockAvailability["deficits"] = [];
  for (const d of v) {
    if (!isObject(d) || !isString(d.domainId) || !isCount(d.need) || !isCount(d.eligible)) return null;
    out.push({ domainId: d.domainId, need: d.need, eligible: d.eligible });
  }
  return out;
}

/** The answer of GET /mock-availability, or null when it is not what the server builds. */
export function readAvailability(v: unknown): MockAvailability | null {
  if (!isObject(v) || typeof v.available !== "boolean") return null;
  if (v.reason !== null && v.reason !== "deficit" && v.reason !== "quota_mismatch") return null;
  if (!isCount(v.questionCount) || !isCount(v.timeLimitMinutes) || typeof v.discloseBankSize !== "boolean")
    return null;
  if (!isCount(v.bankSize) || !Array.isArray(v.domains)) return null;
  const domains: MockAvailability["domains"] = [];
  for (const d of v.domains) {
    if (
      !isObject(d) ||
      !isString(d.domainId) ||
      !isString(d.title) ||
      !isCount(d.need) ||
      !isCount(d.eligible)
    )
      return null;
    domains.push({ domainId: d.domainId, title: d.title, need: d.need, eligible: d.eligible });
  }
  const deficits = readDeficits(v.deficits);
  if (deficits === null || domains.length === 0) return null;
  // The answer must agree with itself: available means no reason and no deficit.
  if (v.available !== (v.reason === null && deficits.length === 0)) return null;
  return {
    available: v.available,
    reason: v.reason as MockAvailability["reason"],
    questionCount: v.questionCount,
    timeLimitMinutes: v.timeLimitMinutes,
    discloseBankSize: v.discloseBankSize,
    bankSize: v.bankSize,
    domains,
    deficits,
  };
}

/** `{ error: "mock_unavailable", reason, deficits }` of a refused start: the reason and the counts, nothing else. */
export function readUnavailable(
  body: unknown,
): { reason: MockAvailability["reason"]; deficits: MockAvailability["deficits"] } | null {
  if (!isObject(body)) return null;
  const reason = body.reason;
  if (reason !== null && reason !== "deficit" && reason !== "quota_mismatch") return null;
  const deficits = readDeficits(body.deficits);
  return deficits === null ? null : { reason, deficits };
}

// --------------------------------------------------------------------- results

export interface MockDomainResult {
  domainId: string;
  title: string | null;
  correct: number;
  incorrect: number;
  unanswered: number;
  /** The scored denominator: correct + incorrect + unanswered. Withdrawn items are counted apart. */
  total: number;
  withdrawn: number;
}

export interface MockSummary {
  sessionId: string;
  courseId: string;
  finishedReason: FinishedReason;
  finishedAt: string;
  score: { correct: number; denominator: number };
  counts: { total: number; answered: number; correct: number; withdrawn: number };
  domains: MockDomainResult[];
}

/** One item of the results of a finished mock. */
export type MockResultItem =
  | {
      kind: "answered";
      position: number;
      questionId: string;
      selectedOptionId: string;
      correct: boolean;
      attemptedAt: string;
      flagged: boolean;
      /** Absent once the question changed after the answer: then the server sends no text. */
      card: {
        stem: string;
        options: Array<{ id: string; text: string; explanation: string }>;
        correctOptionId: string;
      } | null;
      contentChanged: boolean;
    }
  | {
      kind: "unanswered" | "withdrawn";
      position: number;
      questionId: string;
      flagged: boolean;
      contentChanged: boolean;
    };

function readResultItem(v: unknown): MockResultItem | null {
  if (!isObject(v) || !isCount(v.position) || !isString(v.questionId)) return null;
  const flagged = v.flagged === true;
  if (v.status === "unanswered" || v.status === "withdrawn") {
    return {
      kind: v.status,
      position: v.position,
      questionId: v.questionId,
      flagged,
      contentChanged: v.contentChanged === true,
    };
  }
  if (!isString(v.selectedOptionId) || typeof v.correct !== "boolean" || !isTime(v.attemptedAt)) return null;
  let card: Extract<MockResultItem, { kind: "answered" }>["card"] = null;
  if (v.contentChanged !== true) {
    const options = v.options;
    if (!isString(v.stem) || !isString(v.correctOptionId) || !Array.isArray(options) || options.length === 0)
      return null;
    if (!options.every((o) => isObject(o) && isString(o.id) && isString(o.text) && isString(o.explanation)))
      return null;
    card = {
      stem: v.stem,
      options: options.map((o) => ({
        id: o.id as string,
        text: o.text as string,
        explanation: o.explanation as string,
      })),
      correctOptionId: v.correctOptionId,
    };
  }
  return {
    kind: "answered",
    position: v.position,
    questionId: v.questionId,
    selectedOptionId: v.selectedOptionId,
    correct: v.correct,
    attemptedAt: v.attemptedAt,
    flagged,
    card,
    contentChanged: v.contentChanged === true,
  };
}

function readSummary(v: unknown): MockSummary | null {
  if (!isObject(v) || !isString(v.sessionId) || !isString(v.courseId) || v.status !== "finished") return null;
  if (!isString(v.finishedReason) || !FINISHED_REASONS.has(v.finishedReason)) return null;
  if (
    !isTime(v.finishedAt) ||
    !isObject(v.score) ||
    !isCount(v.score.correct) ||
    !isCount(v.score.denominator)
  )
    return null;
  const c = v.counts;
  if (!isObject(c)) return null;
  for (const k of ["total", "answered", "correct", "withdrawn"]) if (!isCount(c[k])) return null;
  if (!Array.isArray(v.domains) || v.domains.length === 0) return null;
  const domains: MockDomainResult[] = [];
  for (const d of v.domains) {
    if (!isObject(d) || !isString(d.domainId) || (d.title !== null && !isString(d.title))) return null;
    for (const k of ["correct", "incorrect", "unanswered", "total", "withdrawn"])
      if (!isCount(d[k])) return null;
    if ((d.total as number) !== (d.correct as number) + (d.incorrect as number) + (d.unanswered as number))
      return null;
    domains.push({
      domainId: d.domainId,
      title: d.title as string | null,
      correct: d.correct as number,
      incorrect: d.incorrect as number,
      unanswered: d.unanswered as number,
      total: d.total as number,
      withdrawn: d.withdrawn as number,
    });
  }
  // The domains are the whole of the score: a summary that disagrees with itself is not shown.
  const sum = (k: "correct" | "total") => domains.reduce((n, d) => n + d[k], 0);
  if (sum("correct") !== v.score.correct || sum("total") !== v.score.denominator) return null;
  return {
    sessionId: v.sessionId,
    courseId: v.courseId,
    finishedReason: v.finishedReason as FinishedReason,
    finishedAt: v.finishedAt,
    score: { correct: v.score.correct, denominator: v.score.denominator },
    counts: {
      total: c.total as number,
      answered: c.answered as number,
      correct: c.correct as number,
      withdrawn: c.withdrawn as number,
    },
    domains,
  };
}

/** One page of GET /results of a finished mock, or null (an active mock's page holds no outcome and is not one). */
export function readResultsPage(
  body: unknown,
): { summary: MockSummary; items: MockResultItem[]; nextCursor: number | null } | null {
  if (!isObject(body)) return null;
  const summary = readSummary(body.summary);
  if (summary === null || !Array.isArray(body.items)) return null;
  if (body.nextCursor !== null && !isCount(body.nextCursor)) return null;
  const items: MockResultItem[] = [];
  for (const raw of body.items) {
    const item = readResultItem(raw);
    if (item === null) return null;
    items.push(item);
  }
  return { summary, items, nextCursor: body.nextCursor as number | null };
}

// -------------------------------------------------------------------- disclosure

/**
 * The number of questions two independent mocks of the course are expected to share: the sum over domains of
 * `need` squared over `eligible` (each of the `need` questions of one mock is in the other with probability
 * `need / eligible`). A domain with nothing eligible adds nothing: it cannot be offered anyway.
 */
export function expectedOverlap(domains: ReadonlyArray<{ need: number; eligible: number }>): number {
  return domains.reduce((n, d) => (d.eligible > 0 ? n + (d.need * d.need) / d.eligible : n), 0);
}

/** A7-D7: most questions repeat when two mocks are expected to share more than half of a mock. */
export function mostQuestionsRepeat(a: Pick<MockAvailability, "domains" | "questionCount">): boolean {
  return expectedOverlap(a.domains) * 2 > a.questionCount;
}
