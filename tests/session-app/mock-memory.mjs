/**
 * A DB-free, in-memory stand-in for the mock-exam operations of the A7 server (issue #711, A8a, task 2), TEST ONLY
 * (nothing under server/ or scripts/ may import tests/session-app: tests/session-app-production-unchanged.test.mjs).
 *
 * It is NOT the A8a harness of task 4. It runs the real pure policy of the A7 server (server/academy/session/
 * mock-policy.mjs: planNewMockSession, decideMockSubmit, decideMockFinish, planMockFinalization,
 * projectMockSnapshot, projectMockSummary, pageMockResults, mockAvailability), so every snapshot, summary and
 * page it returns has exactly the shape the real service builds, and its refusals are the real typed codes. What
 * it replaces is the store: rows live in two variables, there is no transaction, no lock, no database clock
 * (the clock is `setNow`), no daily cap and no replace. Therefore it proves the view against the shapes of A7,
 * not against the service, the database or any MCP route.
 *
 * Two deliberate differences from production, both named: a mock is started on the `web` channel here (the real
 * service refuses a mock over MCP, A4 D2), and a read of an expired mock does not finalize (the A7-D3 rule for
 * the future MCP read; the web service finalizes on read). Synthetic questions only (D3).
 */
import { SessionError } from "../../server/academy/session/errors.mjs";
import {
  decideMockFinish,
  decideMockSubmit,
  mockAvailability,
  pageMockResults,
  planMockFinalization,
  planNewMockSession,
  projectMockSnapshot,
  projectMockSummary,
} from "../../server/academy/session/mock-policy.mjs";
import { projectMockAvailability } from "../../server/academy/mock-availability.mjs";
import { lcg } from "../helpers/session-fixture.mjs";

export const MEMORY_SESSION_ID = "bbbbbbbb-0000-4000-8000-0000000000aa";
export const T0 = new Date("2026-12-10T12:00:00.000Z");
export const ANSWERABLE_KEY = "ai.mctl.academy/answerable";

/**
 * @param {object} options
 * @param {any} options.bank a bank of the mock fixtures (tests/helpers/mock-fixture.mjs, `mockBankOf`)
 * @param {boolean} [options.answerable] what the results' answerable flag says
 */
