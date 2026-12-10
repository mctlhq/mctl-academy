// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import {
  useServerPracticeSession,
  practiceSessionRefKey,
  type PagePractice,
  type ServerPracticeSession,
} from "../useServerPracticeSession";
import {
  calculateProgressStats,
  clearProgress,
  getStoredAttempts,
  recordAttempt,
  resetMemoryFallback,
  saveRawAttempts,
  setProgressOwner,
  setSyncEnabled,
  syncFromServer,
  type QuestionAttempt,
} from "../../services/progressStore";
import { getItem, resetStorage, setItem } from "../../services/storage";
import {
  COURSE,
  KEYS,
  startRealServer,
  syntheticBank,
  type Intercept,
  type RealServer,
} from "../../test-utils/realSessionServer";

// Issue #709 (A6), PR1, tests T1 to T9 against the REAL server: the practice-session routes of server/app.mjs
// on a throwaway PostgreSQL database, with the client's session engine (useServerPracticeSession) and device
// log (progressStore) running the way a browser runs them. Synthetic questions only. A client here is one
// browser tab: tabs of one browser share the device log, as they do in a browser. Failures of the network are
// injected in front of the server (`server.intercept`), never faked behind it.
//
// Needs DATABASE_URL (a server, not a database); skips without one, throws under CI.

// The integration tests run a real server and database: CI machines are slower than the 5 s default allows.
vi.setConfig({ testTimeout: 30_000 });

let server: RealServer | null = null;
const BANK = syntheticBank();
const qNumber = (id: string) => Number(id.slice(-3));
const rightOf = (id: string) => KEYS[qNumber(id) % 4];
const wrongOf = (id: string) => KEYS[(qNumber(id) + 1) % 4];
const domainOf = (id: string) => BANK.find((q) => q.id === id)?.domain;

beforeAll(async () => {
  // The app logs one JSON line per refusal; the tests read state, not logs.
  for (const level of ["log", "warn", "error"] as const) {
    const original = console[level].bind(console);
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      if (typeof args[0] === "string" && (args[0].startsWith("{") || args[0].startsWith("[rate-limit]")))
        return;
      original(...args);
    });
  }
  server = await startRealServer(BANK);
}, 60_000);
afterAll(async () => {
  await server?.stop();
});

const live = () => {
  if (!server) throw new Error("no database");
  return server;
};
const ok = () => it.skipIf(!process.env.DATABASE_URL);

type User = { cookie: string; userId: string };
const scopes: EffectScope[] = [];
let user: User;

async function signIn(name: string): Promise<User> {
  const u = await live().makeUser(name);
  live().as(u);
  resetMemoryFallback();
  resetStorage();
  setProgressOwner(u.userId);
  setSyncEnabled(true);
  return u;
}

function mount(u: User, page: PagePractice = { filter: "remaining", domainId: null }, course = COURSE) {
  const scope = effectScope();
  let session!: ServerPracticeSession;
  scope.run(() => {
    session = useServerPracticeSession({ courseId: course, owner: u.userId, page, domainOf });
  });
  scopes.push(scope);
  return { session, scope };
}

async function settle(s: ServerPracticeSession) {
  await vi.waitFor(
    () => {
      expect(s.busy.value).toBe(false);
      expect(s.phase.value).not.toBe("loading");
    },
    { timeout: 20_000, interval: 10 },
  );
}

const cardOf = (s: ServerPracticeSession) => s.current.value!;
async function answer(s: ServerPracticeSession, kind: "right" | "wrong" = "right") {
  const q = cardOf(s).id;
  s.selectOption(kind === "right" ? rightOf(q) : wrongOf(q));
  await settle(s);
}
/** Answer, then move on from the feedback. */
async function answerAndNext(s: ServerPracticeSession, kind: "right" | "wrong" = "right") {
  await answer(s, kind);
  s.next();
  await settle(s);
}

const dbAttempts = (u: User) =>
  live().sql(`SELECT question_id, correct FROM attempts WHERE user_id = $1 ORDER BY attempted_at, id`, [
    u.userId,
  ]);
const dbSessions = (u: User) =>
  live().sql(
    `SELECT id, status, finished_reason, version FROM academy_session WHERE user_id = $1 ORDER BY created_at`,
    [u.userId],
  );
const serverAttempts = async (u: User) =>
  (await live().api(u, "GET", "/api/attempts")).body.attempts as QuestionAttempt[];
const postedToAttempts = () => live().calls.filter((c) => c.method === "POST" && c.path === "/api/attempts");
const sessionCalls = () => live().calls.filter((c) => c.path.startsWith("/api/practice-sessions"));

beforeEach(async () => {
  if (!server) return;
  server.calls.length = 0;
  server.intercept = undefined;
  user = await signIn("t709");
});
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
  setSyncEnabled(false);
});

/** The numbers the learner sees on the dashboard against the numbers the server computes from its own rows. */
async function progressMatchesServer(u: User) {
  const remoteRows = await serverAttempts(u);
  // An answer that only this device holds (not yet accepted by the server) is outside the comparison.
  const known = new Set(remoteRows.map((r) => r.questionId));
  const bundle = BANK.filter((q) => known.has(q.id)).map((q) => ({ id: q.id, domain: q.domain }));
  const local = calculateProgressStats(bundle, getStoredAttempts());
  const remote = calculateProgressStats(bundle, remoteRows);
  expect(local.totalAttempted).toBe(remote.totalAttempted);
  expect(local.totalCorrect).toBe(remote.totalCorrect);
  expect(local.totalMistakes).toBe(remote.totalMistakes);
}

describe("T1: two clients, same item: one attempt row, the loser adopts the snapshot", () => {
  ok()("a second tab answering the same item after the first has moved the session on", async () => {
    const a = mount(user);
    await settle(a.session);
    const b = mount(user);
    await settle(b.session);
    const first = cardOf(a.session).id;
    expect(cardOf(b.session).id).toBe(first);
    expect(b.session.snapshot.value!.sessionId).toBe(a.session.snapshot.value!.sessionId);

    await answer(a.session, "right");
    live().calls.length = 0;
    // B still shows the old card and answers it with its old version.
    await answer(b.session, "wrong");

    expect(await dbAttempts(user)).toEqual([{ question_id: first, correct: true }]);
    // The loser adopted the snapshot: the session as it stands now, the next question, nothing selected.
    expect(b.session.notice.value).toBe("session_moved");
    expect(b.session.phase.value).toBe("ready");
    expect(cardOf(b.session).id).not.toBe(first);
    expect(b.session.revealed.value.size).toBe(0);
    expect(b.session.snapshot.value!.counts.answered).toBe(1);
    expect(b.session.snapshot.value!.sessionVersion).toBe(a.session.snapshot.value!.sessionVersion);
    // One refused write, and nothing resent after it.
    expect(live().calls.filter((c) => c.path.endsWith("/submit"))).toHaveLength(1);
    expect(postedToAttempts()).toEqual([]);
  });

  ok()(
    "both tabs answering at the same moment: one row, and the other tab ends on the same session state",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const b = mount(user);
      await settle(b.session);
      const first = cardOf(a.session).id;

      a.session.selectOption(rightOf(first));
      b.session.selectOption(wrongOf(first));
      await settle(a.session);
      await settle(b.session);
      // The loser may have met the session lock (an unknown outcome, retried by hand) or the new version.
      for (const s of [a.session, b.session]) {
        if (s.unconfirmed.value) {
          s.retry();
          await settle(s);
        }
      }

      const rows = await dbAttempts(user);
      expect(rows).toHaveLength(1);
      expect(rows[0].question_id).toBe(first);
      const winner = rows[0].correct ? a.session : b.session;
      const loser = rows[0].correct ? b.session : a.session;
      expect(winner.firstCorrect.value).toBe(rows[0].correct);
      expect(loser.notice.value).toBe("session_moved");
      expect(loser.snapshot.value!.counts.answered).toBe(1);
      expect(cardOf(loser).id).not.toBe(first);
    },
  );
});

