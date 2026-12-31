/**
 * The service of the practice-session domain (issue #707, slices 1d and 1e):
 * `start`, `get`, `submit`, `finish` and `results`, and the purge that every
 * start runs. Nothing imports it yet, so it changes nothing in production. It is the only writer: it takes the locks and the transaction
 * from store.mjs, asks policy.mjs what to do, and writes what the policy said.
 * It holds no rule of its own.
 *
 * Built here: start (new, resumed and replayed, with `replace`, with the expiry of
 * an expired active session stored first), get (by id or by course), submit
 * (answer and skip, replay, completion by the last answer, the expiry of an
 * expired session stored by the request that meets it), finish (the learner's
 * explicit end, the expiry stored by a finish that meets one), results (one page
 * and the summary of one committed state, nothing written, an expiry only
 * reported) and the purge. A start purges once its own transaction has ended,
 * whatever it answered, in a transaction of its own whose error is handed to
 * `onPurgeError` and swallowed ("Implementation clarifications", line 6).
 *
 * Answers. A success is a plain object: `start` returns `{ snapshot, resumed }`,
 * `get` `{ snapshot }`, `submit` `{ feedback, snapshot, replayed }`. A refusal is
 * a thrown SessionError, which is the typed error of the design: `code` is one of
 * ERROR_CODES, and `snapshot` is there for the five codes that carry one and for
 * no other. A thrown error that is not a SessionError is not a domain answer
 * (a database error that the design does not map, a programming error); it is
 * never turned into one.
 *
 * Everything that reaches a client is built by the policy projections from the
 * public fields of a question: no answer key, no `correct` before an answer, no
 * explanation before one, no MAC and no `bank_version` is ever passed on from
 * here, and the `detail` of a refusal, which the policy keeps for logs, stays off
 * the error's enumerable fields.
 *
 * "Could not observe" is never "observed absent": a row the policy cannot read, a
 * stored score that does not fit its items, a lock or statement timeout, a pool
 * that could not lend a connection and a lost connection are
 * `temporarily_unavailable`; none of them is an empty result, a created session or
 * a successful transition. A statement that touched no row it had to touch
 * (store.exactlyOne) is an impossible state under the locks: it throws a plain
 * Error, which is not mapped here, with nothing committed. It is a server error,
 * never a domain answer.
 */
import {
  CHANNELS,
  DAILY_CAPS,
  MODES,
  SessionPolicyError,
  checkModeImplemented,
  decideFinish,
  decideStart,
  decideSubmit,
  finishEffect,
  isExpired,
  pageResults,
  planNewSession,
  projectFeedback,
  projectSnapshot,
  projectSummary,
  startHash,
  utcDay,
  validateFinish,
  validateGet,
  validateResults,
  validateStart,
  validateSubmit,
} from "./policy.mjs";
import { SessionError } from "./errors.mjs";
import {
  cryptoRandom,
  mockAvailability as judgeMockAvailability,
  validateMockSubmit,
} from "./mock-policy.mjs";
import { projectMockAvailability } from "../mock-availability.mjs";
import { createMockOperations } from "./mock-service.mjs";
import * as store from "./store.mjs";

export { SessionError };

const isNonEmptyString = (/** @type {unknown} */ v) => typeof v === "string" && v.length > 0;

/** @param {unknown} userId */
function assertUser(userId) {
  if (!isNonEmptyString(userId) || store.cannotBeStored(userId)) {
    throw new TypeError("userId must come from the web session");
  }
  return /** @type {string} */ (userId);
}

/** @param {string} what */
const unreadable = (what) =>
  new SessionPolicyError("temporarily_unavailable", `stored state unreadable: ${what}`);

/**
 * The refusal of a policy decision as the typed error, with the snapshot built
 * only when the code carries one.
 *
 * @param {{ code?: string, detail?: string, withSnapshot?: boolean }} refusal
 * @param {() => any} [snapshot]
 */
function errorOf(refusal, snapshot) {
  const code = /** @type {string} */ (refusal.code);
  if (refusal.withSnapshot) {
    // A caller with no snapshot to build passes none: calling `undefined` is the programming error, thrown as it is.
    return new SessionError(code, {
      snapshot: /** @type {() => any} */ (snapshot)(),
      detail: refusal.detail,
    });
  }
  return new SessionError(code, { detail: refusal.detail });
}

/**
 * The stored mode of a row is checked before anything else of the row is read:
 * a mode this release does not implement is `mode_not_available`, with nothing
 * disclosed.
 *
 * @param {any} session
 */
function assertStoredModeImplemented(session) {
  if (!MODES.includes(session?.mode)) throw unreadable("session mode");
  const check = checkModeImplemented(session.mode);
  if (!check.ok) throw new SessionError("mode_not_available", { detail: "stored mode" });
}

