import "./helpers/client-dist-fixture.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { buildRealGeneratedDir } from "./helpers/practice-sessions-probe.mjs";

/**
 * T13 of issue #707, slice 2a: parity of a session answer with `/api/attempts`, through the real app with
 * ACADEMY_SESSIONS=on and the repository's real generated bundle. A session answer is an attempt: progress
 * after answers given through a session equals progress after the same answers given through `/api/attempts`;
 * the latest-attempt rule (greatest `attempted_at`, then `id`) holds whichever route wrote last, also with the
 * two routes writing in parallel; and a new session selects by that same rule.
 *
 * Expected values are written out from the plan of each test, and the answer keys are read from the bundle
 * file, not from the module under test. The database is a throwaway one, migrated by the app's own boot; the
 * file skips without one, and throws under CI (helpers/oauth-db.mjs).
 */
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_SESSIONS = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
delete process.env.ACADEMY_MCP;
delete process.env.ACADEMY_MCP_AUTH;
// The real generated files, built from content/ into a directory of this test (server/generated is gitignored and
// absent in CI).
const GENERATED = buildRealGeneratedDir();
process.env.ACADEMY_MCP_GENERATED_DIR = GENERATED;

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { calculateProgressStats } = await import("../shared/progress.mjs");

const SKIP = db.skip ?? false;
after(async () => {
  rmSync(dirname(GENERATED), { recursive: true, force: true });
  await authPool.end().catch(() => {});
  await db.drop();
});
const it = (name, fn) => test(name, { skip: SKIP }, fn);

const BUNDLE = JSON.parse(readFileSync(`${GENERATED}/eligible-bundle.json`, "utf8"));
// The course is picked from the bundle, not named: quarantine shrinks courses. A session of size 50 has to hold
// every question of it (`remaining` below), and the parallel case needs eight.
const questionsOf = (course) => BUNDLE.filter((q) => q.course_id === course);
const COURSE = [...new Set(BUNDLE.map((q) => q.course_id))]
  .sort()
  .filter((course) => questionsOf(course).length >= 12 && questionsOf(course).length <= 50)
  .sort((a, b) => questionsOf(b).length - questionsOf(a).length)[0];
assert.ok(COURSE, "the real bundle holds a course of 12 to 50 questions");
const COURSE_QUESTIONS = questionsOf(COURSE);
const byId = new Map(BUNDLE.map((q) => [q.id, q]));
const rightOf = (id) => byId.get(id).options.find((o) => o.correct).id;
const wrongOf = (id) => byId.get(id).options.find((o) => !o.correct).id;
const ORIGIN = "http://localhost:8080";