describe("T2: an old card after the session advanced writes nothing and never answers the new question", () => {
  ok()(
    "a stale tab's choice is dropped, and only a new choice is applied, to the question it is made on",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const b = mount(user);
      await settle(b.session);
      const first = cardOf(a.session).id;
      await answerAndNext(a.session, "right");
      const second = cardOf(a.session).id;
      expect(await dbAttempts(user)).toHaveLength(1);

      // B answers its old card (the first question).
      await answer(b.session, "right");
      // Give a wrong resend time to land before looking at the rows.
      await new Promise((r) => setTimeout(r, 150));
      expect(await dbAttempts(user)).toEqual([{ question_id: first, correct: true }]);
      // B now shows the second question, unanswered, and says what happened. Nothing was applied to it.
      expect(b.session.notice.value).toBe("session_moved");
      expect(cardOf(b.session).id).toBe(second);
      expect(b.session.revealed.value.size).toBe(0);
      expect(b.session.firstCorrect.value).toBeUndefined();
      expect(b.session.unconfirmed.value).toBe(false);
      // It waits for a new choice: no request is in flight or queued.
      live().calls.length = 0;
      await new Promise((r) => setTimeout(r, 100));
      expect(live().calls).toEqual([]);

      // The new choice is applied to the question it is made on.
      await answer(b.session, "wrong");
      expect(await dbAttempts(user)).toEqual([
        { question_id: first, correct: true },
        { question_id: second, correct: false },
      ]);
    },
  );
});

