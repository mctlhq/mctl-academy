// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import { useServerMockSession, type ServerMockSession } from "../useServerMockSession";
import { readAvailability } from "../mockSession";
import { readMockAvailability } from "../../services/practiceSessionApi";
import {
  getStoredAttempts,
  resetMemoryFallback,
  setProgressOwner,
  setSyncEnabled,
  syncFromServer,
  type QuestionAttempt,
} from "../../services/progressStore";
import { resetStorage } from "../../services/storage";
import {
  COURSE,
  KEYS,
  startRealServer,
  syntheticBank,
  type RealServer,
} from "../../test-utils/realSessionServer";

// Issue #710 (A7), PR2b, tests T13 to T15 against the REAL server: the mock-exam routes of server/app.mjs
// (ACADEMY_MOCK_SESSIONS on) over a throwaway PostgreSQL database, with the client's mock engine
// (useServerMockSession) and device log (progressStore) running as a browser runs them. Synthetic questions only.
// A "device" is a tab with its own storage, as far as this test cares: a reload keeps the exam because the
// exam is on the server.
//
// Needs DATABASE_URL (a server, not a database); every test skips without one. The CI client job sets it
// (.github/workflows/ci.yml), which is what makes these run there.

vi.setConfig({ testTimeout: 30_000 });

let server: RealServer | null = null;
const BANK = syntheticBank();
const qNumber = (id: string) => Number(id.slice(-3));
const rightOf = (id: string) => KEYS[qNumber(id) % 4];
const wrongOf = (id: string) => KEYS[(qNumber(id) + 1) % 4];
const domainOf = (id: string) => BANK.find((q) => q.id === id)?.domain;

beforeAll(async () => {
  for (const level of ["log", "warn", "error"] as const) {
    const original = console[level].bind(console);
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      if (typeof args[0] === "string" && (args[0].startsWith("{") || args[0].startsWith("[rate-limit]")))
        return;
      original(...args);
    });
  }
  server = await startRealServer(BANK, { mock: true });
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
function open(u: User): { session: ServerMockSession; scope: EffectScope } {
  const scope = effectScope();
  let session!: ServerMockSession;
  scope.run(() => {
    session = useServerMockSession({ courseId: COURSE, owner: u.userId, domainOf });
  });
  scopes.push(scope);
  return { session, scope };
}
const settle = (s: ServerMockSession) =>
  vi.waitFor(() => expect(s.busy.value).toBe(false), { timeout: 20_000, interval: 10 });
async function begin(u: User) {
  const o = open(u);
  await vi.waitFor(() => expect(o.session.phase.value).toBe("idle"), { timeout: 20_000, interval: 10 });
  o.session.start();
  await vi.waitFor(() => expect(o.session.phase.value).toBe("active"), { timeout: 20_000, interval: 10 });
  await settle(o.session);
  return o;
}
/** The question at a position: read its card first, then answer it. */
async function answerAt(s: ServerMockSession, n: number, kind: "right" | "wrong") {
  s.go(n);
  await vi.waitFor(() => expect(s.cards.value.has(n)).toBe(true), { timeout: 20_000, interval: 10 });
  const id = s.cards.value.get(n)!.questionId;
  s.answer(kind === "right" ? rightOf(id) : wrongOf(id));
  await settle(s);
  return id;
}
const results = (s: ServerMockSession) => {
  const r = s.results.value;
  if (r.status !== "ready") throw new Error("results not ready");
  return r;
};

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
// A mock's deadline is judged by the database clock (clock_timestamp), not by the process clock the harness fakes.
const expireNow = async (u: User) => {
  const rows = await live().sql(
    `UPDATE academy_session SET expires_at = clock_timestamp() - interval '1 second'
      WHERE user_id = $1 AND status = 'active' RETURNING id`,
    [u.userId],
  );
  expect(rows).toHaveLength(1);
};

beforeEach(async () => {
  if (!server) return;
  server.calls.length = 0;
  server.intercept = undefined;
  user = await signIn("t710");
});
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
});

