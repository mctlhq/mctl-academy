/**
 * T11 of the A7 proposal (issue #710): the cost of a finalization. The largest mock is 30 questions; a
 * finalization writes one session row, the item marks and one batch of attempts in ONE transaction that runs under
 * the 2 s statement timeout of the A4 write path. Two things are shown, on a real database:
 *   1. the number of write statements of a finalization does not grow with the number of items (7 or 30: the
 *      same count, so there is no per-item round trip to time out on a loaded database);
 *   2. a 30-item finalization with half the items answered completes well inside the timeout, and its wall time is
 *      reported next to the A4 finish of a 30-item practice session on the same database and the same pool.
 * and 3. the latency of one mock action (an answer), reported beside the A4 practice answer on the same pool.
 * The wall times are reported (a line starting with "# T11"), and bounded by the timeout itself; they are not a
 * benchmark of the production database.
 *
 * The fixture. The database holds the 200,000 attempts that the A4 latency bench seeds (scripts/bench seedAttempts,
 * the same rows and the same `attempts` indexes), so a finalization inserts into a table of that size. What is NOT
 * the A4 bench: the service is called in-process (no HTTP, no limiter), one request at a time, with none of the
 * bench's 15-way concurrency, and the bench's own verdict (p95 against 200 ms) is not applied. The A4 figure printed
 * beside each mock figure is the A4 service on the same pool in the same run: a finish of a 30-item practice session
 * with 15 answered (a finish writes the session row only; practice answers are recorded as attempts at their own
 * submit), and a practice answer. It is a comparison of orders of magnitude, not of equal work.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { cleanBanks, key, newUser, recordingPool, writesOf } from "./helpers/session-fixture.mjs";
import { METHOD, seedAttempts } from "../scripts/bench/practice-session-latency.mjs";
import {
  act,
  mockBankOf,
  mockCourse,
  mockService,
  rowsOf,
  setDeadline,
  startMock,
} from "./helpers/mock-fixture.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 6 });
  pool.on("error", () => {});
  // The A4 bench's data: 200,000 attempts of 2,000 synthetic learners (they are users, as the bench makes them).
  const learners = 2000;
  await pool.query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     SELECT 'bench-' || g, 'n', 'bench-' || g || '@x.test', true, now(), now() FROM generate_series(0, $1::int - 1) g`,
    [learners],
  );
  const questions = [...bigCourse.questions, ...smallCourse.questions].map((q) => ({
    id: q.id,
    domain: q.domain,
  }));
  assert.equal(await seedAttempts(pool, { total: learners }, questions, METHOD), METHOD.attempts);
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP }, fn);

const bigCourse = mockCourse(
  "big",
  [
    { need: 10, bank: 14 },
    { need: 10, bank: 12 },
    { need: 10, bank: 11 },
  ],
  { timeLimitMinutes: 60 },
);
const smallCourse = mockCourse("small", [
  { need: 3, bank: 5 },
  { need: 2, bank: 4 },
  { need: 2, bank: 4 },
]);
const big = mockBankOf([bigCourse]);
const small = mockBankOf([smallCourse]);
let keys = 90000;
const nextKey = () => key(keys++);
const median = (/** @type {number[]} */ xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Starts a mock of `bank`, answers every second item, expires it, and finalizes it through a read. */
async function finalizeOne(/** @type {any} */ bank, /** @type {string} */ courseId) {
  /** @type {number[]} */
  const submits = [];
  const svc = mockService(pool, bank);
  const userId = await newUser(pool);
  const { snapshot } = await svc.start(userId, startMock(nextKey(), courseId));
  let snap = snapshot;
  const rows = await rowsOf.items(pool, snapshot.sessionId);
  for (let p = 0; p < rows.length; p += 2) {
    const item = (await svc.get(userId, { sessionId: snapshot.sessionId, position: p })).snapshot.currentItem;
    const body = act(snap, "answer", nextKey(), item, { optionId: "a" });
    const t0 = process.hrtime.bigint();
    ({ snapshot: snap } = await svc.submit(userId, body));
    submits.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  await setDeadline(pool, snapshot.sessionId, -1000);
  const recorder = recordingPool(pool);
  const timed = mockService(recorder, bank);
  const started = process.hrtime.bigint();
  const got = await timed.get(userId, { sessionId: snapshot.sessionId });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(got.snapshot.status, "finished");
  const attempts = await rowsOf.attempts(pool, userId);
  assert.equal(
    attempts.length,
    rows.length,
    "every item has an attempt (half answered, half unanswered incorrect)",
  );
  return { ms, writes: writesOf(recorder.statements).length, items: rows.length, submits };
}

it("T11: the write statements of a finalization are the same for 7 and for 30 items", async () => {
  const a = await finalizeOne(small, "small");
  const b = await finalizeOne(big, "big");
  assert.equal(a.items, 7);
  assert.equal(b.items, 30);
  assert.equal(b.writes, a.writes, `7 items: ${a.writes} writes, 30 items: ${b.writes} writes`);
  assert.ok(b.writes <= 6, `${b.writes} write statements`);
  console.log(`# T11 write statements of one finalization: ${a.writes} (7 items), ${b.writes} (30 items)`);
});

/** A practice session of 30 items for a new learner, with the first `answered` answered; returns the service, the learner, the snapshot and the answer timings. */
async function practiceOf(/** @type {number} */ answered) {
  const pb = mockBankOf([mockCourse("pc", [{ need: 20, bank: 40 }])]);
  const svc = mockService(pool, pb, { mockEnabled: false });
  const userId = await newUser(pool);
  const { snapshot } = await svc.start(userId, {
    idempotencyKey: nextKey(),
    courseId: "pc",
    size: 30,
    filter: "all",
  });
  let snap = snapshot;
  /** @type {number[]} */
  const submits = [];
  for (let n = 0; n < answered; n += 1) {
    const body = act(snap, "answer", nextKey(), snap.currentItem, { optionId: "a" });
    const t0 = process.hrtime.bigint();
    ({ snapshot: snap } = await svc.submit(userId, body));
    submits.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  return { svc, userId, snap, submits };
}

it("T11: a 30-item finalization completes inside the 2 s statement timeout, reported beside the A4 finish of 30 practice items; so does a mock answer, beside the A4 answer", async () => {
  const samples = [];
  const mockSubmits = [];
  for (let n = 0; n < 15; n += 1) {
    const one = await finalizeOne(big, "big");
    samples.push(one.ms);
    mockSubmits.push(...one.submits);
  }
  // The A4 service on the same pool: a practice session of 30 items with 15 answered, then its finish.
  const a4 = [];
  const a4Submits = [];
  for (let n = 0; n < 15; n += 1) {
    const { svc, snap, userId, submits } = await practiceOf(15);
    a4Submits.push(...submits);
    const t0 = process.hrtime.bigint();
    await svc.finish(userId, { sessionId: snap.sessionId, expectedSessionVersion: snap.sessionVersion });
    a4.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  const fig = (/** @type {number[]} */ xs) =>
    `median ${median(xs).toFixed(1)} ms, max ${Math.max(...xs).toFixed(1)} ms (n=${xs.length})`;
  console.log(
    `# T11 finalize 30 items (15 answered): ${fig(samples)}; A4 finish of 30 practice items (15 answered): ${fig(a4)}`,
  );
  console.log(`# T11 submit: mock answer ${fig(mockSubmits)}; A4 practice answer ${fig(a4Submits)}`);
  console.log(
    `# T11 fixture: ${METHOD.attempts} seeded attempts (the A4 bench's data), in-process, one request at a time; not the bench's 15-way concurrency or its 200 ms verdict`,
  );
  assert.equal(mockSubmits.length, 15 * 15);
  assert.equal(a4Submits.length, 15 * 15);
  assert.ok(Math.max(...samples) < 2000, `slowest finalization ${Math.max(...samples)} ms`);
  assert.ok(Math.max(...mockSubmits) < 2000, `slowest mock answer ${Math.max(...mockSubmits)} ms`);
});