describe("T3: a lost response, the retry, the reload and the device clock", () => {
  ok()(
    "a lost response then the retry: the same feedback, one row, one log row, nothing to /api/attempts",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const first = cardOf(a.session).id;

      // The write is committed, and the client never hears of it.
      live().intercept = async (call) => (call.path.endsWith("/submit") ? { drop: true } : undefined);
      await answer(a.session, "wrong");
      expect(a.session.unconfirmed.value).toBe(true);
      expect(a.session.revealed.value.size).toBe(0);
      expect(await dbAttempts(user)).toEqual([{ question_id: first, correct: false }]);
      expect(getStoredAttempts()).toEqual([]);
      const lost = live().calls.filter((c) => c.path.endsWith("/submit"));
      expect(lost).toHaveLength(1);

      live().intercept = undefined;
      a.session.retry();
      await settle(a.session);
      // The retry carries the same key and payload, and gets the recorded feedback.
      const submits = live().calls.filter((c) => c.path.endsWith("/submit"));
      expect(submits).toHaveLength(2);
      expect(submits[1].body).toEqual(submits[0].body);
      expect(a.session.unconfirmed.value).toBe(false);
      expect(a.session.firstCorrect.value).toBe(false);
      expect(a.session.revealed.value.size).toBe(1);
      expect(await dbAttempts(user)).toHaveLength(1);
      const local = getStoredAttempts();
      expect(local).toHaveLength(1);
      expect(local[0]).toMatchObject({ questionId: first, correct: false, synced: true });
      expect(postedToAttempts()).toEqual([]);
      // The logged time is the server's, so a later sync adds nothing.
      expect(local[0].attemptedAt).toBe((await serverAttempts(user))[0].attemptedAt);
      await syncFromServer();
      expect(getStoredAttempts()).toHaveLength(1);
    },
  );

  ok()("a reload instead of the retry sends nothing, and the sync brings the row once", async () => {
    const a = mount(user);
    await settle(a.session);
    const first = cardOf(a.session).id;
    live().intercept = async (call) => (call.path.endsWith("/submit") ? { drop: true } : undefined);
    await answer(a.session, "right");
    expect(a.session.unconfirmed.value).toBe(true);
    a.scope.stop(); // the page is reloaded: the unknown outcome is gone with it
    live().intercept = undefined;
    live().calls.length = 0;

    const b = mount(user);
    await settle(b.session);
    await vi.waitFor(() => expect(getStoredAttempts()).toHaveLength(1), { timeout: 10_000 });
    // The session already moved past the lost answer.
    expect(cardOf(b.session).id).not.toBe(first);
    expect(b.session.snapshot.value!.counts.answered).toBe(1);
    expect(live().calls.filter((c) => c.path.endsWith("/submit") || c.path.endsWith("/start"))).toEqual([]);
    expect(postedToAttempts()).toEqual([]);
    expect(getStoredAttempts()[0]).toMatchObject({ questionId: first, correct: true, synced: true });
    await syncFromServer();
    expect(getStoredAttempts()).toHaveLength(1);
    expect(await dbAttempts(user)).toHaveLength(1);
  });

  /** A row the old path left on the server (the grader of /api/attempts knows only the real bank, so it is written directly). */
  const seedServer = (id: string, correct: boolean, minutesAgo: number) =>
    live().sql(
      `INSERT INTO attempts (user_id, question_id, domain, correct, attempted_at)
       VALUES ($1, $2, $3, $4, now() - ($5 || ' minutes')::interval)`,
      [user.userId, id, domainOf(id), correct, String(minutesAgo)],
    );
  /** What this device remembers of that row: synced, with the device clock's time. */
  const skewedRow = async (id: string, hours: number): Promise<QuestionAttempt> => {
    const server = (await serverAttempts(user)).find((r) => r.questionId === id)!;
    return {
      questionId: id,
      domain: domainOf(id)!,
      correct: server.correct,
      attemptedAt: new Date(Date.parse(server.attemptedAt as string) + hours * 3_600_000).toISOString(),
      optionId: server.correct ? rightOf(id) : wrongOf(id),
      synced: true,
    };
  };

  for (const [label, hours] of [
    ["ahead", 3],
    ["behind", -3],
  ] as const) {
    ok()(
      `a device clock hours ${label}, with older synced rows from the old path: after answer, replay and resume the progress equals the server's`,
      async () => {
        const a = mount(user, { filter: "all", domainId: null });
        await settle(a.session);
        const one = cardOf(a.session).id;
        // The old path answered these before: the server holds the rows, this device holds them with its own clock.
        await seedServer(one, true, 10);
        // Two more questions for the old path, chosen outside the first ten of this session's order.
        const early = new Set(
          (
            await live().api(
              user,
              "GET",
              `/api/practice-sessions/results?sessionId=${a.session.snapshot.value!.sessionId}&limit=10`,
            )
          ).body.items.map((i: { questionId: string }) => i.questionId),
        );
        const rest = BANK.filter((q) => !early.has(q.id)).map((q) => q.id);
        const other = rest[0];
        await seedServer(other, true, 10);
        const unsyncedId = rest[1];
        saveRawAttempts([
          await skewedRow(one, hours),
          await skewedRow(other, hours),
          // An answer that exists only on this device: it must still backfill.
          {
            questionId: unsyncedId,
            domain: domainOf(unsyncedId)!,
            correct: true,
            attemptedAt: new Date(Date.now() - 1000).toISOString(),
            optionId: rightOf(unsyncedId),
            synced: false,
          },
        ]);

        // After the answer: the server's latest for `one` is "wrong"; the skewed row says "correct".
        await answer(a.session, "wrong");
        await progressMatchesServer(user);

        // Replay: the next answer's response is lost, the retry replays it. Its question also has a skewed row.
        a.session.next();
        await settle(a.session);
        const two = cardOf(a.session).id;
        await seedServer(two, true, 10);
        saveRawAttempts([...getStoredAttempts(), await skewedRow(two, hours)]);
        live().intercept = async (call) => (call.path.endsWith("/submit") ? { drop: true } : undefined);
        await answer(a.session, "wrong");
        live().intercept = undefined;
        a.session.retry();
        await settle(a.session);
        expect(a.session.unconfirmed.value).toBe(false);

        // Resume: a reload of the page.
        a.scope.stop();
        const b = mount(user, { filter: "all", domainId: null });
        await settle(b.session);
        await vi.waitFor(async () => progressMatchesServer(user), { timeout: 10_000 });

        const ids = getStoredAttempts().map((r) => `${r.questionId}@${r.attemptedAt}`);
        expect(new Set(ids).size).toBe(ids.length);
        // The two session answers never went through /api/attempts; the unsynced row did, once, as before.
        // The backfill may still be in flight when the synced rows already match: wait for it, then count.
        await vi.waitFor(
          () => expect(postedToAttempts().map((c) => c.body.questionId)).toEqual([unsyncedId]),
          {
            timeout: 10_000,
          },
        );
        const bundle = BANK.map((q) => ({ id: q.id, domain: q.domain }));
        const stats = calculateProgressStats(bundle, getStoredAttempts());
        expect(stats.totalMistakes).toBe(2); // `one` and `two`, answered wrongly through the session
        if (hours > 0)
          expect(getStoredAttempts().filter((r) => r.superseded).length).toBeGreaterThanOrEqual(2);
        else expect(getStoredAttempts().some((r) => r.superseded)).toBe(false);
      },
    );
  }

  ok()(
    "a clock ahead and an answer given on another device: the next resume shows the server's latest",
    async () => {
      // Another device (the API) starts a session of every question and answers its first one wrongly.
      const started = await live().api(user, "POST", "/api/practice-sessions/start", {
        idempotencyKey: crypto.randomUUID(),
        courseId: COURSE,
        filter: "all",
        size: 50,
      });
      const snap = started.body.snapshot;
      const q0 = snap.currentItem.questionId as string;
      await live().api(user, "POST", "/api/practice-sessions/submit", {
        sessionId: snap.sessionId,
        expectedSessionVersion: snap.sessionVersion,
        questionId: q0,
        questionRevision: snap.currentItem.questionRevision,
        action: "answer",
        optionId: wrongOf(q0),
        idempotencyKey: crypto.randomUUID(),
      });
      // An older answer from the old path, which this device remembers as correct, three hours in the future.
      await seedServer(q0, true, 10);
      const server = await serverAttempts(user);
      expect(server.find((a) => a.questionId === q0)!.correct).toBe(false);
      saveRawAttempts([{ ...(await skewedRow(q0, 3)), correct: true, optionId: rightOf(q0) }]);

      // Plain app sync (the old path) is unchanged: the skewed row still hides the server's newer answer.
      await syncFromServer();
      expect(getStoredAttempts().filter((a) => !a.superseded)).toHaveLength(1);
      // The practice screen's resume reconciles it.
      const a = mount(user, { filter: "all", domainId: null });
      await settle(a.session);
      await vi.waitFor(async () => progressMatchesServer(user), { timeout: 10_000 });
      const rows = getStoredAttempts();
      expect(rows.find((r) => r.superseded)?.questionId).toBe(q0);
      expect(rows.filter((r) => !r.superseded && r.questionId === q0)).toHaveLength(1);
    },
  );

  ok()("a conflict snapshot brings the other device's answer into progress at once", async () => {
    const a = mount(user, { filter: "all", domainId: null });
    await settle(a.session);
    const snap = a.session.snapshot.value!;
    const q = cardOf(a.session).id;
    // Another device answers the current question first.
    const other = await live().api(user, "POST", "/api/practice-sessions/submit", {
      sessionId: snap.sessionId,
      expectedSessionVersion: snap.sessionVersion,
      questionId: q,
      questionRevision: snap.currentItem!.questionRevision,
      action: "answer",
      optionId: wrongOf(q),
      idempotencyKey: crypto.randomUUID(),
    });
    expect(other.status).toBe(200);
    // This screen still shows that question: its answer meets the conflict and the session moves on.
    await answer(a.session, "right");
    await settle(a.session);
    expect(cardOf(a.session).id).not.toBe(q);
    await vi.waitFor(async () => progressMatchesServer(user), { timeout: 10_000 });
    expect(getStoredAttempts().some((r) => r.questionId === q && r.correct === false)).toBe(true);
  });

  ok()("a finished-session snapshot brings the other device's answer into progress at once", async () => {
    const a = mount(user, { filter: "all", domainId: null });
    await settle(a.session);
    const snap = a.session.snapshot.value!;
    const q = cardOf(a.session).id;
    // Another device answers the current question and then ends the session.
    const other = await live().api(user, "POST", "/api/practice-sessions/submit", {
      sessionId: snap.sessionId,
      expectedSessionVersion: snap.sessionVersion,
      questionId: q,
      questionRevision: snap.currentItem!.questionRevision,
      action: "answer",
      optionId: wrongOf(q),
      idempotencyKey: crypto.randomUUID(),
    });
    expect(other.status).toBe(200);
    const after = other.body.snapshot;
    expect(
      (
        await live().api(user, "POST", "/api/practice-sessions/finish", {
          sessionId: after.sessionId,
          expectedSessionVersion: after.sessionVersion,
        })
      ).status,
    ).toBe(200);
    // This screen still shows the question: its answer meets "session finished".
    await answer(a.session, "right");
    await vi.waitFor(() => expect(a.session.phase.value).toBe("terminal"), { timeout: 10_000 });
    await vi.waitFor(async () => progressMatchesServer(user), { timeout: 10_000 });
    expect(getStoredAttempts().some((r) => r.questionId === q && r.correct === false)).toBe(true);
  });

  ok()(
    "reopening a finished session that another device ended brings its answers into progress",
    async () => {
      const a = mount(user, { filter: "all", domainId: null });
      await settle(a.session);
      const snap = a.session.snapshot.value!;
      const q = cardOf(a.session).id;
      a.scope.stop(); // the learner leaves practice; the session stays remembered
      const other = await live().api(user, "POST", "/api/practice-sessions/submit", {
        sessionId: snap.sessionId,
        expectedSessionVersion: snap.sessionVersion,
        questionId: q,
        questionRevision: snap.currentItem!.questionRevision,
        action: "answer",
        optionId: wrongOf(q),
        idempotencyKey: crypto.randomUUID(),
      });
      expect(other.status).toBe(200);
      const after = other.body.snapshot;
      expect(
        (
          await live().api(user, "POST", "/api/practice-sessions/finish", {
            sessionId: after.sessionId,
            expectedSessionVersion: after.sessionVersion,
          })
        ).status,
      ).toBe(200);
      // The learner returns: the course has no active session, the remembered one is finished.
      const b = mount(user, { filter: "all", domainId: null });
      await vi.waitFor(() => expect(b.session.phase.value).toBe("terminal"), { timeout: 10_000 });
      await vi.waitFor(async () => progressMatchesServer(user), { timeout: 10_000 });
      expect(getStoredAttempts().some((r) => r.questionId === q && r.correct === false)).toBe(true);
    },
  );

  ok()("a replayed answer reconciles a skewed row at once, not only at the next resume", async () => {
    const a = mount(user, { filter: "all", domainId: null });
    await settle(a.session);
    const one = cardOf(a.session).id;
    await seedServer(one, true, 10);
    // The old path's row for this question, stamped by a clock three hours ahead, says "correct".
    saveRawAttempts([await skewedRow(one, 3)]);
    live().intercept = async (call) => (call.path.endsWith("/submit") ? { drop: true } : undefined);
    await answer(a.session, "wrong");
    live().intercept = undefined;
    a.session.retry();
    await settle(a.session);
    expect(a.session.unconfirmed.value).toBe(false);
    // No remount and no resume: the replay itself brings progress to the server's.
    await vi.waitFor(async () => progressMatchesServer(user), { timeout: 10_000 });
    expect(
      getStoredAttempts()
        .filter((r) => r.superseded)
        .map((r) => r.questionId),
    ).toEqual([one]);
  });
});