export function memoryMock({ bank, answerable = true }) {
  let now = new Date(T0);
  /** @type {any} */
  let session = null;
  /** @type {any[]} */
  let items = [];
  /** @type {Map<string, { hash: string, position: number, resultingVersion: number }>} */
  const receipts = new Map();
  const random = lcg(11);
  const calls = [];

  const snapshot = (/** @type {number | null} */ position = null) =>
    projectMockSnapshot({ session, items, bank, now, position });

  /** Finalizes a session stored active (the writes of the real finalization, applied to the two variables). */
  function finalize(/** @type {"finish" | "expire"} */ event) {
    const plan = planMockFinalization({ session, items, bank, clock: now, event });
    items = items.map((item) => {
      const mark = plan.marks.find((m) => m.position === item.position);
      return item.selectedOptionId !== null
        ? { ...item, attemptedAt: plan.instant }
        : { ...item, finalizedWithdrawn: mark ? mark.withdrawn : false };
    });
    session = {
      ...session,
      status: "finished",
      finishedReason: plan.session.finishedReason,
      version: plan.session.version,
      finishedAt: plan.session.finishedAt,
      scoreCorrect: plan.session.score.correct,
      scoreDenominator: plan.session.score.denominator,
      withdrawnCount: plan.session.score.withdrawn,
    };
  }

  const refusal = (/** @type {any} */ d) =>
    new SessionError(d.code, d.withSnapshot ? { snapshot: snapshot() } : {});

  const named = (/** @type {any} */ body) => {
    if (!session || session.id !== body.sessionId) throw new SessionError("not_found");
  };

  const ops = {
    start(/** @type {any} */ body) {
      if (session && session.status === "active") return { snapshot: snapshot(), resumed: true };
      const plan = planNewMockSession({
        bank,
        request: { idempotencyKey: body.idempotencyKey, courseId: body.courseId, mode: "mock_exam" },
        channel: "web",
        quota: { sessions: 0, items: 0 },
        now,
        random,
      });
      if (!plan.ok) {
        throw plan.code === "mock_unavailable"
          ? new SessionError(plan.code, { deficits: plan.deficits, reason: plan.reason })
          : new SessionError(plan.code);
      }
      session = {
        id: MEMORY_SESSION_ID,
        ...plan.session,
        finishedReason: null,
        finishedAt: null,
        scoreCorrect: null,
        scoreDenominator: null,
        withdrawnCount: null,
      };
      items = plan.items.map((/** @type {any} */ i) => ({
        ...i,
        flagged: false,
        selectedOptionId: null,
        correct: null,
        attemptedAt: null,
        skippedAt: null,
        actionKey: null,
        actionHash: null,
        finalizedWithdrawn: null,
      }));
      receipts.clear();
      return { snapshot: snapshot(), resumed: false };
    },
    get(/** @type {any} */ body) {
      named(body);
      return { snapshot: snapshot(body.position ?? null) };
    },
    submit(/** @type {any} */ body) {
      named(body);
      for (let round = 0; ; round += 1) {
        const receipt = receipts.get(body.idempotencyKey) ?? null;
        const d = decideMockSubmit({ session, items, receipt, request: body, bank, now });
        if (!d.ok) {
          if (d.persistExpiry && round === 0) {
            finalize("expire");
            continue;
          }
          throw refusal(d);
        }
        if (d.replayed) {
          const r = d.receipt;
          const item = items.find((i) => i.position === r.position);
          return {
            action: {
              position: r.position,
              questionId: item.questionId,
              action: body.action,
              sessionVersion: r.resultingVersion,
            },
            snapshot: snapshot(r.position),
            replayed: true,
          };
        }
        const e = d.effect;
        items = items.map((i) =>
          i.position === e.position
            ? { ...i, selectedOptionId: e.selectedOptionId, correct: e.correct, flagged: e.flagged }
            : i,
        );
        receipts.set(e.actionKey, {
          hash: e.actionHash,
          position: e.position,
          resultingVersion: e.resultingVersion,
        });
        session = { ...session, version: e.resultingVersion };
        return {
          action: {
            position: e.position,
            questionId: e.questionId,
            action: e.action,
            sessionVersion: e.resultingVersion,
          },
          snapshot: snapshot(e.position),
          replayed: false,
        };
      }
    },
    finish(/** @type {any} */ body) {
      named(body);
      for (let round = 0; ; round += 1) {
        const d = decideMockFinish({ session, items, request: body, bank, now });
        if (!d.ok) {
          if (d.persistExpiry && round === 0) {
            finalize("expire");
            continue;
          }
          throw refusal(d);
        }
        finalize("finish");
        return { snapshot: snapshot() };
      }
    },
    results(/** @type {any} */ body) {
      named(body);
      const summary = projectMockSummary({ session, items, bank, now });
      const page = pageMockResults({
        session,
        items,
        bank,
        now,
        cursor: body.cursor ?? 0,
        limit: body.limit ?? 10,
      });
      return { summary, items: page.items, nextCursor: page.nextCursor };
    },
    course(/** @type {any} */ body) {
      const result = mockAvailability(bank, body.courseId);
      if (!result.ok) throw new SessionError("not_found");
      return {
        id: body.courseId,
        title: bank.getCourse(body.courseId)?.title,
        mockAvailability: projectMockAvailability(/** @type {any} */ (result)),
      };
    },
  };

  const TOOLS = /** @type {Record<string, keyof typeof ops>} */ ({
    academy_start_session: "start",
    academy_get_session: "get",
    academy_submit_answer: "submit",
    academy_finish_session: "finish",
    academy_session_results: "results",
    academy_course: "course",
  });

  return {
    /** The tool result the host would hand to the view, for a tool the view may call. */
    tool(/** @type {string} */ name, /** @type {any} */ args) {
      calls.push({ name, args });
      const op = TOOLS[name];
      if (!op) throw new Error(`unknown tool ${name}`);
      const meta =
        answerable && name !== "academy_course" && name !== "academy_session_results"
          ? { _meta: { [ANSWERABLE_KEY]: true } }
          : {};
      try {
        const payload = ops[op](args);
        return {
          structuredContent: payload,
          content: [{ type: "text", text: JSON.stringify(payload) }],
          ...meta,
        };
      } catch (error) {
        if (!(error instanceof SessionError)) throw error;
        const payload = {
          error: { code: error.code },
          ...(error.snapshot ? { snapshot: error.snapshot } : {}),
          ...(error.deficits ? { deficits: error.deficits } : {}),
        };
        return {
          isError: true,
          structuredContent: payload,
          content: [{ type: "text", text: JSON.stringify(payload) }],
          ...meta,
        };
      }
    },
    /** What the model's own call would have delivered to the card. */
    delivered(position = null) {
      return {
        structuredContent: { snapshot: snapshot(position) },
        _meta: answerable ? { [ANSWERABLE_KEY]: true } : {},
      };
    },
    snapshot,
    /** The rows as stored, for assertions about what was written. */
    rows: () => ({ session, items }),
    calls,
    setNow(/** @type {Date} */ date) {
      now = new Date(date);
    },
    advance(/** @type {number} */ ms) {
      now = new Date(now.getTime() + ms);
    },
    get now() {
      return new Date(now);
    },
    /** A fixture hook: change a stored item (for example a revision that no longer matches the bank). */
    patchItem(/** @type {number} */ position, /** @type {any} */ over) {
      items = items.map((i) => (i.position === position ? { ...i, ...over } : i));
    },
  };
}
