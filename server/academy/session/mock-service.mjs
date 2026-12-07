/**
 * The operations of the mock-exam policy (issue #710, proposal A7, PR1): start, submit, finish, get, results and
 * the lazy finalization, on the locks, transactions, receipts, quota rows and purge of the practice sessions
 * (store.mjs), with mock-policy.mjs deciding and mock-store.mjs writing. service.mjs builds it only when the
 * service was created with `mockEnabled`; with it off this module is never loaded into a request's path.
 *
 * Each operation here runs INSIDE a transaction that service.mjs opened and in which it already took the learner
 * advisory lock (tried), the "user" row (FOR KEY SHARE) and the session row (FOR UPDATE), in A4's order. What this
 * module adds:
 *
 *   The clock. A mock's deadline is judged on the DATABASE clock, read after the session lock (a clock read
 *   before a lock wait could let a late request through). A session stored active at or past `expires_at` is
 *   finalized in the same transaction BEFORE anything else of the request is judged: a late action is not
 *   applied, a replayed key on an expired mock answers from the finished session, and a refusal that follows a
 *   finalization is COMMITTED (the operation returns `{ error }`, it does not throw), so the finalization is
 *   never rolled back by the refusal of the request that found it.
 *
 *   Finalization is one function (`finalizeLocked`) and is exactly-once: a session already finished is a no-op,
 *   and the write itself is guarded by the session's `status = 'active'` and version, so a second finalization
 *   fails before any attempt is written.
 *
 * Answers are the policy's projections only: no correctness, no count of correct answers and no explanation of an
 * active mock leaves here, in a result, a replay, a conflict or a log. Nothing is logged.
 */
import { randomUUID } from "node:crypto";
import { DAILY_CAPS, SessionPolicyError, utcDay } from "./policy.mjs";
import { SessionError } from "./errors.mjs";
import {
  MOCK_MODE,
  cryptoRandom,
  decideMockFinish,
  decideMockStart,
  decideMockSubmit,
  isMockExpired,
  pageMockResults,
  planMockFinalization,
  planNewMockSession,
  projectMockSnapshot,
  projectMockSummary,
  readMockSession,
  validateMockPosition,
  validateMockStart,
  validateMockSubmit,
  mockStartHash,
} from "./mock-policy.mjs";
import * as mockStore from "./mock-store.mjs";
import * as store from "./store.mjs";

/** @param {string} what */
const unreadable = (what) =>
  new SessionPolicyError("temporarily_unavailable", `stored state unreadable: ${what}`);

/**
 * The refusal of a policy decision as the typed error, with the snapshot built only when the code carries one.
 *
 * @param {{ code?: string, detail?: string, withSnapshot?: boolean, deficits?: any[], reason?: string | null }} refusal
 * @param {() => any} [snapshot]
 */
function errorOf(refusal, snapshot) {
  const code = /** @type {string} */ (refusal.code);
  if (code === "mock_unavailable") {
    return new SessionError(code, {
      deficits: refusal.deficits,
      reason: refusal.reason,
      detail: refusal.detail,
    });
  }
  if (refusal.withSnapshot) {
    return new SessionError(code, {
      snapshot: /** @type {() => any} */ (snapshot)(),
      detail: refusal.detail,
    });
  }
  return new SessionError(code, { detail: refusal.detail });
}

/**
 * @param {object} options
 * @param {any} options.bank the question bank (loadQuestionBank)
 * @param {() => number} [options.random] [0, 1); the operating system's by default
 * @param {(client: any) => Promise<Date>} [options.clock] the database clock; read from the client by default
 */