describe("T4: an answer against a finish, a double finish, retries out of order", () => {
  /** What a second tab would do: finish the session over the API. */
  const finishElsewhere = (snap: { sessionId: string; sessionVersion: number }) =>
    live().api(user, "POST", "/api/practice-sessions/finish", {
      sessionId: snap.sessionId,
      expectedSessionVersion: snap.sessionVersion,
    });

  ok()("an answer after the session was finished elsewhere: the terminal view, nothing written", async () => {
    const a = mount(user);
    await settle(a.session);
    const snap = a.session.snapshot.value!;
    expect((await finishElsewhere(snap)).status).toBe(200);
    await answer(a.session, "right");
    expect(a.session.phase.value).toBe("terminal");
    expect(a.session.snapshot.value!.status).toBe("finished");
    expect(a.session.snapshot.value!.finishedReason).toBe("ended_by_learner");
    expect(await dbAttempts(user)).toEqual([]);
    expect(a.session.current.value).toBeUndefined();
  });

  ok()("an answer racing a finish: exactly one wins, and the screen says which", async () => {
    const a = mount(user);
    await settle(a.session);
    const snap = a.session.snapshot.value!;
    const first = cardOf(a.session).id;
    a.session.selectOption(rightOf(first));
    const fin = finishElsewhere(snap);
    await Promise.all([fin, settle(a.session)]);
    if (a.session.unconfirmed.value) {
      a.session.retry();
      await settle(a.session);
    }
    const rows = await dbAttempts(user);
    const [stored] = await dbSessions(user);
    const finishStatus = (await fin).status;
    if (rows.length === 1) {
      // The answer won: its feedback is shown, the finish was refused as a stale version, the session lives on.
      expect(finishStatus).toBe(409);
      expect(stored.status).toBe("active");
      expect(a.session.phase.value).toBe("ready");
      expect(a.session.firstCorrect.value).toBe(true);
    } else {
      // The finish won: the answer wrote nothing and the screen is the terminal view.
      expect(rows).toEqual([]);
      expect(finishStatus).toBe(200);
      expect(stored.status).toBe("finished");
      expect(a.session.phase.value).toBe("terminal");
    }
  });

  ok()("a second finish changes nothing: the same terminal snapshot and the same stored score", async () => {
    const a = mount(user);
    await settle(a.session);
    await answerAndNext(a.session, "right");
    const snap = a.session.snapshot.value!;
    const one = await finishElsewhere(snap);
    expect(one.status).toBe(200);
    const before = await live().sql(`SELECT * FROM academy_session WHERE user_id = $1`, [user.userId]);
    const two = await finishElsewhere(snap);
    expect(two.status).toBe(409);
    expect(two.body.error).toBe("session_finished");
    expect(two.body.snapshot).toEqual(one.body.snapshot);
    expect(await live().sql(`SELECT * FROM academy_session WHERE user_id = $1`, [user.userId])).toEqual(
      before,
    );
  });

  ok()(
    "a retry that arrives after the session moved on gets its recorded feedback and writes nothing more",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const first = cardOf(a.session).id;
      live().intercept = async (call) => (call.path.endsWith("/submit") ? { drop: true } : undefined);
      await answer(a.session, "right");
      expect(a.session.unconfirmed.value).toBe(true);
      live().intercept = undefined;

      // Meanwhile another tab continued the session and answered the next question.
      const b = mount(user);
      await settle(b.session);
      const second = cardOf(b.session).id;
      expect(second).not.toBe(first);
      await answer(b.session, "wrong");
      expect(await dbAttempts(user)).toHaveLength(2);

      a.session.retry();
      await settle(a.session);
      expect(await dbAttempts(user)).toHaveLength(2);
      expect(a.session.unconfirmed.value).toBe(false);
      expect(a.session.firstCorrect.value).toBe(true);
      expect(a.session.snapshot.value!.counts.answered).toBe(2);
      // From the feedback it moves on to where the session really is: after both answers.
      a.session.next();
      await settle(a.session);
      expect(a.session.snapshot.value!.counts.answered).toBe(2);
      expect(cardOf(a.session).id).not.toBe(first);
      expect(cardOf(a.session).id).not.toBe(second);
      const ids = getStoredAttempts().map((r) => `${r.questionId}@${r.attemptedAt}`);
      expect(new Set(ids).size).toBe(ids.length);
    },
  );
});