/**
 * A mock row is served on the web channel only (A4 D2: no scored write over MCP; A7-D3: an MCP read never
 * finalizes). Until the MCP mock read of A8 exists, every operation on a stored mock row from another channel is
 * refused the way a mode this release does not implement is, before the items are read and before any deadline is
 * judged, so nothing is written or finalized on its behalf.
 *
 * @param {string} channel
 */
function assertMockChannel(channel) {
  if (channel !== "web") throw new SessionError("mode_not_available", { detail: "channel" });
}

/**
 * Runs one operation and maps what it throws: a SessionError passes, what the
 * policy could not read and what the database failed with in the ways the
 * design maps are `temporarily_unavailable`, and anything else is rethrown.
 *
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
async function answering(run) {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SessionError) throw err;
    if (err instanceof SessionPolicyError) throw new SessionError(err.code, { detail: err.message });
    if (store.isUnavailableDbError(err)) {
      throw new SessionError("temporarily_unavailable", { detail: /** @type {any} */ (err)?.code });
    }
    throw err;
  }
}

/**
 * Per-call hooks for a caller that is not the web adapter: the write path of issue #746 (design.md, "Write path").
 * Every one is optional for the web routes, which pass none and behave byte for byte as they did; an answer over
 * `mcp` must name its client (R21). A key this list does not name is a programming error, so a hook the spec does
 * not have (a purge switch, say) cannot be passed silently: every start runs the purge (A4 D9).
 *
 * @typedef {object} CallHooks
 * @property {(tx: any, ctx: { session: any, items: any[], replayed: boolean }) => void | Promise<void>} [gate]
 *   runs inside the transaction `tx`, after the session and its items are read and before any projection or write,
 *   on every path of get, results, start (replay, resume, create; the active session a start meets and the session
 *   `replace` names, before either is ended or projected), submit (after the decision, so that `replayed` is known,
 *   and before the expiry or the refusal snapshot) and finish. `replayed` is true only for an exact replay of a start
 *   or a submit, which returns its recorded result. It refuses by throwing, which rolls the transaction back, so a
 *   refused write changes no attempt, item or version.
 * @property {(tx: any) => void | Promise<void>} [authorizeWrite] runs inside the write transaction of a start, submit
 *   or finish, after the learner lock and `lockUserRow` and before the first session row lock. The adapter binds the
 *   learner and client. It refuses by throwing.
 * @property {(courseId: string) => any} [bankFor] the view of the bank a new session is selected from (history lookup
 *   and planner alike). It fails closed: a nullish view is an error, never the full bank, and a view with no question
 *   of the course is `no_eligible_questions`. Projections always use the full bank.
 * @property {(items: any[]) => boolean} [outdated] asked by a start about the active session it meets, under the row
 *   lock. True: that session can never be served again, so the start does not put it through the gate, show it or
 *   resume it; the transaction that creates the new session ends it (`replaced`, or `expired` when past its expiry).
 *   A start that creates nothing leaves it as it is.
 * @property {string} [clientId] the OAuth client of an answer, stored with `answered_via`. Only with channel `mcp`,
 *   and required on an `mcp` submit.
 */

const HOOK_NAMES = Object.freeze(["gate", "authorizeWrite", "bankFor", "outdated", "clientId"]);

/**
 * @param {unknown} hooks
 * @param {string} channel
 * @param {{ answers?: boolean }} [options] `answers`: the call may store an answer (submit), so `mcp` needs a client
 * @returns {CallHooks}
 */
function checkHooks(hooks, channel, { answers = false } = {}) {
  if (hooks !== undefined && (hooks === null || typeof hooks !== "object"))
    throw new TypeError("hooks must be an object");
  const h = /** @type {CallHooks} */ (hooks ?? {});
  for (const name of Object.keys(h)) {
    if (!HOOK_NAMES.includes(name)) throw new TypeError(`hooks.${name} is not a session hook`);
  }
  for (const name of /** @type {const} */ (["gate", "authorizeWrite", "bankFor", "outdated"])) {
    if (h[name] !== undefined && typeof h[name] !== "function")
      throw new TypeError(`hooks.${name} must be a function`);
  }
  if (h.clientId !== undefined) {
    if (channel !== "mcp") throw new TypeError("hooks.clientId is for the mcp channel only");
    if (!isNonEmptyString(h.clientId) || h.clientId.length > 512 || store.cannotBeStored(h.clientId)) {
      throw new TypeError("hooks.clientId must be a short string");
    }
  } else if (answers && channel === "mcp") {
    throw new TypeError("an mcp answer needs hooks.clientId (R21)");
  }
  return h;
}

