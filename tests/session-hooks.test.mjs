/**
 * The per-call hooks of the session service, aligned with the #746 write path (design.md, "Write path"; tasks.md T10):
 * `gate(tx, { session, items, replayed })` inside the transaction before any projection or write, `authorizeWrite(tx)`
 * after the user row lock and before the first session row lock, a fail-closed restricted bank for selection, the
 * OAuth client stored with (and required for) an MCP answer, and no way to skip the purge of a start. They are inert
 * unless a caller passes them, which the web routes never do: the existing suites, and the web start paths pinned in
 * tests/session-flag-off-identity.test.mjs, are the proof of that.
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
import {
  ContentNotPermitted,
  createCandidateFilter,
  createContentGate,
  isPermittedEntry,
} from "../server/academy/session/content-gate.mjs";
import { disclosureDigest } from "../shared/mcp-pilot-allowlist.mjs";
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

const DAY = 24 * 60 * 60 * 1000;
const CLIENT = "https://chatgpt.com/oauth/client.json";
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
/** The options of an MCP call: the client is always named, as the adapter does. */
const mcp = (hooks = {}) => ({ channel: "mcp", hooks: { clientId: CLIENT, ...hooks } });
const statusOf = async (sessionId) =>
  (await pool.query(`SELECT status, finished_reason FROM academy_session WHERE id = $1`, [sessionId]))
    .rows[0];

// ---------------------------------------------------------------------------------------------------------- gate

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

it("the gate gets the transaction and the items, with replayed set only for an exact replay", async () => {
  const user = await newUser(pool);
  const svc = service();
  const seen = [];
  const gate = (tx, { session, items, replayed }) =>
    seen.push({ tx: typeof tx?.query, id: session?.id ?? null, n: items.length, replayed });
  const first = await svc.start(user, startBody({ size: 3 }), mcp({ gate }));
  assert.deepEqual(
    seen,
    [{ tx: "function", id: null, n: 3, replayed: false }],
    "a new session, before any write",
  );

  seen.length = 0;
  await svc.start(user, startBody(), mcp({ gate })); // resume: the active session of the course
  assert.deepEqual(seen, [{ tx: "function", id: first.snapshot.sessionId, n: 3, replayed: false }]);

  const k = nextKey();
  const replayedFrom = await svc.start(user, startBody({ idempotencyKey: k }), { channel: "mcp" });
  seen.length = 0;
  await svc.start(user, startBody({ idempotencyKey: k }), mcp({ gate })); // the same key: a replay
  assert.deepEqual(seen, [{ tx: "function", id: replayedFrom.snapshot.sessionId, n: 3, replayed: true }]);
  await assert.rejects(svc.start(user, startBody({ idempotencyKey: k }), mcp({ gate: refuse })), Refused);

  seen.length = 0;
  await svc.get(user, { sessionId: first.snapshot.sessionId }, mcp({ gate }));
  await svc.results(user, { sessionId: first.snapshot.sessionId }, mcp({ gate }));
  assert.deepEqual(seen, [
    { tx: "function", id: first.snapshot.sessionId, n: 3, replayed: false },
    { tx: "function", id: first.snapshot.sessionId, n: 3, replayed: false },
  ]);
  await assert.rejects(
    svc.get(user, { sessionId: first.snapshot.sessionId }, mcp({ gate: refuse })),
    Refused,
  );
  await assert.rejects(
    svc.results(user, { sessionId: first.snapshot.sessionId }, mcp({ gate: refuse })),
    Refused,
  );

  seen.length = 0;
  const body = act(first.snapshot);
  await svc.submit(user, body, mcp({ gate }));
  await svc.submit(user, body, mcp({ gate }));
  assert.deepEqual(
    seen.map((s) => s.replayed),
    [false, true],
    "a new answer, then its exact replay",
  );
});

it("an exact replay returns its recorded result past a gate that refuses every non-replayed call (T9/T10)", async () => {
  const user = await newUser(pool);
  const svc = service();
  const { snapshot } = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  const body = act(snapshot);
  const recorded = await svc.submit(user, body, mcp());
  const onlyReplays = (_tx, { replayed }) => {
    if (!replayed) refuse();
  };
  const before = await dumpDb(pool, user);
  const again = await svc.submit(user, body, mcp({ gate: onlyReplays }));
  assert.equal(again.replayed, true);
  assert.deepEqual(again.feedback, recorded.feedback, "the recorded result");
  assert.deepEqual(await dumpDb(pool, user), before, "a replay writes nothing");
  // The same gate refuses a new answer, and the refusal writes nothing.
  await assert.rejects(svc.submit(user, act(recorded.snapshot), mcp({ gate: onlyReplays })), Refused);
  assert.deepEqual(await dumpDb(pool, user), before);
});