describe("T5: expiry, a replacement from another tab, changed and withdrawn content", () => {
  ok()("a read after expires_at reports an expired session and never resumes it", async () => {
    const a = mount(user);
    await settle(a.session);
    const id = a.session.snapshot.value!.sessionId;
    a.scope.stop();
    await live().sql(`UPDATE academy_session SET expires_at = now() - interval '1 minute' WHERE id = $1`, [
      id,
    ]);

    live().calls.length = 0;
    const b = mount(user);
    await settle(b.session);
    expect(b.session.phase.value).toBe("terminal");
    expect(b.session.snapshot.value!.finishedReason).toBe("expired");
    expect(b.session.current.value).toBeUndefined();
    expect(sessionCalls().filter((c) => c.path.endsWith("/start"))).toEqual([]);
  });

  ok()("an answer on a session that expired meanwhile: terminal, nothing written", async () => {
    const a = mount(user);
    await settle(a.session);
    await live().sql(
      `UPDATE academy_session SET expires_at = now() - interval '1 minute' WHERE user_id = $1`,
      [user.userId],
    );
    await answer(a.session, "right");
    expect(a.session.phase.value).toBe("terminal");
    expect(a.session.snapshot.value!.finishedReason).toBe("expired");
    expect(await dbAttempts(user)).toEqual([]);
  });

  ok()(
    "a session replaced from another tab: terminal with 'replaced', and one read by course opens the current one",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const old = a.session.snapshot.value!;
      // The other tab replaces it with a domain session.
      const other = await live().api(user, "POST", "/api/practice-sessions/start", {
        idempotencyKey: crypto.randomUUID(),
        courseId: COURSE,
        filter: "all",
        size: 5,
        domainId: "domain-2",
        replace: { sessionId: old.sessionId, expectedSessionVersion: old.sessionVersion },
      });
      expect(other.status).toBe(200);

      await answer(a.session, "right");
      expect(a.session.phase.value).toBe("terminal");
      expect(a.session.snapshot.value!.finishedReason).toBe("replaced");
      expect(await dbAttempts(user)).toEqual([]);

      live().calls.length = 0;
      a.session.openCurrent();
      await settle(a.session);
      expect(a.session.snapshot.value!.sessionId).toBe(other.body.snapshot.sessionId);
      expect(a.session.snapshot.value!.sessionId).not.toBe(old.sessionId);
      // It is the other tab's session, whose selection differs from this page's: the replace notice, not a resume.
      expect(a.session.phase.value).toBe("replace");
      expect(sessionCalls().filter((c) => c.path.endsWith("/start"))).toEqual([]);
    },
  );

  ok()("the current question changed: refused, nothing written, the next question is shown", async () => {
    const a = mount(user);
    await settle(a.session);
    const first = cardOf(a.session).id;
    const id = a.session.snapshot.value!.sessionId;
    await live().sql(
      `UPDATE academy_session_item SET content_mac = repeat('0', 64) WHERE session_id = $1 AND position = 0`,
      [id],
    );
    await answer(a.session, "right");
    expect(await dbAttempts(user)).toEqual([]);
    expect(a.session.notice.value).toBe("question_changed");
    expect(a.session.phase.value).toBe("ready");
    expect(cardOf(a.session).id).not.toBe(first);
    expect(a.session.revealed.value.size).toBe(0);
  });

  ok()(
    "every remaining question withdrawn: blocked, end session or replace, never an empty screen",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const id = a.session.snapshot.value!.sessionId;
      await live().sql(
        `UPDATE academy_session_item SET content_mac = repeat('0', 64) WHERE session_id = $1`,
        [id],
      );
      await answer(a.session, "right");
      expect(await dbAttempts(user)).toEqual([]);
      expect(a.session.phase.value).toBe("blocked");
      expect(a.session.current.value).toBeUndefined();

      a.session.endSession();
      await settle(a.session);
      expect(a.session.phase.value).toBe("terminal");
      expect(a.session.snapshot.value!.finishedReason).toBe("content_unavailable");
    },
  );
});

describe("T6: clear history, account deletion and account switch", () => {
  ok()(
    "history cleared from another device: not_found, no recreated row, nothing started silently",
    async () => {
      const a = mount(user);
      await settle(a.session);
      await answerAndNext(a.session, "right");
      expect(await dbAttempts(user)).toHaveLength(1);
      expect((await live().api(user, "DELETE", "/api/attempts")).status).toBe(200);
      expect(await dbSessions(user)).toEqual([]);

      live().calls.length = 0;
      await answer(a.session, "right");
      expect(a.session.phase.value).toBe("gone");
      expect(a.session.current.value).toBeUndefined();
      expect(a.session.snapshot.value).toBeNull();
      expect(await dbAttempts(user)).toEqual([]);
      expect(await dbSessions(user)).toEqual([]);
      expect(getItem(practiceSessionRefKey(user.userId, COURSE))).toBeNull();
      // Nothing was recreated or re-sent: one refused submit, no start, nothing to /api/attempts.
      expect(sessionCalls().map((c) => `${c.method} ${c.path}`)).toEqual([
        "POST /api/practice-sessions/submit",
      ]);
      expect(postedToAttempts()).toEqual([]);

      // A new session is the learner's explicit choice.
      a.session.startNext();
      await settle(a.session);
      expect(a.session.phase.value).toBe("ready");
      expect(await dbAttempts(user)).toEqual([]);
    },
  );

  ok()(
    "history cleared in this browser: the screen starts over from the server, the old session is not applied",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const old = a.session.snapshot.value!.sessionId;
      await answerAndNext(a.session, "right");
      live().intercept = async (call) => (call.path.endsWith("/submit") ? { drop: true } : undefined);
      await answer(a.session, "right");
      live().intercept = undefined;
      expect(a.session.unconfirmed.value).toBe(true);

      await clearProgress();
      await settle(a.session);
      expect(a.session.snapshot.value!.sessionId).not.toBe(old);
      expect(a.session.unconfirmed.value).toBe(false);
      expect(await dbAttempts(user)).toEqual([]);
      expect(getStoredAttempts()).toEqual([]);
    },
  );

  ok()(
    "account deleted from another device: the next call is refused, the content is removed, nothing is recreated",
    async () => {
      const a = mount(user);
      await settle(a.session);
      await answerAndNext(a.session, "right");
      expect((await live().api(user, "DELETE", "/api/account")).status).toBe(200);

      live().calls.length = 0;
      await answer(a.session, "right");
      expect(a.session.phase.value).toBe("signed_out");
      expect(a.session.snapshot.value).toBeNull();
      expect(a.session.current.value).toBeUndefined();
      expect(await live().sql(`SELECT 1 FROM attempts WHERE user_id = $1`, [user.userId])).toEqual([]);
      expect(await live().sql(`SELECT 1 FROM academy_session WHERE user_id = $1`, [user.userId])).toEqual([]);
      expect(postedToAttempts()).toEqual([]);
    },
  );

  ok()(
    "sign-out and an account switch while a write is in flight show and record nothing of the other owner",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const mine = a.session.snapshot.value!.sessionId;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      live().intercept = async (call) => {
        if (call.path.endsWith("/submit")) await gate;
        return undefined;
      };
      a.session.selectOption(rightOf(cardOf(a.session).id));

      // The browser signs out and another learner signs in.
      setSyncEnabled(false);
      setProgressOwner(null);
      const other = await live().makeUser("t709-other");
      live().as(other);
      setProgressOwner(other.userId);
      setSyncEnabled(true);
      release();
      await new Promise((r) => setTimeout(r, 300));

      // The answer landed on the server for its owner; this browser shows and logs none of it for the new one.
      expect(await dbAttempts(user)).toHaveLength(1);
      expect(getStoredAttempts()).toEqual([]);
      const b = mount(other);
      await settle(b.session);
      expect(b.session.snapshot.value!.sessionId).not.toBe(mine);
      expect(b.session.snapshot.value!.counts.answered).toBe(0);
      expect(getItem(practiceSessionRefKey(other.userId, COURSE))).toBe(b.session.snapshot.value!.sessionId);
      // The first learner's reference is theirs alone: another account's controller never reads it.
      expect(getItem(practiceSessionRefKey(user.userId, COURSE))).toBe(mine);
      expect(await dbAttempts(other)).toEqual([]);
    },
  );
});

