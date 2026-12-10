import { computed, getCurrentScope, onScopeDispose, ref, shallowRef, watch } from "vue";
import {
  getProgressOwner,
  persistedClearMarker,
  progressEpoch,
  recordServerAttempt,
  settleClears,
  syncFromServer,
} from "../services/progressStore";
import { getItem, removeItem, setItem } from "../services/storage";
import {
  finishSession,
  newIdempotencyKey,
  readSessionByCourse,
  readSessionById,
  startSession,
  submitAction,
  type StartRequest,
  type SubmitRequest,
} from "../services/practiceSessionApi";
import type { BundleQuestion } from "../services/contentBundle";
import {
  readFeedback,
  readSnapshot,
  recover,
  type NoticeId,
  type Recovery,
  type ServerAnswer,
  type SessionCard,
  type SessionFeedback,
  type SessionSnapshot,
} from "./sessionRecovery";

/**
 * The session-backed practice engine of the web (issue #709, A6): the same surface as `usePracticeSession`
 * (what PracticeContent reads), over /api/practice-sessions instead of a local queue.
 *
 * Rules (design.md "Web practice switch", "Client recovery table", A6-D2, A6-D5, A6-D8):
 *  - The server is the only holder of the session. The client keeps no copy of it: the one thing stored is the
 *    session id per owner and course, so that a finished session's end screen survives a reload.
 *  - It reads by course first and starts only when there is none; "remaining" sessions of 50 ("start next").
 *  - A failed session API is an error with a retry. No local queue is ever started and no practice answer is
 *    posted to /api/attempts: a confirmed answer is added to the device log from the server's feedback
 *    (`recordServerAttempt`, no request).
 *  - What to do with an answer of the server is decided by the pure reducer (`recover`); this file applies it.
 *  - An action sends nothing derived from its key until it is committed; a conflict replaces the state with the
 *    returned snapshot, drops the selection and the key and waits for a new choice. An outcome that is unknown
 *    is retried only with the same key and payload by the learner's own retry; a reload sends nothing.
 */

export const SESSION_SIZE = 50;

/**
 * The reconcile syncs of the practice screen in one tab run one after another: the later one starts after the
 * earlier ends and still reads the server afresh. Overlap with the app-wide sync or another tab cannot be
 * ordered here; progressStore shares one backfill POST per row between overlapping syncs instead.
 */
let reconcileTail: Promise<unknown> = Promise.resolve();
function serializedReconcile() {
  const run = reconcileTail.then(() => syncFromServer({ reconcileSkew: true }));
  reconcileTail = run.catch(() => undefined);
  return run;
}

export type PagePractice = { filter: "remaining" | "all"; domainId: string | null };

export type Phase =
  | "loading"
  | "ready"
  | "error"
  | "failed"
  | "replace"
  | "empty"
  | "limit"
  | "terminal"
  | "blocked"
  | "gone"
  | "signed_out";

interface Shown {
  card: SessionCard;
  /** The server's feedback once this item has been answered, kept so further options can be opened locally. */
  feedback: (SessionFeedback & { options: NonNullable<SessionFeedback["options"]> }) | null;
  revealed: string[];
}

type Pending =
  | { kind: "submit"; request: SubmitRequest }
  | { kind: "start"; request: StartRequest }
  | { kind: "finish"; request: { sessionId: string; expectedSessionVersion: number } };

export interface ServerPracticeOptions {
  courseId: string;
  /** The signed-in learner's id (never the guest): it scopes the stored reference and guards the device log. */
  owner: string;
  page: PagePractice;
  size?: number;
  /** The domain id of a question, for the row added to the device log (the card carries the domain title only). */
  domainOf?: (questionId: string) => string | undefined;
}

/** The only client state of a session: its id, per owner and course. */
export function practiceSessionRefKey(owner: string, courseId: string): string {
  return "academy.practice-session.v1." + JSON.stringify([owner, courseId]);
}

