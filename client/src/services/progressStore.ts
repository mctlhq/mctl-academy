import { ref } from "vue";
import { getItem, removeItem, resetStorage, setItem } from "./storage";
import {
  calculateProgressStats as sharedCalculateProgressStats,
  isAttemptLog,
  latestPerQuestion as sharedLatestPerQuestion,
  type DomainProgress,
  type OverallProgress,
} from "../../../shared/progress.mjs";

export type { DomainProgress, OverallProgress };

/**
 * A superseded row stays in the log as history but never decides what the learner's latest answer is
 * (see `QuestionAttempt.superseded`).
 */
const isCurrent = (a: QuestionAttempt): boolean => a.superseded !== true;

/** One row per question: the most recent attempt (see shared/progress.mjs), superseded rows ignored. */
export function latestPerQuestion(attempts: QuestionAttempt[]): QuestionAttempt[] {
  return sharedLatestPerQuestion(attempts.filter(isCurrent));
}

/** Moved by every clear. Stored, so a clear made in another tab can be noticed. */
const CLEAR_EPOCH_KEY = "academy.progress.epoch";

/** Shared invalidation for every learning surface, including the navigation badge. */
export const progressVersion = ref(0);
export const progressEpoch = ref(getItem(CLEAR_EPOCH_KEY) ?? "0");

/**
 * The clear marker as stored for this browser. A clear in another tab moves it without moving `progressEpoch`
 * (that ref is per tab), so a holder of an in-flight answer compares it to what it saw (#709, A6).
 */
export const persistedClearMarker = (): string | null => getItem(CLEAR_EPOCH_KEY);

export interface QuestionAttempt {
  questionId: string;
  domain: string;
  correct: boolean;
  attemptedAt: string;
  /**
   * The stable option id the learner chose ("a".."d", never a rendered
   * position), or null for a Mock exam question left unanswered. This, not
   * `correct`, is what the server receives: it grades the attempt itself
   * (issue #208). `correct` stays on the local row for offline progress.
   *
   * Absent (undefined) on rows recorded before #208 and on rows pulled from
   * the server. A row without it cannot be graded by the server, so it is
   * never backfilled; it stays on this device only.
   */
  optionId?: string | null;
  /**
   * Set once this exact row has been confirmed synced to the server —
   * either this device POSTed it successfully, or a sync already found the
   * server's own record at least as recent. Deliberately NOT re-derived from
   * a timestamp comparison on every syncFromServer call: this device's clock
   * may be skewed relative to the server's, and a skewed clock that never
   * "catches up" would otherwise make the same row look stale forever,
   * reposting it indefinitely. Once true, a row is settled for good.
   */
  synced?: boolean;
  /**
   * Set when the server refused this row outright (400/422): its question no
   * longer exists, or the payload is one the server will never accept, such as
   * a stale cached SPA's. Resending it can only be refused again, so, like a
   * row without `optionId`, it stays on this device and is never retried or
   * counted as a sync failure. A later answer to the same question is a new
   * row and is sent normally.
   */
  serverRejected?: boolean;
  /**
   * Set (issue #709, A6) on a synced row whose device-clock time is later than the server's own latest row
   * for the question: a clock running ahead would otherwise let this older answer hide the newer answer the
   * server holds, and `syncFromServer` adds only strictly newer rows. The row stays for history; the
   * latest-per-question rule and the progress numbers ignore it. Never set on an unsynced row, which still
   * backfills as before.
   */
  superseded?: boolean;
  /**
   * Set on a row that `recordServerAttempt` added from a practice session's feedback: its time is the server's,
   * not this device's clock, so it is never marked superseded as clock skew (a response that arrives late must
   * not hide a newer answer the server stamped meanwhile).
   */
  fromSession?: boolean;
}

/**
 * Whether a row can never be sent to the server: recorded before #208 (no
 * `optionId`), or already refused by it for good (`serverRejected`).
 */
function isLocalOnly(a: QuestionAttempt): boolean {
  return a.optionId === undefined || a.serverRejected === true;
}

/**
 * The attempt log is kept per owner: one log for the guest and one per
 * signed-in account, under `<base>:guest` and `<base>:user:<id>`. A single
 * log per browser showed one account's answers to the guest after sign-out
 * and to the next account, and backfilled the first account's unsynced
 * answers into the second account's server history (#403).
 */
const LEGACY_STORAGE_KEY = "mctl_academy_progress_v1";
const GUEST_OWNER = "guest";
let progressOwner = GUEST_OWNER;

function logKey(owner: string = progressOwner): string {
  return `${LEGACY_STORAGE_KEY}:${owner}`;
}