/**
 * @param {object} options
 * @param {{ connect: () => Promise<any> }} options.pool a pg pool (or anything with `connect`)
 * @param {any} options.bank the question bank of question-bank.mjs (loadQuestionBank)
 * @param {() => Date} [options.now] the clock; read once per transaction attempt
 * @param {() => number} [options.random] [0, 1), for the order of a new session
 * @param {boolean} [options.mockEnabled] the mock-exam policy of issue #710 (A7) is on. Off by default; server/app.mjs
 *   passes it only with ACADEMY_MOCK_SESSIONS and ACADEMY_SESSIONS both exactly `on`, and the routes of
 *   server/routes/practice-sessions.mjs carry it. With it off every mock request and every mock row is refused with
 *   `mode_not_available` and the purge skips unfinished mock rows, which is the A4 floor, byte for byte. With it
 *   on, a start with `mode` `mock_exam`, and every route on a stored mock row, runs the mock policy
 *   (mock-service.mjs); a mock is served on the web channel only: start, get, submit, finish and
 *   results from `mcp` on a mock are `mode_not_available` (A4 D2, A7-D3).
 * @param {() => number} [options.mockRandom] [0, 1), for the selection and the option order of a new mock; the
 *   operating system's source by default (`random` stays the practice source)
 * @param {(client: any) => Promise<Date>} [options.mockClock] the clock of a mock's deadline; the database clock
 *   by default. A test may inject one; production does not.
 * @param {(err: unknown) => void} [options.onPurgeError] where the error of a failed purge goes; it is never
 *   thrown to the start that ran it. The default logs the SQLSTATE or the error name, nothing else.
 */
