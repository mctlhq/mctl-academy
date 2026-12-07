/**
 * The mock-exam policy of the session domain (issue #710, proposal A7, PR1): pure, synchronous, database-free,
 * like policy.mjs, whose refusal shape, row readers, hashes and caps it reuses. Nothing imports it unless the
 * service was built with `mockEnabled`, and no route does, so with the policy off it changes nothing.
 *
 * What differs from a practice session (A7 design, "Policy differences from practice"):
 *
 *   items       the course's own quotas per domain, picked without replacement; no filter, size or domain
 *   expires_at  the start plus the course time limit, fixed: no write moves it
 *   actions     answer, clear, flag, unflag on ANY item, revisable; each accepted action is one version
 *   grading     at the answer, stored in the item row, and never sent before the session is finalized
 *   attempts    none while it is active; all of them, at once, when it is finalized
 *   ends        finish, replace, expiry; never because every item has an answer
 *
 * Disclosure. UNTIL the mock is finalized nothing that is a function of the answer key leaves this module: no
 * correctness, no count of correct answers (with free revision a count is a key oracle), no explanation, no
 * score. `withdrawn` of an unanswered item is a function of the public revision and of the keyed MAC, as in A4:
 * it says that an item changed, never which way. Two banks that differ only in their keys give byte-identical
 * output for every sequence of actions (tests/session-mock-key-recovery.test.mjs).
 *
 * "Could not observe" is never "observed absent": a mock configuration that cannot be read, a domain that the
 * bank cannot list, stored state that does not fit its own constraints is `temporarily_unavailable`, never a
 * deficit, an empty set or a score. Only a readable configuration with too few questions is
 * `mock_unavailable`.
 */
import { randomInt } from "node:crypto";
import { canonicalJson } from "./question-bank.mjs";
import {
  RESULTS_LIMIT,
  SessionPolicyError,
  actionHash,
  assertBank,
  assertNow,
  checkDailyItemCap,
  checkDailySessionCap,
  currentCard,
  decide,
  invalid,
  isCount,
  isNonEmptyString,
  isNullOr,
  isObject,
  isUuid,
  optionsById,
  projectItem,
  readMode,
  readSession,
  refuse,
  replayVerdict,
  sha256Hex,
  shuffle,
  unreadable,
  validateFinish,
} from "./policy.mjs";

// ------------------------------------------------------------------ constants

export const MOCK_MODE = "mock_exam";
/** The actions of a mock. `skip` is a practice action and is refused for a mock. */
export const MOCK_ACTIONS = Object.freeze(["answer", "clear", "flag", "unflag"]);
/** The typed errors of a mock that policy.mjs does not know. */
export const MOCK_ERROR_CODES = Object.freeze(["mock_unavailable"]);
/** The longest time limit a course may configure, in minutes. A larger value is a configuration that cannot be read. */
export const MAX_TIME_LIMIT_MINUTES = 24 * 60;

/**
 * A [0, 1) draw from the operating system's random source (47 bits), which is what a mock selection uses unless
 * a test injects its own.
 */
export const cryptoRandom = () => randomInt(0, 2 ** 47) / 2 ** 47;

const MINUTE_MS = 60 * 1000;

/**
 * A refusal: policy.mjs's for its own codes, and the same shape for the codes of a mock.
 *
 * @param {string} code
 * @param {{ persistExpiry?: boolean, detail?: string, deficits?: any[], reason?: string | null }} [extra]
 */
function mockRefuse(code, extra = {}) {
  if (!MOCK_ERROR_CODES.includes(code)) return refuse(code, extra);
  return {
    ok: false,
    code,
    withSnapshot: false,
    persistExpiry: extra.persistExpiry === true,
    ...(extra.detail === undefined ? {} : { detail: extra.detail }),
    ...(extra.deficits === undefined ? {} : { deficits: extra.deficits }),
    ...(extra.reason === undefined ? {} : { reason: extra.reason }),
  };
}

/** @typedef {import("./policy.mjs").Refusal} Refusal */
/** @typedef {{ ok: boolean, code?: string, withSnapshot?: boolean, persistExpiry?: boolean, detail?: string, [field: string]: any }} Decision */
/** @typedef {ReturnType<typeof import("./question-bank.mjs").loadQuestionBank>} QuestionBank */

/** @param {QuestionBank} bank */
function assertMockBank(bank) {
  assertBank(bank);
  if (typeof bank.getMockConfig !== "function") throw new TypeError("bank.getMockConfig is missing");
  return bank;
}

// --------------------------------------------------------------- availability

const isInt = (/** @type {unknown} */ v) => Number.isInteger(v);

/**
 * The mock configuration of a course, judged: counts that are integers in range, one block per domain of the
 * course in the course's own order. Anything else is stored state that cannot be read.
 *
 * @param {QuestionBank} bank
 * @param {string} courseId
 */
function readMockConfig(bank, courseId) {
  const course = bank.getCourse(courseId);
  const cfg = bank.getMockConfig(courseId);
  if (course === undefined) return null;
  if (!isObject(cfg)) throw unreadable("the mock configuration of a listed course");
  if (!isInt(cfg.questionCount) || cfg.questionCount < 1) throw unreadable("mock question count");
  if (
    !isInt(cfg.timeLimitMinutes) ||
    cfg.timeLimitMinutes < 1 ||
    cfg.timeLimitMinutes > MAX_TIME_LIMIT_MINUTES
  ) {
    throw unreadable("mock time limit");
  }
  if (typeof cfg.discloseBankSize !== "boolean") throw unreadable("mock disclosure flag");
  if (!Array.isArray(cfg.domains) || cfg.domains.length === 0) throw unreadable("mock domains");
  if (cfg.domains.length !== course.domains.length) throw unreadable("mock domains disagree with the course");
  cfg.domains.forEach((/** @type {any} */ d, /** @type {number} */ n) => {
    if (!isObject(d) || !isNonEmptyString(d.id) || !isNonEmptyString(d.title))
      throw unreadable("mock domain");
    if (d.id !== course.domains[n].id) throw unreadable("mock domains disagree with the course");
    if (!isInt(d.mockQuestions) || d.mockQuestions < 0) throw unreadable("mock domain quota");
  });
  return cfg;
}

