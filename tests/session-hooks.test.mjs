/**
 * The per-call hooks of the session service (issue #746, PR 1): a gate inside the transaction, a write guard after the
 * locks, a restricted bank for selection, no purge after a start, and the OAuth client stored with an MCP answer.
 * They are inert unless a caller passes them, which the web routes never do: the existing suites are the proof of that.
 *
 * "Refused" means the thrown error reaches the caller untouched and a dump of every row of the learner, with xmin,
 * is equal before and after.
 *
 * Needs a throwaway database like tests/session-service.test.mjs (skips without one, throws under CI).
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createSessionService } from "../server/academy/session/service.mjs";
import { restrictBank } from "../server/academy/session/question-bank.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import {
  BUNDLE,
  KEY_OF,
  bankOf,
  cleanBanks,
  clockAt,
  dumpDb,
  key,
  lcg,
  newUser,
  recordingPool,
} from "./helpers/session-fixture.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 12 });
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (name, fn) => test(name, { skip: SKIP }, fn);

const bank0 = bankOf(BUNDLE());
let keys = 5000;
const nextKey = () => key(keys++);
const service = (over = {}) =>
  createSessionService({ pool, bank: bank0, now: clockAt().now, random: lcg(7), ...over });
const startBody = (over = {}) => ({ idempotencyKey: nextKey(), courseId: "course-one", ...over });
const act = (snap, action = "answer", over = {}) => ({
  sessionId: snap.sessionId,
  expectedSessionVersion: snap.sessionVersion,
  questionId: snap.currentItem.questionId,
  questionRevision: snap.currentItem.questionRevision,
  action,
  ...(action === "answer" ? { optionId: KEY_OF[snap.currentItem.questionId] } : {}),
  idempotencyKey: nextKey(),
  ...over,
});
class Refused extends Error {}
const refuse = () => {
  throw new Refused("refused by the hook");
};
const mcp = (hooks) => ({ channel: "mcp", hooks });

it("a gate that refuses leaves every row of the learner as it was, on submit, finish and a new start", async () => {
  const user = await newUser(pool);
  const svc = service();
  const { snapshot } = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  const before = await dumpDb(pool, user);
  await assert.rejects(svc.submit(user, act(snapshot), mcp({ gate: refuse })), Refused);
  await assert.rejects(
    svc.finish(
      user,
      { sessionId: snapshot.sessionId, expectedSessionVersion: snapshot.sessionVersion },
      mcp({ gate: refuse }),
    ),
    Refused,
  );
  assert.deepEqual(await dumpDb(pool, user), before);
  const attempts = await pool.query(`SELECT 1 FROM attempts WHERE user_id = $1`, [user]);
  assert.equal(attempts.rowCount, 0);

  const other = await newUser(pool);
  const untouched = await dumpDb(pool, other);
  await assert.rejects(svc.start(other, startBody(), mcp({ gate: refuse })), Refused);
  assert.deepEqual(await dumpDb(pool, other), untouched);
});

it("the gate sees the items of a session on get, results, a resumed start and a replayed start", async () => {
  const user = await newUser(pool);
  const svc = service();
  const seen = [];
  const gate = ({ session, items }) =>
    seen.push([session?.id ?? null, items.map((i) => i.questionId ?? i.question_id)]);
  const first = await svc.start(user, startBody({ size: 3 }), mcp({ gate }));
  assert.equal(seen.length, 1, "a new session: the items it would hold, before any write");
  assert.equal(seen[0][0], null);
  assert.equal(seen[0][1].length, 3);

  seen.length = 0;
  await svc.start(user, startBody(), mcp({ gate })); // resume: the active session of the course
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], first.snapshot.sessionId);

  const k = nextKey();
  const replayedFrom = await svc.start(user, startBody({ idempotencyKey: k }), { channel: "mcp" });
  seen.length = 0;
  await svc.start(user, startBody({ idempotencyKey: k }), mcp({ gate })); // the same key: a replay
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], replayedFrom.snapshot.sessionId);
  await assert.rejects(svc.start(user, startBody({ idempotencyKey: k }), mcp({ gate: refuse })), Refused);

  seen.length = 0;
  await svc.get(user, { sessionId: first.snapshot.sessionId }, mcp({ gate }));
  await svc.results(user, { sessionId: first.snapshot.sessionId }, mcp({ gate }));
  assert.equal(seen.length, 2);
  for (const [id, questions] of seen) {
    assert.equal(id, first.snapshot.sessionId);
    assert.equal(questions.length, 3);
  }
  await assert.rejects(
    svc.get(user, { sessionId: first.snapshot.sessionId }, mcp({ gate: refuse })),
    Refused,
  );
  await assert.rejects(
    svc.results(user, { sessionId: first.snapshot.sessionId }, mcp({ gate: refuse })),
    Refused,
  );
});

it("a gate also judges the session that a start with replace names, so replace cannot get past it", async () => {
  const user = await newUser(pool);
  const svc = service();
  const first = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  const before = await dumpDb(pool, user);
  const seen = [];
  const gate = ({ session }) => {
    seen.push(session?.id ?? null);
    refuse();
  };
  for (const version of [first.snapshot.sessionVersion, first.snapshot.sessionVersion + 7]) {
    seen.length = 0;
    await assert.rejects(
      svc.start(
        user,
        startBody({ replace: { sessionId: first.snapshot.sessionId, expectedSessionVersion: version } }),
        mcp({ gate }),
      ),
      Refused,
    );
    assert.deepEqual(seen, [first.snapshot.sessionId], "the named session is judged first");
  }
  assert.deepEqual(await dumpDb(pool, user), before, "nothing ended, nothing projected, nothing written");
});

it("a write guard runs after the learner and user locks, only on writes, and a refusal rolls back", async () => {
  const user = await newUser(pool);
  const svc = service();
  const calls = [];
  const guardWrite = (client, userId) => {
    calls.push([typeof client.query, userId]);
  };
  const { snapshot } = await svc.start(user, startBody({ size: 2 }), mcp({ guardWrite }));
  await svc.get(user, { sessionId: snapshot.sessionId }, mcp({ guardWrite }));
  await svc.results(user, { sessionId: snapshot.sessionId }, mcp({ guardWrite }));
  assert.deepEqual(calls, [["function", user]], "start only");
  const fed = await svc.submit(user, act(snapshot), mcp({ guardWrite }));
  await svc.finish(
    user,
    { sessionId: fed.snapshot.sessionId, expectedSessionVersion: fed.snapshot.sessionVersion },
    mcp({ guardWrite }),
  );
  assert.equal(calls.length, 3);

  const again = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  const before = await dumpDb(pool, user);
  await assert.rejects(svc.submit(user, act(again.snapshot), mcp({ guardWrite: refuse })), Refused);
  await assert.rejects(svc.start(user, startBody({ size: 2 }), mcp({ guardWrite: refuse })), Refused);
  assert.deepEqual(await dumpDb(pool, user), before);
});

it("the selection comes from the restricted bank, and a restriction that empties the course is no_eligible_questions", async () => {
  const user = await newUser(pool);
  const allowed = new Set(["q-p-a1", "q-p-b2"]);
  const bankFor = () => restrictBank(bank0, (entry) => allowed.has(entry.id));
  const svc = service();
  const { snapshot } = await svc.start(user, startBody({ size: 6 }), mcp({ bankFor }));
  assert.equal(snapshot.counts.total, 2);
  const items = await pool.query(
    `SELECT question_id FROM academy_session_item WHERE session_id = $1 ORDER BY position`,
    [snapshot.sessionId],
  );
  assert.deepEqual(items.rows.map((r) => r.question_id).sort(), ["q-p-a1", "q-p-b2"]);

  const empty = await newUser(pool);
  await assert.rejects(
    svc.start(empty, startBody(), mcp({ bankFor: () => restrictBank(bank0, () => false) })),
    (err) => /** @type {any} */ (err).code === "no_eligible_questions",
  );
  const web = await newUser(pool);
  assert.equal(
    (await svc.start(web, startBody({ size: 6 }))).snapshot.counts.total,
    6,
    "no hook: the whole bank",
  );
});