function readLog(key: string): QuestionAttempt[] {
  try {
    const raw = getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QuestionAttempt[]) : [];
  } catch {
    return [];
  }
}
const ATTEMPTS_ENDPOINT = "/api/attempts";

let syncEnabled = false;

/**
 * What the learner can truthfully be told about server sync. "synced" is
 * only ever set by a syncFromServer() that read the server AND had every
 * backfill write confirmed; a failed attempt POST afterwards downgrades it to
 * "failed" (the row stays unsynced until the next successful sync). "off"
 * means sync is disabled: progress lives on this device only.
 */
export type SyncStatus = "off" | "syncing" | "synced" | "failed";
export const syncStatus = ref<SyncStatus>("off");

/** Outcome of one syncFromServer() call. "deferred": a clear was in flight, nothing was learned. */
export type SyncOutcome = "disabled" | "deferred" | "failed" | "synced";

/**
 * Bumped on every setSyncEnabled() call, i.e. every sign-in, sign-out or
 * account change. Status updates carry the epoch they started under and are
 * dropped if it has moved on, so a slow request made for account A can never
 * paint "synced" (or "failed") onto account B's session.
 */
let syncEpoch = 0;

function setSyncStatusFor(epoch: number, status: SyncStatus): void {
  if (epoch === syncEpoch) syncStatus.value = status;
}

/**
 * Bumped once per clearProgress() call, never compared to a timestamp.
 * syncFromServer() snapshots this before its GET and re-checks it after —
 * a mismatch means a clear started (and possibly already finished) while
 * that GET was in flight, so the response reflects pre-clear state and must
 * be discarded wholesale rather than merged. Purely an in-memory counter:
 * no clock is involved, so client/server clock skew can never affect it.
 */
let clearGeneration = 0;

/**
 * Set for the duration of a clearProgress() server round-trip (null the rest
 * of the time). syncFromServer() checks this before starting a GET at all,
 * so a sync does not even attempt to run concurrently with a clear — it is
 * not just a stale-response filter, it also avoids doing pointless network
 * work whose result would be thrown away.
 */
let clearInFlight: Promise<void> | null = null;

/**
 * Every in-flight POST /api/attempts (from recordAttempt's fire-and-forget
 * sync, or syncFromServer's backfill) is tracked here while it is pending.
 * clearProgress() awaits all of them before issuing its own DELETE, so a
 * write that started before Clear cannot land on the server after the
 * DELETE and silently resurrect an attempt the learner just erased.
 */
const pendingWrites = new Set<Promise<unknown>>();

/**
 * Attempt POSTs for answers recorded while a clear's DELETE is unresolved.
 * They are held back until that DELETE has resolved and only then sent: a
 * POST issued alongside the DELETE could reach the server first and be
 * erased by it, while this device marks the row synced and never re-sends
 * it (#397). Each entry carries the sync epoch it was recorded under, so an
 * answer from account A is never sent on account B's session.
 */
let queuedWrites: Array<{ epoch: number; send: () => void }> = [];

/** The clear whose DELETE is still unresolved, holding new writes back (null otherwise). */
let writesHeldBy: Promise<void> | null = null;

/**
 * Bumped when what was read from the account stops being showable: the log
 * owner changes, sync is switched (every sign-in and sign-out) or a clear
 * starts. isCurrentAccountRead() and isSyncEnabled() depend on it, so a view
 * built on them drops what it shows at once.
 */
const accountVersion = ref(0);

/** Bumped when a signed-in clear starts, so a view that read the account can read it again. */
export const clearsStarted = ref(0);

/**
 * Every clear whose server round-trip has not finished. `clearInFlight` names
 * only the latest one; a read of the account has to outwait them all, and
 * overlapping clears can finish in either order.
 */
const openClears = new Set<Promise<void>>();

/**
 * Owners whose last clear the server did not confirm. In memory only: a reload
 * forgets it, and a clear the server confirms removes it.
 */
const unconfirmedClears = new Set<string>();

/**
 * The newest clear of each owner. Overlapping clears can answer in either
 * order, and only the newest one says how clearing that history ended.
 */
const latestClear = new Map<string, Promise<void>>();

/**
 * Resolves once no clear of the history is still waiting for its server round trip. A screen that restarts on
 * a clear (the web practice session) waits for it, so that its read does not meet sessions the server is just
 * about to erase.
 */
export async function settleClears(): Promise<void> {
  // A loop, not one wait: another clear can start while these are awaited.
  while (openClears.size > 0) await Promise.all(openClears);
}

