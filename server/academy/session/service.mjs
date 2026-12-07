/**
 * The service of the practice-session domain (issue #707, slice 1d): `start`,
 * `get` and `submit`. Nothing imports it yet, so it changes nothing in
 * production. It is the only writer: it takes the locks and the transaction
 * from store.mjs, asks policy.mjs what to do, and writes what the policy said.
 * It holds no rule of its own.
 *
 * Built here: start (new, resumed and replayed, with the expiry of an expired
 * active session stored first), get (by id or by course) and submit (answer and
 * skip, replay, completion by the last answer, the expiry of an expired session
 * stored by the request that meets it). NOT built here, and left to slice 1e:
 * finish, results, `replace` (a start that carries one is refused with
 * SliceNotBuiltError before anything is read, never ignored), the purge that
 * every start runs, and everything that needs them.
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
  SNAPSHOT_ERROR_CODES,
  SessionPolicyError,
  checkModeImplemented,
  decideStart,
  decideSubmit,
  finishEffect,
  planNewSession,
  projectFeedback,
  projectSnapshot,
  startHash,
  utcDay,
  validateGet,
  validateStart,
  validateSubmit,
} from "./policy.mjs";
import * as store from "./store.mjs";

/** A refusal of the design: a typed code, and the caller's snapshot for the five codes that carry one. */
export class SessionError extends Error {
  /**
   * @param {string} code a member of ERROR_CODES
   * @param {{ snapshot?: any, detail?: string }} [options]
   */
  constructor(code, { snapshot, detail } = {}) {
    super(code);
    this.name = "SessionError";
    this.code = code;
    if (snapshot !== undefined) {
      if (!SNAPSHOT_ERROR_CODES.includes(code)) throw new TypeError(`${code} carries no snapshot`);
      this.snapshot = snapshot;
    } else if (SNAPSHOT_ERROR_CODES.includes(code)) {
      throw new TypeError(`${code} carries a snapshot`);
    }
    // For logs and tests only: not enumerable, so a serializer never sends it.
    Object.defineProperty(this, "detail", { value: detail, enumerable: false });
  }
}

/** Thrown for a request that needs what a later slice builds. Not a domain answer. */
export class SliceNotBuiltError extends Error {
  /** @param {string} what */
  constructor(what) {
    super(`not built in this slice: ${what}`);
    this.name = "SliceNotBuiltError";
  }
}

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
 * @param {object} options
 * @param {{ connect: () => Promise<any> }} options.pool a pg pool (or anything with `connect`)
 * @param {any} options.bank the question bank of question-bank.mjs (loadQuestionBank)
 * @param {() => Date} [options.now] the clock; read once per transaction attempt
 * @param {() => number} [options.random] [0, 1), for the order of a new session
 */