describe("start, resume, second device (T15 against the real server)", () => {
  ok()("the availability is the server's, and a start makes an exam of the course's mock block", async () => {
    const a = await readMockAvailability(COURSE);
    expect(a.status).toBe(200);
    expect(readAvailability(a.body)).toMatchObject({ available: true });
    const { session } = await begin(user);
    expect(session.snapshot.value!.counts).toEqual({ total: 6, answered: 0, withdrawn: 0, remaining: 6 });
    // The quotas of the mock block: four of domain-1 and two of domain-2.
    const domains: string[] = [];
    for (let n = 0; n < 6; n += 1) {
      session.go(n);
      await vi.waitFor(() => expect(session.cards.value.has(n)).toBe(true), {
        timeout: 20_000,
        interval: 10,
      });
      domains.push(domainOf(session.cards.value.get(n)!.questionId)!);
    }
    expect(domains.filter((d) => d === "domain-1")).toHaveLength(4);
    expect(domains.filter((d) => d === "domain-2")).toHaveLength(2);
  });

  ok()(
    "a reload and a second device see the same exam: questions, answers, flags, option order",
    async () => {
      const first = await begin(user);
      const ids: string[] = [];
      ids.push(await answerAt(first.session, 0, "right"));
      ids.push(await answerAt(first.session, 1, "wrong"));
      first.session.go(2);
      await vi.waitFor(() => expect(first.session.cards.value.has(2)).toBe(true));
      first.session.toggleFlag();
      await settle(first.session);
      const options = first.session.cards.value.get(0)!.options.map((o) => o.id);
      first.scope.stop();

      // Another device: empty storage, the same account.
      resetMemoryFallback();
      resetStorage();
      setProgressOwner(user.userId);
      setSyncEnabled(true);
      live().calls.length = 0;
      const second = open(user);
      await vi.waitFor(() => expect(second.session.phase.value).toBe("active"), {
        timeout: 20_000,
        interval: 10,
      });
      expect(second.session.selectedAt(0)).toBe(rightOf(ids[0]));
      expect(second.session.selectedAt(1)).toBe(wrongOf(ids[1]));
      expect(second.session.flaggedAt(2)).toBe(true);
      expect(live().calls.filter((c) => c.path.endsWith("/start"))).toEqual([]);
      second.session.go(0);
      await vi.waitFor(() => expect(second.session.cards.value.has(0)).toBe(true));
      expect(second.session.cards.value.get(0)!.options.map((o) => o.id)).toEqual(options);
      expect(await dbSessions(user)).toHaveLength(1);
    },
  );

  ok()("whatever the exam holds before the end, no key or explanation is in the client's state", async () => {
    const { session } = await begin(user);
    await answerAt(session, 0, "right");
    await answerAt(session, 1, "wrong");
    const held = JSON.stringify({ s: session.snapshot.value, c: [...session.cards.value.values()] });
    for (const word of ["correct", "explanation", "answerKey", "Synthetic explanation", "score"]) {
      expect(held, word).not.toContain(word);
    }
    // And the server never sent one either: the same read, raw.
    const raw = JSON.stringify(
      (
        await live().api(
          user,
          "GET",
          `/api/practice-sessions/session?sessionId=${session.snapshot.value!.sessionId}&position=0`,
        )
      ).body,
    );
    expect(raw).not.toMatch(/correct|explanation|Synthetic explanation/);
  });
});

describe("finishing: T13 (client half) and T14 (client half) against the real server", () => {
  ok()(
    "results are the server's summary: withdrawn excluded, unanswered counted, and the score is the answers' own",
    async () => {
      const { session } = await begin(user);
      await answerAt(session, 0, "right");
      await answerAt(session, 1, "right");
      await answerAt(session, 2, "wrong");
      session.finish();
      await vi.waitFor(() => expect(session.results.value.status).toBe("ready"), {
        timeout: 20_000,
        interval: 10,
      });
      const r = results(session);
      expect(r.summary.score).toEqual({ correct: 2, denominator: 6 });
      expect(r.summary.domains.reduce((n, d) => n + d.total, 0)).toBe(6);
      expect(r.summary.domains.reduce((n, d) => n + d.unanswered, 0)).toBe(3);
      expect(r.items.map((i) => i.kind)).toEqual([
        "answered",
        "answered",
        "answered",
        "unanswered",
        "unanswered",
        "unanswered",
      ]);
      // Answered questions come with the key and the explanations only now.
      const first = r.items[0];
      expect(first.kind === "answered" && first.card?.correctOptionId).toBeTruthy();
      expect((await dbSessions(user))[0]).toMatchObject({
        status: "finished",
        finished_reason: "ended_by_learner",
      });
    },
  );

  ok()(
    "T14: no attempt is written per answer; after the finalization each question has exactly one row, on the server and on the device, and nothing is posted",
    async () => {
      const { session } = await begin(user);
      await answerAt(session, 0, "right");
      await answerAt(session, 1, "wrong");
      // Mid-exam: nothing on the server, nothing on the device, nothing posted.
      expect(await dbAttempts(user)).toEqual([]);
      expect(getStoredAttempts()).toEqual([]);
      expect(postedToAttempts()).toEqual([]);

      session.finish();
      await vi.waitFor(() => expect(session.results.value.status).toBe("ready"), {
        timeout: 20_000,
        interval: 10,
      });
      await vi.waitFor(() => expect(getStoredAttempts()).toHaveLength(6), { timeout: 20_000, interval: 10 });
      // The server wrote the answered two and recorded the four unanswered as incorrect, once each.
      const rows = await dbAttempts(user);
      expect(rows).toHaveLength(6);
      expect(new Set(rows.map((r) => r.question_id)).size).toBe(6);
      expect(rows.filter((r) => r.correct)).toHaveLength(1);
      // The device log has the same six questions with the same outcomes, each once.
      const device = getStoredAttempts();
      expect(new Set(device.map((a) => a.questionId)).size).toBe(6);
      expect(device.map((a) => `${a.questionId}|${a.correct}`).sort()).toEqual(
        rows.map((r) => `${r.question_id}|${r.correct}`).sort(),
      );
      expect(postedToAttempts()).toEqual([]);

      // A reload, a second screen and a full sync add nothing.
      const again = open(user);
      await vi.waitFor(() => expect(again.session.results.value.status).toBe("ready"), {
        timeout: 20_000,
        interval: 10,
      });
      await syncFromServer();
      expect(getStoredAttempts()).toHaveLength(6);
      expect(await dbAttempts(user)).toHaveLength(6);
      expect((await serverAttempts(user)).length).toBe(6);
      expect(postedToAttempts()).toEqual([]);
    },
  );

  ok()("an exam finished with no answer writes no attempt anywhere", async () => {
    const { session } = await begin(user);
    session.finish();
    await vi.waitFor(() => expect(session.results.value.status).toBe("ready"), {
      timeout: 20_000,
      interval: 10,
    });
    expect(results(session).summary.score).toEqual({ correct: 0, denominator: 6 });
    expect(await dbAttempts(user)).toEqual([]);
    expect(getStoredAttempts()).toEqual([]);
  });
});