export function useServerPracticeSession(options: ServerPracticeOptions) {
  const { courseId, owner, page, size = SESSION_SIZE, domainOf } = options;
  const refKey = practiceSessionRefKey(owner, courseId);

  const phase = shallowRef<Phase>("loading");
  const snapshot = shallowRef<SessionSnapshot | null>(null);
  const shown = shallowRef<Shown | null>(null);
  const notice = ref<NoticeId | null>(null);
  /** A write whose outcome is unknown: the screen stays, the learner retries by hand. */
  const unconfirmed = ref(false);
  const busy = ref(false);
  /** The active session when the page asks for another selection (A6-D8). */
  const replaceTarget = shallowRef<SessionSnapshot | null>(null);

  /** The action whose outcome is unknown, resent only as it was. */
  let pending: Pending | null = null;
  /** Moves whenever what an in-flight answer was for stops being true (unmount, clear history). */
  let generation = 0;
  let disposed = false;

  const sameOwner = () => getProgressOwner() === `user:${owner}`;
  /** The stored clear marker this controller last looked at: a clear in another tab moves it (tabs share storage). */
  let marker = persistedClearMarker();
  const live = (g: number) => {
    if (disposed || g !== generation || !sameOwner()) return false;
    if (persistedClearMarker() !== marker) {
      // History was cleared in another tab while this call was in flight: the server erased the sessions and the
      // attempts, so the response is neither shown, logged nor remembered; the screen starts over from the server.
      restart();
      return false;
    }
    return true;
  };

  function remember(id: string | null) {
    if (id === null) removeItem(refKey);
    else setItem(refKey, id);
  }

  // ---------------------------------------------------------------- state

  /** Puts a snapshot on the screen: the item, the end, the blocked state. An unreadable shape is an error, never "nothing". */
  function show(next: SessionSnapshot) {
    snapshot.value = next;
    remember(next.sessionId);
    replaceTarget.value = null;
    if (next.status === "finished") {
      shown.value = null;
      phase.value = "terminal";
    } else if (next.blocked !== undefined) {
      shown.value = null;
      phase.value = "blocked";
    } else if (next.currentItem) {
      shown.value = { card: next.currentItem, feedback: null, revealed: [] };
      phase.value = "ready";
    } else {
      shown.value = null;
      phase.value = "error";
      retryAction = () => void load();
    }
  }

  /**
   * An active session that is not the one the page asked for (another filter or domain) is offered for replacing
   * (A6-D8), whether a read or a start that resumed it returned it; anything else is shown as it is.
   */
  function showOrOfferReplace(s: SessionSnapshot) {
    if (s.status === "active" && mismatch(s)) {
      snapshot.value = s;
      remember(s.sessionId);
      shown.value = null;
      replaceTarget.value = s;
      phase.value = "replace";
    } else {
      show(s);
    }
  }

  const snapshotOf = (answer: ServerAnswer): SessionSnapshot | null => {
    const body = answer.body as { snapshot?: unknown } | null | undefined;
    return readSnapshot(body?.snapshot);
  };

  function clearContent() {
    snapshot.value = null;
    shown.value = null;
    replaceTarget.value = null;
    pending = null;
    unconfirmed.value = false;
  }

  /** The recoveries that do not depend on what was asked. Returns true when it handled the answer. */
  function handleCommon(r: Recovery, answer: ServerAnswer, retry: () => void): boolean {
    switch (r.kind) {
      case "signed_out":
        clearContent();
        remember(null);
        notice.value = r.notice;
        phase.value = "signed_out";
        return true;
      case "gone":
        // Erased, cleared or deleted from elsewhere: drop the reference and say so. A new session is the
        // learner's choice, never recreated silently.
        clearContent();
        remember(null);
        notice.value = r.notice;
        phase.value = "gone";
        return true;
      case "conflict": {
        // The returned snapshot replaces the state; the selection and the key are gone; nothing is resent.
        const s = snapshotOf(answer);
        pending = null;
        unconfirmed.value = false;
        // The returned active session may be another selection than the page's (a replace that met a newer version).
        if (s) showOrOfferReplace(s);
        notice.value = r.notice;
        // The session moved on because of an answer given elsewhere: bring that attempt into the device log.
        void resumeSync(generation);
        return true;
      }
      case "terminal": {
        const s = snapshotOf(answer);
        pending = null;
        unconfirmed.value = false;
        if (s) show(s);
        notice.value = r.notice;
        // Finished elsewhere, perhaps after answers given there: bring them into the device log.
        void resumeSync(generation);
        return true;
      }
      case "reload":
        pending = null;
        unconfirmed.value = false;
        notice.value = r.notice;
        void load();
        return true;
      case "unknown":
        // Keep what is on the screen; the retry is the learner's, with the same key and payload.
        if (phase.value !== "ready" && phase.value !== "terminal" && phase.value !== "blocked")
          phase.value = "error";
        else unconfirmed.value = true;
        retryAction = retry;
        return true;
      case "failed":
        pending = null;
        notice.value = r.notice;
        phase.value = "failed";
        return true;
      case "empty":
        pending = null;
        phase.value = "empty";
        return true;
      case "limit":
        pending = null;
        notice.value = r.notice;
        phase.value = "limit";
        return true;
      default:
        return false;
    }
  }

  let retryAction: () => void = () => void load();

  // ----------------------------------------------------------------- reads

  /** Read by course first; start only when there is none. A failed read is an error, not "no session". */
  async function load() {
    const g = generation;
    busy.value = true;
    phase.value = "loading";
    unconfirmed.value = false;
    try {
      const answer = await readSessionByCourse(courseId);
      if (!live(g)) return;
      const r = recover(answer);
      if (r.kind === "applied" || r.kind === "blocked") {
        const s = snapshotOf(answer)!;
        showOrOfferReplace(s);
        // Resumed: the device log may lack an answer whose response was lost.
        void resumeSync(g);
        return;
      }
      if (r.kind === "gone") {
        // No active session. A finished one of this course can still be reopened by its id.
        const known = getItem(refKey);
        if (known) {
          const again = await readSessionById(known);
          if (!live(g)) return;
          const r2 = recover(again);
          if (r2.kind === "applied") {
            const old = snapshotOf(again)!;
            // The end screen is reopened only for the selection it was for; another filter or domain asked
            // for by the page starts that one (the old reference is dropped).
            if (!mismatch(old)) {
              show(old);
              // Answered and ended on another device while this page was away: bring those answers in.
              void resumeSync(g);
              return;
            }
            remember(null);
          } else if (r2.kind === "gone") remember(null);
          else if (handleCommon(r2, again, () => void load())) return;
          else {
            phase.value = "error";
            retryAction = () => void load();
            return;
          }
        }
        await begin({ filter: page.filter, domainId: page.domainId }, null);
        return;
      }
      if (!handleCommon(r, answer, () => void load())) {
        phase.value = "error";
        retryAction = () => void load();
      }
    } finally {
      // A "reload" recovery inside this read started another one, which keeps the screen busy until it ends.
      if (g === generation && phase.value !== "loading") busy.value = false;
    }
  }

  const mismatch = (s: SessionSnapshot) => s.filter !== page.filter || s.domainId !== page.domainId;

  async function resumeSync(g: number) {
    if (!live(g)) return;
    try {
      await serializedReconcile();
    } catch (err) {
      console.error("[sync] Failed to sync progress from server:", err);
    }
  }

  // ---------------------------------------------------------------- starts

  /** Starts a session of the page's selection. `replace` ends the active one (A6-D8). */
  async function begin(
    selection: { filter: "remaining" | "all"; domainId: string | null },
    replace: SessionSnapshot | null,
  ) {
    const request: StartRequest = {
      idempotencyKey: newIdempotencyKey(),
      courseId,
      filter: selection.filter,
      size,
      ...(selection.domainId === null ? {} : { domainId: selection.domainId }),
      ...(replace
        ? { replace: { sessionId: replace.sessionId, expectedSessionVersion: replace.sessionVersion } }
        : {}),
    };
    pending = { kind: "start", request };
    await send();
  }

  // ------------------------------------------------------------- mutations

  /** Sends the pending action exactly as it is (the same key and payload on every retry). */
  async function send() {
    const action = pending;
    if (!action) return;
    const g = generation;
    busy.value = true;
    unconfirmed.value = false;
    try {
      const answer =
        action.kind === "start"
          ? await startSession(action.request)
          : action.kind === "submit"
            ? await submitAction(action.request)
            : await finishSession(action.request);
      if (!live(g)) return;
      const r = recover(answer);
      const retry = () => void send();
      if (r.kind === "applied" || r.kind === "replay" || r.kind === "blocked") {
        applySuccess(action, answer);
        return;
      }
      if (!handleCommon(r, answer, retry)) phase.value = "error";
    } finally {
      // A "reload" recovery has started a read that keeps the screen busy until it ends.
      if (g === generation && phase.value !== "loading") busy.value = false;
    }
  }

  function applySuccess(action: Pending, answer: ServerAnswer) {
    const next = snapshotOf(answer)!;
    pending = null;
    notice.value = null;
    if (action.kind !== "submit") {
      // A start that resumed an existing session returns it whatever selection was asked for.
      if (action.kind === "start") {
        showOrOfferReplace(next);
        // A resumed session may hold answers given on another device: bring them into the device log.
        if (next.counts.answered > 0) void resumeSync(generation);
      } else show(next);
      return;
    }
    const body = answer.body as { feedback: unknown; replayed: boolean };
    const feedback = readFeedback(body.feedback)!;
    if (
      action.request.action === "answer" &&
      feedback.attemptedAt &&
      feedback.selectedOptionId &&
      typeof feedback.correct === "boolean"
    ) {
      // The answer is the server's: it is added to the device log, never posted to /api/attempts.
      recordServerAttempt({
        questionId: feedback.questionId,
        domain: domainOf?.(feedback.questionId) ?? next.domainId ?? "",
        correct: feedback.correct,
        attemptedAt: feedback.attemptedAt,
        optionId: feedback.selectedOptionId,
        fresh: !body.replayed,
      });
      // A replay adds no "fresh" mark, so a skewed device row of the question stays current: reconcile against
      // the server now instead of at the next resume.
      if (body.replayed) void resumeSync(generation);
      const current = shown.value;
      if (feedback.options && current && current.card.questionId === feedback.questionId) {
        // Keep the answered card on the screen with its feedback until the learner moves on.
        snapshot.value = next;
        remember(next.sessionId);
        shown.value = {
          card: current.card,
          feedback: feedback as NonNullable<Shown["feedback"]>,
          revealed: [feedback.selectedOptionId],
        };
        phase.value = "ready";
        return;
      }
    }
    if (feedback.contentChanged) notice.value = "question_changed";
    // A skip, an answer on a question that changed since it was shown, or feedback for an item that is no
    // longer on the screen: show what the snapshot says comes next.
    show(next);
  }

  // --------------------------------------------------------------- surface

  function selectOption(optionId: string) {
    const current = shown.value;
    if (phase.value !== "ready" || !current || busy.value || unconfirmed.value) return;
    if (!current.card.options.some((o) => o.id === optionId)) return;
    if (current.feedback) {
      // Opening further options after the first answer is local display of the feedback already received.
      if (!current.revealed.includes(optionId)) current.revealed = [...current.revealed, optionId];
      shown.value = { ...current };
      return;
    }
    const s = snapshot.value;
    if (!s) return;
    notice.value = null;
    pending = {
      kind: "submit",
      request: {
        sessionId: s.sessionId,
        expectedSessionVersion: s.sessionVersion,
        questionId: current.card.questionId,
        questionRevision: current.card.questionRevision,
        action: "answer",
        optionId,
        idempotencyKey: newIdempotencyKey(),
      },
    };
    void send();
  }

  function next() {
    const current = shown.value;
    const s = snapshot.value;
    if (phase.value !== "ready" || !current || !s || busy.value || unconfirmed.value) return;
    notice.value = null;
    if (current.feedback) {
      // The answered item is done on the server; show what the snapshot says comes next.
      show(s);
      return;
    }
    pending = {
      kind: "submit",
      request: {
        sessionId: s.sessionId,
        expectedSessionVersion: s.sessionVersion,
        questionId: current.card.questionId,
        questionRevision: current.card.questionRevision,
        action: "skip",
        idempotencyKey: newIdempotencyKey(),
      },
    };
    void send();
  }

  /** The learner's retry of an unknown outcome: the same key and payload, or a fresh read when nothing was sent. */
  function retry() {
    if (busy.value) return;
    if (pending) void send();
    else retryAction();
  }

  /** "Start next": a plain start of the page's selection (A6-D2). */
  function startNext() {
    // An unknown outcome is retried with its own key by `retry`; a new start would mint another key.
    if (busy.value || unconfirmed.value) return;
    notice.value = null;
    remember(null);
    void begin({ filter: page.filter, domainId: page.domainId }, null);
  }

  /** The replace notice, confirmed: the active session ends and the page's selection starts (A6-D8). */
  function confirmReplace() {
    const target = replaceTarget.value;
    if (busy.value || !target) return;
    notice.value = null;
    void begin({ filter: page.filter, domainId: page.domainId }, target);
  }

  /** The replace notice, cancelled: the active session and its position are exactly as they were. */
  function keepActive() {
    const target = replaceTarget.value;
    if (!target) return;
    show(target);
  }

  /** A blocked session (every pending item withdrawn): end it, so a new one can start. */
  function endSession() {
    const s = snapshot.value;
    if (busy.value || unconfirmed.value || !s) return;
    notice.value = null;
    pending = {
      kind: "finish",
      request: { sessionId: s.sessionId, expectedSessionVersion: s.sessionVersion },
    };
    void send();
  }

  /** After `replaced` elsewhere: one read by course to open whatever is current. */
  function openCurrent() {
    if (busy.value) return;
    notice.value = null;
    remember(null);
    void load();
  }

  function dismissNotice() {
    notice.value = null;
  }

  // ----------------------------------------------- the PracticeContent surface

  const current = computed<BundleQuestion | undefined>(() => {
    const e = shown.value;
    if (!e) return undefined;
    const { card, feedback } = e;
    return {
      id: card.questionId,
      course_id: courseId,
      domain: snapshot.value?.domainId ?? "",
      objective: "",
      objectiveTitle: card.domainTitle,
      stem: card.stem,
      ...(feedback ? { sources: feedback.sources ?? [] } : {}),
      options: card.options.map((o) => {
        const known = feedback?.options.find((f) => f.id === o.id);
        return {
          id: o.id as BundleQuestion["options"][number]["id"],
          text: o.text,
          correct: feedback ? o.id === feedback.correctOptionId : false,
          explanation: known?.explanation ?? "",
        };
      }),
    };
  });
  const index = computed(() => shown.value?.card.position ?? 0);
  const total = computed(() => snapshot.value?.counts.total ?? 0);
  const revealed = computed<ReadonlySet<string>>(() => new Set(shown.value?.revealed ?? []));
  const firstCorrect = computed(() => shown.value?.feedback?.correct ?? undefined);
  const score = computed(() => snapshot.value?.counts.correct ?? 0);
  const attempted = computed(() => snapshot.value?.counts.answered ?? 0);
  const skipped = computed(() => snapshot.value?.counts.skipped ?? 0);
  const remaining = computed(() => snapshot.value?.counts.remaining ?? 0);

  // A progress epoch change (history cleared, here or in another tab) drops the reference and the screen: the
  // server erased the sessions with the history, so nothing in flight may be applied or recorded.
  function restart() {
    generation += 1;
    marker = persistedClearMarker();
    clearContent();
    remember(null);
    notice.value = null;
    phase.value = "loading";
    // A clear changes the epoch before its server round trip: read only after it, or the read would meet the
    // sessions that the server is about to erase.
    const g = generation;
    // (The epoch moves synchronously inside clearProgress, before it registers the clear: look one microtask later.)
    void Promise.resolve()
      .then(settleClears)
      .then(() => {
        // An own clear stores its marker after the epoch ref moved: take it once the clear has registered.
        marker = persistedClearMarker();
        if (!disposed && g === generation) void load();
      });
  }
  if (getCurrentScope()) {
    watch(progressEpoch, restart, { flush: "sync" });
    onScopeDispose(() => {
      disposed = true;
      generation += 1;
    });
  }

  void load();

  return {
    // What PracticeContent reads (the surface of usePracticeSession).
    current,
    index,
    total,
    revealed,
    firstCorrect,
    score,
    attempted,
    skipped,
    remaining,
    selectOption,
    next,
    restart,
    // What the session shell reads and does.
    phase,
    snapshot,
    notice,
    unconfirmed,
    busy,
    replaceTarget,
    retry,
    startNext,
    confirmReplace,
    keepActive,
    endSession,
    openCurrent,
    dismissNotice,
  };
}

export type ServerPracticeSession = ReturnType<typeof useServerPracticeSession>;