describe("T7: a failed read or write is never finished, zero or empty", () => {
  type Verdict = Awaited<ReturnType<Intercept>>;
  const failures: Array<[string, Verdict]> = [
    ["a network failure", { fail: true }],
    ["a 503", { respond: { status: 503, body: { error: "temporarily_unavailable" } } }],
    ["a 500", { respond: { status: 500, body: { error: "Internal Server Error" } } }],
    ["a body that is not JSON", { respond: { status: 200, raw: "<html>" } }],
    ["a body that is not a snapshot", { respond: { status: 200, body: { snapshot: { status: "active" } } } }],
  ];
  for (const [label, verdict] of failures) {
    ok()(
      `the first read fails with ${label}: an error with a retry; no local queue, no post to /api/attempts`,
      async () => {
        let failing = true;
        live().intercept = async (call) =>
          failing && call.path.startsWith("/api/practice-sessions") ? (verdict as Verdict) : undefined;
        const a = mount(user);
        await settle(a.session);
        expect(a.session.phase.value).toBe("error");
        expect(a.session.current.value).toBeUndefined();
        expect(a.session.snapshot.value).toBeNull();
        expect(a.session.total.value).toBe(0);
        expect(a.session.attempted.value).toBe(0);
        expect(postedToAttempts()).toEqual([]);
        expect(await dbSessions(user)).toEqual([]);

        failing = false;
        a.session.retry();
        await settle(a.session);
        expect(a.session.phase.value).toBe("ready");
        expect(a.session.total.value).toBe(50);
        expect(postedToAttempts()).toEqual([]);
      },
    );
  }

  for (const [label, verdict] of failures) {
    ok()(
      `an answer fails with ${label}: the screen stays, nothing is shown as answered, retry with the same key`,
      async () => {
        const a = mount(user);
        await settle(a.session);
        const first = cardOf(a.session).id;
        live().intercept = async (call) => (call.path.endsWith("/submit") ? (verdict as Verdict) : undefined);
        await answer(a.session, "right");
        expect(a.session.phase.value).toBe("ready");
        expect(a.session.unconfirmed.value).toBe(true);
        expect(a.session.revealed.value.size).toBe(0);
        expect(cardOf(a.session).id).toBe(first);
        expect(getStoredAttempts()).toEqual([]);
        expect(postedToAttempts()).toEqual([]);

        live().intercept = undefined;
        a.session.retry();
        await settle(a.session);
        const submits = live().calls.filter((c) => c.path.endsWith("/submit"));
        expect(submits[1].body).toEqual(submits[0].body);
        expect(a.session.unconfirmed.value).toBe(false);
        expect(a.session.firstCorrect.value).toBe(true);
        expect(await dbAttempts(user)).toHaveLength(1);
        expect(postedToAttempts()).toEqual([]);
      },
    );
  }

  ok()("an unreadable store (a 503 on every read) never renders finished or zero progress", async () => {
    live().intercept = async (call) =>
      call.path.startsWith("/api/practice-sessions")
        ? { respond: { status: 503, body: { error: "temporarily_unavailable" } } }
        : undefined;
    const a = mount(user);
    await settle(a.session);
    expect(a.session.phase.value).toBe("error");
    for (let i = 0; i < 3; i++) {
      a.session.retry();
      await settle(a.session);
      expect(a.session.phase.value).toBe("error");
    }
    expect(a.session.snapshot.value).toBeNull();
  });
});

describe("T9: domain and course isolation, A6-D2 sessions of 50 and 'start next', the daily ceiling, A6-D8", () => {
  ok()("a domain page starts a domain session; another course never sees it", async () => {
    const a = mount(user, { filter: "remaining", domainId: "domain-2" });
    await settle(a.session);
    expect(a.session.snapshot.value!.domainId).toBe("domain-2");
    expect(a.session.total.value).toBe(5);
    for (let i = 0; i < 5; i++) {
      expect(BANK.find((q) => q.id === cardOf(a.session).id)!.domain).toBe("domain-2");
      await answerAndNext(a.session, "right");
    }
    expect(a.session.phase.value).toBe("terminal");

    // Another course has its own (here: no) session, and the first one's session is untouched by it.
    const other = mount(user, { filter: "remaining", domainId: null }, "course-two");
    await settle(other.session);
    expect(other.session.phase.value).toBe("empty");
    expect(other.session.snapshot.value).toBeNull();
    expect((await dbSessions(user)).map((s) => s.status)).toEqual(["finished"]);
  });

  ok()(
    "remaining sessions of 50, then 'start next': solved questions never reappear, fewer than 50 give a smaller session, none gives the empty state",
    async () => {
      const a = mount(user);
      await settle(a.session);
      expect(a.session.total.value).toBe(50);
      const first = new Set<string>();
      for (let i = 0; i < 50; i++) {
        first.add(cardOf(a.session).id);
        await answerAndNext(a.session, "right");
      }
      expect(a.session.phase.value).toBe("terminal");
      expect(first.size).toBe(50);
      expect(a.session.snapshot.value!.finishedReason).toBe("completed");

      a.session.startNext();
      await settle(a.session);
      expect(a.session.phase.value).toBe("ready");
      expect(a.session.total.value).toBe(10);
      const second: string[] = [];
      for (let i = 0; i < 10; i++) {
        second.push(cardOf(a.session).id);
        await answerAndNext(a.session, "right");
      }
      expect(second.filter((id) => first.has(id))).toEqual([]);
      expect(new Set([...first, ...second]).size).toBe(60);

      a.session.startNext();
      await settle(a.session);
      expect(a.session.phase.value).toBe("empty");
      expect(a.session.current.value).toBeUndefined();
      expect(postedToAttempts()).toEqual([]);
    },
    60_000,
  );

  ok()("a start that is a plain remaining start of 50 is what the web sends", async () => {
    const a = mount(user);
    await settle(a.session);
    const start = sessionCalls().find((c) => c.path.endsWith("/start"))!;
    expect(start.body).toMatchObject({ courseId: COURSE, filter: "remaining", size: 50, mode: "practice" });
    expect(start.body.replace).toBeUndefined();
    expect(sessionCalls()[0]).toMatchObject({ method: "GET" });
    expect(sessionCalls()[0].path).toContain(`courseId=${COURSE}`);
  });

  ok()("the daily ceiling of A4 D12: a start past it is the limit state, not an error loop", async () => {
    await live().sql(
      `INSERT INTO academy_session_quota (user_id, day, channel, sessions, items) VALUES ($1, (now() AT TIME ZONE 'utc')::date, 'web', 40, 0)`,
      [user.userId],
    );
    const a = mount(user);
    await settle(a.session);
    expect(a.session.phase.value).toBe("limit");
    expect(a.session.notice.value).toBe("daily_limit");
    expect(a.session.snapshot.value).toBeNull();
    expect(await dbSessions(user)).toEqual([]);
    expect(sessionCalls().filter((c) => c.path.endsWith("/start"))).toHaveLength(1);
  });

  ok()(
    "A6-D8: another filter or domain while a session is active shows the replace notice; cancelling changes nothing",
    async () => {
      const a = mount(user);
      await settle(a.session);
      await answerAndNext(a.session, "right");
      const before = a.session.snapshot.value!;
      const shownBefore = cardOf(a.session).id;
      a.scope.stop();

      live().calls.length = 0;
      const b = mount(user, { filter: "remaining", domainId: "domain-2" });
      await settle(b.session);
      expect(b.session.phase.value).toBe("replace");
      expect(b.session.replaceTarget.value!.sessionId).toBe(before.sessionId);
      expect(b.session.current.value).toBeUndefined();
      // Nothing was started or ended by showing the notice.
      expect(sessionCalls().filter((c) => c.method === "POST")).toEqual([]);

      b.session.keepActive();
      expect(b.session.phase.value).toBe("ready");
      expect(b.session.snapshot.value).toEqual(before);
      expect(cardOf(b.session).id).toBe(shownBefore);
      expect(sessionCalls().filter((c) => c.method === "POST")).toEqual([]);
      expect((await dbSessions(user)).map((s) => s.status)).toEqual(["active"]);

      // The page asks again (a reload): confirming replaces, and the old session ends as replaced.
      b.scope.stop();
      const c = mount(user, { filter: "remaining", domainId: "domain-2" });
      await settle(c.session);
      expect(c.session.phase.value).toBe("replace");
      c.session.confirmReplace();
      await settle(c.session);
      expect(c.session.phase.value).toBe("ready");
      expect(c.session.snapshot.value!.domainId).toBe("domain-2");
      expect(c.session.snapshot.value!.sessionId).not.toBe(before.sessionId);
      expect(await dbSessions(user)).toEqual([
        expect.objectContaining({ status: "finished", finished_reason: "replaced" }),
        expect.objectContaining({ status: "active" }),
      ]);
      const start = sessionCalls().find((x) => x.path.endsWith("/start"))!;
      expect(start.body.replace).toEqual({
        sessionId: before.sessionId,
        expectedSessionVersion: before.sessionVersion,
      });
    },
  );

  ok()(
    "a session of the 'all' filter and an 'all' page are the same selection: no replace notice",
    async () => {
      const a = mount(user, { filter: "all", domainId: null });
      await settle(a.session);
      expect(a.session.snapshot.value!.filter).toBe("all");
      a.scope.stop();
      const b = mount(user, { filter: "all", domainId: null });
      await settle(b.session);
      expect(b.session.phase.value).toBe("ready");
    },
  );
});

