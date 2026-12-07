import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { app } from "../server/app.mjs";
import { authPool } from "../server/auth.mjs";
import { authedCookie as createAuthedCookie, authedUser } from "./helpers/auth-test-helper.mjs";
import { gradableQuestion } from "./helpers/answer-key-fixture.mjs";

// Attempts are graded against the real answer key in content/ (issue #208).
// Each learner below has their own attempt history, so the same questions can
// be reused across tests without one test's rows leaking into another's.
const Q1 = gradableQuestion(0);
const Q2 = gradableQuestion(1);
const right = (q) => ({ questionId: q.id, optionId: q.correctOptionId });
const wrong = (q) => ({ questionId: q.id, optionId: q.wrongOptionId });

async function authedCookie(_githubId, githubLogin) {
  return createAuthedCookie({ githubLogin });
}

describe("Attempt sync API", () => {
  test("POST /api/attempts without a session cookie returns 401 and writes nothing", async () => {
    const res = await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(right(Q1)),
    });

    assert.equal(res.status, 401);
  });

  test("GET /api/attempts without a session cookie returns 401", async () => {
    const res = await app.request("/api/attempts");
    assert.equal(res.status, 401);
  });

  test("POST then GET /api/attempts round-trips a stored attempt for the authenticated user", async () => {
    const cookie = await authedCookie(50001, "attempts-user-1");

    const postRes = await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(right(Q1)),
    });

    assert.equal(postRes.status, 201);
    const postBody = await postRes.json();
    assert.equal(postBody.success, true);
    assert.equal(postBody.attempt.questionId, Q1.id);
    assert.equal(postBody.attempt.domain, Q1.domain);
    assert.equal(postBody.attempt.correct, true);
    assert.ok(postBody.attempt.attemptedAt);

    const getRes = await app.request("/api/attempts", {
      headers: { Cookie: cookie },
    });
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    const found = getBody.attempts.find((a) => a.questionId === Q1.id);
    assert.ok(found);
    assert.equal(found.correct, true);
  });

  test("an attempt is stored and returned with no course association", async () => {
    // Course membership is content metadata (questionId -> question.course_id),
    // not learner telemetry. Nothing about a learner's chosen course may be
    // transmitted to or persisted by the server, so both the write path and the
    // read path must be free of it — the client scopes progress per course by
    // intersecting these attempts with the active course's question ids.
    const cookie = await authedCookie(50005, "attempts-user-5");

    const postRes = await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(right(Q1)),
    });
    assert.equal(postRes.status, 201);

    const postBody = await postRes.json();
    assert.deepEqual(Object.keys(postBody.attempt).sort(), [
      "attemptedAt",
      "correct",
      "domain",
      "questionId",
    ]);

    const getRes = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    const getBody = await getRes.json();
    const found = getBody.attempts.find((a) => a.questionId === Q1.id);
    assert.ok(found);
    assert.deepEqual(Object.keys(found).sort(), ["attemptedAt", "correct", "domain", "questionId"]);
  });

  test("a courseId sent by a stale client is ignored, never stored or echoed back", async () => {
    const cookie = await authedCookie(50006, "attempts-user-6");

    const res = await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ ...right(Q1), courseId: "ai-leader" }),
    });

    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.attempt.courseId, undefined);
    assert.ok(!JSON.stringify(body).includes("ai-leader"));
  });

  test("POST /api/attempts rejects a missing questionId with 400 and does not persist it", async () => {
    const cookie = await authedCookie(50002, "attempts-user-2");

    const res = await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ optionId: Q1.correctOptionId }),
    });

    assert.equal(res.status, 400);

    const getRes = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    const getBody = await getRes.json();
    assert.equal(getBody.attempts.length, 0);
  });

  test("POST /api/attempts rejects a missing or non-string optionId with 400 and does not persist it", async () => {
    const cookie = await authedCookie(50003, "attempts-user-3");

    for (const body of [
      { questionId: Q1.id },
      { questionId: Q1.id, optionId: 1 },
      // The pre-#208 payload: a boolean the server used to trust.
      { questionId: Q1.id, domain: Q1.domain, correct: true },
    ]) {
      const res = await app.request("/api/attempts", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, JSON.stringify(body));
    }

    const getRes = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    const getBody = await getRes.json();
    assert.equal(getBody.attempts.length, 0);
  });

  test("a forged correct=true with a wrong option is stored as incorrect (issue #208)", async () => {
    const cookie = await authedCookie(50010, "attempts-user-10");

    const res = await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ ...wrong(Q1), correct: true, domain: "forged-domain" }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.attempt.correct, false);
    assert.equal(body.attempt.domain, Q1.domain);

    const getRes = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    const found = (await getRes.json()).attempts.find((a) => a.questionId === Q1.id);
    assert.ok(found);
    assert.equal(found.correct, false);
    assert.equal(found.domain, Q1.domain);
  });

  test("the correct option is stored as correct even when the client claims correct=false", async () => {
    const cookie = await authedCookie(50011, "attempts-user-11");

    const res = await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ ...right(Q1), correct: false }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).attempt.correct, true);
  });

  test("optionId null (a Mock exam question left unanswered) is stored as incorrect", async () => {
    const cookie = await authedCookie(50012, "attempts-user-12");

    const res = await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ questionId: Q1.id, optionId: null, correct: true }),
    });
    assert.equal(res.status, 201);
    assert.equal((await res.json()).attempt.correct, false);
  });

  test("an unknown questionId or optionId is rejected with 400 and not persisted", async () => {
    const cookie = await authedCookie(50013, "attempts-user-13");

    for (const body of [
      { questionId: "q-does-not-exist", optionId: "a" },
      { questionId: Q1.id, optionId: "z" },
      // A rendered position is not an option id.
      { questionId: Q1.id, optionId: "0" },
    ]) {
      const res = await app.request("/api/attempts", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400, JSON.stringify(body));
    }

    const getRes = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    assert.equal((await getRes.json()).attempts.length, 0);
  });

  test("re-recording an attempt keeps only the latest value per questionId", async () => {
    const cookie = await authedCookie(50004, "attempts-user-4");

    await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(wrong(Q1)),
    });

    await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(right(Q1)),
    });

    const getRes = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    const getBody = await getRes.json();
    const matches = getBody.attempts.filter((a) => a.questionId === Q1.id);
    assert.equal(matches.length, 1);
    assert.equal(matches[0].correct, true);
  });

  test("DELETE /api/attempts without a session cookie returns 401 and deletes nothing", async () => {
    const cookie = await authedCookie(50106, "attempts-user-106");
    await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(right(Q1)),
    });

    const deleteRes = await app.request("/api/attempts", { method: "DELETE" });
    assert.equal(deleteRes.status, 401);

    const getRes = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    const getBody = await getRes.json();
    assert.ok(getBody.attempts.find((a) => a.questionId === Q1.id));
  });

  test("DELETE /api/attempts erases every attempt for the authenticated user — Clear history", async () => {
    const cookie = await authedCookie(50107, "attempts-user-107");

    await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(right(Q1)),
    });
    await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify(wrong(Q2)),
    });

    const deleteRes = await app.request("/api/attempts", {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(deleteRes.status, 200);
    const deleteBody = await deleteRes.json();
    assert.equal(deleteBody.success, true);

    const getRes = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    const getBody = await getRes.json();
    assert.equal(getBody.attempts.length, 0);
  });

  test("DELETE /api/attempts does not touch another learner's attempts", async () => {
    const cookieA = await authedCookie(50108, "attempts-user-108");
    const cookieB = await authedCookie(50109, "attempts-user-109");

    await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieA },
      body: JSON.stringify(right(Q1)),
    });
    await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookieB },
      body: JSON.stringify(right(Q2)),
    });

    await app.request("/api/attempts", { method: "DELETE", headers: { Cookie: cookieA } });

    const getResA = await app.request("/api/attempts", { headers: { Cookie: cookieA } });
    assert.equal((await getResA.json()).attempts.length, 0);

    const getResB = await app.request("/api/attempts", { headers: { Cookie: cookieB } });
    const bodyB = await getResB.json();
    assert.ok(bodyB.attempts.find((a) => a.questionId === Q2.id));
  });
});