it("on submit the gate runs before a refusal's snapshot and before an expiry is stored", async () => {
  const clock = clockAt();
  const svc = service({ now: clock.now });
  const user = await newUser(pool);
  const { snapshot } = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  const before = await dumpDb(pool, user);
  // A stale version is a refusal that carries a snapshot: the gate refuses first, so nothing is projected.
  await assert.rejects(
    svc.submit(user, act(snapshot, "answer", { expectedSessionVersion: 99 }), mcp({ gate: refuse })),
    Refused,
  );
  // Past the expiry, the submit would store finished(expired): the gate refuses first, so the row stays active.
  clock.date = new Date(clock.date.getTime() + 31 * DAY);
  await assert.rejects(svc.submit(user, act(snapshot), mcp({ gate: refuse })), Refused);
  assert.deepEqual(await dumpDb(pool, user), before);
  assert.deepEqual(await statusOf(snapshot.sessionId), { status: "active", finished_reason: null });
  // Control: without the gate the same submit stores the expiry.
  await assert.rejects(
    svc.submit(user, act(snapshot), mcp()),
    (err) => typeof (/** @type {any} */ (err).code) === "string",
  );
  assert.equal((await statusOf(snapshot.sessionId)).finished_reason, "expired");
});

it("a start judges the expired active session it meets before storing finished(expired)", async () => {
  const clock = clockAt();
  const svc = service({ now: clock.now });
  const user = await newUser(pool);
  const { snapshot } = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  clock.date = new Date(clock.date.getTime() + 31 * DAY);
  const before = await dumpDb(pool, user);
  const seen = [];
  const gate = (_tx, { session }) => {
    seen.push(session?.id ?? null);
    if (session !== null) refuse();
  };
  await assert.rejects(svc.start(user, startBody({ size: 2 }), mcp({ gate })), Refused);
  assert.deepEqual(seen, [snapshot.sessionId], "the expired active session is judged first");
  // The quota row of the earlier day is the purge's to delete (every start purges, refused or not), so only that
  // day's rows are left out; a quota row of the current UTC day, which the refused start would write, still counts.
  // The session, its items and its receipts are the start's own rows, and they are untouched.
  const today = clock.date.toISOString().slice(0, 10);
  // node-postgres parses a `date` into local midnight, so its local fields are the stored day.
  /** @param {{ day: Date }} row */
  const dayOf = ({ day }) =>
    `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, "0")}-${String(day.getDate()).padStart(2, "0")}`;
  /** @param {Awaited<ReturnType<typeof dumpDb>>} dump */
  const withoutPurgedQuota = (dump) => ({ ...dump, quota: dump.quota.filter((row) => dayOf(row) === today) });
  assert.ok(
    before.quota.some((row) => dayOf(row) !== today),
    "the earlier day's quota row exists before the start",
  );
  assert.deepEqual(
    withoutPurgedQuota(await dumpDb(pool, user)),
    withoutPurgedQuota(before),
    "its expiry is not stored",
  );
  assert.deepEqual(await statusOf(snapshot.sessionId), { status: "active", finished_reason: null });

  // A gate that permits it: the expiry is stored and the new session is judged as well, each once.
  seen.length = 0;
  const next = await svc.start(
    user,
    startBody({ size: 2 }),
    mcp({ gate: (_tx, { session }) => seen.push(session?.id ?? null) }),
  );
  assert.deepEqual(seen, [snapshot.sessionId, null]);
  assert.equal(next.resumed, false);
  assert.equal((await statusOf(snapshot.sessionId)).finished_reason, "expired");
});