describe("the device log after a recorded answer", () => {
  ok()("the old path is untouched: recordAttempt still posts, a session answer does not", async () => {
    const a = mount(user);
    await settle(a.session);
    await answer(a.session, "right");
    expect(postedToAttempts()).toEqual([]);
    const q = BANK[59].id;
    recordAttempt(q, domainOf(q)!, true, rightOf(q));
    await vi.waitFor(() => expect(postedToAttempts()).toHaveLength(1));
    expect(postedToAttempts()[0].body).toEqual({ questionId: q, optionId: rightOf(q) });
  });
});

describe("exact progress: two tabs and a reload read the same session, position and option order", () => {
  /** The fields of "exact progress" (design.md): session, version, counts, position, question, revision, option order. */
  const exact = (snap: ServerPracticeSession["snapshot"]["value"]) => ({
    sessionId: snap!.sessionId,
    sessionVersion: snap!.sessionVersion,
    counts: snap!.counts,
    position: snap!.currentItem!.position,
    questionId: snap!.currentItem!.questionId,
    questionRevision: snap!.currentItem!.questionRevision,
    optionOrder: snap!.currentItem!.options.map((o) => o.id),
    optionText: snap!.currentItem!.options.map((o) => o.text),
  });

  ok()(
    "a second tab, a reload and the API agree after answers, and the order is the server's, not the bank's",
    async () => {
      const a = mount(user);
      await settle(a.session);
      await answerAndNext(a.session, "right");
      await answerAndNext(a.session, "wrong");

      const b = mount(user);
      await settle(b.session);
      a.scope.stop(); // the first tab is reloaded
      const c = mount(user);
      await settle(c.session);

      const api = (
        await live().api(user, "GET", `/api/practice-sessions/session?courseId=${COURSE}&mode=practice`)
      ).body.snapshot;
      const fromApi = {
        sessionId: api.sessionId,
        sessionVersion: api.sessionVersion,
        counts: api.counts,
        position: api.currentItem.position,
        questionId: api.currentItem.questionId,
        questionRevision: api.currentItem.questionRevision,
        optionOrder: api.currentItem.options.map((o: { id: string }) => o.id),
        optionText: api.currentItem.options.map((o: { text: string }) => o.text),
      };
      const mine = exact(b.session.snapshot.value);
      expect(mine).toEqual(fromApi);
      expect(exact(c.session.snapshot.value)).toEqual(mine);
      expect(mine.position).toBe(2);
      expect(mine.counts.answered).toBe(2);
      expect(mine.questionRevision).toBeTruthy();
      expect([...mine.optionOrder].sort()).toEqual(KEYS);
      // What the screen shows is that order.
      expect(cardOf(c.session).options.map((o) => o.id)).toEqual(mine.optionOrder);
      expect(cardOf(b.session).options.map((o) => o.id)).toEqual(mine.optionOrder);
    },
  );
});

describe("an answer in flight when the history is cleared in this browser", () => {
  ok()(
    "the committed answer is not logged on this device afterwards, and the screen restarts on a new session",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const oldSession = a.session.snapshot.value!.sessionId;
      const first = cardOf(a.session).id;

      // The server records the answer; its response is still on the way.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      live().intercept = async (call) => (call.path.endsWith("/submit") ? { hold: gate } : undefined);
      a.session.selectOption(rightOf(first));
      await vi.waitFor(async () => expect(await dbAttempts(user)).toHaveLength(1), { timeout: 10_000 });
      live().intercept = undefined;

      // The learner clears the history in this browser: the server erases the attempts and the sessions.
      const { serverCleared } = await clearProgress();
      expect(serverCleared).toBe(true);
      expect(await dbAttempts(user)).toEqual([]);

      release();
      await vi.waitFor(
        () => {
          expect(a.session.busy.value).toBe(false);
          expect(a.session.phase.value).toBe("ready");
          expect(a.session.snapshot.value!.sessionId).not.toBe(oldSession);
        },
        { timeout: 20_000, interval: 10 },
      );
      // The late response was not applied: no row for an attempt that no longer exists on the server.
      expect(getStoredAttempts()).toEqual([]);
      expect(await dbAttempts(user)).toEqual([]);
      expect(postedToAttempts()).toEqual([]);
    },
  );
});

describe("a start that resumes a session of another selection", () => {
  ok()("offers the replacement instead of silently opening the other selection", async () => {
    const a = mount(user);
    await settle(a.session);
    a.session.endSession();
    await vi.waitFor(() => expect(a.session.phase.value).toBe("terminal"), { timeout: 10_000 });
    // Another device starts a session of every question (filter "all") while this screen shows the end.
    const other = await live().api(user, "POST", "/api/practice-sessions/start", {
      idempotencyKey: crypto.randomUUID(),
      courseId: COURSE,
      filter: "all",
      size: 50,
    });
    expect(other.status).toBeLessThan(300);
    // "Start next" of the page's own selection (remaining): the server returns the existing active session.
    a.session.startNext();
    await vi.waitFor(() => expect(a.session.phase.value).toBe("replace"), { timeout: 10_000 });
    expect(a.session.replaceTarget.value!.filter).toBe("all");
    expect(a.session.replaceTarget.value!.sessionId).toBe(other.body.snapshot.sessionId);
  });
});