describe("time: the server decides (T15 against the real server)", () => {
  ok()(
    "an exam that expired while the tab was closed opens to its results, with the answers it had and the rest unanswered",
    async () => {
      const first = await begin(user);
      await answerAt(first.session, 0, "right");
      await answerAt(first.session, 1, "right");
      first.scope.stop();
      await expireNow(user);

      // Another device: nothing remembered, so the exam is found by course, expired or not.
      resetMemoryFallback();
      resetStorage();
      setProgressOwner(user.userId);
      setSyncEnabled(true);
      live().calls.length = 0;
      const back = open(user);
      await vi.waitFor(() => expect(back.session.phase.value).toBe("results"), {
        timeout: 20_000,
        interval: 10,
      });
      await vi.waitFor(() => expect(back.session.results.value.status).toBe("ready"), {
        timeout: 20_000,
        interval: 10,
      });
      expect(back.session.snapshot.value!.finishedReason).toBe("expired");
      expect(results(back.session).summary.score).toEqual({ correct: 2, denominator: 6 });
      expect(live().calls.filter((c) => c.path.endsWith("/finish"))).toEqual([]);
      expect((await dbSessions(user))[0]).toMatchObject({ status: "finished", finished_reason: "expired" });
      // The attempts were written once by the server's finalization: 2 answered and 4 unanswered incorrect.
      await vi.waitFor(() => expect(getStoredAttempts()).toHaveLength(6), { timeout: 20_000, interval: 10 });
      expect(await dbAttempts(user)).toHaveLength(6);
      expect(postedToAttempts()).toEqual([]);
    },
  );

  ok()(
    "a late read on an open screen after the deadline: the final snapshot arrives and the results are shown",
    async () => {
      const { session } = await begin(user);
      await answerAt(session, 0, "right");
      await expireNow(user);
      session.go(1);
      await vi.waitFor(() => expect(session.phase.value).toBe("results"), { timeout: 20_000, interval: 10 });
      await vi.waitFor(() => expect(session.results.value.status).toBe("ready"), {
        timeout: 20_000,
        interval: 10,
      });
      expect(session.snapshot.value!.finishedReason).toBe("expired");
      expect(results(session).summary.score).toEqual({ correct: 1, denominator: 6 });
      // The late read of card 1 did not answer anything and nothing was submitted after the deadline.
      expect(results(session).items.filter((i) => i.kind === "answered")).toHaveLength(1);
    },
  );

  ok()(
    "an answer that races the deadline is applied or refused as a whole; the exam is consistent either way",
    async () => {
      const { session } = await begin(user);
      await answerAt(session, 0, "right");
      await expireNow(user);
      session.go(0);
      session.answer(wrongOf(session.cards.value.get(0)!.questionId));
      await vi.waitFor(() => expect(session.phase.value).toBe("results"), { timeout: 20_000, interval: 10 });
      await vi.waitFor(() => expect(session.results.value.status).toBe("ready"), {
        timeout: 20_000,
        interval: 10,
      });
      const first = results(session).items[0];
      // The deadline had passed before the change reached the server, so the first answer stands.
      expect(first.kind === "answered" && first.correct).toBe(true);
    },
  );
});
