import { computed, getCurrentScope, onScopeDispose, ref, shallowRef, triggerRef, watch } from "vue";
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
  readMockById,
  readMockByCourse,
  readMockResults,
  startMockSession,
  submitMockAction,
  type MockActionRequest,
} from "../services/practiceSessionApi";
import { recover, type NoticeId, type Recovery, type ServerAnswer } from "../practice/sessionRecovery";
import {
  MOCK_DIALECT,
  readMockSnapshot,
  readResultsPage,
  readUnavailable,
  type MockAvailability,
  type MockCard,
  type MockResultItem,
  type MockSnapshot,
  type MockSummary,
} from "./mockSession";

/**
 * The server-backed mock exam of the web (issue #710, A7, PR2b): what the mock screens read and do for a signed-in
 * learner while the server runs the mock sessions. The server holds the exam: its questions, the learner's
 * answers and flags, and its deadline. This file keeps no copy of it. The one thing stored is the session id per
 * owner and course, so that a finished exam's results survive a reload.
 *
 * Rules (design.md "Contract extensions", "Time", A7-D5, A6-D5):
 *  - No answer is sent to /api/attempts, and none is recorded per answer. The attempts of a mock are written by
 *    the server when it finalizes the exam; the device log learns of them from the results (`recordServerAttempt`)
 *    and from the sync, once, after the finalization.
 *  - Before the finalization the client never holds, and never shows, a score, a correct count, a correct option
 *    or an explanation: every reader copies only public fields (mockSession.ts), and the exam screen renders the
 *    learner's own selection and flag only.
 *  - Cards are read one at a time by `position` and cached, because the learner limit is 60 requests a minute
 *    across all routes: moving between questions already read sends nothing.
 *  - Time. The deadline is the server's. Each response carries `serverNow` and `expiresAt`; their difference is
 *    the time left AT THE SERVER'S CLOCK when the response was judged. The client counts down from the moment it
 *    SENT the request, on the monotonic clock, so that its own wall clock (skewed or changed) never decides, and
 *    it never believes it has more time than there is. When its countdown ends it does not finalize anything: it
 *    asks the server, which decides, and the answer is either the final snapshot or more time.
 *  - Actions are sent one at a time, in the order of the learner's clicks. The request of an action is built when
 *    it is sent (the version is the latest the client holds) and, once sent, is kept exactly as it was: a retry
 *    of an unknown outcome is the same key and payload. A conflict replaces the state with the returned snapshot
 *    and drops every action still queued behind it: the learner chose on a view that is no longer true.
 *  - A 409 `session_busy` is retried a few times with the same key (nothing was written: the lock was not taken);
 *    after that it is an unknown outcome with a manual retry.
 */

/** Delays before the automatic retries of a 409 `session_busy`. Tests own this. */
export const BUSY_RETRY_DELAYS_MS: { value: number[] } = { value: [250, 500, 1000] };
/** How long the client waits before asking again when its countdown ended but the server says there is time. */
export const EXPIRY_RECHECK_MS: { value: number } = { value: 1000 };
/** The results are read in pages of this many items (the server's maximum). */
const RESULTS_PAGE = 10;
/** How often the countdown is redrawn. Tests own this. */
export const COUNTDOWN_TICK_MS: { value: number } = { value: 250 };

/**
 * The least wall-clock time between two re-reads caused by the tab coming back (visibility, focus, page show). The
 * wall clock only throttles those reads; it never says how much time is left.
 */
export const RESYNC_MIN_GAP_MS: { value: number } = { value: 5000 };

/** The monotonic clock of the countdown. Never the wall clock. */
export const monotonicNow = (): number => performance.now();

export type MockPhase =
  "loading" | "idle" | "active" | "results" | "error" | "failed" | "gone" | "limit" | "signed_out";

export type ResultsState =
  | { status: "loading" }
  | { status: "error" }
  | { status: "ready"; summary: MockSummary; items: MockResultItem[] };

/** The reason a start was refused: the counts the server answered, nothing else. */
export interface MockRefusal {
  reason: MockAvailability["reason"];
  deficits: MockAvailability["deficits"];
}

type IntentKind = "answer" | "clear" | "flag" | "unflag" | "finish";
interface Intent {
  kind: IntentKind;
  position: number;
  questionId: string;
  questionRevision: string;
  optionId?: string;
  key: string;
  /** Set once sent: a retry sends exactly this. */
  request?: MockActionRequest | { sessionId: string; expectedSessionVersion: number };
}