/**
 * Whether a course can offer a mock, and why not. Computed from the serving bundle and the course's configuration
 * alone, with no learner and no write: the same function answers a start and the availability reads of the web
 * adapter and of the public catalogue tool. It holds counts only, never a question, an id or a key.
 *
 *   available     every domain has at least its `mock_questions` unique eligible questions and the quotas sum to
 *                 `question_count`
 *   reason        null, `deficit` (a domain is short), or `quota_mismatch` (the quotas do not sum to the count)
 *   deficits      the short domains as { domainId, need, eligible }
 *   domains       every domain as { domainId, title, need, eligible }
 *   bankSize      the eligible questions of the course (disclosed: A7-D7)
 *
 * @param {QuestionBank} bank
 * @param {string} courseId
 * @returns {Decision} { ok: true, available, reason, questionCount, timeLimitMinutes, discloseBankSize, bankSize,
 *   domains, deficits }, or a refusal: `invalid_input` for a course the catalogue does not list,
 *   `temporarily_unavailable` for a bank or a configuration that cannot be read
 */
export function mockAvailability(bank, courseId) {
  assertMockBank(bank);
  return decide(() => {
    if (!isNonEmptyString(courseId)) return invalid("courseId");
    const cfg = readMockConfig(bank, courseId);
    if (cfg === null) return invalid("courseId");
    const domains = cfg.domains.map((/** @type {any} */ d) => {
      const listed = bank.listQuestions(courseId, d.id);
      // The bank cannot list a domain that its own catalogue lists: it could not be read, which is not "zero".
      if (listed === undefined) throw unreadable("the bank does not list a domain of its course");
      return { domainId: d.id, title: d.title, need: d.mockQuestions, eligible: listed.length };
    });
    const whole = bank.listQuestions(courseId);
    if (whole === undefined) throw unreadable("the bank does not list its course");
    const eligibleSum = domains.reduce((/** @type {number} */ n, /** @type {any} */ d) => n + d.eligible, 0);
    if (eligibleSum !== whole.length) throw unreadable("the domains of a course do not add up to the course");
    const quotaSum = domains.reduce((/** @type {number} */ n, /** @type {any} */ d) => n + d.need, 0);
    const deficits = domains
      .filter((/** @type {any} */ d) => d.eligible < d.need)
      .map((/** @type {any} */ d) => ({ domainId: d.domainId, need: d.need, eligible: d.eligible }));
    const quotaMismatch = quotaSum !== cfg.questionCount;
    return {
      ok: true,
      available: !quotaMismatch && deficits.length === 0,
      reason: quotaMismatch ? "quota_mismatch" : deficits.length > 0 ? "deficit" : null,
      questionCount: cfg.questionCount,
      timeLimitMinutes: cfg.timeLimitMinutes,
      discloseBankSize: cfg.discloseBankSize,
      bankSize: whole.length,
      domains,
      deficits,
    };
  });
}

// --------------------------------------------------------- request validation

/** @param {any} v */
const sent = (v) => v !== undefined;

/**
 * A start of a mock: the key, the course, `mode` `mock_exam`, and optionally `replace`. `filter`, `size` and
 * `domainId` are refused whenever they are sent (a mock's items are the course's quotas, not a choice), `null`
 * included.
 *
 * @param {any} raw
 * @returns {Decision} a refusal, or { ok: true, request: { idempotencyKey, courseId, mode, replace } }
 */
export function validateMockStart(raw) {
  if (!isObject(raw)) return invalid("body");
  if (!isUuid(raw.idempotencyKey)) return invalid("idempotencyKey");
  if (!isNonEmptyString(raw.courseId)) return invalid("courseId");
  if (raw.mode !== MOCK_MODE) return invalid("mode");
  for (const field of ["filter", "size", "domainId"]) if (sent(raw[field])) return invalid(field);
  /** @type {{ sessionId: string, expectedSessionVersion: number } | null} */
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
      mode: MOCK_MODE,
      replace,
    },
  };
}

/**
 * The hash of a mock start, key excluded. `mode` is in it, so a key that was used for a practice start with
 * any payload is a conflict here and the other way round.
 *
 * @param {{ courseId: string, replace: { sessionId: string, expectedSessionVersion: number } | null }} request
 */
export function mockStartHash(request) {
  return sha256Hex(
    canonicalJson({
      courseId: request.courseId,
      mode: MOCK_MODE,
      replace:
        request.replace === null
          ? null
          : {
              sessionId: request.replace.sessionId,
              expectedSessionVersion: request.replace.expectedSessionVersion,
            },
    }),
  );
}

/**
 * An action of a mock: `answer` with an option, or `clear`, `flag`, `unflag` with none. `skip` is invalid.
 *
 * @param {any} raw
 * @returns {Decision} a refusal, or { ok: true, request: { sessionId, expectedSessionVersion, questionId,
 *   questionRevision, action, optionId (null unless answer), idempotencyKey } }
 */
