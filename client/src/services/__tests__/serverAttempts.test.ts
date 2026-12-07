import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getStoredAttempts,
  latestPerQuestion,
  recordServerAttempt,
  resetMemoryFallback,
  saveRawAttempts,
  setProgressOwner,
  setSyncEnabled,
  syncFromServer,
  type QuestionAttempt,
} from "../progressStore";

// Issue #709 (A6): the rows the practice session adds to the device log and the clock-skew repair of a sync.
// Rules (design.md "Web practice switch"): a fresh (replayed:false) answer marks LATER synced rows of its
// question as superseded; a replay never does; unsynced rows are never marked; a sync marks only a synced row
// that existed before its request and is later than the server's latest row, and only when the practice
// screen asks (`reconcileSkew`): the app-wide sync is the old path, unchanged.

const T10 = "2026-12-07T10:00:00.000Z";
const T11 = "2026-12-07T11:00:00.000Z";
const T12 = "2026-12-07T12:00:00.000Z";

const row = (
  questionId: string,
  attemptedAt: string,
  over: Partial<QuestionAttempt> = {},
): QuestionAttempt => ({
  questionId,
  domain: "domain-1",
  correct: true,
  attemptedAt,
  optionId: "a",
  synced: true,
  ...over,
});
const server = (questionId: string, attemptedAt: string) => ({
  questionId,
  domain: "domain-1",
  correct: false,
  attemptedAt,
});
const answer = (questionId: string, attemptedAt: string, fresh: boolean) =>
  recordServerAttempt({ questionId, domain: "domain-1", correct: false, attemptedAt, optionId: "b", fresh });

/** A fetch whose GET /api/attempts answers `attempts` (optionally held back) and whose POSTs succeed. */
function stubFetch(attempts: unknown[], gate?: Promise<void>) {
  const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") return { ok: true, status: 201, json: async () => ({}) };
    if (gate) await gate;
    return { ok: true, json: async () => ({ attempts }) };
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}
const posts = (spy: ReturnType<typeof stubFetch>) =>
  spy.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");
const superseded = () => getStoredAttempts().filter((a) => a.superseded === true);

beforeEach(() => {
  resetMemoryFallback();
  setProgressOwner("user-1");
});
afterEach(() => {
  setSyncEnabled(false);
  vi.unstubAllGlobals();
});

describe("recordServerAttempt", () => {
  it("adds a synced row with the server's time and sends nothing", () => {
    const spy = stubFetch([]);
    setSyncEnabled(true);
    answer("q-1", T10, true);
    expect(getStoredAttempts()).toEqual([
      {
        questionId: "q-1",
        domain: "domain-1",
        correct: false,
        attemptedAt: T10,
        optionId: "b",
        synced: true,
        fromSession: true,
      },
    ]);
    expect(spy).not.toHaveBeenCalled();
  });

  it("is one row per (questionId, attemptedAt): a replay or a second call adds nothing", () => {
    answer("q-1", T10, true);
    answer("q-1", T10, false);
    answer("q-1", T10, true);
    expect(getStoredAttempts()).toHaveLength(1);
  });

  it("a fresh answer marks a later synced row of the same question superseded, so it does not hide the answer", () => {
    saveRawAttempts([row("q-1", T12), row("q-2", T12)]);
    answer("q-1", T10, true);
    expect(superseded().map((a) => a.questionId)).toEqual(["q-1"]);
    // The row stays as history, and the latest rule now reads the server's answer.
    expect(getStoredAttempts()).toHaveLength(3);
    const latest = latestPerQuestion(getStoredAttempts()).find((a) => a.questionId === "q-1")!;
    expect(latest.attemptedAt).toBe(T10);
    expect(latest.correct).toBe(false);
  });

  it("a replayed answer never supersedes anything: a late replay cannot hide a newer answer", () => {
    saveRawAttempts([row("q-1", T12)]);
    answer("q-1", T10, false);
    expect(superseded()).toEqual([]);
    const latest = latestPerQuestion(getStoredAttempts()).find((a) => a.questionId === "q-1")!;
    expect(latest.attemptedAt).toBe(T12);
  });

  it("never marks an unsynced row, even a later one of the same question: it still backfills", () => {
    saveRawAttempts([row("q-1", T12, { synced: false })]);
    answer("q-1", T10, true);
    expect(superseded()).toEqual([]);
    expect(getStoredAttempts().find((a) => a.synced === false)).toBeDefined();
  });

  it("does not mark an earlier row", () => {
    saveRawAttempts([row("q-1", T10)]);
    answer("q-1", T11, true);
    expect(superseded()).toEqual([]);
  });
});