export function createMockOperations({ bank, random = cryptoRandom, clock = mockStore.databaseNow }) {
  /**
   * The session and its items as stored now, inside the caller's transaction.
   *
   * @param {any} client
   * @param {string} userId
   * @param {string} sessionId
   */
  async function load(client, userId, sessionId) {
    const session = await store.readSessionById(client, userId, sessionId);
    if (session === null) throw unreadable("the session vanished inside its own transaction");
    const items = await mockStore.readMockItems(client, session.id);
    return { session, items };
  }

  /**
   * @param {any} client
   * @param {string} userId
   * @param {string} sessionId
   * @param {Date} t
   * @param {number | null} [position]
   */
  async function snapshotOf(client, userId, sessionId, t, position = null) {
    const { session, items } = await load(client, userId, sessionId);
    return projectMockSnapshot({ session, items, bank, now: t, position });
  }

  /**
   * Writes a finalization plan: its attempts get their ids here, so each answered item is linked to its own.
   *
   * @param {any} client
   * @param {string} userId
   * @param {any} session the row the plan was made from
   * @param {import("./mock-policy.mjs").MockFinalization} plan
   */
  async function writePlan(client, userId, session, plan) {
    await mockStore.writeFinalization(client, {
      userId,
      sessionId: session.id,
      expectedVersion: session.version,
      plan,
      attemptIds: plan.attempts.map(() => randomUUID()),
    });
  }

  /**
   * THE finalization (A7 design, "Finalization"), in the caller's transaction after the session lock. A session
   * that is already finished is the caller's no-op: the stored result stands and nothing is written, which is what
   * makes a second finish, a replayed finish, and a finalization that two paths reach, write nothing twice.
   *
   * @param {any} client
   * @param {string} userId
   * @param {any} session a row read under the session lock
   * @param {Date} t the database clock read after that lock
   * @param {"finish" | "replace" | "expire"} event
   * @returns {Promise<boolean>} true if this call finalized it
   */
  async function finalizeLocked(client, userId, session, t, event) {
    if (session.status === "finished") return false;
    const items = await mockStore.readMockItems(client, session.id);
    const plan = planMockFinalization({ session, items, bank, clock: t, event });
    await writePlan(client, userId, session, plan);
    return true;
  }

  // --------------------------------------------------------------------- start

  /**
   * A mock start, after service.mjs took the learner lock and the "user" row. The receipt's session, the learner's
   * active mock and the session that `replace` names are locked FOR UPDATE; every one of them that is a mock stored
   * active at or past its deadline is finalized first (a new start for the course touches it: exactly once), and
   * the start is decided on what is left. A refusal after a finalization commits it.
   *
   * @param {any} client
   * @param {string} userId
   * @param {any} body
   * @param {string} channel
   * @param {(id: string | null) => void} onReplay told the session that a replay returned
   * @returns {Promise<{ result: { snapshot: any, resumed: boolean } } | { error: SessionError }>}
   */
  async function startInTx(client, userId, body, channel, onReplay) {
    const checked = validateMockStart(body);
    if (!checked.ok) throw errorOf(checked);
    const req = checked.request;
    onReplay(null);

    const found = await store.lockStartReceipt(client, userId, req.idempotencyKey);
    const lockedActive =
      found === null ? await store.lockActiveSession(client, userId, req.courseId, MOCK_MODE) : undefined;
    const lockedTarget =
      found === null && req.replace !== null
        ? await store.lockSessionById(client, userId, req.replace.sessionId)
        : undefined;
    const t = await clock(client);

    let finalized = false;
    /** @type {Map<string, any>} */
    const settled = new Map();
    /** @param {any} row */
    const settle = async (row) => {
      if (row === null || row === undefined) return row;
      const known = settled.get(row.id);
      if (known !== undefined) return known;
      let out = row;
      if (row.mode === MOCK_MODE && isMockExpired(readMockSession(row), t)) {
        finalized = (await finalizeLocked(client, userId, row, t, "expire")) || finalized;
        out = await store.readSessionById(client, userId, row.id);
        if (out === null) throw unreadable("the session vanished inside its own transaction");
      }
      settled.set(row.id, out);
      return out;
    };
    const receiptSession = found === null ? null : await settle(found.session);
    const settledActive = await settle(lockedActive);
    const active =
      settledActive === undefined ? undefined : settledActive?.status === "active" ? settledActive : null;
    const target = await settle(lockedTarget);

    /** @param {SessionError} error */
    const refused = (error) => {
      if (finalized) return { error };
      throw error;
    };

    const decision = decideMockStart({
      request: body,
      receipt: found === null ? null : { hash: found.receipt.hash },
      active,
      target,
      now: t,
    });
    if (!decision.ok) {
      if (decision.withSnapshot) {
        if (!target) throw new TypeError("a start refuses with a snapshot only for the session it replaces");
        const snapshot = await snapshotOf(client, userId, target.id, t);
        return refused(errorOf(decision, () => snapshot));
      }
      return refused(errorOf(decision));
    }

    if (decision.kind === "replay") {
      const session = /** @type {any} */ (receiptSession);
      if (session.mode !== MOCK_MODE)
        throw unreadable("a mock start receipt names a session of another mode");
      const snapshot = await snapshotOf(client, userId, session.id, t);
      onReplay(session.id);
      return {
        result: { snapshot, resumed: /** @type {NonNullable<typeof found>} */ (found).receipt.resumed },
      };
    }

    if (decision.kind === "resume") {
      const session = decision.session;
      await store.trimResumedReceipts(client, userId, session.id);
      await store.insertStartReceipt(client, {
        userId,
        startKey: req.idempotencyKey,
        startHash: mockStartHash(req),
        sessionId: session.id,
        resumed: true,
      });
      return { result: { snapshot: await snapshotOf(client, userId, session.id, t), resumed: true } };
    }

    // decision.kind === "create"
    const day = utcDay(t);
    const quota = await store.readQuota(client, userId, day, channel);
    const plan = planNewMockSession({ bank, request: body, channel, quota, now: t, random });
    if (!plan.ok) return refused(errorOf(plan));

    // The claim comes before anything of the new mock is written, as for a practice start: a claim that fails
    // although the policy let the start through is a refusal that commits what was finalized and creates nothing.
    const claimed = await store.claimQuota(client, {
      userId,
      day,
      channel,
      sessions: plan.quotaDelta.sessions,
      items: plan.quotaDelta.items,
      caps: DAILY_CAPS[/** @type {"web" | "mcp"} */ (channel)],
    });
    if (!claimed) return { error: new SessionError("daily_limit_reached", { detail: "claim" }) };

    // The replaced mock is finalized (its answers become attempts) before its successor exists: the partial unique
    // index holds one active session per learner, course and mode.
    if (decision.replaces !== null) await finalizeLocked(client, userId, target, t, "replace");

    const sessionId = await store.insertSession(client, userId, plan.session, plan.bankVersion);
    await mockStore.insertMockItems(client, sessionId, plan.items);
    await store.insertStartReceipt(client, {
      userId,
      startKey: req.idempotencyKey,
      startHash: mockStartHash(req),
      sessionId,
      resumed: false,
    });
    return { result: { snapshot: await snapshotOf(client, userId, sessionId, t), resumed: false } };
  }

  // -------------------------------------------------------------------- submit

  /**
   * An action on a mock, after service.mjs locked the session (`session`, FOR UPDATE, owner checked). The deadline
   * is judged on the database clock read now, after that lock; a session at or past it is finalized and the
   * request is decided again on the finished session (a replayed key answers from it, any other action is
   * `session_finished` with the final snapshot, which commits the finalization).
   *
   * @param {any} client
   * @param {string} userId
   * @param {any} body
   * @param {any} session
   * @returns {Promise<{ result: { action: any, snapshot: any, replayed: boolean } } | { error: SessionError }>}
   */
  async function submitInTx(client, userId, body, session) {
    const checked = validateMockSubmit(body);
    if (!checked.ok) throw errorOf(checked);
    const req = checked.request;

    let finalized = false;
    let expiryRounds = 0;
    let row = session;
    for (;;) {
      const t = await clock(client);
      const items = await mockStore.readMockItems(client, row.id);
      const receipt = await mockStore.readActionReceipt(client, row.id, req.idempotencyKey);
      const decision = decideMockSubmit({ session: row, items, receipt, request: body, bank, now: t });

      if (!decision.ok) {
        if (decision.persistExpiry) {
          // One finalization per request: a session that still reads as expired after it is state that cannot be
          // trusted, and the loop must not spin on it.
          if (expiryRounds++ > 0) throw unreadable("a mock still reads as expired after its finalization");
          // The deadline is reached: this request is the one that finalizes. Nothing of its own action is written.
          finalized = (await finalizeLocked(client, userId, row, t, "expire")) || finalized;
          ({ session: row } = await load(client, userId, row.id));
          continue;
        }
        const error = errorOf(decision, () => projectMockSnapshot({ session: row, items, bank, now: t }));
        if (finalized) return { error };
        throw error;
      }

      if (decision.replayed) {
        const recorded = decision.receipt;
        const named = items.find((i) => i.position === recorded.position);
        return {
          result: {
            action: {
              position: recorded.position,
              questionId: /** @type {any} */ (named).questionId,
              action: req.action,
              optionId: req.optionId,
              sessionVersion: recorded.resultingVersion,
            },
            snapshot: projectMockSnapshot({ session: row, items, bank, now: t, position: recorded.position }),
            replayed: true,
          },
        };
      }

      const effect = decision.effect;
      await mockStore.applyMockAction(client, {
        sessionId: row.id,
        position: effect.position,
        selectedOptionId: effect.selectedOptionId,
        correct: effect.correct,
        flagged: effect.flagged,
      });
      await mockStore.insertActionReceipt(client, {
        sessionId: row.id,
        actionKey: effect.actionKey,
        actionHash: effect.actionHash,
        position: effect.position,
        resultingVersion: effect.resultingVersion,
      });
      await mockStore.updateMockSession(client, {
        userId,
        sessionId: row.id,
        expectedVersion: row.version,
        after: effect.session,
      });
      return {
        result: {
          action: {
            position: effect.position,
            questionId: effect.questionId,
            action: effect.action,
            optionId: req.optionId,
            sessionVersion: effect.resultingVersion,
          },
          snapshot: await snapshotOf(client, userId, row.id, t, effect.position),
          replayed: false,
        },
      };
    }
  }

  // -------------------------------------------------------------------- finish

  /**
   * The learner's explicit end of a mock: finalization with the reason `ended_by_learner`. A mock at or past its
   * deadline is finalized as expired by this request and answers `session_finished` with the final snapshot; a
   * second finish of a finished mock writes nothing.
   *
   * @param {any} client
   * @param {string} userId
   * @param {any} body
   * @param {any} session
   * @returns {Promise<{ result: { snapshot: any } } | { error: SessionError }>}
   */
  async function finishInTx(client, userId, body, session) {
    let finalized = false;
    let expiryRounds = 0;
    let row = session;
    for (;;) {
      const t = await clock(client);
      const items = await mockStore.readMockItems(client, row.id);
      const decision = decideMockFinish({ session: row, items, request: body, bank, now: t });
      if (!decision.ok) {
        if (decision.persistExpiry) {
          // One finalization per request: a session that still reads as expired after it is state that cannot be
          // trusted, and the loop must not spin on it.
          if (expiryRounds++ > 0) throw unreadable("a mock still reads as expired after its finalization");
          finalized = (await finalizeLocked(client, userId, row, t, "expire")) || finalized;
          ({ session: row } = await load(client, userId, row.id));
          continue;
        }
        const error = errorOf(decision, () => projectMockSnapshot({ session: row, items, bank, now: t }));
        if (finalized) return { error };
        throw error;
      }
      await writePlan(client, userId, row, decision.effect);
      return { result: { snapshot: await snapshotOf(client, userId, row.id, t) } };
    }
  }

  // ------------------------------------------------------------- get, results

  /**
   * One snapshot of a mock inside a read transaction. A mock stored active at or past its deadline is not
   * projected: the caller finalizes it in a write transaction and reads again (`{ finalize: sessionId }`).
   *
   * @param {any} client
   * @param {any} session
   * @param {unknown} position the `position` of the request, if any
   * @returns {Promise<{ finalize: string } | { snapshot: any }>}
   */
  async function readGet(client, session, position) {
    const checked = validateMockPosition(position);
    if (!checked.ok) throw errorOf(checked);
    const t = await clock(client);
    const s = readMockSession(session);
    if (isMockExpired(s, t)) return { finalize: s.id };
    const items = await mockStore.readMockItems(client, s.id);
    return { snapshot: projectMockSnapshot({ session: s, items, bank, now: t, position: checked.position }) };
  }

  /**
   * One page of the results of a mock inside a read transaction; as `readGet`, an expired one is finalized first.
   *
   * @param {any} client
   * @param {any} session
   * @param {number} cursor
   * @param {number} limit
   */
  async function readResults(client, session, cursor, limit) {
    const t = await clock(client);
    const s = readMockSession(session);
    if (isMockExpired(s, t)) return { finalize: s.id };
    const items = await mockStore.readMockItems(client, s.id);
    const summary = projectMockSummary({ session: s, items, bank, now: t });
    const page = pageMockResults({ session: s, items, bank, now: t, cursor, limit });
    return { summary, items: page.items, nextCursor: page.nextCursor };
  }

  /**
   * The write transaction of a get or a results that met an expired mock: the learner lock (tried), the "user"
   * row, the session lock, and, if the deadline has been reached on the database clock read after the lock, the
   * finalization. A session that another request finalized meanwhile is left as it is.
   *
   * @param {{ connect: () => Promise<any> }} pool
   * @param {string} userId
   * @param {string} sessionId
   */
  function finalizeExpired(pool, userId, sessionId) {
    return store.withWriteTransaction(pool, async (client) => {
      if (!(await store.tryLearnerLock(client, userId))) throw new SessionError("session_busy");
      if (!(await store.lockUserRow(client, userId))) throw new SessionError("not_found");
      const session = await store.lockSessionById(client, userId, sessionId);
      if (session === null) throw new SessionError("not_found");
      const t = await clock(client);
      if (isMockExpired(readMockSession(session), t))
        await finalizeLocked(client, userId, session, t, "expire");
    });
  }

  return Object.freeze({ startInTx, submitInTx, finishInTx, readGet, readResults, finalizeExpired });
}