// "Clear history" also erases the learner's server-side practice sessions (issue #707, A4 slice
// 1f): the sessions go first, with their items and receipts, then the attempts, in one
// transaction. What the clear does under concurrency is tests/session-erasure.test.mjs.
describe("Clear history and practice sessions", () => {
  const H = (ch) => ch.repeat(64);
  const sid = () => crypto.randomUUID();
  async function row(table, values) {
    const cols = Object.keys(values);
    const res = await authPool.query(
      `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *;`,
      cols.map((c) => values[c]),
    );
    return res.rows[0];
  }
  const session = (userId, over = {}) =>
    row("academy_session", {
      user_id: userId,
      mode: "practice",
      course_id: `course-${sid().slice(0, 8)}`,
      filter: "remaining",
      status: "active",
      bank_version: H("b"),
      expires_at: new Date(Date.now() + 30 * 86_400_000),
      ...over,
    });
  let position = 0;
  const item = (sessionId, over = {}) =>
    row("academy_session_item", {
      session_id: sessionId,
      position: position++,
      question_id: `q-${sid()}`,
      question_revision: H("r"),
      content_mac: H("m"),
      option_order: ["a", "b", "c", "d"],
      ...over,
    });
  async function counts(userId) {
    const res = await authPool.query(
      `SELECT (SELECT count(*) FROM attempts WHERE user_id = $1)::int AS attempts,
              (SELECT count(*) FROM academy_session WHERE user_id = $1)::int AS sessions,
              (SELECT count(*) FROM academy_session_item i JOIN academy_session s ON s.id = i.session_id WHERE s.user_id = $1)::int AS items,
              (SELECT count(*) FROM academy_session_start WHERE user_id = $1)::int AS receipts,
              (SELECT coalesce(json_agg(json_build_object('channel', channel, 'sessions', sessions, 'items', items) ORDER BY channel), '[]'::json)
                 FROM academy_session_quota WHERE user_id = $1) AS quota;`,
      [userId],
    );
    return res.rows[0];
  }
  // Compared by value, not counted: a clear that zeroed the counters would reset the caps of the
  // day. `seeded` writes sessions 2 and items 3 for the web channel.
  const QUOTA = [{ channel: "web", sessions: 2, items: 3 }];
  const clear = (cookie) =>
    app.request("/api/attempts", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "http://localhost" },
    });

  async function seeded(login) {
    const { cookie, userId } = await authedUser({ githubLogin: login });
    const answeredAttempt = await row("attempts", {
      user_id: userId,
      question_id: `q-${sid()}`,
      domain: "d",
      correct: true,
    });
    const s1 = await session(userId, { course_id: "course-1" });
    await item(s1.id, {
      selected_option_id: "a",
      correct: true,
      attempt_id: answeredAttempt.id,
      answered_at: new Date(),
      answered_via: "web",
      action_key: sid(),
      action_hash: H("h"),
    });
    await item(s1.id);
    await row("academy_session_start", {
      user_id: userId,
      start_key: sid(),
      start_hash: H("s"),
      session_id: s1.id,
      resumed: false,
    });
    const s2 = await session(userId, { course_id: "course-2" });
    await item(s2.id, { skipped_at: new Date() });
    await row("academy_session_quota", {
      user_id: userId,
      day: "2026-12-01",
      channel: "web",
      sessions: 2,
      items: 3,
    });
    return { cookie, userId };
  }

  test("erases the learner's sessions, items and receipts with the attempts, keeps the quota rows, answers as before", async () => {
    const a = await seeded("clear-sessions-a");
    const b = await seeded("clear-sessions-b");
    assert.deepEqual(await counts(a.userId), {
      attempts: 1,
      sessions: 2,
      items: 3,
      receipts: 1,
      quota: QUOTA,
    });

    const res = await clear(a.cookie);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true });

    assert.deepEqual(await counts(a.userId), {
      attempts: 0,
      sessions: 0,
      items: 0,
      receipts: 0,
      quota: QUOTA,
    });
    assert.deepEqual(
      await counts(b.userId),
      { attempts: 1, sessions: 2, items: 3, receipts: 1, quota: QUOTA },
      "another learner's sessions are untouched",
    );
    const list = await app.request("/api/attempts", { headers: { Cookie: a.cookie } });
    assert.deepEqual((await list.json()).attempts, []);
  });

  test("a learner with sessions and no attempt at all loses the sessions, a mock_exam row with a selected option included", async () => {
    const { cookie, userId } = await authedUser({ githubLogin: "clear-sessions-no-attempt" });
    const mock = await session(userId, { mode: "mock_exam", course_id: "course-m" });
    await item(mock.id, {
      selected_option_id: "b",
      correct: false,
      answered_at: new Date(),
      answered_via: "web",
    });
    const skipOnly = await session(userId, { course_id: "course-3" });
    await item(skipOnly.id, { skipped_at: new Date() });
    assert.deepEqual(await counts(userId), { attempts: 0, sessions: 2, items: 2, receipts: 0, quota: [] });

    const res = await clear(cookie);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true });
    assert.deepEqual(await counts(userId), { attempts: 0, sessions: 0, items: 0, receipts: 0, quota: [] });
  });

  test("a learner with nothing to clear still gets 200 {success:true}", async () => {
    const { cookie } = await authedUser({ githubLogin: "clear-sessions-nothing" });
    const res = await clear(cookie);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { success: true });
  });

  test("an unauthenticated clear leaves the sessions where they are", async () => {
    const a = await seeded("clear-sessions-401");
    const res = await app.request("/api/attempts", {
      method: "DELETE",
      headers: { Origin: "http://localhost" },
    });
    assert.equal(res.status, 401);
    assert.deepEqual(await counts(a.userId), {
      attempts: 1,
      sessions: 2,
      items: 3,
      receipts: 1,
      quota: QUOTA,
    });
  });
});