/** Sends the writes held back by `clear`, unless a later overlapping clear has taken over. */
function releaseQueuedWrites(clear: Promise<void>): void {
  if (writesHeldBy !== clear) return;
  writesHeldBy = null;
  const queued = queuedWrites;
  queuedWrites = [];
  for (const write of queued) {
    if (syncEnabled && write.epoch === syncEpoch) write.send();
  }
}

function trackWrite<T>(promise: Promise<T>): Promise<T> {
  pendingWrites.add(promise);
  const untrack = () => pendingWrites.delete(promise);
  promise.then(untrack, untrack);
  return promise;
}

export function saveRawAttempts(attempts: QuestionAttempt[]): void {
  setItem(logKey(), JSON.stringify(attempts));
  progressVersion.value += 1;
}

/** Clears stored progress, any memory fallback, and in-memory state. Tests own this. */
export function resetMemoryFallback(): void {
  resetStorage();
  clearGeneration = 0;
  clearInFlight = null;
  pendingWrites.clear();
  queuedWrites = [];
  writesHeldBy = null;
  openClears.clear();
  unconfirmedClears.clear();
  latestClear.clear();
  progressOwner = GUEST_OWNER;
  syncEpoch += 1;
  accountVersion.value += 1;
  syncStatus.value = "off";
  progressVersion.value += 1;
  progressEpoch.value = "0";
}

export function getStoredAttempts(): QuestionAttempt[] {
  void progressVersion.value;
  return readLog(logKey());
}

/** The owner segment of every learner-scoped storage key: "guest" or "user:<id>". */
export function getProgressOwner(): string {
  return progressOwner;
}

/**
 * The single pre-#403 log has no known owner. Rows a server already holds
 * (`synced`) are dropped: the account they belong to pulls them back on its
 * next sign-in, and keeping them would show them to whoever is here now.
 * Rows never synced exist nowhere else, so they become guest rows and are
 * adopted by the next sign-in, like any other guest answer.
 */
function migrateLegacyLog(): void {
  const raw = getItem(LEGACY_STORAGE_KEY);
  if (raw === null) return;
  const unsynced = readLog(LEGACY_STORAGE_KEY).filter((a) => !a.synced);
  if (unsynced.length > 0) {
    setItem(logKey(GUEST_OWNER), JSON.stringify([...readLog(logKey(GUEST_OWNER)), ...unsynced]));
  }
  removeItem(LEGACY_STORAGE_KEY);
  progressVersion.value += 1;
}
// Before the first render reads the guest log, not only at the first sign-in.
migrateLegacyLog();

/**
 * Switches the attempt log to `userId`'s (null: the guest's). Call it on
 * every sign-in, sign-out and account change, before setSyncEnabled().
 *
 * Signing in adopts the guest log into the account once — answers given
 * before signing in count for that account and are backfilled by the next
 * sync — and empties it, so a later guest or account never sees them.
 * Signing out switches to the (empty) guest log; the account's own log
 * stays on this device but is not shown until that account signs in again.
 */
export function setProgressOwner(userId: string | null): void {
  migrateLegacyLog();
  const owner = userId ? `user:${userId}` : GUEST_OWNER;
  if (owner !== GUEST_OWNER) {
    const guestRows = readLog(logKey(GUEST_OWNER));
    if (guestRows.length > 0) {
      const adopted = guestRows.map((a) => ({ ...a, synced: false }));
      setItem(logKey(owner), JSON.stringify([...readLog(logKey(owner)), ...adopted]));
      removeItem(logKey(GUEST_OWNER));
    }
  }
  if (owner !== progressOwner) {
    progressOwner = owner;
    accountVersion.value += 1;
    progressVersion.value += 1;
  }
}

/**
 * Counts consecutive calendar days with at least one recorded attempt,
 * ending today (or yesterday so a learner does not lose the streak before
 * their first session of the day). Attempts are already stored in ISO UTC;
 * reducing them to YYYY-MM-DD keeps the result stable across reloads.
 */