describe("syncFromServer and the skew repair", () => {
  it("the app-wide sync is the old path: a skewed synced row is left as it is, nothing is added", async () => {
    saveRawAttempts([row("q-1", T12)]);
    stubFetch([server("q-1", T10)]);
    setSyncEnabled(true);
    await syncFromServer();
    expect(superseded()).toEqual([]);
    expect(getStoredAttempts()).toHaveLength(1);
  });

  it("a late first response does not supersede a newer answer the server stamped meanwhile (fromSession rows)", () => {
    // Another tab answered the question again and its feedback was recorded first (T12); the response of the
    // earlier answer (T10, still replayed:false) arrives afterwards and must not hide the newer row.
    answer("q-1", T12, true);
    answer("q-1", T10, true);
    expect(superseded()).toEqual([]);
    const latest = latestPerQuestion(getStoredAttempts()).find((a) => a.questionId === "q-1")!;
    expect(latest.attemptedAt).toBe(T12);
  });

  it("the practice screen's sync supersedes the skewed row and adds the server's", async () => {
    saveRawAttempts([row("q-1", T12)]);
    stubFetch([server("q-1", T10)]);
    setSyncEnabled(true);
    await syncFromServer({ reconcileSkew: true });
    expect(superseded().map((a) => a.attemptedAt)).toEqual([T12]);
    const latest = latestPerQuestion(getStoredAttempts()).find((a) => a.questionId === "q-1")!;
    expect(latest.attemptedAt).toBe(T10);
    expect(latest.correct).toBe(false);
  });

  it("leaves a row that was added while the request was in flight: it is newer than the response, not skewed", async () => {
    saveRawAttempts([row("q-1", T10, { correct: true })]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // The server's response was composed before the learner answered: it holds the older row only.
    stubFetch([server("q-1", T10)], gate);
    setSyncEnabled(true);
    const sync = syncFromServer({ reconcileSkew: true });
    // The learner answers while the read is in flight; the server's clock stamps it later than that response.
    answer("q-1", T12, true);
    release();
    await sync;
    expect(superseded()).toEqual([]);
    const latest = latestPerQuestion(getStoredAttempts()).find((a) => a.questionId === "q-1")!;
    expect(latest.attemptedAt).toBe(T12);
  });

  it("leaves a row that was unsynced when the request left and settled while it was in flight", async () => {
    // The device's own answer (device time T12) was still unsynced; its POST commits and the row is marked synced
    // while GET /api/attempts is in flight, and that response holds only the older server row.
    saveRawAttempts([row("q-1", T12, { synced: false })]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    stubFetch([server("q-1", T10)], gate);
    setSyncEnabled(true);
    const sync = syncFromServer({ reconcileSkew: true });
    saveRawAttempts([row("q-1", T12, { synced: true })]);
    release();
    await sync;
    expect(superseded()).toEqual([]);
  });

  it("two syncs at once post an unsynced row once, and both report its outcome", async () => {
    saveRawAttempts([row("q-1", T10, { synced: false })]);
    const spy = stubFetch([]);
    setSyncEnabled(true);
    const [a, b] = await Promise.all([syncFromServer(), syncFromServer({ reconcileSkew: true })]);
    expect(posts(spy)).toHaveLength(1);
    expect([a, b]).toEqual(["synced", "synced"]);
    expect(getStoredAttempts().every((r) => r.synced === true)).toBe(true);
  });

  it("never marks an unsynced row, which backfills as before", async () => {
    saveRawAttempts([row("q-1", T12, { synced: false })]);
    const spy = stubFetch([server("q-1", T10)]);
    setSyncEnabled(true);
    await syncFromServer({ reconcileSkew: true });
    expect(superseded()).toEqual([]);
    expect(posts(spy)).toHaveLength(1);
    expect(JSON.parse(String(posts(spy)[0][1]!.body))).toEqual({ questionId: "q-1", optionId: "a" });
  });
});