it("restrictBank keeps an unlisted course undefined and a filtered-out course empty", () => {
  const restricted = restrictBank(bank0, () => false);
  assert.equal(restricted.listQuestions("course-one").length, 0);
  assert.equal(restricted.listQuestions("no-such-course"), undefined);
  assert.equal(restricted.getQuestion("q-p-a1")?.id, "q-p-a1", "the lookup is the bank's own");
  assert.throws(() => restrictBank(bank0, null), TypeError);
});

it("purge: false skips the purge after a start; the default runs it in a transaction of its own", async () => {
  const transactions = async (hooks) => {
    const user = await newUser(pool);
    const rec = recordingPool(pool);
    const svc = createSessionService({ pool: rec, bank: bank0, now: clockAt().now, random: lcg(3) });
    await svc.start(user, startBody(), { channel: "mcp", ...(hooks ? { hooks } : {}) });
    return rec.statements.filter((s) => /^\s*BEGIN\b/.test(s)).length;
  };
  assert.equal(await transactions(undefined), 2, "the start and its purge");
  assert.equal(await transactions({ purge: false }), 1, "the start alone");
});

it("the OAuth client is stored with an MCP answer and nowhere else", async () => {
  const client = "https://chatgpt.com/oauth/client.json";
  const svc = service();
  const user = await newUser(pool);
  const { snapshot } = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  await svc.submit(user, act(snapshot), mcp({ clientId: client }));
  const web = await newUser(pool);
  const w = await svc.start(web, startBody({ size: 2 }));
  await svc.submit(web, act(w.snapshot));
  const noClient = await newUser(pool);
  const n = await svc.start(noClient, startBody({ size: 2 }), { channel: "mcp" });
  await svc.submit(noClient, act(n.snapshot), { channel: "mcp" });
  const via = async (id) =>
    (
      await pool.query(
        `SELECT answered_via, client_id FROM academy_session_item WHERE session_id = $1 AND position = 0`,
        [id],
      )
    ).rows[0];
  assert.deepEqual(await via(snapshot.sessionId), { answered_via: "mcp", client_id: client });
  assert.deepEqual(await via(w.snapshot.sessionId), { answered_via: "web", client_id: null });
  assert.deepEqual(await via(n.snapshot.sessionId), { answered_via: "mcp", client_id: null });
  await assert.rejects(
    svc.submit(web, act(w.snapshot), { channel: "web", hooks: { clientId: client } }),
    TypeError,
  );
  await assert.rejects(svc.submit(web, act(w.snapshot), mcp({ clientId: "" })), TypeError);
  await assert.rejects(svc.submit(web, act(w.snapshot), mcp({ gate: "no" })), TypeError);
});