export function calculateStudyStreak(
  attempts: QuestionAttempt[] = getStoredAttempts(),
  now: Date = new Date(),
): number {
  if (attempts.length === 0) return 0;

  const activeDays = new Set(attempts.map((attempt) => attempt.attemptedAt.slice(0, 10)));
  const cursor = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const today = cursor.toISOString().slice(0, 10);

  if (!activeDays.has(today)) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    if (!activeDays.has(cursor.toISOString().slice(0, 10))) return 0;
  }

  let streak = 0;
  while (activeDays.has(cursor.toISOString().slice(0, 10))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

/**
 * Enables or disables best-effort server sync for signed-in learners. Off by
 * default: with sync disabled, recordAttempt and syncFromServer behave
 * exactly as they did before this module knew about a server, making no
 * network calls at all.
 */
export function setSyncEnabled(enabled: boolean): void {
  syncEnabled = enabled;
  syncEpoch += 1;
  accountVersion.value += 1;
  syncStatus.value = enabled ? "syncing" : "off";
}

/** Whether server sync is on, that is, a learner is signed in. Reactive. */
export function isSyncEnabled(): boolean {
  void accountVersion.value;
  return syncEnabled;
}

/**
 * How one attempt POST ended. "rejected" is the server refusing this row for
 * good (400/422: an unknown question or option, a malformed payload), which
 * no retry can change. "failed" is anything that might succeed later: a
 * network error, a 5xx, 401/403 (the session, not the row), 429.
 */
type PostOutcome = "synced" | "rejected" | "failed";

/**
 * Statuses that say the request itself is wrong, not the moment it was sent in.
 *
 * Trade-off, accepted: during a rolling deploy a new SPA whose bundle adds a
 * question can reach a pod still serving the old answer key and get
 * unknown_question. That row then stays local-only although a retry a minute
 * later would succeed. Nothing is lost on the device, and the learner's next
 * answer to the question syncs normally; retrying every 400 instead would
 * re-post rows the server can never accept on every sync.
 */
const PERMANENT_REJECTION_STATUSES = new Set([400, 422]);

/**
 * The complete set of fields a learner attempt ever transmits: the question
 * and the option chosen. Correctness and domain are deliberately absent — the
 * server derives both from its own answer key, so a client cannot forge them
 * (issue #208). Course membership is absent too: it is canonical content
 * metadata (questionId -> question.course_id), so sending it would duplicate
 * content as personal learner data and create a reconciliation problem the
 * server does not need to have.
 */
function postAttemptToServer(questionId: string, optionId: string | null): Promise<PostOutcome> {
  return fetch(ATTEMPTS_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    body: JSON.stringify({ questionId, optionId }),
  })
    .then((res): PostOutcome => {
      if (res.ok) return "synced";
      return PERMANENT_REJECTION_STATUSES.has(res.status) ? "rejected" : "failed";
    })
    .catch((): PostOutcome => {
      // Best-effort only: the local write already succeeded, so a sync
      // failure (offline, expired session, 5xx) is never surfaced.
      return "failed";
    });
}

/** Settles one stored row after its POST: synced, or local-only if the server refused it for good. */
function settleAttempt(key: string, questionId: string, attemptedAt: string, outcome: PostOutcome): void {
  if (outcome === "synced") markAttemptSynced(key, questionId, attemptedAt);
  else if (outcome === "rejected") markAttemptRejected(key, questionId, attemptedAt);
}

/** Marks one stored row as refused by the server, so it is never sent again (see `serverRejected`). */
function markAttemptRejected(key: string, questionId: string, attemptedAt: string): void {
  try {
    const attempts = readLog(key);
    const row = attempts.find((a) => a.questionId === questionId && a.attemptedAt === attemptedAt);
    if (row && !row.serverRejected) {
      row.serverRejected = true;
      setItem(key, JSON.stringify(attempts));
    }
  } catch {
    // Ignore storage errors
  }
}