export function validateMockSubmit(raw) {
  if (!isObject(raw)) return invalid("body");
  if (!isUuid(raw.sessionId)) return invalid("sessionId");
  if (!Number.isInteger(raw.expectedSessionVersion)) return invalid("expectedSessionVersion");
  if (!isNonEmptyString(raw.questionId)) return invalid("questionId");
  if (!isNonEmptyString(raw.questionRevision)) return invalid("questionRevision");
  if (!MOCK_ACTIONS.includes(raw.action)) return invalid("action");
  if (raw.action === "answer" && !isNonEmptyString(raw.optionId)) return invalid("optionId");
  if (raw.action !== "answer" && raw.optionId !== undefined && raw.optionId !== null)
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
 * The `position` of a get of a mock: absent, or an integer from 0. Whether it names an item is judged against the
 * items.
 *
 * @param {any} raw
 * @returns {Decision} { ok: true, position: number | null } or a refusal
 */
export function validateMockPosition(raw) {
  if (raw === undefined) return { ok: true, position: null };
  return isCount(raw) ? { ok: true, position: raw } : invalid("position");
}

// ---------------------------------------------------------------- stored state

/**
 * @typedef {object} MockItemRow
 * @property {number} position
 * @property {string} questionId
 * @property {string} questionRevision
 * @property {string} contentMac
 * @property {string[]} optionOrder
 * @property {string} domainId
 * @property {boolean} flagged
 * @property {string | null} selectedOptionId
 * @property {boolean | null} correct stored at the answer; never sent before the finalization
 * @property {Date | string | null} attemptedAt the `attempted_at` of the item's attempt; null until finalized
 * @property {Date | null} skippedAt always null for a mock
 * @property {string | null} actionKey always null for a mock (its receipts are in academy_session_action)
 * @property {string | null} actionHash always null for a mock
 * @property {boolean | null} finalizedWithdrawn null while active, and for an answered item
 */
/** @typedef {MockItemRow & { state: "answered" | "pending" }} MockItem */

/**
 * @param {any} raw
 * @returns {MockItem}
 */
function readMockItem(raw) {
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
  if (!isNonEmptyString(i.domainId)) throw unreadable("item domain");
  if (typeof i.flagged !== "boolean") throw unreadable("item flag");
  if (!isNullOr(i.selectedOptionId, isNonEmptyString)) throw unreadable("item selection");
  if (!isNullOr(i.correct, (v) => typeof v === "boolean")) throw unreadable("item outcome");
  if (!isNullOr(i.finalizedWithdrawn, (v) => typeof v === "boolean"))
    throw unreadable("item finalization mark");
  if (
    !isNullOr(
      i.attemptedAt,
      (v) => (typeof v === "string" || v instanceof Date) && Number.isFinite(new Date(v).getTime()),
    )
  ) {
    throw unreadable("item attempt time");
  }
  // Fields that a mock never uses are NULL; an `undefined` is a column that was not read.
  if (i.skippedAt !== null || i.actionKey !== null || i.actionHash !== null)
    throw unreadable("a mock item carries a practice field");
  const answered = i.selectedOptionId !== null;
  if (answered) {
    if (!order.includes(i.selectedOptionId)) throw unreadable("item selection is not one of its options");
    if (i.correct === null) throw unreadable("answered item");
    if (i.finalizedWithdrawn !== null) throw unreadable("an answered item has a finalization mark");
  } else if (i.correct !== null || i.attemptedAt !== null) {
    throw unreadable("pending item");
  }
  return { ...i, state: answered ? "answered" : "pending" };
}

/**
 * The items of a mock session in position order, tied to the session that holds them: while it is active no item
 * carries a finalization mark or an attempt; once it is finished every answered item carries its attempt and every
 * unanswered one its mark. An empty list is a read that returned nothing.
 *
 * @param {any} items
 * @param {{ status: string }} session a row that readSession returned
 * @returns {MockItem[]}
 */
export function readMockItems(items, session) {
  if (!Array.isArray(items) || items.length === 0) throw unreadable("items");
  const read = items.map(readMockItem).sort((a, b) => a.position - b.position);
  for (let n = 1; n < read.length; n += 1) {
    if (read[n].position === read[n - 1].position) throw unreadable("item position repeated");
  }
  if (new Set(read.map((i) => i.questionId)).size !== read.length) throw unreadable("question repeated");
  const finished = session.status === "finished";
  for (const item of read) {
    if (finished) {
      if (item.state === "answered" && item.attemptedAt === null)
        throw unreadable("a finished mock with an answer that has no attempt");
      if (item.state === "pending" && item.finalizedWithdrawn === null)
        throw unreadable("a finished mock with an unmarked item");
    } else if (item.finalizedWithdrawn !== null || item.attemptedAt !== null) {
      throw unreadable("an active mock holds a finalization");
    }
  }
  return read;
}

/**
 * The row of a mock session, after the store's ownership check: the id the request named first (another id is
 * `not_found`), then the whole row. A row of another mode is a wrong dispatch, not a mock.
 *
 * @param {any} session
 * @param {string} requestedId
 * @returns {Refusal | import("./policy.mjs").SessionRow}
 */
function readNamedMockSession(session, requestedId) {
  readMode(session);
  if (!isNonEmptyString(session.id)) throw unreadable("session id");
  if (session.id.toLowerCase() !== requestedId) return refuse("not_found");
  return readMockSession(session);
}

/**
 * @param {any} session
 * @returns {import("./policy.mjs").SessionRow}
 */
export function readMockSession(session) {
  const s = readSession(session);
  if (s.mode !== MOCK_MODE) throw unreadable("a session that is not a mock was dispatched as one");
  if (s.domainId !== null || s.filter !== "all") throw unreadable("a mock with a domain or a filter");
  return s;
}

/** True when a session stored active is at or past its fixed deadline on the clock read after its lock. */
export const isMockExpired = (
  /** @type {{ status: string, expiresAt: Date }} */ s,
  /** @type {Date} */ now,
) => s.status === "active" && assertNow(now).getTime() >= s.expiresAt.getTime();

/**
 * @param {MockItem} item
 * @param {QuestionBank} bank
 */
const isAvailable = (item, bank) => bank.isUnchanged(item.questionId, item.questionRevision, item.contentMac);

/**
 * Per item, whether it is withdrawn: before the finalization an unanswered item that is not eligible in this
 * bundle; after it, the mark that the finalization stored (the bundle can change later, the result cannot).
 *
 * @param {MockItem[]} items
 * @param {boolean} finished
 * @param {QuestionBank} bank
 */
function withdrawnOf(items, finished, bank) {
  return items.map((item) =>
    item.state === "answered"
      ? false
      : finished
        ? item.finalizedWithdrawn === true
        : !isAvailable(item, bank),
  );
}

/**
 * The stored score of a finished mock bound to its items, as checkStoredScore binds a practice session's: the
 * correct count is the correct answers, the denominator is the answered items and the unanswered items that were
 * eligible, the withdrawn count is the marked ones, and the two add up to the items. A score that does not fit is
 * state that cannot be trusted.
 *
 * @param {{ status: string, scoreCorrect: number | null, scoreDenominator: number | null, withdrawnCount: number | null }} session
 * @param {MockItem[]} items
 */
export function checkMockStoredScore(session, items) {
  if (session.status !== "finished") return;
  let answered = 0;
  let correct = 0;
  let unanswered = 0;
  let withdrawn = 0;
  for (const item of items) {
    if (item.state === "answered") {
      answered += 1;
      if (item.correct) correct += 1;
    } else if (item.finalizedWithdrawn) withdrawn += 1;
    else unanswered += 1;
  }
  if (session.scoreCorrect !== correct) throw unreadable("stored score_correct is not the correct answers");
  if (session.scoreDenominator !== answered + unanswered)
    throw unreadable("stored denominator does not fit the items");
  if (session.withdrawnCount !== withdrawn) throw unreadable("stored withdrawn count does not fit the items");
}

// ------------------------------------------------------------------ selection

/**
 * Which questions a new mock holds: exactly each domain's quota, uniformly at random without replacement inside
 * the domain, the domains in the course's configured order, so the positions are grouped by domain. No Mini Mock,
 * no borrowing from another domain: a domain that is short makes the mock unavailable (`mock_unavailable`, with
 * the deficits, nothing written). The option order of each item is shuffled and stored.
 *
 * Checks, in order: input, a mock is a web start only (`channel`), availability, the daily session cap, the daily
 * item cap (the mock's whole question count; a session is never shortened to fit).
 *
 * @param {object} args
 * @param {QuestionBank} args.bank
 * @param {any} args.request the body as the client sent it
 * @param {string} args.channel only `web`: a mock is never started over MCP (A4 D2)
 * @param {{ sessions: number, items: number }} args.quota the counts of today (UTC) on this channel
 * @param {Date} args.now the database clock at the start
 * @param {() => number} [args.random] a [0, 1) source; the operating system's by default
 * @returns {Decision} a refusal, or { ok: true, request, bankVersion, timeLimitMinutes, session (the creating
 *   write), items ({ position, questionId, questionRevision, contentMac, optionOrder, domainId } each),
 *   quotaDelta: { sessions: 1, items } }
 */
export function planNewMockSession({ bank, request, channel, quota, now, random = cryptoRandom }) {
  assertMockBank(bank);
  assertNow(now);
  return decide(() => {
    const checked = validateMockStart(request);
    if (!checked.ok) return checked;
    const req = checked.request;
    if (channel !== "web")
      return refuse("mode_not_available", { detail: "a mock starts on the web channel only" });
    const availability = mockAvailability(bank, req.courseId);
    if (!availability.ok) return availability;
    if (!availability.available) {
      return mockRefuse("mock_unavailable", { deficits: availability.deficits, reason: availability.reason });
    }
    const sessionCap = checkDailySessionCap(channel, quota);
    if (!sessionCap.ok) return sessionCap;
    const itemCap = checkDailyItemCap(channel, quota, availability.questionCount);
    if (!itemCap.ok) return itemCap;

    /** @type {any[]} */
    const chosen = [];
    for (const d of availability.domains) {
      const pool = /** @type {ReadonlyArray<any>} */ (bank.listQuestions(req.courseId, d.domainId));
      chosen.push(...shuffle(pool, random).slice(0, d.need));
    }
    if (
      chosen.length !== availability.questionCount ||
      new Set(chosen.map((e) => e.id)).size !== chosen.length
    ) {
      throw unreadable("a mock selection that is not the quotas of unique questions");
    }
    return {
      ok: true,
      request: req,
      bankVersion: bank.bankVersion,
      timeLimitMinutes: availability.timeLimitMinutes,
      session: {
        mode: MOCK_MODE,
        courseId: req.courseId,
        domainId: null,
        filter: "all",
        status: "active",
        version: 1,
        expiresAt: new Date(now.getTime() + availability.timeLimitMinutes * MINUTE_MS),
      },
      items: chosen.map((entry, position) => ({
        position,
        questionId: entry.id,
        questionRevision: entry.questionRevision,
        contentMac: entry.contentMac,
        optionOrder: shuffle(
          entry.question.options.map((/** @type {any} */ o) => o.id),
          random,
        ),
        domainId: entry.domain,
      })),
      quotaDelta: { sessions: 1, items: chosen.length },
    };
  });
}

// --------------------------------------------------------------- start decision

/**
 * The decisions of a mock start about the key's receipt, the learner's active mock of the course and `replace`.
 * The caller has finalized every mock of those it locked that was stored active and past its deadline BEFORE
 * calling, so `active` and `target` are what remains: an unfinished mock whose deadline has not passed, or a
 * finished one. One that is still expired is a wrong call.
 *
 * `receipt`, `active` and `target`: `null` is "looked up, there is none", `undefined` is "not read" and is refused.
 *
 * @param {object} args
 * @param {any} args.request the body as the client sent it
 * @param {{ hash: string } | null} args.receipt
 * @param {any} args.active the learner's active mock of the course
 * @param {any} [args.target] the session that `replace` names; read only when `replace` is sent
 * @param {Date} args.now
 * @returns {Decision} a refusal; { ok: true, kind: "replay", request }; { ok: true, kind: "resume", session,
 *   request }; or { ok: true, kind: "create", replaces (an id or null), request }
 */
export function decideMockStart({ request, receipt, active, target, now }) {
  assertNow(now);
  return decide(() => {
    const checked = validateMockStart(request);
    if (!checked.ok) return checked;
    const req = checked.request;

    if (receipt === undefined) throw unreadable("the receipt of the start key was not read");
    if (receipt !== null) {
      if (!isObject(receipt)) throw unreadable("receipt");
      const verdict = replayVerdict(receipt.hash, mockStartHash(req));
      return verdict.ok ? { ok: true, kind: "replay", request: req } : verdict;
    }

    if (active === undefined) throw unreadable("the active session was not read");
    /** @type {import("./policy.mjs").SessionRow | null} */
    let current = null;
    if (active !== null) {
      current = readMockSession(active);
      if (current.courseId !== req.courseId || current.status !== "active") {
        throw unreadable("the active session is not the learner's active mock of this course");
      }
      if (isMockExpired(current, now))
        throw new TypeError("an expired mock must be finalized before a start is decided");
    }

    if (req.replace !== null) {
      if (target === undefined) throw unreadable("the session to replace was not read");
      if (target === null) return refuse("not_found");
      readMode(target);
      if (!isNonEmptyString(target.id)) throw unreadable("session id");
      if (target.id.toLowerCase() !== req.replace.sessionId) return refuse("not_found");
      if (target.mode !== MOCK_MODE) return refuse("mode_not_available");
      const t = readMockSession(target);
      if (t.courseId !== req.courseId) return invalid("replace.courseId");
      if (t.status === "finished") return refuse("session_finished");
      if (isMockExpired(t, now))
        throw new TypeError("an expired mock must be finalized before a start is decided");
      if (t.version !== req.replace.expectedSessionVersion) return refuse("version_conflict");
      if (current === null || current.id !== t.id)
        throw unreadable("the active session and the session to replace disagree");
      return { ok: true, kind: "create", replaces: t.id, request: req };
    }

    if (current !== null) return { ok: true, kind: "resume", session: current, request: req };
    return { ok: true, kind: "create", replaces: null, request: req };
  });
}

// -------------------------------------------------------------- submit decision

/**
 * @typedef {object} MockEffect what an accepted action writes
 * @property {string} action
 * @property {number} position
 * @property {string} questionId
 * @property {string | null} selectedOptionId the item's selection after the action
 * @property {boolean | null} correct the stored outcome after the action: never sent
 * @property {boolean} flagged the item's flag after the action
 * @property {string} actionKey
 * @property {string} actionHash
 * @property {number} resultingVersion
 * @property {{ status: "active", finishedReason: null, version: number, expiresAt: Date, finishedAt: null, score: null }} session
 */

/**
 * An action of a mock after the store locked the learner and the session. The first check that fails decides:
 * input, the named session, the deadline (a session stored active at or past `expires_at` is a refusal that asks
 * the caller to finalize it, `persistExpiry`, and to decide again on what the finalization left), the replay by
 * key (on an active or a finished session alike), a finished session, the version, the item, the option.
 *
 * Any item can be acted on in any order and any number of times while the mock is active. An item that changed
 * since the start is `question_unavailable` for every action; an item that was never in the session is
 * `stale_item`.
 *
 * @param {object} args
 * @param {any} args.session
 * @param {any[]} args.items every item of the session
 * @param {{ hash: string, position: number, resultingVersion: number } | null | undefined} args.receipt the receipt
 *   of the request's key in this session (null: none; undefined: not read)
 * @param {any} args.request the body as the client sent it
 * @param {QuestionBank} args.bank
 * @param {Date} args.now the database clock, read after the session lock
 * @returns {Decision} a refusal; { ok: true, replayed: true, persistExpiry: false, request, receipt }; or
 *   { ok: true, replayed: false, persistExpiry: false, request, effect: MockEffect }
 */
export function decideMockSubmit({ session, items, receipt, request, bank, now }) {
  assertMockBank(bank);
  assertNow(now);
  return decide(() => {
    const checked = validateMockSubmit(request);
    if (!checked.ok) return checked;
    const req = checked.request;

    const s = readNamedMockSession(session, req.sessionId);
    if ("ok" in s) return s;
    const read = readMockItems(items, s);
    if (receipt === undefined) throw unreadable("the receipt of the action key was not read");

    // The deadline comes before the replay: a replay on an expired mock finalizes first and then answers from
    // the finished session, so it never returns an active snapshot that finalizes nothing.
    if (isMockExpired(s, now)) return refuse("session_finished", { persistExpiry: true });

    if (receipt !== null) {
      if (!isObject(receipt) || !isCount(receipt.position) || !isCount(receipt.resultingVersion)) {
        throw unreadable("action receipt");
      }
      const verdict = replayVerdict(receipt.hash, actionHash(req));
      if (!verdict.ok) return verdict;
      if (!read.some((i) => i.position === receipt.position))
        throw unreadable("a receipt for an item that is not there");
      return { ok: true, replayed: true, persistExpiry: false, request: req, receipt };
    }

    if (s.status === "finished") return refuse("session_finished");
    if (req.expectedSessionVersion !== s.version) return refuse("version_conflict");

    const named = read.find((i) => i.questionId === req.questionId);
    if (!named) return refuse("stale_item");
    if (req.questionRevision !== named.questionRevision) return refuse("stale_item");
    if (!isAvailable(named, bank)) return refuse("question_unavailable");

    let selectedOptionId = named.selectedOptionId;
    let correct = named.correct;
    let flagged = named.flagged;
    if (req.action === "answer") {
      // What the learner was shown is the stored order, so it must be a permutation of the options graded against.
      const question = bank.getQuestion(named.questionId)?.question;
      if (!question) throw unreadable("an available item has no question");
      const option = optionsById(question, named).get(req.optionId);
      if (!option) return refuse("unknown_option");
      selectedOptionId = req.optionId;
      correct = option.correct;
    } else if (req.action === "clear") {
      selectedOptionId = null;
      correct = null;
    } else {
      flagged = req.action === "flag";
    }
    return {
      ok: true,
      replayed: false,
      persistExpiry: false,
      request: req,
      effect: {
        action: req.action,
        position: named.position,
        questionId: named.questionId,
        selectedOptionId,
        correct,
        flagged,
        actionKey: req.idempotencyKey,
        actionHash: actionHash(req),
        resultingVersion: s.version + 1,
        session: {
          status: "active",
          finishedReason: null,
          version: s.version + 1,
          // Never extended: no write moves the deadline of a mock.
          expiresAt: new Date(s.expiresAt.getTime()),
          finishedAt: null,
          score: null,
        },
      },
    };
  });
}

/**
 * The learner's explicit end of a mock: input, the named session, the deadline (a refusal that asks the caller to
 * finalize, as above), a finished session, the version. Its effect is the finalization with the reason
 * `ended_by_learner`.
 *
 * @param {object} args
 * @param {any} args.session
 * @param {any[]} args.items
 * @param {any} args.request
 * @param {QuestionBank} args.bank
 * @param {Date} args.now the database clock read after the session lock
 * @returns {Decision} a refusal, or { ok: true, persistExpiry: false, request, effect: MockFinalization }
 */
export function decideMockFinish({ session, items, request, bank, now }) {
  assertMockBank(bank);
  assertNow(now);
  return decide(() => {
    const checked = validateFinish(request);
    if (!checked.ok) return checked;
    const req = checked.request;
    const s = readNamedMockSession(session, req.sessionId);
    if ("ok" in s) return s;
    const read = readMockItems(items, s);
    if (isMockExpired(s, now)) return refuse("session_finished", { persistExpiry: true });
    if (s.status === "finished") return refuse("session_finished");
    if (req.expectedSessionVersion !== s.version) return refuse("version_conflict");
    return {
      ok: true,
      persistExpiry: false,
      request: req,
      effect: planMockFinalization({ session: s, items: read, bank, clock: now, event: "finish" }),
    };
  });
}

// ----------------------------------------------------------------- finalization

/**
 * @typedef {object} MockFinalization what finalizing a mock writes
 * @property {"expired" | "ended_by_learner" | "replaced"} reason
 * @property {Date} instant the time of its attempts and of the finish: the clock, or `expires_at` if the clock
 *   went past it, so that a practice answer given later stays the latest attempt
 * @property {Array<{ position: number, questionId: string, domain: string, correct: boolean, linked: boolean }>} attempts
 *   one per answered item (linked to the item) and, when the mock has at least one answer, one incorrect attempt
 *   per eligible unanswered item (unlinked)
 * @property {Array<{ position: number, withdrawn: boolean }>} marks the mark of every unanswered item
 * @property {{ status: "finished", finishedReason: string, version: number, expiresAt: Date, finishedAt: Date,
 *   score: { correct: number, denominator: number, withdrawn: number } }} session
 */

/**
 * The finalization of an active mock (A7 design, "Finalization"), as a plan; the store writes it in the caller's
 * transaction after the session lock, and a finished session is the caller's no-op, never planned again.
 *
 *   - answered items: one attempt each with the stored correctness and the stored domain
 *   - unanswered items still eligible: an incorrect attempt each if the mock has at least one answer, none if it
 *     has none (A7-D2); either way they are in the denominator
 *   - unanswered items that changed or are gone: withdrawn, no attempt, out of the denominator
 *   - the score, the denominator and the withdrawn count are stored once
 *
 * `event` `expire` is for a mock whose deadline the clock has reached, and the others for one it has not.
 *
 * @param {object} args
 * @param {any} args.session a mock stored active
 * @param {any[]} args.items
 * @param {QuestionBank} args.bank
 * @param {Date} args.clock the database clock
 * @param {"finish" | "replace" | "expire"} args.event
 * @returns {MockFinalization}
 */
export function planMockFinalization({ session, items, bank, clock, event }) {
  assertMockBank(bank);
  assertNow(clock);
  if (!["finish", "replace", "expire"].includes(event)) throw new TypeError(`cannot end a mock by ${event}`);
  const s = readMockSession(session);
  if (s.status !== "active") throw new TypeError("a finished mock has no further transition");
  const expired = isMockExpired(s, clock);
  if (expired !== (event === "expire")) {
    throw new TypeError(event === "expire" ? "the mock has not expired" : "the mock has expired");
  }
  const read = readMockItems(items, s);
  const hasAnswer = read.some((i) => i.state === "answered");
  const instant = new Date(Math.min(clock.getTime(), s.expiresAt.getTime()));

  /** @type {MockFinalization["attempts"]} */
  const attempts = [];
  /** @type {MockFinalization["marks"]} */
  const marks = [];
  let correct = 0;
  let denominator = 0;
  let withdrawn = 0;
  for (const item of read) {
    if (item.state === "answered") {
      const verdict = /** @type {boolean} */ (item.correct);
      attempts.push({
        position: item.position,
        questionId: item.questionId,
        domain: item.domainId,
        correct: verdict,
        linked: true,
      });
      denominator += 1;
      if (verdict) correct += 1;
    } else if (isAvailable(item, bank)) {
      marks.push({ position: item.position, withdrawn: false });
      denominator += 1;
      if (hasAnswer) {
        attempts.push({
          position: item.position,
          questionId: item.questionId,
          domain: item.domainId,
          correct: false,
          linked: false,
        });
      }
    } else {
      marks.push({ position: item.position, withdrawn: true });
      withdrawn += 1;
    }
  }
  const reason = expired ? "expired" : event === "replace" ? "replaced" : "ended_by_learner";
  return {
    reason,
    instant,
    attempts,
    marks,
    session: {
      status: "finished",
      finishedReason: reason,
      version: s.version + 1,
      expiresAt: new Date(s.expiresAt.getTime()),
      finishedAt: new Date(instant.getTime()),
      score: { correct, denominator, withdrawn },
    },
  };
}

// ------------------------------------------------------------------ projection

/**
 * What a snapshot, a result and a card may say about a mock at `now`. A mock stored active whose deadline the
 * clock has reached is reported finished and expired with no outcome (the callers finalize it first; this is the
 * defence for a reader that did not).
 *
 * @param {any} session
 * @param {MockItem[]} read
 * @param {QuestionBank} bank
 * @param {Date} now
 */
function stateOf(session, read, bank, now) {
  const s = readMockSession(session);
  const finished = s.status === "finished";
  const reported = finished || isMockExpired(s, now);
  const withdrawnFlags = withdrawnOf(read, finished, bank);
  return { s, finished, reported, withdrawnFlags };
}

/**
 * @param {MockItem[]} read
 * @param {boolean[]} withdrawnFlags
 */
function entries(read, withdrawnFlags) {
  return read.map((item, n) => ({
    position: item.position,
    answered: item.state === "answered",
    flagged: item.flagged,
    withdrawn: withdrawnFlags[n],
    selectedOptionId: item.selectedOptionId,
  }));
}

/**
 * The snapshot of a mock: status, counts, the items with the learner's own selections, and one card.
 *
 *   - an active mock's `counts` hold no `correct` and no `skipped`: with free revision a count of correct answers
 *     is an oracle for the key. A finished mock's hold its stored `correct`;
 *   - `items[]` is { position, answered, flagged, withdrawn, selectedOptionId } for every item: the learner's own
 *     choice and marks, never a function of the key (A8-D3);
 *   - `currentItem` is the card of the item at `position`, or without it the first unanswered available item, else
 *     the first available one; null for a finished mock and for an item that is not available;
 *   - `serverNow` is the clock the snapshot was judged at.
 *
 * @param {object} args
 * @param {any} args.session
 * @param {any[]} args.items
 * @param {QuestionBank} args.bank
 * @param {Date} args.now
 * @param {number | null} [args.position] the item whose card is returned, from a get with `position`
 */
export function projectMockSnapshot({ session, items, bank, now, position = null }) {
  assertMockBank(bank);
  assertNow(now);
  const s0 = readMockSession(session);
  const read = readMockItems(items, s0);
  checkMockStoredScore(s0, read);
  const { s, finished, reported, withdrawnFlags } = stateOf(session, read, bank, now);
  if (position !== null && !read.some((i) => i.position === position)) {
    throw new SessionPolicyError("invalid_input", "position names no item");
  }

  const answered = read.filter((i) => i.state === "answered").length;
  const withdrawn = withdrawnFlags.filter(Boolean).length;
  const remaining = read.filter((i, n) => i.state === "pending" && !withdrawnFlags[n]).length;
  const counts = finished
    ? { total: read.length, answered, correct: /** @type {number} */ (s.scoreCorrect), withdrawn, remaining }
    : { total: read.length, answered, withdrawn, remaining };

  /** @type {MockItem | null} */
  let current = null;
  if (!reported) {
    if (position !== null) current = read.find((i) => i.position === position) ?? null;
    else {
      current =
        read.find((i) => i.state === "pending" && isAvailable(i, bank)) ??
        read.find((i) => isAvailable(i, bank)) ??
        null;
    }
    if (current !== null && !isAvailable(current, bank)) current = null;
  }
  return {
    sessionId: s.id,
    mode: s.mode,
    courseId: s.courseId,
    domainId: s.domainId,
    filter: s.filter,
    status: reported ? "finished" : "active",
    ...(reported ? { finishedReason: finished ? s.finishedReason : "expired" } : {}),
    sessionVersion: s.version,
    expiresAt: s.expiresAt.toISOString(),
    serverNow: now.toISOString(),
    counts,
    items: entries(read, withdrawnFlags),
    currentItem:
      current === null
        ? null
        : {
            ...currentCard(current, bank),
            selectedOptionId: current.selectedOptionId,
            flagged: current.flagged,
          },
  };
}

/**
 * The per-domain result of a finished mock, in the order the domains first appear in the items (the course's
 * configured order). `total` is the scored denominator, `correct + incorrect + unanswered`; withdrawn items are
 * counted apart and are out of it.
 *
 * @param {MockItem[]} read
 * @param {QuestionBank} bank
 * @param {string} courseId
 */
function domainResults(read, bank, courseId) {
  const titles = new Map((bank.getCourse(courseId)?.domains ?? []).map((d) => [d.id, d.title]));
  /** @type {Map<string, { domainId: string, title: string | null, correct: number, incorrect: number, unanswered: number, total: number, withdrawn: number }>} */
  const byDomain = new Map();
  for (const item of read) {
    let row = byDomain.get(item.domainId);
    if (!row) {
      row = {
        domainId: item.domainId,
        title: titles.get(item.domainId) ?? null,
        correct: 0,
        incorrect: 0,
        unanswered: 0,
        total: 0,
        withdrawn: 0,
      };
      byDomain.set(item.domainId, row);
    }
    if (item.state === "answered") {
      if (item.correct) row.correct += 1;
      else row.incorrect += 1;
    } else if (item.finalizedWithdrawn) row.withdrawn += 1;
    else row.unanswered += 1;
  }
  for (const row of byDomain.values()) row.total = row.correct + row.incorrect + row.unanswered;
  return [...byDomain.values()];
}

/**
 * `summary` of the results of a mock: the snapshot without `currentItem` and `items`, plus `finishedAt` and
 * `score`. An active mock has `finishedAt: null`, `score: null` and no `domains`: it returns no outcome at all.
 * A finished one adds `domains`, and its `score` is the stored one.
 *
 * @param {object} args
 * @param {any} args.session
 * @param {any[]} args.items
 * @param {QuestionBank} args.bank
 * @param {Date} args.now
 */
export function projectMockSummary({ session, items, bank, now }) {
  const rest = /** @type {Record<string, any>} */ ({ ...projectMockSnapshot({ session, items, bank, now }) });
  delete rest.currentItem;
  delete rest.items;
  const s = readMockSession(session);
  if (s.status !== "finished") return { ...rest, finishedAt: null, score: null };
  const read = readMockItems(items, s);
  const domains = domainResults(read, bank, s.courseId);
  const sum = (/** @type {"correct" | "total"} */ field) => domains.reduce((n, d) => n + d[field], 0);
  if (sum("correct") !== s.scoreCorrect || sum("total") !== s.scoreDenominator) {
    throw unreadable("the domains of a finished mock do not add up to its score");
  }
  return {
    ...rest,
    finishedAt: /** @type {Date} */ (s.finishedAt).toISOString(),
    score: {
      correct: /** @type {number} */ (s.scoreCorrect),
      denominator: /** @type {number} */ (s.scoreDenominator),
    },
    domains,
  };
}

/**
 * One item of the results of a finished mock. An answered item is A4's (the full card with its key and
 * explanations while it is unchanged; position, id, the learner's choice, the outcome and `contentChanged` once
 * it changed). An unanswered one is `unanswered`, or `withdrawn` with `contentChanged` when the finalization
 * marked it, whatever the bundle says today; an unanswered one that was eligible then and has changed since is
 * still `unanswered`, and says `contentChanged`.
 *
 * @param {MockItem} item
 * @param {QuestionBank} bank
 */
function finishedResultItem(item, bank) {
  if (item.state === "answered") return { ...projectItem(item, bank), flagged: item.flagged };
  const base = { position: item.position, questionId: item.questionId };
  if (item.finalizedWithdrawn)
    return { ...base, status: "withdrawn", contentChanged: true, flagged: item.flagged };
  return {
    ...base,
    status: "unanswered",
    ...(isAvailable(item, bank) ? {} : { contentChanged: true }),
    flagged: item.flagged,
  };
}

/**
 * One page of the results of a mock, in position order from `cursor`. An active mock's page holds the snapshot's
 * `items[]` entries (the learner's own selections and marks) and no outcome of any kind; a finished mock's holds
 * the full items. `nextCursor` is the position of the first item after the page, or null.
 *
 * @param {object} args
 * @param {any} args.session
 * @param {any[]} args.items
 * @param {QuestionBank} args.bank
 * @param {Date} args.now
 * @param {number} args.cursor
 * @param {number} args.limit
 * @returns {{ items: any[], nextCursor: number | null }}
 */
export function pageMockResults({ session, items, bank, now, cursor, limit }) {
  assertMockBank(bank);
  assertNow(now);
  if (!isCount(cursor)) throw new TypeError("cursor must be an integer from 0");
  if (!Number.isInteger(limit) || limit < RESULTS_LIMIT.min || limit > RESULTS_LIMIT.max) {
    throw new TypeError(`limit must be an integer from ${RESULTS_LIMIT.min} to ${RESULTS_LIMIT.max}`);
  }
  const s0 = readMockSession(session);
  const read = readMockItems(items, s0);
  checkMockStoredScore(s0, read);
  const { finished, withdrawnFlags } = stateOf(session, read, bank, now);
  const all = finished ? read.map((item) => finishedResultItem(item, bank)) : entries(read, withdrawnFlags);
  const rest = all.filter((item) => item.position >= cursor);
  return {
    items: rest.slice(0, limit),
    nextCursor: rest.length > limit ? rest[limit].position : null,
  };
}