let counter = 1;
let keySeq = 1;
const nextKey = () => `cccccccc-0000-4000-8000-${String(keySeq++).padStart(12, "0")}`;
async function api(cookie, method, path, body) {
  const url = new URL(`http://localhost${path}`);
  const res = await app.request(url.pathname + url.search, {
    method,
    headers: {
      cookie,
      "cf-connecting-ip": `198.51.100.${(counter++ % 250) + 1}`,
      ...(body === undefined ? {} : { "content-type": "application/json", origin: ORIGIN }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}
const startSession = (cookie, over = {}) =>
  api(cookie, "POST", "/api/practice-sessions/start", {
    idempotencyKey: nextKey(),
    courseId: COURSE,
    ...over,
  });
const submitOn = (cookie, snapshot, answer) => {
  const item = snapshot.currentItem;
  return api(cookie, "POST", "/api/practice-sessions/submit", {
    sessionId: snapshot.sessionId,
    expectedSessionVersion: snapshot.sessionVersion,
    questionId: item.questionId,
    questionRevision: item.questionRevision,
    idempotencyKey: nextKey(),
    ...(answer === "skip"
      ? { action: "skip" }
      : {
          action: "answer",
          optionId: answer === "right" ? rightOf(item.questionId) : wrongOf(item.questionId),
        }),
  });
};
const viaAttempts = (cookie, questionId, answer) =>
  api(cookie, "POST", "/api/attempts", {
    questionId,
    optionId: answer === "right" ? rightOf(questionId) : wrongOf(questionId),
  });
const attemptsOf = async (cookie) => (await api(cookie, "GET", "/api/attempts")).body.attempts;
const shape = (attempts) =>
  attempts
    .map(({ questionId, domain, correct }) => ({ questionId, domain, correct }))
    .sort((a, b) => (a.questionId < b.questionId ? -1 : 1));
const itemsOf = async (cookie, sessionId) => {
  const out = [];
  for (let cursor = 0; cursor !== null;) {
    const page = (
      await api(cookie, "GET", `/api/practice-sessions/results?sessionId=${sessionId}&cursor=${cursor}`)
    ).body;
    out.push(...page.items.map((i) => i.questionId));
    cursor = page.nextCursor;
  }
  return out;
};

it("progress after answers given through a session equals progress after the same answers given through /api/attempts", async () => {
  const L = await authedUser({ githubLogin: "t13-session" });
  const M = await authedUser({ githubLogin: "t13-direct" });
  // The plan, written out: three right, two wrong, one skipped, in the order the session shows its items.
  const plan = ["right", "wrong", "skip", "right", "wrong", "right"];
  const started = await startSession(L.cookie, { size: 6, filter: "all" });
  assert.equal(started.status, 200);
  let snapshot = started.body.snapshot;
  /** @type {[string, string][]} */
  const given = [];
  for (const answer of plan) {
    const questionId = snapshot.currentItem.questionId;
    const res = await submitOn(L.cookie, snapshot, answer);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    if (answer === "skip") {
      assert.deepEqual(res.body.feedback, { position: given.length, questionId, status: "skipped" });
    } else {
      assert.equal(
        res.body.feedback.correct,
        answer === "right",
        "the feedback grades like /api/attempts would",
      );
      assert.equal(
        res.body.feedback.selectedOptionId,
        answer === "right" ? rightOf(questionId) : wrongOf(questionId),
      );
    }
    given.push([questionId, answer]);
    snapshot = res.body.snapshot;
  }
  assert.equal(snapshot.status, "finished");
  assert.equal(snapshot.finishedReason, "completed");

  // The same answers, in the same order, through /api/attempts for another learner (the skip writes nothing).
  for (const [questionId, answer] of given) {
    if (answer !== "skip") assert.equal((await viaAttempts(M.cookie, questionId, answer)).status, 201);
  }
  const mine = await attemptsOf(L.cookie);
  const theirs = await attemptsOf(M.cookie);
  assert.equal(mine.length, 5, "five answers made five attempts; the skip made none");
  assert.deepEqual(shape(mine), shape(theirs));
  assert.ok(!mine.some((a) => a.questionId === given[2][0]), "the skipped question has no attempt");
  assert.deepEqual(Object.keys(mine[0]).sort(), ["attemptedAt", "correct", "domain", "questionId"]);

  // Progress, by the one function the client and /mcp/me use: equal, and equal to the plan.
  const progress = (attempts) => calculateProgressStats(COURSE_QUESTIONS, attempts);
  assert.deepEqual(progress(mine), progress(theirs));
  const p = progress(mine);
  assert.equal(p.totalAttempted, 5);
  assert.equal(p.totalCorrect, 3);
  assert.equal(p.totalMistakes, 2);
  assert.equal(p.totalBankQuestions, COURSE_QUESTIONS.length);
  assert.equal(p.totalUnseen, COURSE_QUESTIONS.length - 5);
});

it("the attempt a session answer writes is the one /api/attempts serves: same domain, same time", async () => {
  const L = await authedUser({ githubLogin: "t13-same-row" });
  const started = await startSession(L.cookie, { size: 2, filter: "all" });
  const questionId = started.body.snapshot.currentItem.questionId;
  const res = await submitOn(L.cookie, started.body.snapshot, "wrong");
  const served = (await attemptsOf(L.cookie)).find((a) => a.questionId === questionId);
  assert.equal(served.correct, false);
  assert.equal(served.domain, byId.get(questionId).domain);
  assert.equal(
    served.attemptedAt,
    res.body.feedback.attemptedAt,
    "feedback's attemptedAt is the serialization of /api/attempts",
  );
});

it("latest attempt: a /api/attempts write after a session answer is the latest, and a session answer after one is", async () => {
  const L = await authedUser({ githubLogin: "t13-latest" });
  const started = await startSession(L.cookie, { size: 4, filter: "all" });
  let snap = started.body.snapshot;
  const q1 = snap.currentItem.questionId;
  let q2;

  // (a) session answers wrong, then /api/attempts answers right: the latest is right.
  snap = (await submitOn(L.cookie, snap, "wrong")).body.snapshot;
  assert.equal((await attemptsOf(L.cookie)).find((a) => a.questionId === q1).correct, false);
  assert.equal((await viaAttempts(L.cookie, q1, "right")).status, 201);
  assert.equal(
    (await attemptsOf(L.cookie)).find((a) => a.questionId === q1).correct,
    true,
    "the later /api/attempts write is the latest",
  );
  // The session keeps what was answered in it: its own item says wrong, whatever the latest attempt says.
  const results = (await api(L.cookie, "GET", `/api/practice-sessions/results?sessionId=${snap.sessionId}`))
    .body;
  assert.deepEqual(
    {
      id: results.items[0].questionId,
      correct: results.items[0].correct,
      selected: results.items[0].selectedOptionId,
    },
    { id: q1, correct: false, selected: wrongOf(q1) },
  );

  // (b) /api/attempts answers right for the next question first, then the session answers it wrong: the latest is wrong.
  q2 = snap.currentItem.questionId;
  assert.equal((await viaAttempts(L.cookie, q2, "right")).status, 201);
  snap = (await submitOn(L.cookie, snap, "wrong")).body.snapshot;
  assert.equal(
    (await attemptsOf(L.cookie)).find((a) => a.questionId === q2).correct,
    false,
    "the later session answer is the latest",
  );

  // Two attempts each, and the rule picks by time then id, not by who wrote.
  for (const q of [q1, q2]) {
    const rows = await authPool.query(
      `SELECT count(*)::int AS n FROM attempts WHERE user_id = $1 AND question_id = $2`,
      [L.userId, q],
    );
    assert.equal(rows.rows[0].n, 2);
  }
});

it("latest attempt with the two routes writing in parallel: /api/attempts serves the row with the greatest time, then id", async () => {
  const L = await authedUser({ githubLogin: "t13-parallel" });
  const started = await startSession(L.cookie, { size: 8, filter: "all" });
  let snap = started.body.snapshot;
  const asked = [];
  for (let i = 0; i < 8; i += 1) {
    const questionId = snap.currentItem.questionId;
    asked.push(questionId);
    // The session answers right while /api/attempts answers wrong for the same question, at the same moment.
    const [sessionRes, attemptRes] = await Promise.all([
      submitOn(L.cookie, snap, "right"),
      viaAttempts(L.cookie, questionId, "wrong"),
    ]);
    assert.equal(sessionRes.status, 200, JSON.stringify(sessionRes.body));
    assert.equal(attemptRes.status, 201);
    snap = sessionRes.body.snapshot;
  }
  const served = await attemptsOf(L.cookie);
  assert.equal(served.length, 8);
  for (const questionId of asked) {
    const { rows } = await authPool.query(
      `SELECT correct FROM attempts WHERE user_id = $1 AND question_id = $2 ORDER BY attempted_at DESC, id DESC`,
      [L.userId, questionId],
    );
    assert.equal(rows.length, 2, "both routes wrote");
    assert.deepEqual(rows.map((r) => r.correct).sort(), [false, true]);
    assert.equal(
      served.find((a) => a.questionId === questionId).correct,
      rows[0].correct,
      `${questionId}: the latest by (time, id)`,
    );
  }
});

it("a new session selects by the same rule: the latest attempt written through /api/attempts decides `mistakes` and `remaining`", async () => {
  const L = await authedUser({ githubLogin: "t13-filters" });
  const [a, b, c] = COURSE_QUESTIONS.slice(0, 3).map((q) => q.id);
  // a and b answered wrong, c right, through /api/attempts only.
  for (const [q, answer] of [
    [a, "wrong"],
    [b, "wrong"],
    [c, "right"],
  ])
    await viaAttempts(L.cookie, q, answer);

  const sorted = (list) => [...list].sort();
  const mistakes = await startSession(L.cookie, { filter: "mistakes", size: 50 });
  assert.equal(mistakes.status, 200);
  assert.deepEqual(sorted(await itemsOf(L.cookie, mistakes.body.snapshot.sessionId)), sorted([a, b]));
  assert.equal(
    (
      await api(L.cookie, "POST", "/api/practice-sessions/finish", {
        sessionId: mistakes.body.snapshot.sessionId,
        expectedSessionVersion: 1,
      })
    ).status,
    200,
  );

  // b answered right afterwards: it leaves `mistakes`; a stays.
  await viaAttempts(L.cookie, b, "right");
  const again = await startSession(L.cookie, { filter: "mistakes", size: 50 });
  assert.deepEqual(await itemsOf(L.cookie, again.body.snapshot.sessionId), [a]);
  assert.equal(
    (
      await api(L.cookie, "POST", "/api/practice-sessions/finish", {
        sessionId: again.body.snapshot.sessionId,
        expectedSessionVersion: 1,
      })
    ).status,
    200,
  );

  // `remaining` is every question but those whose latest attempt is right: b and c are out, a is in.
  const remaining = await startSession(L.cookie, { filter: "remaining", size: 50 });
  const items = await itemsOf(L.cookie, remaining.body.snapshot.sessionId);
  assert.equal(items.length, COURSE_QUESTIONS.length - 2);
  assert.ok(items.includes(a) && !items.includes(b) && !items.includes(c));
  assert.equal(
    (
      await api(L.cookie, "POST", "/api/practice-sessions/finish", {
        sessionId: remaining.body.snapshot.sessionId,
        expectedSessionVersion: 1,
      })
    ).status,
    200,
  );

  // a answered right: no mistake is left, and `mistakes` has nothing to select.
  await viaAttempts(L.cookie, a, "right");
  const none = await startSession(L.cookie, { filter: "mistakes" });
  assert.equal(none.status, 409);
  assert.deepEqual(none.body, { error: "no_eligible_questions" });
});

it("a clear-history through /api/attempts removes the session answers too: no attempt and no session is left", async () => {
  const L = await authedUser({ githubLogin: "t13-clear" });
  const started = await startSession(L.cookie, { size: 3 });
  await submitOn(L.cookie, started.body.snapshot, "right");
  assert.equal((await attemptsOf(L.cookie)).length, 1);
  const cleared = await api(L.cookie, "DELETE", "/api/attempts");
  assert.equal(cleared.status, 200);
  assert.deepEqual(await attemptsOf(L.cookie), []);
  const gone = await api(
    L.cookie,
    "GET",
    `/api/practice-sessions/session?sessionId=${started.body.snapshot.sessionId}`,
  );
  assert.equal(gone.status, 404);
  assert.deepEqual(gone.body, { error: "not_found" });
});
