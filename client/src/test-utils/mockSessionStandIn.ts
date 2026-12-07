/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * A stateful stand-in for the mock-exam routes of /api/practice-sessions (issue #710, A7, PR2b), for the client
 * tests and the browser spec. It is NOT the server: the real server is exercised with the client's engine in
 * client/src/exam/__tests__/webMock.integration.test.ts. This models the contract the web adapter documents
 * (docs/web-mock-sessions.md and server/academy/session/mock-policy.mjs) closely enough that a client written
 * against it works against the server: the keys of each answer, the version and the idempotency receipts, the
 * lazy finalization at the deadline, `serverNow` in every snapshot, a correct count that is never sent while the
 * exam is active, and results pages of at most ten items. Synthetic questions only; no Academy content.
 *
 * It has no dependency on Vue or the DOM, so a Playwright spec can import it as well.
 */

export const STAND_IN_SESSION_ID = "22222222-2222-4222-8222-222222222222";

export interface StandInDomain {
  id: string;
  title: string;
  need: number;
  eligible: number;
}

export interface StandInOptions {
  courseId?: string;
  domains?: StandInDomain[];
  timeLimitMinutes?: number;
  discloseBankSize?: boolean;
  /** The quotas of the course do not sum to its question count: not available, reason `quota_mismatch`. */
  quotaMismatch?: boolean;
  /** The server's clock, in ms. Tests move it; its default is the real one. */
  now?: () => number;
  /** Add fields that the real server never sends to every active answer (a key, an explanation, a count). */
  poison?: boolean;
  /** Session ids to hand out, in order (a fixed first one makes snapshots comparable). */
  sessionId?: string;
}

interface Item {
  position: number;
  questionId: string;
  revision: string;
  domainId: string;
  order: string[];
  selected: string | null;
  flagged: boolean;
  correct: boolean | null;
  /** The question changed after the exam was issued (`revise`). */
  changed: boolean;
  /** The finalization marked this unanswered, changed item as withdrawn (no attempt, out of the denominator). */
  finalizedWithdrawn?: boolean;
}

interface Attempt {
  questionId: string;
  domain: string;
  correct: boolean;
  attemptedAt: string;
  optionId: string | null;
}

export interface Reply {
  status: number;
  body: unknown;
}

const LETTERS = ["a", "b", "c", "d"];
export const LEAK = "LEAKED-KEY-OR-EXPLANATION";

/** The right option of a synthetic question, a function of its id alone. */
export function standInKeyOf(questionId: string): string {
  let h = 0;
  for (const ch of questionId) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return LETTERS[h % 4];
}
export function standInWrongOf(questionId: string): string {
  const key = standInKeyOf(questionId);
  return LETTERS[(LETTERS.indexOf(key) + 1) % 4];
}

const DEFAULT_DOMAINS: StandInDomain[] = [
  { id: "domain-1", title: "First domain", need: 3, eligible: 6 },
  { id: "domain-2", title: "Second domain", need: 2, eligible: 5 },
  { id: "domain-3", title: "Third domain", need: 1, eligible: 4 },
];

export function createMockStandIn(options: StandInOptions = {}) {
  const courseId = options.courseId ?? "agentic-ai-builder";
  const domains = options.domains ?? DEFAULT_DOMAINS;
  const limitMs = (options.timeLimitMinutes ?? 30) * 60_000;
  const disclose = options.discloseBankSize ?? true;
  const clock = { now: options.now ?? (() => Date.now()) };
  const questionCount = domains.reduce((n, d) => n + d.need, 0);

  const stem = (qid: string) => `Synthetic stem of ${qid}`;
  const optionText = (qid: string, id: string) => `Synthetic option ${id.toUpperCase()} of ${qid}`;
  const orderFor = (n: number) => {
    const shift = n % 4;
    const base = ["c", "a", "d", "b"];
    return [...base.slice(shift), ...base.slice(0, shift)];
  };

  interface StandInSession {
    id: string;
    version: number;
    status: "active" | "finished";
    reason?: string;
    expiresAt: number;
    finishedAt?: number;
    items: Item[];
    receipts: Map<string, { hash: string; position: number; version: number }>;
  }
  let session = null as StandInSession | null;
  /** Finished sessions by id, for results after the exam. */
  const finished = new Map<string, StandInSession>();
  const startReceipts = new Map<string, string>();
  const attempts: Attempt[] = [];
  let created = 0;

  const state = {
    /** Every request, in order. */
    calls: [] as { method: string; path: string; body: unknown }[],
    /** POST /api/attempts bodies: the old client mock's per-answer posts. A server mock must leave it empty. */
    postedAttempts: [] as unknown[],
    /** Fail the next requests whose path matches (503), or drop them (no answer at all). */
    failing: null as null | {
      match: (path: string) => boolean;
      mode: "503" | "drop" | "busy";
      times: number;
    },
    /** The deadline of the session was reached while nobody looked: finalized lazily by the next request. */
    attempts,
    clock,
    get session() {
      return session;
    },
  };

  function bankAvailable() {
    const deficits = domains
      .filter((d) => d.eligible < d.need)
      .map((d) => ({ domainId: d.id, need: d.need, eligible: d.eligible }));
    return { deficits, bankSize: domains.reduce((n, d) => n + d.eligible, 0) };
  }

  function availability() {
    const { deficits, bankSize } = bankAvailable();
    return {
      available: deficits.length === 0 && !options.quotaMismatch,
      reason: options.quotaMismatch ? "quota_mismatch" : deficits.length > 0 ? "deficit" : null,
      questionCount,
      timeLimitMinutes: limitMs / 60_000,
      discloseBankSize: disclose,
      bankSize,
      domains: domains.map((d) => ({ domainId: d.id, title: d.title, need: d.need, eligible: d.eligible })),
      deficits,
    };
  }

  function expired(s: NonNullable<typeof session>) {
    return s.status === "active" && clock.now() >= s.expiresAt;
  }

  /** The finalization of the session (the server's `finalizeLocked`), once. */
  function finalize(s: NonNullable<typeof session>, reason: string) {
    if (s.status === "finished") return;
    const instant = Math.min(clock.now(), s.expiresAt);
    const hasAnswer = s.items.some((i) => i.selected !== null);
    for (const item of s.items) {
      if (item.selected !== null) {
        attempts.push({
          questionId: item.questionId,
          domain: item.domainId,
          correct: item.correct === true,
          attemptedAt: new Date(instant).toISOString(),
          optionId: item.selected,
        });
      } else if (item.changed) {
        item.finalizedWithdrawn = true;
      } else if (hasAnswer) {
        attempts.push({
          questionId: item.questionId,
          domain: item.domainId,
          correct: false,
          attemptedAt: new Date(instant).toISOString(),
          optionId: null,
        });
      }
    }
    s.status = "finished";
    s.reason = reason;
    s.finishedAt = instant;
    s.version += 1;
    finished.set(s.id, s);
  }

  function touch() {
    if (session && expired(session)) finalize(session, "expired");
  }

  /** Unanswered and changed: not shown, not counted. After the finalization it is the stored mark. */
  const withdrawnOf = (item: Item, isFinished: boolean) =>
    isFinished ? item.finalizedWithdrawn === true : item.changed && item.selected === null;

  const card = (item: Item) => ({
    position: item.position,
    questionId: item.questionId,
    questionRevision: item.revision,
    domainTitle: domains.find((d) => d.id === item.domainId)!.title,
    stem: stem(item.questionId),
    options: item.order.map((id) => ({
      id,
      text: optionText(item.questionId, id),
      ...(options.poison
        ? { correct: id === standInKeyOf(item.questionId), explanation: LEAK, answer: LEAK }
        : {}),
    })),
    ...(options.poison ? { correctOptionId: standInKeyOf(item.questionId), explanation: LEAK } : {}),
  });

  function snapshot(s: NonNullable<typeof session>, position: number | null) {
    const isFinished = s.status === "finished";
    const answered = s.items.filter((i) => i.selected !== null).length;
    const withdrawnCount = s.items.filter((i) => withdrawnOf(i, isFinished)).length;
    const found = isFinished
      ? null
      : (s.items.find((i) => i.position === position) ??
        s.items.find((i) => i.selected === null && !i.changed) ??
        s.items.find((i) => !i.changed) ??
        null);
    // A question that changed cannot be given as a card, answered or not (the server answers `currentItem: null`).
    const current = found && !found.changed ? found : null;
    return {
      sessionId: s.id,
      mode: "mock_exam",
      courseId,
      domainId: null,
      filter: "all",
      status: s.status,
      ...(isFinished ? { finishedReason: s.reason } : {}),
      sessionVersion: s.version,
      expiresAt: new Date(s.expiresAt).toISOString(),
      serverNow: new Date(clock.now()).toISOString(),
      counts: {
        total: s.items.length,
        answered,
        ...(isFinished ? { correct: s.items.filter((i) => i.correct === true).length } : {}),
        ...(options.poison && !isFinished
          ? { correct: s.items.filter((i) => i.correct === true).length }
          : {}),
        withdrawn: withdrawnCount,
        remaining:
          s.items.length -
          answered -
          s.items.filter((i) => withdrawnOf(i, isFinished) && i.selected === null).length,
      },
      items: s.items.map((i) => ({
        position: i.position,
        answered: i.selected !== null,
        flagged: i.flagged,
        withdrawn: withdrawnOf(i, isFinished),
        selectedOptionId: i.selected,
        ...(options.poison && !isFinished ? { correct: i.correct } : {}),
      })),
      currentItem: current
        ? { ...card(current), selectedOptionId: current.selected, flagged: current.flagged }
        : null,
      ...(options.poison && !isFinished ? { score: 3, answerKey: LEAK } : {}),
    };
  }

  const typed = (status: number, error: string, extra: Record<string, unknown> = {}): Reply => ({
    status,
    body: { error, ...extra },
  });

  function domainResults(s: NonNullable<typeof session>) {
    return domains.map((d) => {
      const own = s.items.filter((i) => i.domainId === d.id);
      const correct = own.filter((i) => i.correct === true).length;
      const incorrect = own.filter((i) => i.selected !== null && i.correct === false).length;
      const unanswered = own.filter((i) => i.selected === null && i.finalizedWithdrawn !== true).length;
      const withdrawn = own.filter((i) => i.finalizedWithdrawn === true).length;
      return {
        domainId: d.id,
        title: d.title,
        correct,
        incorrect,
        unanswered,
        total: correct + incorrect + unanswered,
        withdrawn,
      };
    });
  }

  function handle(method: string, rawPath: string, body?: any): Reply {
    const url = new URL(rawPath, "http://stand-in.test");
    const path = url.pathname;
    state.calls.push({ method, path: rawPath, body });
    const fail = state.failing;
    if (fail && fail.times > 0 && fail.match(rawPath)) {
      fail.times -= 1;
      if (fail.mode === "503") return typed(503, "temporarily_unavailable");
      if (fail.mode === "busy") return typed(409, "session_busy");
      throw new TypeError("Failed to fetch");
    }
    const q = url.searchParams;

    if (path === "/api/attempts") {
      if (method === "POST") {
        state.postedAttempts.push(body);
        return { status: 200, body: {} };
      }
      const latest = new Map<string, Attempt>();
      for (const a of attempts) latest.set(a.questionId, a);
      return {
        status: 200,
        body: {
          attempts: [...latest.values()].map((a) => ({
            questionId: a.questionId,
            domain: a.domain,
            correct: a.correct,
            attemptedAt: a.attemptedAt,
          })),
        },
      };
    }
    if (!path.startsWith("/api/practice-sessions/")) return typed(404, "not_found");
    const route = path.slice("/api/practice-sessions".length);

    if (route === "/mock-availability" && method === "GET") {
      if (q.get("courseId") !== courseId) return typed(400, "invalid_input");
      return { status: 200, body: availability() };
    }

    if (route === "/start" && method === "POST") {
      touch();
      if (body?.mode !== "mock_exam" || body?.courseId !== courseId) return typed(400, "invalid_input");
      const known = startReceipts.get(body.idempotencyKey);
      if (known !== undefined) {
        const s = finished.get(known) ?? session!;
        return { status: 200, body: { snapshot: snapshot(s, null), resumed: false } };
      }
      const { deficits } = bankAvailable();
      if (session && session.status === "active") {
        return { status: 200, body: { snapshot: snapshot(session, null), resumed: true } };
      }
      if (deficits.length > 0) return typed(409, "mock_unavailable", { reason: "deficit", deficits });
      created += 1;
      const items: Item[] = [];
      for (const d of domains) {
        for (let n = 0; n < d.need; n += 1) {
          const qid = `q-${d.id}-${String(n).padStart(2, "0")}`;
          items.push({
            position: items.length,
            questionId: qid,
            revision: `rev-${qid}`,
            domainId: d.id,
            order: orderFor(items.length),
            selected: null,
            flagged: false,
            correct: null,
            changed: false,
          });
        }
      }
      session = {
        id:
          created === 1
            ? (options.sessionId ?? STAND_IN_SESSION_ID)
            : `22222222-2222-4222-8222-${String(created).padStart(12, "0")}`,
        version: 1,
        status: "active",
        expiresAt: clock.now() + limitMs,
        items,
        receipts: new Map(),
      };
      startReceipts.set(body.idempotencyKey, session.id);
      return { status: 200, body: { snapshot: snapshot(session, null), resumed: false } };
    }

    if (route === "/session" && method === "GET") {
      // A read by course that finds the deadline passed finalizes the exam and answers with the final snapshot
      // (once; the next read by course finds no active exam), as the server does.
      const wasActive = session?.status === "active";
      touch();
      const justFinalized = wasActive && session?.status === "finished";
      const id = q.get("sessionId");
      const byCourse = q.get("courseId");
      const s = id
        ? id === session?.id
          ? session
          : finished.get(id)
        : byCourse === courseId && (session?.status === "active" || justFinalized)
          ? session
          : null;
      if (!s) return typed(404, "not_found");
      const pos = q.get("position");
      if (
        pos !== null &&
        !(Number.isInteger(Number(pos)) && Number(pos) >= 0 && Number(pos) < s.items.length)
      )
        return typed(400, "invalid_input");
      return { status: 200, body: { snapshot: snapshot(s, pos === null ? null : Number(pos)) } };
    }

    if (route === "/submit" && method === "POST") {
      touch();
      const s = session && body?.sessionId === session.id ? session : null;
      if (!s) return typed(404, "not_found");
      const hash = JSON.stringify([
        body.expectedSessionVersion,
        body.questionId,
        body.questionRevision,
        body.action,
        body.optionId ?? null,
      ]);
      const receipt = s.receipts.get(body.idempotencyKey);
      if (s.status === "finished") {
        if (receipt)
          return {
            status: 200,
            body: {
              action: { position: receipt.position },
              snapshot: snapshot(s, receipt.position),
              replayed: true,
            },
          };
        return typed(409, "session_finished", { snapshot: snapshot(s, null) });
      }
      if (receipt) {
        if (receipt.hash !== hash) return typed(409, "idempotency_conflict");
        const item = s.items[receipt.position];
        return {
          status: 200,
          body: {
            action: {
              position: item.position,
              questionId: item.questionId,
              action: body.action,
              optionId: body.optionId ?? null,
              sessionVersion: receipt.version,
            },
            snapshot: snapshot(s, item.position),
            replayed: true,
          },
        };
      }
      if (body.expectedSessionVersion !== s.version)
        return typed(409, "version_conflict", { snapshot: snapshot(s, null) });
      const item = s.items.find((i) => i.questionId === body.questionId);
      if (!item || item.revision !== body.questionRevision)
        return typed(409, "stale_item", { snapshot: snapshot(s, null) });
      if (item.changed) return typed(409, "question_unavailable", { snapshot: snapshot(s, null) });
      if (body.action === "answer") {
        if (!item.order.includes(body.optionId)) return typed(400, "unknown_option");
        item.selected = body.optionId;
        item.correct = body.optionId === standInKeyOf(item.questionId);
      } else if (body.action === "clear") {
        item.selected = null;
        item.correct = null;
      } else if (body.action === "flag") item.flagged = true;
      else if (body.action === "unflag") item.flagged = false;
      else return typed(400, "invalid_input");
      s.version += 1;
      s.receipts.set(body.idempotencyKey, { hash, position: item.position, version: s.version });
      return {
        status: 200,
        body: {
          action: {
            position: item.position,
            questionId: item.questionId,
            action: body.action,
            optionId: body.optionId ?? null,
            sessionVersion: s.version,
          },
          snapshot: snapshot(s, item.position),
          replayed: false,
        },
      };
    }

    if (route === "/finish" && method === "POST") {
      touch();
      const s = session && body?.sessionId === session.id ? session : null;
      if (!s) return typed(404, "not_found");
      if (s.status === "finished") return typed(409, "session_finished", { snapshot: snapshot(s, null) });
      if (body.expectedSessionVersion !== s.version)
        return typed(409, "version_conflict", { snapshot: snapshot(s, null) });
      finalize(s, "ended_by_learner");
      return { status: 200, body: { snapshot: snapshot(s, null) } };
    }

    if (route === "/results" && method === "GET") {
      touch();
      const s =
        finished.get(q.get("sessionId") ?? "") ?? (q.get("sessionId") === session?.id ? session : null);
      if (!s) return typed(404, "not_found");
      const cursor = Number(q.get("cursor") ?? 0);
      const limit = Number(q.get("limit") ?? 10);
      if (!Number.isInteger(cursor) || cursor < 0 || !Number.isInteger(limit) || limit < 1 || limit > 10)
        return typed(400, "invalid_input");
      if (s.status !== "finished") return typed(409, "mode_not_available");
      const domainRows = domainResults(s);
      const snap = snapshot(s, null) as any;
      const summary = {
        ...snap,
        currentItem: undefined,
        items: undefined,
        finishedAt: new Date(s.finishedAt!).toISOString(),
        score: {
          correct: domainRows.reduce((n, d) => n + d.correct, 0),
          denominator: domainRows.reduce((n, d) => n + d.total, 0),
        },
        domains: domainRows,
      };
      const all = s.items.map((i) =>
        i.selected === null
          ? {
              position: i.position,
              questionId: i.questionId,
              status: i.finalizedWithdrawn === true ? "withdrawn" : "unanswered",
              flagged: i.flagged,
              ...(i.finalizedWithdrawn === true ? { contentChanged: true } : {}),
            }
          : i.changed
            ? {
                position: i.position,
                questionId: i.questionId,
                selectedOptionId: i.selected,
                correct: i.correct,
                attemptedAt: new Date(s.finishedAt!).toISOString(),
                flagged: i.flagged,
                contentChanged: true,
              }
            : {
                position: i.position,
                questionId: i.questionId,
                stem: stem(i.questionId),
                options: i.order.map((id) => ({
                  id,
                  text: optionText(i.questionId, id),
                  explanation: `Why ${id.toUpperCase()}: a synthetic explanation.`,
                })),
                selectedOptionId: i.selected,
                correct: i.correct,
                correctOptionId: standInKeyOf(i.questionId),
                sources: [],
                attemptedAt: new Date(s.finishedAt!).toISOString(),
                flagged: i.flagged,
              },
      );
      const rest = all.filter((i) => i.position >= cursor);
      return {
        status: 200,
        body: {
          summary,
          items: rest.slice(0, limit),
          nextCursor: rest.length > limit ? rest[limit].position : null,
        },
      };
    }

    return typed(404, "not_found");
  }

  return {
    state,
    handle,
    /** The first question of each domain, in position order, as `q-...` ids. */
    questionIds: () =>
      domains.flatMap((d) =>
        Array.from({ length: d.need }, (_, n) => `q-${d.id}-${String(n).padStart(2, "0")}`),
      ),
    domainOfQuestion: (qid: string) => domains.find((d) => qid.startsWith(`q-${d.id}-`))?.id,
    /** Moves the server's clock to `ms` before the deadline of the active session (negative: past it). */
    setRemaining: (ms: number) => {
      if (session) session.expiresAt = clock.now() + ms;
    },
    /** The question changed on the server (revised or quarantined) after the exam was issued. */
    revise: (questionId: string) => {
      const item = session?.items.find((i) => i.questionId === questionId);
      if (item) item.changed = true;
    },
    /** Another device: answers directly on the server state without going through the client under test. */
    direct: (method: string, path: string, body?: unknown) => handle(method, path, body),
    availability,
  };
}

export type MockStandIn = ReturnType<typeof createMockStandIn>;

/** A `fetch` over the stand-in, for the client tests; `/api/sign-in-options` answers `webMockSessions: true`. */
export function standInFetch(
  standIn: MockStandIn,
  extra?: (url: string, init?: RequestInit) => Response | undefined,
) {
  return async (input: string, init?: RequestInit): Promise<Response> => {
    const method = (init?.method ?? "GET").toUpperCase();
    const hooked = extra?.(input, init);
    if (hooked) return hooked;
    if (input === "/api/sign-in-options")
      return new Response(JSON.stringify({ zitadel: null, webMockSessions: true }), { status: 200 });
    if (input.startsWith("/api/votes/"))
      return new Response(JSON.stringify({ score: 0, userValue: 0 }), { status: 200 });
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const reply = standIn.handle(method, input, body);
    return new Response(JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json" },
    });
  };
}