/** Flips one stored row to synced once the server has confirmed it, so it is never reconsidered. */
function markAttemptSynced(key: string, questionId: string, attemptedAt: string): void {
  try {
    const attempts = readLog(key);
    const row = attempts.find((a) => a.questionId === questionId && a.attemptedAt === attemptedAt);
    if (row && !row.synced) {
      row.synced = true;
      setItem(key, JSON.stringify(attempts));
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Appends a new attempt to the local log. The log is append-only — a retry
 * of a question already attempted (e.g. once in Practice, later in a Mock
 * exam) adds a new row rather than overwriting the earlier one, matching the
 * server's own immutable `attempts` table. Callers that need "the learner's
 * current state per question" (progress stats, mistakes) derive it via
 * latestPerQuestion rather than relying on storage holding one row per
 * question.
 *
 * `optionId` is what the server is sent (see postAttemptToServer). Omitting
 * it records a local-only row that is never synced.
 */
export function recordAttempt(
  questionId: string,
  domain: string,
  correct: boolean,
  optionId?: string | null,
): void {
  const attemptedAt = new Date().toISOString();
  // The row belongs to whoever is signed in now, even if its POST settles
  // after a switch to another owner's log.
  const key = logKey();
  try {
    const attempts = readLog(key);
    attempts.push(
      optionId === undefined
        ? { questionId, domain, correct, attemptedAt }
        : { questionId, domain, correct, attemptedAt, optionId },
    );
    setItem(key, JSON.stringify(attempts));
    progressVersion.value += 1;
  } catch {
    // Ignore storage errors
  }

  if (syncEnabled && optionId !== undefined) {
    const epoch = syncEpoch;
    const send = () => {
      trackWrite(postAttemptToServer(questionId, optionId)).then((outcome) => {
        settleAttempt(key, questionId, attemptedAt, outcome);
        if (outcome === "failed") setSyncStatusFor(epoch, "failed");
      });
    };
    if (writesHeldBy) queuedWrites.push({ epoch, send });
    else send();
  }
}

/** The identity of one log row: the server's attempt time makes a row unique per question. */
const rowId = (a: { questionId: string; attemptedAt: string }): string =>
  `${a.questionId}\u0000${a.attemptedAt}`;

/**
 * Adds to the local log an answer the server has already recorded (the feedback of a practice session,
 * issue #709, A6). No request is made: the row is `synced` and carries the server's `attemptedAt`, so the
 * answer is never sent to /api/attempts, and a replay, a results read or `syncFromServer` finds it present.
 * One row per (questionId, attemptedAt): a second call with the same pair adds nothing.
 *
 * `fresh` is true for a first response (`replayed: false`). Then every synced row of the question with a later
 * time, which can only come from a device clock ahead of the server's, is marked superseded so that it does
 * not hide this answer. Unsynced rows and rows added by an earlier session answer (`fromSession`, server time)
 * are untouched.
 */
export function recordServerAttempt(row: {
  questionId: string;
  domain: string;
  correct: boolean;
  attemptedAt: string;
  optionId: string;
  fresh: boolean;
}): void {
  const key = logKey();
  try {
    const rows = readLog(key);
    if (rows.some((r) => rowId(r) === rowId(row))) return;
    const at = new Date(row.attemptedAt).getTime();
    const next = rows.map((r) =>
      row.fresh &&
      r.questionId === row.questionId &&
      r.synced === true &&
      r.fromSession !== true &&
      r.superseded !== true &&
      new Date(r.attemptedAt).getTime() > at
        ? { ...r, superseded: true }
        : r,
    );
    next.push({
      questionId: row.questionId,
      domain: row.domain,
      correct: row.correct,
      attemptedAt: row.attemptedAt,
      optionId: row.optionId,
      synced: true,
      fromSession: true,
    });
    setItem(key, JSON.stringify(next));
    progressVersion.value += 1;
  } catch {
    // Ignore storage errors, as recordAttempt does: the server holds the answer.
  }
}

/** Backfill POSTs in flight, by device log and row: overlapping syncs share one request per row. */
const backfillsInFlight = new Map<string, Promise<boolean>>();

/**
 * Pulls the signed-in learner's server-recorded attempts (a single
 * GET /api/attempts call, latest per question) and reconciles them with the
 * local log. The server's own `attempts` table is append-only and
 * server-timestamped; this function does not delete or overwrite anything on
 * either side — it only adds rows neither side already has:
 *
 * - A server record is appended locally only if it is strictly newer than
 *   this device's own latest local attempt for that question (i.e. it came
 *   from a different device/session this log has never seen).
 * - A local attempt not yet marked `synced` is backfilled to the server
 *   (individual POST /api/attempts calls) unless the server's latest record
 *   for that question is already at least as recent — not merely "the
 *   server has some record" — so an update made offline after an earlier
 *   sync is never stranded on this device. Once a row is confirmed synced
 *   (by either path), it is flagged and never re-evaluated by timestamp
 *   again, so a skewed local clock cannot make the same row look stale
 *   forever and get reposted on every sync.
 *
 * A no-op while sync is disabled, and any network failure leaves local data
 * untouched.
 *
 * A clearProgress() call in flight is never raced: this bails out before
 * starting the GET at all if a clear is already running, and discards the
 * response wholesale if a clear started while the GET was in flight (see
 * `clearGeneration`) — either way, pre-clear data never gets merged back in.
 */
export async function syncFromServer({
  reconcileSkew = false,
}: { reconcileSkew?: boolean } = {}): Promise<SyncOutcome> {
  if (!syncEnabled) return "disabled";
  if (clearInFlight) return "deferred";

  const startGeneration = clearGeneration;
  const epoch = syncEpoch;
  const key = logKey();
  setSyncStatusFor(epoch, "syncing");
  // Which rows this device already held when the request left (see `reconcileSkew` below).
  // Only rows that were already synced when the request left: an unsynced row whose POST commits while the read
  // is in flight is newer than anything the response can show, so a later time there is not evidence of skew.
  const heldBefore = reconcileSkew
    ? new Set(
        readLog(key)
          .filter((r) => r.synced === true)
          .map(rowId),
      )
    : null;

  let serverAttempts: QuestionAttempt[];
  try {
    const res = await fetch(ATTEMPTS_ENDPOINT, { credentials: "same-origin" });
    if (!res.ok) {
      setSyncStatusFor(epoch, "failed");
      return "failed";
    }
    const data = await res.json();
    // A body without an attempts array is a failed read, not an empty history.
    if (!Array.isArray(data?.attempts)) {
      setSyncStatusFor(epoch, "failed");
      return "failed";
    }
    serverAttempts = data.attempts;
  } catch {
    setSyncStatusFor(epoch, "failed");
    return "failed";
  }

  // A clear started while this read was in flight. Its own result decides
  // the status (clearProgress sets synced/failed when it settles), so this
  // stale read must not touch it.
  if (clearGeneration !== startGeneration) return "deferred";
  // The account changed while this read was in flight: its rows belong to
  // the previous account's log, and backfilling now would post that log's
  // rows on the new account's session.
  if (epoch !== syncEpoch) return "deferred";

  let local = readLog(key);
  if (heldBefore) {
    // reconcileSkew (the web practice session, #709): a synced row this device held before the request, whose
    // device-clock time is later than the server's latest row for the question, would hide that row (the
    // server's time is the true order). Mark it superseded, so the server's row is added below. Rows added
    // while the request was in flight, and unsynced rows, are untouched. The practice screen asks for this;
    // the app-wide sync does not, so the old path is unchanged.
    const serverLatest = new Map(serverAttempts.map((a) => [a.questionId, a]));
    let changed = false;
    local = local.map((a) => {
      const s = serverLatest.get(a.questionId);
      if (
        a.synced === true &&
        a.fromSession !== true &&
        a.superseded !== true &&
        s &&
        heldBefore.has(rowId(a)) &&
        new Date(a.attemptedAt).getTime() > new Date(s.attemptedAt).getTime()
      ) {
        changed = true;
        return { ...a, superseded: true };
      }
      return a;
    });
    if (changed) {
      try {
        setItem(key, JSON.stringify(local));
        progressVersion.value += 1;
      } catch {
        // Ignore storage errors; the merge below still runs on the marked copy.
      }
    }
  }
  const localLatestByQuestion = new Map(latestPerQuestion(local).map((a) => [a.questionId, a]));

  const newFromServer = serverAttempts.filter((a) => {
    const existing = localLatestByQuestion.get(a.questionId);
    return !existing || new Date(a.attemptedAt).getTime() > new Date(existing.attemptedAt).getTime();
  });

  if (newFromServer.length > 0) {
    try {
      const withServerRows = [...local, ...newFromServer.map((a) => ({ ...a, synced: true }))];
      setItem(key, JSON.stringify(withServerRows));
      progressVersion.value += 1;
    } catch {
      // Ignore storage errors; fall through so backfill still gets attempted.
    }
  }

  const serverLatestByQuestion = new Map(serverAttempts.map((a) => [a.questionId, a]));
  const backfills: Promise<boolean>[] = [];
  for (const a of localLatestByQuestion.values()) {
    if (a.synced) continue;
    // Recorded before #208 (no selection to send; the server no longer
    // accepts a client-asserted boolean), or already refused by the server
    // for good. It stays on this device.
    // (Spelled out rather than isLocalOnly(a) so `optionId` narrows.)
    if (a.optionId === undefined || a.serverRejected === true) continue;

    const serverRecord = serverLatestByQuestion.get(a.questionId);
    const serverIsUpToDate =
      serverRecord && new Date(serverRecord.attemptedAt).getTime() >= new Date(a.attemptedAt).getTime();
    if (serverIsUpToDate) {
      markAttemptSynced(key, a.questionId, a.attemptedAt);
      continue;
    }

    // Two syncs at once (the app-wide one and the practice screen's) both see this row unsynced: the second
    // shares the first's POST and its outcome instead of recording the answer twice.
    const flightKey = `${key}\u0000${rowId(a)}`;
    let flight = backfillsInFlight.get(flightKey);
    if (!flight) {
      flight = trackWrite(postAttemptToServer(a.questionId, a.optionId))
        .then((outcome) => {
          settleAttempt(key, a.questionId, a.attemptedAt, outcome);
          // A refused row is now local-only, not a failure to sync.
          return outcome !== "failed";
        })
        .finally(() => backfillsInFlight.delete(flightKey));
      backfillsInFlight.set(flightKey, flight);
    }
    backfills.push(flight);
  }

  const results = await Promise.all(backfills);
  // A clear may have started while the backfills were in flight; its own
  // result owns the status from then on.
  if (clearGeneration !== startGeneration) return "deferred";
  const outcome: SyncOutcome = results.every(Boolean) ? "synced" : "failed";
  setSyncStatusFor(epoch, outcome);
  return outcome;
}

export function getMistakeQuestionIds(): string[] {
  const attempts = latestPerQuestion(getStoredAttempts());
  return attempts.filter((a) => !a.correct).map((a) => a.questionId);
}

/**
 * Clears local progress unconditionally, and — for a signed-in learner —
 * also deletes the server's copy via DELETE /api/attempts. Without the
 * server call, "Clear history" only ever looked permanent: the very next
 * syncFromServer() (next app load, or the periodic background sync) would
 * pull the untouched server rows straight back into local storage. Returns
 * whether the server side is actually known to be clear, so a caller can
 * tell the learner the truth when the network call fails rather than
 * claiming a deletion that did not happen.
 *
 * Before issuing the DELETE, this waits for every attempt POST already in
 * flight (see `pendingWrites`) — otherwise a write that started just before
 * Clear could complete just after the DELETE and recreate the very row the
 * learner asked to erase. `clearInFlight` is set for the whole round-trip so
 * syncFromServer() does not race a concurrent GET against it either, and an
 * answer recorded before the DELETE resolves is queued (see `queuedWrites`)
 * and sent after it, so the DELETE cannot erase it on the server.
 */
export async function clearProgress(): Promise<{ serverCleared: boolean }> {
  // Whose history this clears; the owner can change while it runs.
  const owner = progressOwner;
  clearGeneration += 1;
  // Answers held back by an earlier, overlapping clear belong to rows this
  // clear is about to wipe locally; sending them later would resurrect them.
  queuedWrites = [];
  try {
    removeItem(logKey());
    progressVersion.value += 1;
    progressEpoch.value = String(Date.now());
    setItem(CLEAR_EPOCH_KEY, progressEpoch.value);
  } catch {
    // Ignore
  }

  if (!syncEnabled) {
    return { serverCleared: true };
  }

  // The clear's outcome is the status: once the server copy is deleted,
  // device and server agree (both empty); if not, the server may still hold
  // rows the next sync would bring back. This also settles a "syncing" left
  // by a sync that deferred to this clear.
  const epoch = syncEpoch;
  setSyncStatusFor(epoch, "syncing");

  let markDone!: () => void;
  const thisClear = new Promise<void>((resolve) => {
    markDone = resolve;
  });
  clearInFlight = thisClear;
  writesHeldBy = thisClear;
  openClears.add(thisClear);
  latestClear.set(owner, thisClear);
  // Only now that the clear is registered: a read started from here on waits
  // for its DELETE.
  accountVersion.value += 1;
  clearsStarted.value += 1;
  let confirmed = false;

  try {
    // A while loop, not a one-time snapshot: recordAttempt() can add a new
    // entry to pendingWrites while this await is suspended (a learner
    // answering a question mid-clear), and that entry must be waited on too
    // — otherwise its POST could still land on the server after the DELETE
    // below and silently resurrect the very row being cleared.
    while (pendingWrites.size > 0) {
      await Promise.allSettled([...pendingWrites]);
    }
    const res = await fetch(ATTEMPTS_ENDPOINT, { method: "DELETE", credentials: "same-origin" });
    confirmed = res.ok;
    // The server has now ordered the DELETE, so answers recorded during the
    // clear can be sent without being erased by it.
    releaseQueuedWrites(thisClear);
    // An answer recorded during the clear whose POST failed is still only on
    // this device, so a confirmed DELETE alone does not mean "synced". Writes
    // still in flight are waited for first, so one that is merely slow is not
    // reported as a failure.
    if (res.ok) {
      while (pendingWrites.size > 0) {
        await Promise.allSettled([...pendingWrites]);
      }
    }
    const unsyncedLeft = getStoredAttempts().some((a) => !a.synced && !isLocalOnly(a));
    setSyncStatusFor(epoch, res.ok && !unsyncedLeft ? "synced" : "failed");
    return { serverCleared: res.ok };
  } catch {
    setSyncStatusFor(epoch, "failed");
    return { serverCleared: false };
  } finally {
    // Recorded before the clear is released, so a read that waited for it
    // reports how it ended.
    if (latestClear.get(owner) === thisClear) {
      if (confirmed) unconfirmedClears.delete(owner);
      else unconfirmedClears.add(owner);
    }
    openClears.delete(thisClear);
    markDone();
    // Only clear the lock if a later, overlapping clearProgress() call
    // hasn't already replaced it with its own — otherwise a rapid
    // double-clear would let this (earlier) call's finally null out the
    // second call's still-in-progress lock, letting syncFromServer() race it.
    if (clearInFlight === thisClear) {
      clearInFlight = null;
    }
    // A DELETE that threw never reached the release above.
    releaseQueuedWrites(thisClear);
  }
}

/** One row of GET /api/attempts: the learner's latest attempt of a question. */
export interface AccountAttempt {
  questionId: string;
  correct: boolean;
  attemptedAt: string | Date;
}

/** What has to be unchanged for an answer about the account to still hold. */
interface AccountSnapshot {
  epoch: number;
  generation: number;
  owner: string;
  clearMarker: string | null;
}

function takeSnapshot(): AccountSnapshot {
  return {
    epoch: syncEpoch,
    generation: clearGeneration,
    owner: progressOwner,
    clearMarker: getItem(CLEAR_EPOCH_KEY),
  };
}

function stillHolds(taken: AccountSnapshot): boolean {
  return (
    taken.epoch === syncEpoch &&
    taken.generation === clearGeneration &&
    taken.owner === progressOwner &&
    taken.clearMarker === getItem(CLEAR_EPOCH_KEY)
  );
}

/**
 * What one read of the account's attempts learned. "unavailable" is a read
 * that failed or whose body is not an attempt log: never an empty history.
 * "discarded" says nothing at all: sync is off, or the account or its history
 * moved while the read ran.
 */
export type AccountRead =
  | {
      status: "read";
      attempts: AccountAttempt[];
      /** The server did not confirm the last clear of this account. */
      clearUnconfirmed: boolean;
      taken: AccountSnapshot;
    }
  | { status: "unavailable"; taken: AccountSnapshot }
  | { status: "discarded" };

/**
 * Reads the signed-in learner's server-recorded attempts for the study plan
 * (#712). Unlike syncFromServer() it writes nothing on this device, takes
 * nothing from it and hands the rows to the caller.
 *
 * It asks only while sync is on, and only once no clear is in flight, so a read
 * that follows a clear starts after its DELETE. The answer is discarded if the
 * sync session, the clear count, the log owner or the stored clear marker moved
 * while it was being read. An account switch or a clear in another tab or
 * device is not fully observable here: only the marker shows a clear started in
 * another tab.
 */
export async function readAccountAttempts(): Promise<AccountRead> {
  // A loop, not one wait: another clear can start while these are awaited.
  while (openClears.size > 0) await Promise.all(openClears);
  if (!syncEnabled) return { status: "discarded" };

  const taken = takeSnapshot();
  let attempts: unknown;
  try {
    const res = await fetch(ATTEMPTS_ENDPOINT, { credentials: "same-origin" });
    if (res.ok) attempts = ((await res.json()) as { attempts?: unknown } | null)?.attempts;
  } catch {
    // A failed request or an unreadable body leaves no attempts.
  }

  if (!stillHolds(taken)) return { status: "discarded" };
  // A refused or failed request, a body without an attempts array and a single
  // row that is not an attempt all end here: rows are never skipped.
  if (!isAttemptLog(attempts)) return { status: "unavailable", taken };
  return { status: "read", attempts, clearUnconfirmed: unconfirmedClears.has(taken.owner), taken };
}

/**
 * Whether `read` still describes the signed-in account: nothing that would have
 * discarded it in flight has happened since. Reactive, so a view drops a read
 * as soon as the owner changes, the learner signs out or a clear starts.
 */
export function isCurrentAccountRead(
  read: AccountRead,
): read is Exclude<AccountRead, { status: "discarded" }> {
  void accountVersion.value;
  return read.status !== "discarded" && stillHolds(read.taken);
}

/**
 * Statistics for one course. The pure projection lives in shared/progress.mjs
 * so a planned server consumer can compute identical numbers; this wrapper only supplies the
 * default of the locally stored attempt log.
 */
export function calculateProgressStats(
  bundle: Array<{ id: string; domain: string }>,
  attempts: QuestionAttempt[] = getStoredAttempts(),
  domainTitles: Record<string, string> = {},
): OverallProgress {
  return sharedCalculateProgressStats(bundle, attempts.filter(isCurrent), domainTitles);
}