export interface ServerMockOptions {
  courseId: string;
  /** The signed-in learner's id: it scopes the stored reference and guards the device log. */
  owner: string;
  /** The domain id of a question, for the row added to the device log (the results carry no domain). */
  domainOf?: (questionId: string) => string | undefined;
}

/** The only client state of a mock: its id, per owner and course. */
export function mockSessionRefKey(owner: string, courseId: string): string {
  return "academy.mock-session.v1." + JSON.stringify([owner, courseId]);
}

/** Reconciles run one after another in one tab, as the practice screen's do. */
let reconcileTail: Promise<unknown> = Promise.resolve();
function serializedReconcile() {
  const run = reconcileTail.then(() => syncFromServer({ reconcileSkew: true }));
  reconcileTail = run.catch(() => undefined);
  return run;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function useServerMockSession(options: ServerMockOptions) {
  const { courseId, owner, domainOf } = options;
  const refKey = mockSessionRefKey(owner, courseId);

  const phase = ref<MockPhase>("loading");
  const snapshot = shallowRef<MockSnapshot | null>(null);
  /** The question the learner is looking at: the client's own cursor (A7-D5: the server keeps none). */
  const position = ref(0);
  const cards = shallowRef(new Map<number, MockCard>());
  /** Positions whose card the server could not give because the question is no longer available. */
  const unavailableCards = shallowRef(new Set<number>());
  const cardLoading = ref(false);
  /** Positions whose last card read did not answer: the retry notice belongs to the question that failed. */
  const failedCards = shallowRef(new Set<number>());
  const cardError = computed(() => failedCards.value.has(position.value));
  function setCardFailed(at: number, failed: boolean) {
    if (failedCards.value.has(at) === failed) return;
    const next = new Set(failedCards.value);
    if (failed) next.add(at);
    else next.delete(at);
    failedCards.value = next;
  }
  const notice = ref<NoticeId | null>(null);
  const refusal = shallowRef<MockRefusal | null>(null);
  const results = shallowRef<ResultsState>({ status: "loading" });
  /** An action whose outcome is unknown: the screen stays, the learner retries by hand. */
  const unconfirmed = ref(false);
  const busy = ref(false);
  const queue = shallowRef<Intent[]>([]);

  // ------------------------------------------------------------------------------------------------ the clock

  const nowMono = ref(monotonicNow());
  /** The deadline on the monotonic clock: the estimate of the latest request that was sent. */
  const deadlineMono = ref<number | null>(null);
  /** The monotonic time at which the request behind `deadlineMono` was sent. */
  let deadlineSentMono = Number.NEGATIVE_INFINITY;
  /** The countdown ended and the server has not yet said what happened. */
  const timeUp = ref(false);
  const expiryCheckFailed = ref(false);
  let ticker: ReturnType<typeof setInterval> | undefined;
  let recheckTimer: ReturnType<typeof setTimeout> | undefined;

  /** Milliseconds left by the countdown, or null while no response has set it. */
  const remainingMs = computed(() =>
    deadlineMono.value === null ? null : Math.max(0, deadlineMono.value - nowMono.value),
  );

  /**
   * One response sets the deadline: it left at `sentMono` and was judged at the server's `serverNow`, so at
   * `sentMono` the server's clock read no later than `serverNow`, and the time left from `sentMono` is no more
   * than `expiresAt - serverNow`. The estimate is therefore never later than the real deadline while the
   * monotonic clock runs. The estimate of the LATEST request sent replaces the held one, a larger or a smaller:
   * where the monotonic clock stopped for a while (a locked phone, a suspended tab), the older estimate is too
   * late, and keeping the later of the two would show more time than there is. A response of an older request
   * that arrives after a newer one does not move it.
   */
  function calibrate(next: MockSnapshot, sentMono: number) {
    if (sentMono < deadlineSentMono) return;
    const left = Date.parse(next.expiresAt) - Date.parse(next.serverNow);
    deadlineMono.value = sentMono + left;
    deadlineSentMono = sentMono;
  }

  function startTicker() {
    if (ticker !== undefined) return;
    nowMono.value = monotonicNow();
    ticker = setInterval(() => {
      nowMono.value = monotonicNow();
    }, COUNTDOWN_TICK_MS.value);
  }
  function stopTicker() {
    if (ticker !== undefined) clearInterval(ticker);
    ticker = undefined;
    if (recheckTimer !== undefined) clearTimeout(recheckTimer);
    recheckTimer = undefined;
  }

  // ----------------------------------------------------------------------------------------------- bookkeeping

  /** Moves whenever what an in-flight answer was for stops being true (unmount, clear history). */
  let generation = 0;
  let disposed = false;
  const sameOwner = () => getProgressOwner() === `user:${owner}`;
  let marker = persistedClearMarker();
  const live = (g: number) => {
    if (disposed || g !== generation || !sameOwner()) return false;
    if (persistedClearMarker() !== marker) {
      // History was cleared in another tab while a call was in flight: the server erased the sessions and the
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

  /**
   * The exam this screen was showing is over (signed out, or erased from elsewhere): what is still in flight for
   * it must not be applied, and nothing may keep the screen busy for it.
   */
  function endGeneration() {
    generation += 1;
    busy.value = false;
  }

  function resetContent() {
    snapshot.value = null;
    cards.value = new Map();
    unavailableCards.value = new Set();
    queue.value = [];
    unconfirmed.value = false;
    failedCards.value = new Set();
    cardLoading.value = false;
    timeUp.value = false;
    expiryCheckFailed.value = false;
    deadlineMono.value = null;
    deadlineSentMono = Number.NEGATIVE_INFINITY;
    results.value = { status: "loading" };
    stopTicker();
  }

  // --------------------------------------------------------------------------------------------- the exchange

  /** One request, with the automatic retry of a 409 `session_busy` (nothing was written; same key and payload). */
  async function exchange(
    send: () => Promise<ServerAnswer>,
  ): Promise<{ answer: ServerAnswer; sentMono: number }> {
    for (let attempt = 0; ; attempt += 1) {
      const sentMono = monotonicNow();
      const answer = await send();
      const busyAnswer =
        answer.status === 409 &&
        typeof answer.body === "object" &&
        answer.body !== null &&
        (answer.body as { error?: unknown }).error === "session_busy";
      if (!busyAnswer || attempt >= BUSY_RETRY_DELAYS_MS.value.length) return { answer, sentMono };
      await wait(BUSY_RETRY_DELAYS_MS.value[attempt]);
      if (disposed) return { answer, sentMono };
    }
  }

  const snapshotOf = (answer: ServerAnswer): MockSnapshot | null => {
    const body = answer.body as { snapshot?: unknown } | null | undefined;
    return readMockSnapshot(body?.snapshot);
  };

  /**
   * Takes a snapshot into the state. The deadline is always taken from it; the card it carries is cached; the
   * snapshot itself replaces the held one unless it is OLDER (a read that was in flight while an action was
   * committed): the state never goes backwards. A finished snapshot ends the exam.
   */
  function adopt(next: MockSnapshot, sentMono: number) {
    const held = snapshot.value;
    if (held && held.sessionId !== next.sessionId) resetContent();
    calibrate(next, sentMono);
    if (next.currentItem) cacheCard(next.currentItem);
    const current = snapshot.value;
    if (
      current &&
      current.status === "active" &&
      next.status === "active" &&
      next.sessionVersion < current.sessionVersion
    )
      return;
    // A finished exam is terminal: a read that was in flight when it was submitted answers with an older ACTIVE
    // snapshot of the same session, and must not bring the answer controls back over the results.
    if (
      current &&
      current.status === "finished" &&
      next.sessionId === current.sessionId &&
      next.status !== "finished"
    )
      return;
    // The same finish seen twice (the answer to the finish and a read that was answered after it, crossing): the
    // exam is already ended and its results are being read; ending it again would read them a second time.
    if (
      current &&
      current.status === "finished" &&
      next.sessionId === current.sessionId &&
      next.status === "finished" &&
      phase.value === "results"
    )
      return;
    snapshot.value = next;
    remember(next.sessionId);
    if (next.status === "finished") {
      endExam(next);
      return;
    }
    phase.value = "active";
    startTicker();
    if (!held || held.sessionId !== next.sessionId) {
      position.value =
        next.currentItem?.position ?? next.items.find((i) => !i.answered && !i.withdrawn)?.position ?? 0;
      // When no question can be given as a card (all of them changed), the position still needs its read: it
      // is what tells the screen the card is unavailable, instead of leaving it on "Loading".
      if (!cards.value.has(position.value)) void loadCard(position.value);
    }
  }

  function cacheCard(card: MockCard & { selectedOptionId?: unknown; flagged?: unknown }) {
    // The selection and the flag are the snapshot's `items[]`; the cache holds the public card only.
    const { position: at, questionId, questionRevision, domainTitle, stem, options } = card;
    cards.value.set(at, { position: at, questionId, questionRevision, domainTitle, stem, options });
    if (unavailableCards.value.delete(at)) triggerRef(unavailableCards);
    triggerRef(cards);
  }

  function endExam(final: MockSnapshot) {
    stopTicker();
    queue.value = [];
    unconfirmed.value = false;
    timeUp.value = false;
    expiryCheckFailed.value = false;
    snapshot.value = final;
    phase.value = "results";
    results.value = { status: "loading" };
    void loadResults(final.sessionId);
  }

  /** The recoveries that do not depend on what was asked. Returns true when it handled the answer. */
  function handleCommon(r: Recovery, answer: ServerAnswer, retry: () => void): boolean {
    switch (r.kind) {
      case "signed_out":
        endGeneration();
        resetContent();
        remember(null);
        notice.value = r.notice;
        phase.value = "signed_out";
        return true;
      case "gone":
        // Erased, cleared or deleted from elsewhere: drop the reference and say so. A new mock is the learner's
        // choice, never recreated silently.
        endGeneration();
        resetContent();
        remember(null);
        notice.value = r.notice;
        phase.value = "gone";
        return true;
      case "terminal": {
        // The deadline passed (or it was ended elsewhere): the server says so with the final snapshot.
        const s = snapshotOf(answer);
        notice.value = r.notice;
        if (s) adopt(s, monotonicNow());
        return true;
      }
      case "reload":
        notice.value = r.notice;
        void load();
        return true;
      case "limit":
        notice.value = r.notice;
        phase.value = "limit";
        return true;
      case "failed":
        notice.value = r.notice;
        phase.value = "failed";
        return true;
      case "unknown":
        retryAction = retry;
        if (phase.value === "active") unconfirmed.value = true;
        else if (phase.value !== "results") phase.value = "error";
        return true;
      default:
        return false;
    }
  }
  let retryAction: () => void = () => void load();

  // ------------------------------------------------------------------------------------------------ reading

  /** Read by course first; a finished exam of this course is reopened by its remembered id. */
  async function load() {
    const g = generation;
    busy.value = true;
    phase.value = "loading";
    unconfirmed.value = false;
    // A reload starts the clock question over: a time-up check that ended in a reload must not leave the exam
    // locked once the server says there is time left. If the countdown is still at zero when the exam is back,
    // the watcher asks the server again.
    timeUp.value = false;
    expiryCheckFailed.value = false;
    try {
      const { answer, sentMono } = await exchange(() => readMockByCourse(courseId));
      if (!live(g)) return;
      const r = recover(answer, MOCK_DIALECT);
      if (r.kind === "applied") {
        const s = snapshotOf(answer)!;
        adopt(s, sentMono);
        return;
      }
      if (r.kind === "gone") {
        // No active exam. A finished one of this course can still be reopened by its id (its results).
        const known = getItem(refKey);
        if (known) {
          const again = await exchange(() => readMockById(known));
          if (!live(g)) return;
          const r2 = recover(again.answer, MOCK_DIALECT);
          if (r2.kind === "applied") {
            const s = snapshotOf(again.answer)!;
            if (s.courseId === courseId) {
              adopt(s, again.sentMono);
              return;
            }
            remember(null);
          } else if (r2.kind === "gone") remember(null);
          else if (handleCommon(r2, again.answer, () => void load())) return;
          else {
            phase.value = "error";
            retryAction = () => void load();
            return;
          }
        }
        resetContent();
        phase.value = "idle";
        return;
      }
      if (!handleCommon(r, answer, () => void load())) {
        phase.value = "error";
        retryAction = () => void load();
      }
    } finally {
      if (g === generation && phase.value !== "loading") busy.value = false;
    }
  }

  /** The card of `at`, read by position unless it is cached. Reads of one position are not sent twice. */
  // Keyed by generation and session as well as position: a read of a previous exam must not block the same
  // position of the current one, and must not count as a load in progress for it.
  const inFlight = new Set<string>();
  const inFlightKey = (g: number, sessionId: string, at: number) => `${g}:${sessionId}:${at}`;
  async function loadCard(at: number) {
    const s = snapshot.value;
    if (
      !s ||
      s.status !== "active" ||
      cards.value.has(at) ||
      inFlight.has(inFlightKey(generation, s.sessionId, at))
    )
      return;
    if (s.items[at]?.withdrawn) return;
    const g = generation;
    const key = inFlightKey(g, s.sessionId, at);
    inFlight.add(key);
    setCardFailed(at, false);
    cardLoading.value = true;
    try {
      const { answer, sentMono } = await exchange(() => readMockById(s.sessionId, at));
      if (!live(g)) return;
      const r = recover(answer, MOCK_DIALECT);
      if (r.kind === "applied") {
        const next = snapshotOf(answer)!;
        // A card that cannot be given (the question changed) is marked, not retried.
        if (next.status === "active" && next.currentItem === null) {
          unavailableCards.value.add(at);
          triggerRef(unavailableCards);
        }
        adopt(next, sentMono);
        return;
      }
      // A read that did not answer is not a write of unknown outcome: the card is simply not there yet.
      if (r.kind === "unknown" || !handleCommon(r, answer, () => void loadCard(at))) setCardFailed(at, true);
    } finally {
      inFlight.delete(key);
      if (g === generation) cardLoading.value = [...inFlight].some((k) => k.startsWith(`${g}:`));
    }
  }

  function retryCard() {
    setCardFailed(position.value, false);
    void loadCard(position.value);
  }

  function go(at: number) {
    const s = snapshot.value;
    if (!s || s.status !== "active" || at < 0 || at >= s.items.length) return;
    position.value = at;
    void loadCard(at);
  }

  // -------------------------------------------------------------------------------------------------- the end

  /** Asks the server whether the exam is over: it decides; this client never finalizes by its own clock. */
  async function checkExpiry() {
    const s = snapshot.value;
    if (!s || s.status !== "active") return;
    const g = generation;
    timeUp.value = true;
    expiryCheckFailed.value = false;
    const { answer, sentMono } = await exchange(() => readMockById(s.sessionId, position.value));
    if (!live(g)) return;
    const r = recover(answer, MOCK_DIALECT);
    if (r.kind === "applied") {
      const next = snapshotOf(answer)!;
      adopt(next, sentMono);
      if (next.status === "active") {
        // The server says there is time left (the countdown is never later than the truth, so it was a little
        // early): count down again from what it said, and ask once more if that ends too.
        const left = remainingMs.value;
        if (left !== null && left > 0) timeUp.value = false;
        else recheckTimer = setTimeout(() => void checkExpiry(), EXPIRY_RECHECK_MS.value);
      }
      return;
    }
    // The countdown ended and the server could not be asked: say so, keep the screen, and retry by hand.
    if (r.kind === "unknown" || !handleCommon(r, answer, () => void checkExpiry())) {
      expiryCheckFailed.value = true;
    }
  }

  /**
   * The tab came back (a locked phone, a suspended tab, a page restored from the cache): the monotonic clock may
   * have stopped meanwhile, so the countdown may show more time than there is. One read of the exam corrects it,
   * and the server decides, as at the end of the countdown. A read that fails changes nothing: the countdown
   * goes on and an action still reaches the server's own clock.
   */
  let resyncing = false;
  let lastResyncWall = Number.NEGATIVE_INFINITY;
  async function resync() {
    const s = snapshot.value;
    if (disposed || resyncing || !s || s.status !== "active" || phase.value !== "active" || timeUp.value)
      return;
    const wall = Date.now();
    // A wall clock stepped back (a correction on wake) makes the gap negative: that is time passed, not a reason to
    // stay silent, and it is exactly when the countdown most needs the read.
    const gap = wall - lastResyncWall;
    if (gap >= 0 && gap < RESYNC_MIN_GAP_MS.value) return;
    lastResyncWall = wall;
    resyncing = true;
    const g = generation;
    try {
      const { answer, sentMono } = await exchange(() => readMockById(s.sessionId, position.value));
      if (!live(g)) return;
      const r = recover(answer, MOCK_DIALECT);
      if (r.kind === "applied") adopt(snapshotOf(answer)!, sentMono);
      else if (r.kind !== "unknown") handleCommon(r, answer, () => void load());
    } finally {
      resyncing = false;
    }
  }
  const onReturn = () => {
    if (typeof document === "undefined" || document.visibilityState === "visible") void resync();
  };

  watch(
    [remainingMs, phase],
    ([left, p]) => {
      if (p === "active" && left === 0 && !timeUp.value) void checkExpiry();
    },
    { flush: "sync" },
  );

  // ------------------------------------------------------------------------------------------------ results

  async function loadResults(sessionId: string) {
    const g = generation;
    results.value = { status: "loading" };
    const items: MockResultItem[] = [];
    let summary: MockSummary | null = null;
    let cursor = 0;
    for (let page = 0; page < 20; page += 1) {
      const { answer } = await exchange(() => readMockResults(sessionId, cursor, RESULTS_PAGE));
      if (!live(g)) return;
      const r = recover(answer, MOCK_DIALECT);
      if (r.kind !== "applied") {
        if (r.kind === "signed_out" || r.kind === "gone") {
          handleCommon(r, answer, () => void loadResults(sessionId));
          return;
        }
        results.value = { status: "error" };
        return;
      }
      const read = readResultsPage(answer.body);
      // A page that cannot be read is a failed read, not a shorter list.
      if (read === null) {
        results.value = { status: "error" };
        return;
      }
      summary = read.summary;
      items.push(...read.items);
      if (read.nextCursor === null) break;
      // A cursor that does not move forward would never end.
      if (read.nextCursor <= cursor) {
        results.value = { status: "error" };
        return;
      }
      cursor = read.nextCursor;
      if (page === 19) {
        results.value = { status: "error" };
        return;
      }
    }
    if (summary === null) {
      results.value = { status: "error" };
      return;
    }
    // Every item of the exam, once, in position order: a partial list is not the results.
    const total = summary.counts.total;
    if (items.length !== total || !items.every((item, n) => item.position === n)) {
      results.value = { status: "error" };
      return;
    }
    results.value = { status: "ready", summary, items };
    bringIntoLog(items);
  }

  /**
   * The finalization wrote the attempts on the server. Here they are added to the device log from the server's own
   * rows (`recordServerAttempt`: synced, never posted to /api/attempts, one row per question and time), and the
   * sync brings the rest (the unanswered questions the server recorded as incorrect). A reload reads the same
   * results and adds nothing the log already holds.
   */
  function bringIntoLog(items: MockResultItem[]) {
    if (!sameOwner()) return;
    for (const item of items) {
      if (item.kind !== "answered") continue;
      const domain = domainOf?.(item.questionId);
      // Without a domain the row is left to the sync, which carries the server's own.
      if (domain === undefined) continue;
      recordServerAttempt({
        questionId: item.questionId,
        domain,
        correct: item.correct,
        attemptedAt: item.attemptedAt,
        optionId: item.selectedOptionId,
        fresh: true,
      });
    }
    void serializedReconcile().catch((err) => {
      console.error("[sync] Failed to sync progress from server:", err);
    });
  }

  function retryResults() {
    const s = snapshot.value;
    if (s && phase.value === "results") void loadResults(s.sessionId);
  }

  // ------------------------------------------------------------------------------------------------- actions

  /** The learner's own selection and flag as they will be once the queued actions are applied. */
  const overlay = computed(() => {
    const map = new Map<number, { selected?: string | null; flagged?: boolean }>();
    for (const intent of queue.value) {
      if (intent.kind === "finish") continue;
      const entry = map.get(intent.position) ?? {};
      if (intent.kind === "answer") entry.selected = intent.optionId ?? null;
      else if (intent.kind === "clear") entry.selected = null;
      else entry.flagged = intent.kind === "flag";
      map.set(intent.position, entry);
    }
    return map;
  });
  const selectedAt = (at: number): string | null => {
    const o = overlay.value.get(at);
    if (o && o.selected !== undefined) return o.selected;
    return snapshot.value?.items[at]?.selectedOptionId ?? null;
  };
  const flaggedAt = (at: number): boolean => {
    const o = overlay.value.get(at);
    if (o && o.flagged !== undefined) return o.flagged;
    return snapshot.value?.items[at]?.flagged ?? false;
  };
  const answeredCount = computed(() => {
    const s = snapshot.value;
    return s ? s.items.filter((i) => selectedAt(i.position) !== null).length : 0;
  });
  const unansweredCount = computed(() => {
    const s = snapshot.value;
    return s ? s.items.filter((i) => selectedAt(i.position) === null && !i.withdrawn).length : 0;
  });

  function canAct() {
    return phase.value === "active" && !timeUp.value && snapshot.value?.status === "active";
  }

  function enqueue(intent: Intent) {
    queue.value = [...queue.value, intent];
    void pump();
  }

  function enqueueFor(kind: Exclude<IntentKind, "finish">, optionId?: string) {
    if (!canAct()) return;
    const card = cards.value.get(position.value);
    if (!card || unavailableCards.value.has(position.value)) return;
    if (kind === "answer" && !card.options.some((o) => o.id === optionId)) return;
    notice.value = null;
    enqueue({
      kind,
      position: card.position,
      questionId: card.questionId,
      questionRevision: card.questionRevision,
      ...(kind === "answer" ? { optionId } : {}),
      key: newIdempotencyKey(),
    });
  }

  const answer = (optionId: string) => enqueueFor("answer", optionId);
  const clear = () => enqueueFor("clear");
  const toggleFlag = () => enqueueFor(flaggedAt(position.value) ? "unflag" : "flag");

  /** The learner ends the exam. Anything queued is sent first, in order. */
  function finish() {
    const s = snapshot.value;
    if (!canAct() || !s) return;
    if (queue.value.some((i) => i.kind === "finish")) return;
    notice.value = null;
    enqueue({ kind: "finish", position: 0, questionId: "", questionRevision: "", key: "finish" });
  }

  let pumping = false;
  async function pump() {
    if (pumping) return;
    pumping = true;
    busy.value = true;
    const g = generation;
    try {
      while (queue.value.length > 0 && !unconfirmed.value) {
        const intent = queue.value[0];
        const s = snapshot.value;
        if (!s || s.status !== "active") {
          queue.value = [];
          break;
        }
        if (intent.request === undefined) {
          intent.request =
            intent.kind === "finish"
              ? { sessionId: s.sessionId, expectedSessionVersion: s.sessionVersion }
              : {
                  sessionId: s.sessionId,
                  expectedSessionVersion: s.sessionVersion,
                  questionId: intent.questionId,
                  questionRevision: intent.questionRevision,
                  action: intent.kind,
                  ...(intent.kind === "answer" ? { optionId: intent.optionId } : {}),
                  idempotencyKey: intent.key,
                };
        }
        const request = intent.request;
        const { answer: reply, sentMono } = await exchange(() =>
          intent.kind === "finish"
            ? finishSession(request as { sessionId: string; expectedSessionVersion: number })
            : submitMockAction(request as MockActionRequest),
        );
        if (!live(g)) return;
        const r = recover(reply, MOCK_DIALECT);
        if (r.kind === "applied" || r.kind === "replay") {
          const next = snapshotOf(reply)!;
          queue.value = queue.value.slice(1);
          // The answer to an action holds the card of the acted item: keep the screen on the learner's own question.
          adopt(next, sentMono);
          if (phase.value !== "active") return;
          continue;
        }
        if (r.kind === "conflict") {
          const next = snapshotOf(reply)!;
          const code = (reply.body as { error?: string }).error;
          // The returned snapshot replaces the state; what was queued behind is dropped with the selection.
          queue.value = [];
          if (code === "stale_item" || code === "question_unavailable") {
            cards.value.delete(intent.position);
            triggerRef(cards);
          }
          notice.value = r.notice;
          adopt(next, sentMono);
          if (phase.value === "active") void loadCard(position.value);
          return;
        }
        if (r.kind === "unknown") {
          unconfirmed.value = true;
          retryAction = () => retry();
          return;
        }
        queue.value = [];
        handleCommon(r, reply, () => void load());
        return;
      }
    } finally {
      pumping = false;
      if (g === generation) busy.value = false;
      // An obsolete pump (the exam it served is gone) must not strand what the current exam queued meanwhile: its
      // own pump was refused while this one held the flag.
      else if (!disposed && queue.value.length > 0 && !unconfirmed.value) void pump();
    }
  }

  /** The learner's retry of an unknown outcome: the same key and payload. */
  function retry() {
    if (busy.value && pumping) return;
    if (phase.value === "active" && unconfirmed.value) {
      unconfirmed.value = false;
      void pump();
      return;
    }
    if (pendingStart) {
      void begin();
      return;
    }
    if (timeUp.value) {
      void checkExpiry();
      return;
    }
    retryAction();
  }

  // ------------------------------------------------------------------------------------------------- starting

  let pendingStart: { idempotencyKey: string } | null = null;

  /** Starts a mock (or joins the one already there: the server answers `resumed`). */
  async function begin() {
    if (!pendingStart) pendingStart = { idempotencyKey: newIdempotencyKey() };
    const request = { idempotencyKey: pendingStart.idempotencyKey, courseId };
    const g = generation;
    busy.value = true;
    refusal.value = null;
    try {
      const { answer: reply, sentMono } = await exchange(() => startMockSession(request));
      if (!live(g)) return;
      const r = recover(reply, MOCK_DIALECT);
      if (r.kind === "applied") {
        pendingStart = null;
        adopt(snapshotOf(reply)!, sentMono);
        return;
      }
      if (r.kind === "unavailable") {
        pendingStart = null;
        const why = readUnavailable(reply.body);
        // A refusal that cannot be read is an unreadable answer, not a deficit.
        if (why === null) {
          pendingStart = request;
          phase.value = "error";
          retryAction = () => void begin();
          return;
        }
        refusal.value = why;
        phase.value = "idle";
        return;
      }
      if (r.kind === "unknown") {
        // Retry with the same key: a start that did commit is answered again, never started twice.
        phase.value = "idle";
        startUnconfirmed.value = true;
        return;
      }
      pendingStart = null;
      handleCommon(r, reply, () => void begin());
    } finally {
      if (g === generation) busy.value = false;
    }
  }
  const startUnconfirmed = ref(false);
  function start() {
    if (busy.value) return;
    startUnconfirmed.value = false;
    void begin();
  }
  function retryStart() {
    if (busy.value) return;
    startUnconfirmed.value = false;
    void begin();
  }

  /** After the results: back to the start screen. The finished exam's reference is dropped. */
  function startOver() {
    // The results screen is not waiting for anything the learner could lose: what is still in flight is the
    // finish (or a read) of the exam that already ended, and may take as long as the busy retries (about 17 s).
    // Anywhere else, `busy` means an action or a load of the current exam, and the learner waits for it.
    if (busy.value && phase.value !== "results") return;
    // Reads that were in flight when the exam finished must not land on the start screen or on the next exam.
    endGeneration();
    resetContent();
    remember(null);
    refusal.value = null;
    notice.value = null;
    pendingStart = null;
    phase.value = "idle";
  }

  function dismissNotice() {
    notice.value = null;
  }

  // A progress epoch change (history cleared, here or in another tab) drops the reference and the screen: the
  // server erased the sessions with the history, so nothing in flight may be applied or recorded.
  function restart() {
    generation += 1;
    marker = persistedClearMarker();
    resetContent();
    remember(null);
    notice.value = null;
    pendingStart = null;
    phase.value = "loading";
    const g = generation;
    void Promise.resolve()
      .then(settleClears)
      .then(() => {
        marker = persistedClearMarker();
        if (!disposed && g === generation) void load();
      });
  }
  if (getCurrentScope()) {
    watch(progressEpoch, restart, { flush: "sync" });
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onReturn);
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onReturn);
      window.addEventListener("pageshow", onReturn);
    }
    onScopeDispose(() => {
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onReturn);
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onReturn);
        window.removeEventListener("pageshow", onReturn);
      }
      disposed = true;
      generation += 1;
      stopTicker();
    });
  }

  void load();

  return {
    phase,
    snapshot,
    position,
    cards,
    unavailableCards,
    cardLoading,
    cardError,
    notice,
    refusal,
    results,
    unconfirmed,
    startUnconfirmed,
    busy,
    remainingMs,
    timeUp,
    expiryCheckFailed,
    selectedAt,
    flaggedAt,
    answeredCount,
    unansweredCount,
    go,
    retryCard,
    answer,
    clear,
    toggleFlag,
    finish,
    retry,
    retryStart,
    retryResults,
    start,
    startOver,
    dismissNotice,
    reload: () => void load(),
  };
}

export type ServerMockSession = ReturnType<typeof useServerMockSession>;
