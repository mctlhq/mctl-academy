/**
 * One practice scenario run through a session service over a recording pool: the statements it ran, in order and
 * with whitespace collapsed, and the code of every refusal. It uses only what practice sessions had before the
 * mock-exam policy (issue #710), so the SAME file runs against the service of main (68fee76, A4 + A5a + A6) and
 * against this tree with `mockEnabled: false`; tests/fixtures/flag-off-practice-statements.json was recorded from
 * main's service with it, and tests/session-flag-off-identity.test.mjs compares this tree with that recording.
 *
 * Time and randomness are fixed (the clock, `lcg(7)`, the keys) so that the same learner path is walked each time.
 */
import { BUNDLE, KEY_OF, bankOf, clockAt, key, newUser, recordingPool } from "./session-fixture.mjs";

/**
 * @param {object} options
 * @param {import("pg").Pool} options.pool a migrated database
 * @param {(pool: any, bank: any, clock: { now: () => Date }) => any} options.createService builds the service
 * @returns {Promise<{ statements: string[], codes: string[] }>}
 */
export async function runPracticeScenario({ pool, createService }) {
  const bank = bankOf(BUNDLE());
  const clock = clockAt();
  const userId = await newUser(pool);
  const rec = recordingPool(pool);
  const svc = createService(rec, bank, clock);
  /** @type {string[]} */
  const codes = [];
  let n = 7000;
  const k = () => key(n++);
  /** @param {() => Promise<any>} fn */
  const tryIt = async (fn) => {
    try {
      return await fn();
    } catch (error) {
      codes.push(/** @type {any} */ (error)?.code ?? "other");
      return null;
    }
  };
  const act = (/** @type {any} */ snap, /** @type {string} */ action, over = {}) => ({
    sessionId: snap.sessionId,
    expectedSessionVersion: snap.sessionVersion,
    questionId: snap.currentItem.questionId,
    questionRevision: snap.currentItem.questionRevision,
    action,
    ...(action === "answer" ? { optionId: KEY_OF[snap.currentItem.questionId] } : {}),
    idempotencyKey: k(),
    ...over,
  });

  const first = await svc.start(userId, { idempotencyKey: k(), courseId: "course-one" });
  let snap = first.snapshot;
  await svc.get(userId, { sessionId: snap.sessionId });
  await svc.get(userId, { courseId: "course-one" });
  const body = act(snap, "answer");
  ({ snapshot: snap } = await svc.submit(userId, body));
  await svc.submit(userId, body); // a replay
  ({ snapshot: snap } = await svc.submit(userId, act(snap, "skip")));
  await tryIt(() => svc.submit(userId, act(snap, "answer", { expectedSessionVersion: 99 }))); // stale
  await tryIt(() => svc.submit(userId, act(snap, "flag"))); // a mock-only action
  await svc.results(userId, { sessionId: snap.sessionId });
  await tryIt(() => svc.start(userId, { idempotencyKey: k(), courseId: "course-one", mode: "mock_exam" }));
  await tryIt(() => svc.get(userId, { courseId: "course-one", mode: "mock_exam" }));
  const replaced = await svc.start(userId, {
    idempotencyKey: k(),
    courseId: "course-one",
    replace: { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion },
  });
  snap = replaced.snapshot;
  ({ snapshot: snap } = await svc.submit(userId, act(snap, "answer")));
  const fin = await svc.finish(userId, {
    sessionId: snap.sessionId,
    expectedSessionVersion: snap.sessionVersion,
  });
  await tryIt(() =>
    svc.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: fin.snapshot.sessionVersion }),
  );
  await svc.results(userId, { sessionId: snap.sessionId });
  await svc.start(userId, { idempotencyKey: k(), courseId: "course-one", filter: "remaining" });

  return { statements: rec.statements.map((s) => s.replace(/\s+/g, " ").trim()), codes };
}

/**
 * The web start paths that the #746 session hooks sit next to: a new session, a resumed start (another key on the
 * same course), and a start that meets the active session past its expiry, stores `finished(expired)` and creates
 * the next one. tests/fixtures/flag-off-resume-statements.json was recorded from the service of main f54923f with
 * it, before the hooks were aligned with the #746 write path, so the web path of those starts stays pinned.
 *
 * @param {object} options
 * @param {import("pg").Pool} options.pool a migrated database
 * @param {(pool: any, bank: any, clock: { date: Date, now: () => Date }) => any} options.createService builds the service
 * @returns {Promise<{ statements: string[], resumed: boolean[] }>}
 */
export async function runResumeScenario({ pool, createService }) {
  const bank = bankOf(BUNDLE());
  const clock = clockAt();
  const userId = await newUser(pool);
  const rec = recordingPool(pool);
  const svc = createService(rec, bank, clock);
  let n = 7500;
  const k = () => key(n++);
  /** @type {boolean[]} */
  const resumed = [];
  resumed.push((await svc.start(userId, { idempotencyKey: k(), courseId: "course-one" })).resumed);
  resumed.push((await svc.start(userId, { idempotencyKey: k(), courseId: "course-one" })).resumed);
  clock.date = new Date(clock.date.getTime() + 31 * 24 * 60 * 60 * 1000);
  resumed.push((await svc.start(userId, { idempotencyKey: k(), courseId: "course-one" })).resumed);
  return { statements: rec.statements.map((s) => s.replace(/\s+/g, " ").trim()), resumed };
}