describe("a start that resumes a session already answered on another device", () => {
  ok()("brings those answers into progress at once", async () => {
    const a = mount(user);
    await settle(a.session);
    a.session.endSession();
    await vi.waitFor(() => expect(a.session.phase.value).toBe("terminal"), { timeout: 10_000 });
    // Another device starts a session of the page's own selection and answers its first question.
    const other = await live().api(user, "POST", "/api/practice-sessions/start", {
      idempotencyKey: crypto.randomUUID(),
      courseId: COURSE,
      filter: "remaining",
      size: 50,
    });
    const snap = other.body.snapshot;
    const q = snap.currentItem.questionId as string;
    expect(
      (
        await live().api(user, "POST", "/api/practice-sessions/submit", {
          sessionId: snap.sessionId,
          expectedSessionVersion: snap.sessionVersion,
          questionId: q,
          questionRevision: snap.currentItem.questionRevision,
          action: "answer",
          optionId: wrongOf(q),
          idempotencyKey: crypto.randomUUID(),
        })
      ).status,
    ).toBe(200);
    a.session.startNext();
    await vi.waitFor(() => expect(a.session.phase.value).toBe("ready"), { timeout: 10_000 });
    expect(a.session.snapshot.value!.sessionId).toBe(snap.sessionId);
    await vi.waitFor(async () => progressMatchesServer(user), { timeout: 10_000 });
    expect(getStoredAttempts().some((r) => r.questionId === q && r.correct === false)).toBe(true);
  });
});

describe("a replace that meets a newer version of the session it replaces", () => {
  ok()("offers the replacement again against the new version", async () => {
    const started = await live().api(user, "POST", "/api/practice-sessions/start", {
      idempotencyKey: crypto.randomUUID(),
      courseId: COURSE,
      filter: "all",
      size: 50,
    });
    const snap = started.body.snapshot;
    const c = mount(user, { filter: "remaining", domainId: "domain-2" });
    await settle(c.session);
    expect(c.session.phase.value).toBe("replace");
    // Another tab answers in the active session: its version moves while the notice is on screen.
    const q = snap.currentItem.questionId as string;
    expect(
      (
        await live().api(user, "POST", "/api/practice-sessions/submit", {
          sessionId: snap.sessionId,
          expectedSessionVersion: snap.sessionVersion,
          questionId: q,
          questionRevision: snap.currentItem.questionRevision,
          action: "answer",
          optionId: wrongOf(q),
          idempotencyKey: crypto.randomUUID(),
        })
      ).status,
    ).toBe(200);
    c.session.confirmReplace();
    await settle(c.session);
    // The replace was refused as a conflict: the notice is back, against the new version, nothing was replaced.
    expect(c.session.phase.value).toBe("replace");
    expect(c.session.replaceTarget.value!.sessionVersion).toBeGreaterThan(snap.sessionVersion);
    expect((await dbSessions(user)).map((s) => s.status)).toEqual(["active"]);
  });
});

describe("a start whose outcome is unknown, from the end screen", () => {
  ok()("a second click on Start next sends nothing new; the retry resends the same key", async () => {
    const a = mount(user);
    await settle(a.session);
    a.session.endSession();
    await vi.waitFor(() => expect(a.session.phase.value).toBe("terminal"), { timeout: 10_000 });
    live().calls.length = 0;
    live().intercept = async (call) => (call.path.endsWith("/start") ? { drop: true } : undefined);
    a.session.startNext();
    await vi.waitFor(() => expect(a.session.unconfirmed.value).toBe(true), { timeout: 10_000 });
    const starts = () => live().calls.filter((c) => c.path.endsWith("/start"));
    expect(starts()).toHaveLength(1);
    a.session.startNext();
    await new Promise((r) => setTimeout(r, 50));
    expect(starts()).toHaveLength(1);
    live().intercept = undefined;
    a.session.retry();
    await settle(a.session);
    expect(starts()).toHaveLength(2);
    expect(starts()[1].body.idempotencyKey).toBe(starts()[0].body.idempotencyKey);
  });
});

describe("an answer in flight when the history is cleared in ANOTHER tab", () => {
  ok()(
    "the late response is not logged or remembered, and the screen starts over from the server",
    async () => {
      const a = mount(user);
      await settle(a.session);
      const oldSession = a.session.snapshot.value!.sessionId;
      const first = cardOf(a.session).id;

      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      live().intercept = async (call) => (call.path.endsWith("/submit") ? { hold: gate } : undefined);
      a.session.selectOption(rightOf(first));
      await vi.waitFor(async () => expect(await dbAttempts(user)).toHaveLength(1), { timeout: 10_000 });
      live().intercept = undefined;

      // Another tab clears: the server erases the attempts and the sessions and the shared marker moves, but
      // this tab's own epoch ref does not (it is per tab).
      expect((await live().api(user, "DELETE", "/api/attempts")).status).toBeLessThan(300);
      expect(await dbAttempts(user)).toEqual([]);
      setItem("academy.progress.epoch", String(Date.now() + 1));

      release();
      await vi.waitFor(
        () => {
          expect(a.session.busy.value).toBe(false);
          expect(a.session.phase.value).toBe("ready");
          expect(a.session.snapshot.value!.sessionId).not.toBe(oldSession);
        },
        { timeout: 20_000, interval: 10 },
      );
      expect(getStoredAttempts()).toEqual([]);
      expect(await dbAttempts(user)).toEqual([]);
      expect(postedToAttempts()).toEqual([]);
    },
  );
});

describe("the session reference: a finished session is reopened by its id after a reload", () => {
  ok()("the end screen survives a reload, and nothing new is started behind it", async () => {
    const a = mount(user);
    await settle(a.session);
    await answerAndNext(a.session, "right");
    const snap = a.session.snapshot.value!;
    expect(
      (
        await live().api(user, "POST", "/api/practice-sessions/finish", {
          sessionId: snap.sessionId,
          expectedSessionVersion: snap.sessionVersion,
        })
      ).status,
    ).toBe(200);
    a.scope.stop(); // reload
    live().calls.length = 0;

    const b = mount(user);
    await settle(b.session);
    expect(b.session.phase.value).toBe("terminal");
    expect(b.session.snapshot.value!.sessionId).toBe(snap.sessionId);
    expect(b.session.snapshot.value!.finishedReason).toBe("ended_by_learner");
    expect(live().calls.filter((c) => c.path.endsWith("/start"))).toEqual([]);
    expect(await dbSessions(user)).toHaveLength(1);
  });

  ok()(
    "a finished session of another selection is not reopened: the page's own selection starts",
    async () => {
      const a = mount(user);
      await settle(a.session);
      await answerAndNext(a.session, "right");
      const snap = a.session.snapshot.value!;
      expect(snap.filter).toBe("remaining");
      expect(
        (
          await live().api(user, "POST", "/api/practice-sessions/finish", {
            sessionId: snap.sessionId,
            expectedSessionVersion: snap.sessionVersion,
          })
        ).status,
      ).toBe(200);
      a.scope.stop();
      live().calls.length = 0;

      // "Repeat all" of the end screen: the same course with the filter "all".
      const b = mount(user, { filter: "all", domainId: null });
      await settle(b.session);
      expect(b.session.phase.value).not.toBe("terminal");
      expect(b.session.snapshot.value!.sessionId).not.toBe(snap.sessionId);
      expect(b.session.snapshot.value!.filter).toBe("all");
      expect(live().calls.filter((c) => c.path.endsWith("/start"))).toHaveLength(1);
    },
  );
});