it("a gate also judges the session that a start with replace names, so replace cannot get past it", async () => {
  const user = await newUser(pool);
  const svc = service();
  const first = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  const before = await dumpDb(pool, user);
  const seen = [];
  const gate = (_tx, { session }) => {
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

it("a gate judges the session replace names even when it is not the active one", async () => {
  // A finished session of the course and no active one: only the replace target can reach the gate, so this
  // pins the target gate on its own (in the test above the gate on the active session covers it as well).
  const user = await newUser(pool);
  const svc = service();
  const first = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  const done = await svc.finish(
    user,
    { sessionId: first.snapshot.sessionId, expectedSessionVersion: first.snapshot.sessionVersion },
    { channel: "mcp" },
  );
  const targetId = first.snapshot.sessionId;
  assert.notEqual((await statusOf(targetId)).status, "active");
  const before = await dumpDb(pool, user);
  const seen = [];
  const gate = (_tx, { session }) => {
    seen.push(session?.id ?? null);
    if (session?.id === targetId) refuse();
  };
  for (const version of [done.snapshot.sessionVersion, done.snapshot.sessionVersion + 7]) {
    seen.length = 0;
    await assert.rejects(
      svc.start(
        user,
        startBody({ replace: { sessionId: targetId, expectedSessionVersion: version } }),
        mcp({ gate }),
      ),
      Refused,
    );
    assert.deepEqual(seen, [targetId], "the named finished session is judged, and judged first");
  }
  assert.deepEqual(await dumpDb(pool, user), before, "nothing projected, nothing written");
});

// -------------------------------------------------------------------------------------------- authorizeWrite

it("authorizeWrite(tx) runs on start, submit and finish only, and a refusal rolls back", async () => {
  const user = await newUser(pool);
  const svc = service();
  const calls = [];
  const authorizeWrite = (...args) => {
    calls.push([args.length, typeof args[0]?.query]);
  };
  const { snapshot } = await svc.start(user, startBody({ size: 2 }), mcp({ authorizeWrite }));
  await svc.get(user, { sessionId: snapshot.sessionId }, mcp({ authorizeWrite }));
  await svc.results(user, { sessionId: snapshot.sessionId }, mcp({ authorizeWrite }));
  assert.deepEqual(calls, [[1, "function"]], "start only, with the transaction alone");
  const fed = await svc.submit(user, act(snapshot), mcp({ authorizeWrite }));
  await svc.finish(
    user,
    { sessionId: fed.snapshot.sessionId, expectedSessionVersion: fed.snapshot.sessionVersion },
    mcp({ authorizeWrite }),
  );
  assert.equal(calls.length, 3);

  const again = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  const before = await dumpDb(pool, user);
  await assert.rejects(svc.submit(user, act(again.snapshot), mcp({ authorizeWrite: refuse })), Refused);
  await assert.rejects(svc.start(user, startBody({ size: 2 }), mcp({ authorizeWrite: refuse })), Refused);
  assert.deepEqual(await dumpDb(pool, user), before);
  await assert.rejects(
    svc.start(user, startBody(), mcp({ guardWrite: () => {} })),
    TypeError,
    "the old name is not a hook",
  );
});

it("authorizeWrite runs after the user row lock and before the first session row lock (lock order)", async () => {
  const MARK = "SELECT 'authorize-write' AS mark";
  const authorizeWrite = (tx) => tx.query(MARK);
  const order = (statements) => {
    const user = statements.findIndex((s) => /FROM "user" WHERE id = \$1 FOR KEY SHARE/.test(s));
    const mark = statements.indexOf(MARK);
    const session = statements.findIndex((s) => /academy_session\b[\s\S]*FOR UPDATE/.test(s));
    return { user, mark, session };
  };
  const user = await newUser(pool);
  const run = async (fn) => {
    const rec = recordingPool(pool);
    const svc = createSessionService({ pool: rec, bank: bank0, now: clockAt().now, random: lcg(3) });
    const out = await fn(svc);
    return { out, at: order(rec.statements) };
  };
  const started = await run((svc) => svc.start(user, startBody({ size: 2 }), mcp({ authorizeWrite })));
  const fed = await run((svc) => svc.submit(user, act(started.out.snapshot), mcp({ authorizeWrite })));
  const done = await run((svc) =>
    svc.finish(
      user,
      { sessionId: fed.out.snapshot.sessionId, expectedSessionVersion: fed.out.snapshot.sessionVersion },
      mcp({ authorizeWrite }),
    ),
  );
  for (const [name, { at }] of Object.entries({ start: started, submit: fed, finish: done })) {
    assert.ok(
      at.user >= 0 && at.mark >= 0 && at.session >= 0,
      `${name}: every statement seen ${JSON.stringify(at)}`,
    );
    assert.ok(at.user < at.mark, `${name}: after the user row lock`);
    assert.ok(at.mark < at.session, `${name}: before the first session row lock`);
  }
});

// -------------------------------------------------------------------------------------------------- bankFor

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

it("a bankFor that returns no view fails closed: an error and nothing created, never the full bank", async () => {
  const svc = service();
  for (const nothing of [undefined, null]) {
    const user = await newUser(pool);
    const before = await dumpDb(pool, user);
    await assert.rejects(
      svc.start(user, startBody({ size: 6 }), mcp({ bankFor: () => nothing })),
      TypeError,
      `bankFor returned ${nothing}`,
    );
    assert.deepEqual(await dumpDb(pool, user), before);
  }
});

it("restrictBank keeps an unlisted course undefined and a filtered-out course empty", () => {
  const restricted = restrictBank(bank0, () => false);
  assert.equal(restricted.listQuestions("course-one").length, 0);
  assert.equal(restricted.listQuestions("no-such-course"), undefined);
  assert.equal(restricted.getQuestion("q-p-a1")?.id, "q-p-a1", "the lookup is the bank's own");
  assert.throws(() => restrictBank(bank0, null), TypeError);
});

it("the candidate filter and the content gate share one per-question predicate", async () => {
  const listed = bank0.getQuestion("q-p-a1");
  const stale = bank0.getQuestion("q-p-b2");
  /** @type {import("../server/academy/session/content-gate.mjs").Allowlist} */
  const list = {
    state: "loaded",
    course: "course-one",
    entries: new Map([
      [listed.id, disclosureDigest(listed.question)],
      [stale.id, `sha256:${"0".repeat(64)}`],
    ]),
  };
  /** @type {import("../server/academy/session/content-gate.mjs").Allowlist} */
  const empty = { state: "missing", course: "course-one", entries: new Map() };
  assert.equal(isPermittedEntry(list, listed), true);
  assert.equal(isPermittedEntry(list, stale), false, "a stale digest");
  assert.equal(isPermittedEntry(list, bank0.getQuestion("q-p-a2")), false, "unlisted");
  assert.equal(isPermittedEntry(list, undefined), false, "not in the bank");
  assert.equal(isPermittedEntry({ ...list, course: "course-two" }, listed), false, "another course's list");
  assert.equal(isPermittedEntry({ ...list, state: "invalid" }, listed), false, "a list that is not loaded");

  const bankFor = createCandidateFilter({ bank: bank0, allowlist: () => list });
  const gate = createContentGate({ bank: bank0, allowlist: () => list });
  const user = await newUser(pool);
  const { snapshot } = await service().start(user, startBody({ size: 6 }), mcp({ bankFor, gate }));
  assert.equal(
    snapshot.counts.total,
    1,
    "only the permitted question is drawn, and the gate lets it through",
  );
  assert.equal(snapshot.currentItem.questionId, listed.id);
  await assert.rejects(
    service().start(
      await newUser(pool),
      startBody(),
      mcp({ bankFor, gate: createContentGate({ bank: bank0, allowlist: () => empty }) }),
    ),
    ContentNotPermitted,
  );
  const none = createCandidateFilter({ bank: bank0, allowlist: () => empty });
  await assert.rejects(
    service().start(await newUser(pool), startBody(), mcp({ bankFor: none })),
    (err) => /** @type {any} */ (err).code === "no_eligible_questions",
  );
});

// ---------------------------------------------------------------------------------------------------- purge

it("every start purges, MCP starts with every hook included; there is no hook to skip it", async () => {
  const transactions = async (options) => {
    const user = await newUser(pool);
    const rec = recordingPool(pool);
    const svc = createSessionService({ pool: rec, bank: bank0, now: clockAt().now, random: lcg(3) });
    await svc.start(user, startBody(), options);
    return rec.statements.filter((s) => /^\s*BEGIN\b/.test(s)).length;
  };
  assert.equal(await transactions(undefined), 2, "a web start and its purge");
  assert.equal(
    await transactions(mcp({ gate: () => {}, authorizeWrite: () => {}, bankFor: () => bank0 })),
    2,
    "an MCP start and its purge",
  );
  const user = await newUser(pool);
  await assert.rejects(service().start(user, startBody(), mcp({ purge: false })), TypeError);
});

// ------------------------------------------------------------------------------------------------- clientId

it("the OAuth client is stored with an MCP answer, required for one, and refused anywhere else", async () => {
  const svc = service();
  const user = await newUser(pool);
  const { snapshot } = await svc.start(user, startBody({ size: 2 }), { channel: "mcp" });
  await svc.submit(user, act(snapshot), mcp());
  const web = await newUser(pool);
  const w = await svc.start(web, startBody({ size: 2 }));
  await svc.submit(web, act(w.snapshot));
  const via = async (id) =>
    (
      await pool.query(
        `SELECT answered_via, client_id FROM academy_session_item WHERE session_id = $1 AND position = 0`,
        [id],
      )
    ).rows[0];
  assert.deepEqual(await via(snapshot.sessionId), { answered_via: "mcp", client_id: CLIENT });
  assert.deepEqual(await via(w.snapshot.sessionId), { answered_via: "web", client_id: null });

  // An MCP answer that names no client is refused before anything is read or written (R21).
  const noClient = await newUser(pool);
  const n = await svc.start(noClient, startBody({ size: 2 }), { channel: "mcp" });
  const before = await dumpDb(pool, noClient);
  for (const options of [
    { channel: "mcp" },
    { channel: "mcp", hooks: {} },
    { channel: "mcp", hooks: { clientId: null } },
    { channel: "mcp", hooks: { clientId: undefined } },
    mcp({ clientId: "" }),
  ]) {
    await assert.rejects(svc.submit(noClient, act(n.snapshot), options), TypeError, JSON.stringify(options));
  }
  assert.deepEqual(await dumpDb(pool, noClient), before);

  await assert.rejects(
    svc.submit(web, act(w.snapshot), { channel: "web", hooks: { clientId: CLIENT } }),
    TypeError,
  );
  await assert.rejects(svc.submit(web, act(w.snapshot), mcp({ gate: "no" })), TypeError);
});