export function createSessionService({ pool, bank, now = () => new Date(), random = Math.random }) {
  if (typeof pool?.connect !== "function") throw new TypeError("pool.connect is missing");
  if (bank === undefined || bank === null) throw new TypeError("bank is missing");
  const theBank = /** @type {any} */ (bank);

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

  // --------------------------------------------------------------------- start

  /**
   * @param {string} userId the learner, from the web session only
   * @param {any} body the request as the client sent it
   * @param {{ channel?: string }} [options] `web` (default) or `mcp`; the channel of the daily caps
   * @returns {Promise<{ snapshot: any, resumed: boolean }>}
   */
  async function start(userId, body, { channel = "web" } = {}) {
    assertUser(userId);
    if (!CHANNELS.includes(channel)) throw new TypeError(`unknown channel ${channel}`);
    return answering(async () => {
      // 1. Input validation, shape only. (Slice 1e: a start that gets this far purges, after its transaction.)
      const checked = validateStart(body);
      if (!checked.ok) throw errorOf(checked);
      const req = checked.request;
      // 2. A mode this release does not implement, before any receipt or session is read.
      const mode = checkModeImplemented(req.mode);
      if (!mode.ok) throw errorOf(mode);
      if (req.replace !== null) throw new SliceNotBuiltError("start with replace comes with slice 1e");

      const outcome = await store.withWriteTransaction(pool, async (client) => {
        const t = now();
        // 3. The learner lock, tried; 4. the user row.
        if (!(await store.tryLearnerLock(client, userId))) throw new SessionError("session_busy");
        if (!(await store.lockUserRow(client, userId))) throw new SessionError("not_found");

        // 5. The receipt of the key, with its session locked; only without one, the active session.
        const found = await store.lockStartReceipt(client, userId, req.idempotencyKey);
        const active =
          found === null ? await store.lockActiveSession(client, userId, req.courseId, req.mode) : undefined;
        const decision = decideStart({
          request: body,
          receipt: found === null ? null : { hash: found.receipt.hash },
          active,
          now: t,
        });
        if (!decision.ok) {
          // A refusal that carries a snapshot has none to build here (errorOf throws, a programming error): only
          // a start with `replace` gets one (slice 1e).
          // Only a start with `replace` refuses and still stores an expiry (slice 1e); this one has none.
          if (decision.persistExpiry)
            throw new TypeError("a start without replace refuses without an expiry write");
          throw errorOf(decision);
        }

        if (decision.kind === "replay") {
          // The recorded result, the current snapshot, no write.
          const session = /** @type {NonNullable<typeof found>} */ (found).session;
          const items = await itemsOf(client, session);
          const snapshot = projectSnapshot({ session, items, bank: theBank, now: t });
          return {
            result: { snapshot, resumed: /** @type {NonNullable<typeof found>} */ (found).receipt.resumed },
          };
        }

        if (decision.kind === "resume") {
          // The active session as it is; only a receipt is recorded, and neither expiry nor version move.
          const session = decision.session;
          await store.trimResumedReceipts(client, userId, session.id);
          await store.insertStartReceipt(client, {
            userId,
            startKey: req.idempotencyKey,
            startHash: startHash(req),
            sessionId: session.id,
            resumed: true,
          });
          const items = await itemsOf(client, session);
          const snapshot = projectSnapshot({ session, items, bank: theBank, now: t });
          return { result: { snapshot, resumed: true } };
        }

        // decision.kind === "create"
        const day = utcDay(t);
        const quota = await store.readQuota(client, userId, day, channel);
        const entries = theBank.listQuestions(req.courseId, req.domainId);
        const latestAttempts = await store.readLatestAttempts(
          client,
          userId,
          (entries ?? []).map((/** @type {any} */ e) => e.id),
        );
        const plan = planNewSession({
          bank: theBank,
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
          throw errorOf(plan);
        }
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
    });
  }

  // ------------------------------------------------------------------------ get

  /**
   * @param {string} userId
   * @param {any} body exactly one of `sessionId` and `courseId`; `mode` only with `courseId`
   * @returns {Promise<{ snapshot: any }>}
   */
  async function get(userId, body) {
    assertUser(userId);
    return answering(async () => {
      const checked = validateGet(body);
      if (!checked.ok) throw errorOf(checked);
      const req = checked.request;
      if (req.courseId !== undefined) {
        // A lookup by course of a mode this release does not implement is refused, row or no row.
        const mode = checkModeImplemented(req.mode);
        if (!mode.ok) throw errorOf(mode);
      }
      // One committed state: the session and its items in one REPEATABLE READ snapshot, ownership included.
      return store.withReadTransaction(pool, async (client) => {
        const t = now();
        const session =
          req.sessionId !== undefined
            ? await store.readSessionById(client, userId, req.sessionId)
            : await store.readActiveSession(client, userId, req.courseId, req.mode);
        if (session === null) throw new SessionError("not_found");
        assertStoredModeImplemented(session);
        const items = await itemsOf(client, session);
        return { snapshot: projectSnapshot({ session, items, bank: theBank, now: t }) };
      });
    });
  }

  // --------------------------------------------------------------------- submit

  /**
   * @param {string} userId
   * @param {any} body
   * @param {{ channel?: string }} [options] the channel recorded as `answered_via`
   * @returns {Promise<{ feedback: any, snapshot: any, replayed: boolean }>}
   */
  async function submit(userId, body, { channel = "web" } = {}) {
    assertUser(userId);
    if (!CHANNELS.includes(channel)) throw new TypeError(`unknown channel ${channel}`);
    return answering(async () => {
      const checked = validateSubmit(body);
      if (!checked.ok) throw errorOf(checked);
      const req = checked.request;

      const outcome = await store.withWriteTransaction(pool, async (client) => {
        const t = now();
        if (!(await store.tryLearnerLock(client, userId))) throw new SessionError("session_busy");
        if (!(await store.lockUserRow(client, userId))) throw new SessionError("not_found");
        const session = await store.lockSessionById(client, userId, req.sessionId);
        if (session === null) throw new SessionError("not_found");
        // The stored mode is judged before the items are read: a mode this release does not implement
        // discloses nothing and is not looked into.
        assertStoredModeImplemented(session);
        const items = await itemsOf(client, session);

        const decision = decideSubmit({ session, items, request: body, bank: theBank, now: t });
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

  return Object.freeze({ start, get, submit });
}