export function createSessionService({
  pool,
  bank,
  now = () => new Date(),
  random = Math.random,
  mockEnabled = false,
  mockRandom = cryptoRandom,
  mockClock,
  onPurgeError = (err) => {
    // Method-free, query-free log line: the code only ("Log leakage").
    console.error(
      "[academy-sessions] purge failed:",
      /** @type {any} */ (err)?.code ?? /** @type {any} */ (err)?.name,
    );
  },
}) {
  if (typeof pool?.connect !== "function") throw new TypeError("pool.connect is missing");
  if (bank === undefined || bank === null) throw new TypeError("bank is missing");
  const theBank = /** @type {any} */ (bank);
  const mock = mockEnabled
    ? createMockOperations({
        bank: theBank,
        random: mockRandom,
        ...(mockClock === undefined ? {} : { clock: mockClock }),
      })
    : null;

  /**
   * The items of a stored session, with its stored score bound to them.
   *
   * @param {any} client
   * @param {any} session
   */
  async function itemsOf(client, session) {
    const items = await store.readItems(client, session.id);
    store.checkStoredScore(session, items);
    return items;
  }

  /**
   * @param {any} client
   * @param {string} userId
   * @param {string} sessionId
   * @param {Date} t
   * @returns the snapshot of the session as stored now (inside the caller's transaction)
   */
  async function reloadSnapshot(client, userId, sessionId, t) {
    const session = await store.readSessionById(client, userId, sessionId);
    if (session === null) throw unreadable("the session vanished inside its own transaction");
    const items = await itemsOf(client, session);
    return { session, items, snapshot: projectSnapshot({ session, items, bank: theBank, now: t }) };
  }

  /**
   * Stores the expiry of an active session that is past `expires_at`: the write
   * that persists `finished(expired)` and its score (line 23), at the version
   * read under the lock.
   *
   * @param {any} client
   * @param {string} userId
   * @param {any} session a SessionRow stored active and past its expiry
   * @param {Date} t
   */
  async function storeExpiry(client, userId, session, t) {
    const items = await store.readItems(client, session.id);
    const after = finishEffect({ session, items, bank: theBank, now: t, event: "expire" });
    await store.updateSession(client, {
      userId,
      sessionId: session.id,
      expectedVersion: session.version,
      after,
    });
  }

  // --------------------------------------------------------------------- purge

  /**
   * One purge in a transaction of its own, which throws what fails. `excludeSessionId` is the session that a
   * replayed start returned: a replay writes nothing to it, so the purge leaves it alone.
   *
   * @param {string | null} [excludeSessionId]
   */
  function purge(excludeSessionId = null) {
    return store.withWriteTransactionOnce(pool, (client) =>
      store.purgeStale(client, { now: now(), excludeSessionId, includeUnfinishedMocks: mockEnabled }),
    );
  }

  /**
   * The purge of a start: after its own transaction has ended, never failing it and never changing its
   * answer. The error goes to `onPurgeError`.
   *
   * @param {string | null} excludeSessionId
   */
  async function purgeAfterStart(excludeSessionId) {
    try {
      await purge(excludeSessionId);
    } catch (err) {
      try {
        onPurgeError(err);
      } catch {
        // A logger that throws must not fail the start either.
      }
    }
  }

  // --------------------------------------------------------------------- start

  /**
   * @param {string} userId the learner, from the web session only
   * @param {any} body the request as the client sent it
   * @param {{ channel?: string, hooks?: CallHooks }} [options] `web` (default) or `mcp`; the channel of the daily caps
   * @returns {Promise<{ snapshot: any, resumed: boolean }>}
   */
  async function start(userId, body, { channel = "web", hooks } = {}) {
    assertUser(userId);
    if (!CHANNELS.includes(channel)) throw new TypeError(`unknown channel ${channel}`);
    const h = checkHooks(hooks, channel);
    return answering(async () => {
      // 1. Input validation, shape only. A request refused here is not a start and does not purge.
      const checked = validateStart(body);
      if (!checked.ok) throw errorOf(checked);
      const req = checked.request;

      // From here on the request is a start: whatever it answers, it purges once its own transaction has ended.
      /** @type {string | null} */
      let replayedSessionId = null;
      /** @type {{ snapshot: any, resumed: boolean } | undefined} */
      let value;
      /** @type {unknown} */
      let failure;
      let failed = false;
      try {
        value = await startTransaction(
          userId,
          body,
          req,
          channel,
          (id) => {
            replayedSessionId = id;
          },
          h,
        );
      } catch (error) {
        failed = true;
        failure = error;
      }
      await purgeAfterStart(failed ? null : replayedSessionId);
      if (failed) throw failure;
      return /** @type {{ snapshot: any, resumed: boolean }} */ (value);
    });
  }

  /**
   * The start proper: the mode check, then the transaction. `onReplay` is told the session that a replay
   * returned (and told null again when the transaction runs a second time).
   *
   * @param {string} userId
   * @param {any} body
   * @param {any} req the validated request
   * @param {string} channel
   * @param {(id: string | null) => void} onReplay
   * @param {CallHooks} h
   * @returns {Promise<{ snapshot: any, resumed: boolean }>}
   */
  async function startTransaction(userId, body, req, channel, onReplay, h) {
    // 2. A mode this release does not implement, before any receipt or session is read. A mock is implemented
    // only with the mock policy on, and only on the web channel (A4 D2: no scored write over MCP).
    const isMock = mock !== null && req.mode === "mock_exam";
    const mode = isMock && channel === "web" ? { ok: true } : checkModeImplemented(req.mode);
    if (!mode.ok) throw errorOf(mode);

    const outcome = await store.withWriteTransaction(pool, async (client) => {
      onReplay(null);
      const t = now();
      // 3. The learner lock, tried; 4. the user row.
      if (!(await store.tryLearnerLock(client, userId))) throw new SessionError("session_busy");
      if (!(await store.lockUserRow(client, userId))) throw new SessionError("not_found");
      if (h.authorizeWrite) await h.authorizeWrite(client);
      if (isMock) return /** @type {any} */ (mock).startInTx(client, userId, body, channel, onReplay);
      /**
       * The sessions this start has already put through the gate, with the items it read for them: each is judged
       * once, before it is used, and its rows are locked, so the items read for the gate are the ones to project.
       *
       * @type {Map<string, any[]>}
       */
      const gated = new Map();
      /** @param {any} session @param {any[]} items @param {boolean} replayed */
      const gate = async (session, items, replayed) => {
        if (!h.gate || (session !== null && gated.has(session.id))) return;
        await h.gate(client, { session, items, replayed });
        if (session !== null) gated.set(session.id, items);
      };
      /** @param {any} session the items of a locked session, read once per transaction when the gate read them */
      const itemsOfLocked = async (session) => gated.get(session.id) ?? (await itemsOf(client, session));

      // 5. The rows the start judges, each locked FOR UPDATE with the `user_id` predicate before its status,
      // expiry or version is looked at (line 21): the session of the key's receipt; only without a receipt,
      // the active session of the course and mode, then the session that `replace` names.
      const found = await store.lockStartReceipt(client, userId, req.idempotencyKey);
      const active =
        found === null ? await store.lockActiveSession(client, userId, req.courseId, req.mode) : undefined;
      const target =
        found === null && req.replace !== null
          ? await store.lockSessionById(client, userId, req.replace.sessionId)
          : undefined;
      // The session a `replace` names is ended by a successful start and projected by its refusals, and the active
      // session is resumed (projected) or, past its expiry, stored `finished(expired)` by a refusal or a creation:
      // the gate judges both before the decision does any of that.
      if (h.gate && target) await gate(target, await itemsOf(client, target), false);
      const activeItems = active && (h.gate || h.outdated) ? await itemsOf(client, active) : null;
      // An active session the caller can never serve again is not resumed: the start goes on as if there were none,
      // and ends it in the transaction that creates its successor.
      const retired = activeItems !== null && h.outdated?.(activeItems) === true ? active : null;
      if (active && activeItems !== null && retired === null) await gate(active, activeItems, false);
      const decision = decideStart({
        request: body,
        receipt: found === null ? null : { hash: found.receipt.hash },
        active: retired === null ? active : null,
        target,
        now: t,
      });
      if (!decision.ok) {
        // A refusal that stores the expiry it met (line 13), and one that carries the snapshot of the session
        // `replace` named, are those of a start with `replace`; any other refusal stores nothing.
        if (decision.persistExpiry) {
          await storeExpiry(client, userId, /** @type {any} */ (active), t);
        }
        if (decision.withSnapshot) {
          if (!target)
            throw new TypeError("a start refuses with a snapshot only for the session it replaces");
          const fresh = await reloadSnapshot(client, userId, target.id, t);
          const error = errorOf(decision, () => fresh.snapshot);
          if (decision.persistExpiry) return { error };
          throw error;
        }
        if (decision.persistExpiry) return { error: errorOf(decision) };
        throw errorOf(decision);
      }

      if (decision.kind === "replay") {
        // The recorded result, the current snapshot, no write.
        const session = /** @type {NonNullable<typeof found>} */ (found).session;
        const items = await itemsOfLocked(session);
        await gate(session, items, true);
        const snapshot = projectSnapshot({ session, items, bank: theBank, now: t });
        onReplay(session.id);
        return {
          result: { snapshot, resumed: /** @type {NonNullable<typeof found>} */ (found).receipt.resumed },
        };
      }

      if (decision.kind === "resume") {
        // The active session as it is; only a receipt is recorded, and neither expiry nor version move.
        const session = decision.session;
        const items = await itemsOfLocked(session);
        await gate(session, items, false);
        await store.trimResumedReceipts(client, userId, session.id);
        await store.insertStartReceipt(client, {
          userId,
          startKey: req.idempotencyKey,
          startHash: startHash(req),
          sessionId: session.id,
          resumed: true,
        });
        const snapshot = projectSnapshot({ session, items, bank: theBank, now: t });
        return { result: { snapshot, resumed: true } };
      }

      // decision.kind === "create"
      const day = utcDay(t);
      const quota = await store.readQuota(client, userId, day, channel);
      // A restricted view fails closed: no view is an error, never the full bank.
      const selectionBank = h.bankFor ? h.bankFor(req.courseId) : theBank;
      if (selectionBank === undefined || selectionBank === null)
        throw new TypeError("hooks.bankFor returned no bank");
      const entries = selectionBank.listQuestions(req.courseId, req.domainId);
      const latestAttempts = await store.readLatestAttempts(
        client,
        userId,
        (entries ?? []).map((/** @type {any} */ e) => e.id),
      );
      const plan = planNewSession({
        bank: selectionBank,
        request: body,
        channel,
        quota,
        latestAttempts,
        now: t,
        random,
        persistExpiry: decision.persistExpiry,
      });
      if (!plan.ok) {
        if (plan.persistExpiry) {
          await storeExpiry(client, userId, active, t);
          return { error: errorOf(plan) };
        }
        // A refused replacing start marks no session replaced: nothing has been written.
        throw errorOf(plan);
      }
      await gate(null, plan.items, false);
      if (decision.persistExpiry) await storeExpiry(client, userId, active, t);

      // The claim comes before anything of the new session is written, so that a claim that fails although
      // the policy let the start through (a cap passed meanwhile) is a refusal like any other after an
      // expiry: it commits the stored expiry and creates nothing (line 13), instead of rolling it back.
      const claimed = await store.claimQuota(client, {
        userId,
        day,
        channel,
        sessions: plan.quotaDelta.sessions,
        items: plan.quotaDelta.items,
        caps: DAILY_CAPS[/** @type {"web" | "mcp"} */ (channel)],
      });
      if (!claimed) return { error: new SessionError("daily_limit_reached", { detail: "claim" }) };

      // A session is marked `replaced` only here, in the transaction that creates its successor, and before
      // the successor is inserted: the partial unique index holds one active session per learner, course, mode.
      if (decision.replaces !== null) {
        const replaced = /** @type {any} */ (target);
        const replacedItems = await store.readItems(client, replaced.id);
        const after = finishEffect({
          session: replaced,
          items: replacedItems,
          bank: theBank,
          now: t,
          event: "replace",
        });
        await store.updateSession(client, {
          userId,
          sessionId: replaced.id,
          expectedVersion: replaced.version,
          after,
        });
      }

      // Before the successor, for the same unique index.
      if (retired !== null) {
        if (isExpired(retired, t)) await storeExpiry(client, userId, retired, t);
        else {
          await store.updateSession(client, {
            userId,
            sessionId: retired.id,
            expectedVersion: retired.version,
            after: finishEffect({
              session: retired,
              items: /** @type {any[]} */ (activeItems),
              bank: theBank,
              now: t,
              event: "replace",
            }),
          });
        }
      }

      const sessionId = await store.insertSession(client, userId, plan.session, plan.bankVersion);
      await store.insertItems(client, sessionId, plan.items);
      await store.insertStartReceipt(client, {
        userId,
        startKey: req.idempotencyKey,
        startHash: startHash(req),
        sessionId,
        resumed: false,
      });
      const { snapshot } = await reloadSnapshot(client, userId, sessionId, t);
      return { result: { snapshot, resumed: false } };
    });
    if ("error" in outcome) throw outcome.error;
    return outcome.result;
  }

  // ------------------------------------------------------------------------ get

  /**
   * @param {string} userId
   * @param {any} body exactly one of `sessionId` and `courseId`; `mode` only with `courseId`
   * @param {{ channel?: string, hooks?: CallHooks }} [options] the channel of the caller; a mock is served on the web channel only
   * @returns {Promise<{ snapshot: any }>}
   */
  async function get(userId, body, { channel = "web", hooks } = {}) {
    assertUser(userId);
    if (!CHANNELS.includes(channel)) throw new TypeError(`unknown channel ${channel}`);
    const h = checkHooks(hooks, channel);
    return answering(async () => {
      const checked = validateGet(body);
      if (!checked.ok) throw errorOf(checked);
      const req = checked.request;
      if (req.courseId !== undefined) {
        // A lookup by course of a mode this release does not implement is refused, row or no row.
        const mode =
          req.mode === "mock_exam" && mock !== null && channel === "web"
            ? { ok: true }
            : checkModeImplemented(req.mode);
        if (!mode.ok) throw errorOf(mode);
      }
      // One committed state: the session and its items in one REPEATABLE READ snapshot, ownership included.
      // A mock past its deadline is finalized in a write transaction first (by id from then on: the learner's
      // active mock of the course is no longer active), then read again; once is enough, a second round that
      // still finds it expired is not a state this code can leave behind.
      /** @type {any} */
      let lookup = req;
      for (let round = 0; ; round += 1) {
        const outcome = await store.withReadTransaction(pool, async (client) => {
          const t = now();
          const session =
            lookup.sessionId !== undefined
              ? await store.readSessionById(client, userId, lookup.sessionId)
              : await store.readActiveSession(client, userId, lookup.courseId, lookup.mode);
          if (session === null) throw new SessionError("not_found");
          if (mock !== null && session.mode === "mock_exam") {
            assertMockChannel(channel);
            return mock.readGet(client, session, body?.position);
          }
          assertStoredModeImplemented(session);
          const items = await itemsOf(client, session);
          if (h.gate) await h.gate(client, { session, items, replayed: false });
          return { snapshot: projectSnapshot({ session, items, bank: theBank, now: t }) };
        });
        if (!("finalize" in outcome)) return outcome;
        if (round >= 1 || mock === null) throw unreadable("a mock still expired after its finalization");
        await mock.finalizeExpired(pool, userId, outcome.finalize);
        lookup = { sessionId: outcome.finalize };
      }
    });
  }

  // --------------------------------------------------------------------- submit

  /**
   * @param {string} userId
   * @param {any} body
   * @param {{ channel?: string, hooks?: CallHooks }} [options] the channel recorded as `answered_via`
   * @returns {Promise<{ feedback?: any, action?: any, snapshot: any, replayed: boolean }>} a practice answer returns its `feedback`, a mock action its `action` (and no feedback)
   */
  async function submit(userId, body, { channel = "web", hooks } = {}) {
    assertUser(userId);
    if (!CHANNELS.includes(channel)) throw new TypeError(`unknown channel ${channel}`);
    const h = checkHooks(hooks, channel, { answers: true });
    return answering(async () => {
      const checked = validateSubmit(body);
      // With the mock policy on, the actions that only a mock has (`clear`, `flag`, `unflag`) are valid in shape
      // here and are judged against the stored mode below; a practice session refuses them as `invalid_input`.
      if (!checked.ok && !(mock !== null && validateMockSubmit(body).ok)) throw errorOf(checked);
      const req = /** @type {any} */ (checked.ok ? checked.request : validateMockSubmit(body).request);

      const outcome = await store.withWriteTransaction(pool, async (client) => {
        const t = now();
        if (!(await store.tryLearnerLock(client, userId))) throw new SessionError("session_busy");
        if (!(await store.lockUserRow(client, userId))) throw new SessionError("not_found");
        if (h.authorizeWrite) await h.authorizeWrite(client);
        const session = await store.lockSessionById(client, userId, req.sessionId);
        if (session === null) throw new SessionError("not_found");
        if (mock !== null && session.mode === "mock_exam") {
          assertMockChannel(channel);
          return mock.submitInTx(client, userId, body, session);
        }
        // The stored mode is judged before the items are read: a mode this release does not implement
        // discloses nothing and is not looked into.
        assertStoredModeImplemented(session);
        const items = await itemsOf(client, session);

        // The decision writes nothing and projects nothing; it is the only place that knows whether this is an
        // exact replay. The gate runs right after it, before the expiry is stored, before a refusal's snapshot is
        // built and before anything of the answer is written, so a replay can return its recorded result while a
        // new answer is judged in full (the view receipt of #746 is checked only when `replayed` is false).
        const decision = decideSubmit({ session, items, request: body, bank: theBank, now: t });
        if (h.gate) {
          await h.gate(client, {
            session,
            items,
            replayed: decision.ok === true && decision.replayed === true,
          });
        }
        if (!decision.ok) {
          if (decision.persistExpiry) {
            // This request is the "next write" that stores the expiry; nothing of the submitted action is written.
            await storeExpiry(client, userId, session, t);
            const fresh = await reloadSnapshot(client, userId, session.id, t);
            return { error: errorOf(decision, () => fresh.snapshot) };
          }
          throw errorOf(decision, () => projectSnapshot({ session, items, bank: theBank, now: t }));
        }

        if (decision.replayed) {
          return {
            result: {
              feedback: projectFeedback(decision.item, theBank),
              snapshot: projectSnapshot({ session, items, bank: theBank, now: t }),
              replayed: true,
            },
          };
        }

        const effect = decision.effect;
        if (effect.action === "answer") {
          const attemptId = await store.insertAttempt(client, {
            userId,
            questionId: effect.attempt.questionId,
            domain: effect.attempt.domain,
            correct: effect.attempt.correct,
          });
          await store.answerItem(client, {
            sessionId: session.id,
            position: effect.position,
            selectedOptionId: effect.selectedOptionId,
            correct: effect.correct,
            attemptId,
            answeredVia: channel,
            ...(h.clientId ? { clientId: h.clientId } : {}),
            actionKey: effect.actionKey,
            actionHash: effect.actionHash,
          });
        } else {
          await store.skipItem(client, {
            sessionId: session.id,
            position: effect.position,
            skippedAt: t,
            actionKey: effect.actionKey,
            actionHash: effect.actionHash,
          });
        }
        await store.updateSession(client, {
          userId,
          sessionId: session.id,
          expectedVersion: session.version,
          after: effect.session,
        });

        const fresh = await reloadSnapshot(client, userId, session.id, t);
        const row = fresh.items.find((/** @type {any} */ i) => i.position === effect.position);
        // An item that is not there is refused by projectFeedback itself, as unreadable.
        return {
          result: { feedback: projectFeedback(row, theBank), snapshot: fresh.snapshot, replayed: false },
        };
      });
      if ("error" in outcome) throw outcome.error;
      return outcome.result;
    });
  }

  // --------------------------------------------------------------------- finish

  /**
   * The learner's explicit end of a session. The server picks the reason (`content_unavailable` when the
   * session is blocked, `ended_by_learner` otherwise); the client sends none. The first check that fails
   * decides: input, learner lock, ownership, stored mode, finished or expired (an expired one is stored
   * `finished(expired)` by this request), version.
   *
   * @param {string} userId
   * @param {any} body `{ sessionId, expectedSessionVersion }`
   * @param {{ channel?: string, hooks?: CallHooks }} [options] the channel of the caller; a mock is served on the web channel only
   * @returns {Promise<{ snapshot: any }>}
   */
  async function finish(userId, body, { channel = "web", hooks } = {}) {
    assertUser(userId);
    if (!CHANNELS.includes(channel)) throw new TypeError(`unknown channel ${channel}`);
    const h = checkHooks(hooks, channel);
    return answering(async () => {
      const checked = validateFinish(body);
      if (!checked.ok) throw errorOf(checked);
      const req = checked.request;

      const outcome = await store.withWriteTransaction(pool, async (client) => {
        const t = now();
        if (!(await store.tryLearnerLock(client, userId))) throw new SessionError("session_busy");
        if (!(await store.lockUserRow(client, userId))) throw new SessionError("not_found");
        if (h.authorizeWrite) await h.authorizeWrite(client);
        const session = await store.lockSessionById(client, userId, req.sessionId);
        if (session === null) throw new SessionError("not_found");
        if (mock !== null && session.mode === "mock_exam") {
          assertMockChannel(channel);
          return mock.finishInTx(client, userId, body, session);
        }
        assertStoredModeImplemented(session);
        const items = await itemsOf(client, session);
        if (h.gate) await h.gate(client, { session, items, replayed: false });

        const decision = decideFinish({ session, items, request: body, bank: theBank, now: t });
        if (!decision.ok) {
          if (decision.persistExpiry) {
            // This request is the "next write" that stores the expiry; nothing of the finish is written.
            await storeExpiry(client, userId, session, t);
            const fresh = await reloadSnapshot(client, userId, session.id, t);
            return { error: errorOf(decision, () => fresh.snapshot) };
          }
          throw errorOf(decision, () => projectSnapshot({ session, items, bank: theBank, now: t }));
        }
        await store.updateSession(client, {
          userId,
          sessionId: session.id,
          expectedVersion: session.version,
          after: decision.effect.session,
        });
        const fresh = await reloadSnapshot(client, userId, session.id, t);
        return { result: { snapshot: fresh.snapshot } };
      });
      if ("error" in outcome) throw outcome.error;
      return outcome.result;
    });
  }

  // -------------------------------------------------------------------- results

  /**
   * One page of results and the summary, read in one REPEATABLE READ snapshot, ownership included, so that
   * a write that commits meanwhile shows wholly or not at all. Nothing is written: an expiry is only
   * reported. All the items of the session are read (at most 50) and `pageResults` pages them after the
   * stored score has been bound to them; a page is never cut in SQL.
   *
   * @param {string} userId
   * @param {any} body `{ sessionId, cursor?, limit? }`
   * @param {{ channel?: string, hooks?: CallHooks }} [options] the channel of the caller; a mock is served on the web channel only
   * @returns {Promise<{ summary: any, items: any[], nextCursor: number | null }>}
   */
  async function results(userId, body, { channel = "web", hooks } = {}) {
    assertUser(userId);
    if (!CHANNELS.includes(channel)) throw new TypeError(`unknown channel ${channel}`);
    const h = checkHooks(hooks, channel);
    return answering(async () => {
      const checked = validateResults(body);
      if (!checked.ok) throw errorOf(checked);
      const req = checked.request;
      for (let round = 0; ; round += 1) {
        const outcome = await store.withReadTransaction(pool, async (client) => {
          const t = now();
          const session = await store.readSessionById(client, userId, req.sessionId);
          if (session === null) throw new SessionError("not_found");
          if (mock !== null && session.mode === "mock_exam") {
            assertMockChannel(channel);
            return mock.readResults(client, session, req.cursor, req.limit);
          }
          assertStoredModeImplemented(session);
          const items = await itemsOf(client, session);
          if (h.gate) await h.gate(client, { session, items, replayed: false });
          const summary = projectSummary({ session, items, bank: theBank, now: t });
          const page = pageResults({ items, bank: theBank, cursor: req.cursor, limit: req.limit });
          return { summary, items: page.items, nextCursor: page.nextCursor };
        });
        if (!("finalize" in outcome)) return outcome;
        if (round >= 1 || mock === null) throw unreadable("a mock still expired after its finalization");
        await mock.finalizeExpired(pool, userId, outcome.finalize);
      }
    });
  }

  // -------------------------------------------------------------- availability

  /**
   * What the course can say about its mock, in counts (the one pure function of the mock policy, projected by
   * server/academy/mock-availability.mjs): no learner state is read, nothing is written and nothing is finalized.
   * Only a service built with the mock policy has it. A course the catalogue does not list is `invalid_input`; a
   * bank or a configuration that cannot be read is `temporarily_unavailable`, never "unavailable" or an empty
   * answer.
   *
   * @param {string} userId the learner, from the web session only
   * @param {any} body `{ courseId }`
   */
  async function mockAvailability(userId, body) {
    assertUser(userId);
    return answering(async () => {
      const result = judgeMockAvailability(theBank, body?.courseId);
      if (!result.ok) throw errorOf(result);
      return { courseId: body.courseId, ...projectMockAvailability(/** @type {any} */ (result)) };
    });
  }

  return Object.freeze({
    start,
    get,
    submit,
    finish,
    results,
    purge,
    ...(mock === null ? {} : { mockAvailability }),
  });
}
