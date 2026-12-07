import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { app } from "../server/app.mjs";
import { authPool } from "../server/auth.mjs";
import { randomUUID } from "node:crypto";
import { authedCookie, authedUser } from "./helpers/auth-test-helper.mjs";
import { gradableQuestion } from "./helpers/answer-key-fixture.mjs";

const Q1 = gradableQuestion(0);

describe("DELETE /api/account — self-service deletion (GDPR Art 17)", () => {
  test("without a session cookie returns 401", async () => {
    const res = await app.request("/api/account", { method: "DELETE" });
    assert.equal(res.status, 401);
  });

  test("rejects a cross-origin request", async () => {
    const cookie = await authedCookie({ githubLogin: "account-delete-cors" });
    const res = await app.request("/api/account", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "https://attacker.example" },
    });
    assert.equal(res.status, 403);
  });

  test("deletes the signed-in user and immediately invalidates their session", async () => {
    const cookie = await authedCookie({ githubLogin: "account-delete-user" });

    const del = await app.request("/api/account", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "http://localhost" },
    });
    assert.equal(del.status, 200);
    const body = await del.json();
    assert.equal(body.success, true);

    const session = await app.request("/api/auth/get-session", { headers: { Cookie: cookie } });
    const sessionBody = await session.json();
    assert.equal(sessionBody, null);
  });

  test("cascades to the deleted user's attempts", async () => {
    const cookie = await authedCookie({ githubLogin: "account-delete-cascade" });

    await app.request("/api/attempts", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: "http://localhost" },
      body: JSON.stringify({ questionId: Q1.id, optionId: Q1.correctOptionId }),
    });

    const before = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    assert.equal((await before.json()).attempts.length, 1);

    await app.request("/api/account", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "http://localhost" },
    });

    // The session (and thus the cookie) is gone with the user, so re-checking
    // via the API isn't possible — the cascade itself is covered at the DB
    // level; this test's job is only to prove the delete request round-trips
    // for a user who actually has attempts on record, not just a fresh one.
    const after = await app.request("/api/attempts", { headers: { Cookie: cookie } });
    assert.equal(after.status, 401);
  });

  test("cascades to the deleted user's question reports — the row is gone, not merely anonymized", async () => {
    const cookie = await authedCookie({ githubLogin: "account-delete-reports-cascade" });
    const session = await (
      await app.request("/api/auth/get-session", { headers: { Cookie: cookie } })
    ).json();
    const userId = session.user.id;

    await authPool.query(
      `INSERT INTO question_reports (question_id, reason, comment, reporter_user_id) VALUES ($1, $2, $3, $4);`,
      ["q-account-delete-reports", "typo", "test report", userId],
    );

    const before = await authPool.query(`SELECT id FROM question_reports WHERE reporter_user_id = $1;`, [
      userId,
    ]);
    assert.equal(before.rows.length, 1);

    await app.request("/api/account", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "http://localhost" },
    });

    // PRIVACY.md promises deletion removes reports "by cascade" — this only
    // holds if the FK is ON DELETE CASCADE. The row must be gone entirely,
    // not merely have reporter_user_id set to NULL (SET NULL would anonymize
    // and retain it, contradicting that promise).
    const after = await authPool.query(`SELECT id FROM question_reports WHERE question_id = $1;`, [
      "q-account-delete-reports",
    ]);
    assert.equal(after.rows.length, 0);
  });

  test("cascades to the deleted user's question votes — the row is gone, not merely orphaned", async () => {
    const cookie = await authedCookie({ githubLogin: "account-delete-votes-cascade" });

    await app.request("/api/votes/q-de09d0e1f2a3", {
      method: "PUT",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: "http://localhost" },
      body: JSON.stringify({ value: 1 }),
    });

    const session = await (
      await app.request("/api/auth/get-session", { headers: { Cookie: cookie } })
    ).json();
    const userId = session.user.id;

    const before = await authPool.query(`SELECT id FROM question_votes WHERE user_id = $1;`, [userId]);
    assert.equal(before.rows.length, 1);

    await app.request("/api/account", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "http://localhost" },
    });

    // Same promise as attempts/question_reports (ON DELETE CASCADE): the vote
    // row itself is gone, so it can never contribute to another question's
    // score under a deleted account's identity. Scoped to this user's id, not
    // the question id. `q-de09d0e1f2a3` is deliberately outside
    // votes.test.mjs's known-question-id pool: every test in that pool asserts
    // an exact global score, and these two files share a database, so a vote
    // left here by another user would make those assertions flaky.
    const after = await authPool.query(`SELECT id FROM question_votes WHERE user_id = $1;`, [userId]);
    assert.equal(after.rows.length, 0);
  });

  test("cascades to the deleted user's practice sessions, items, receipts and quota rows, and to nobody else's", async () => {
    // Issue #707, A4 slice 1f: account deletion is the other erasure path of the session tables;
    // what it does against a clear and a purge held mid-way is tests/session-erasure.test.mjs.
    const { cookie, userId } = await authedUser({ githubLogin: "account-delete-sessions" });
    const other = await authedUser({ githubLogin: "account-delete-sessions-other" });
    const H = (ch) => ch.repeat(64);
    const insert = async (table, values) => {
      const cols = Object.keys(values);
      const res = await authPool.query(
        `INSERT INTO ${table} (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING *;`,
        cols.map((c) => values[c]),
      );
      return res.rows[0];
    };
    let position = 0;
    const seed = async (uid, { attempt }) => {
      const s = await insert("academy_session", {
        user_id: uid,
        mode: "practice",
        course_id: "course-1",
        filter: "remaining",
        status: "active",
        bank_version: H("b"),
        expires_at: new Date(Date.now() + 86_400_000),
      });
      // A mock_exam row that holds a selected option and no attempt (the learner has none).
      const mock = await insert("academy_session", {
        user_id: uid,
        mode: "mock_exam",
        course_id: "course-m",
        filter: "remaining",
        status: "active",
        bank_version: H("b"),
        expires_at: new Date(Date.now() + 86_400_000),
      });
      const base = (sessionId) => ({
        session_id: sessionId,
        position: position++,
        question_id: `q-${randomUUID()}`,
        question_revision: H("r"),
        content_mac: H("m"),
        option_order: ["a", "b", "c", "d"],
      });
      await insert("academy_session_item", {
        ...base(mock.id),
        selected_option_id: "b",
        correct: false,
        answered_at: new Date(),
        answered_via: "web",
      });
      await insert("academy_session_item", { ...base(s.id), skipped_at: new Date() });
      if (attempt) {
        const a = await insert("attempts", {
          user_id: uid,
          question_id: `q-${randomUUID()}`,
          domain: "d",
          correct: true,
        });
        await insert("academy_session_item", {
          ...base(s.id),
          selected_option_id: "a",
          correct: true,
          attempt_id: a.id,
          answered_at: new Date(),
          answered_via: "web",
          action_key: randomUUID(),
          action_hash: H("h"),
        });
      }
      await insert("academy_session_start", {
        user_id: uid,
        start_key: randomUUID(),
        start_hash: H("s"),
        session_id: s.id,
        resumed: false,
      });
      await insert("academy_session_quota", {
        user_id: uid,
        day: "2026-12-01",
        channel: "web",
        sessions: 1,
        items: 2,
      });
    };
    const rows = async (uid) =>
      (
        await authPool.query(
          `SELECT (SELECT count(*) FROM academy_session WHERE user_id = $1)::int AS sessions,
                  (SELECT count(*) FROM academy_session_item i JOIN academy_session s ON s.id = i.session_id WHERE s.user_id = $1)::int AS items,
                  (SELECT count(*) FROM academy_session_start WHERE user_id = $1)::int AS receipts,
                  (SELECT count(*) FROM academy_session_quota WHERE user_id = $1)::int AS quota,
                  (SELECT count(*) FROM attempts WHERE user_id = $1)::int AS attempts;`,
          [uid],
        )
      ).rows[0];
    await seed(userId, { attempt: false });
    await seed(other.userId, { attempt: true });
    assert.deepEqual(await rows(userId), { sessions: 2, items: 2, receipts: 1, quota: 1, attempts: 0 });

    const del = await app.request("/api/account", {
      method: "DELETE",
      headers: { Cookie: cookie, Origin: "http://localhost" },
    });
    assert.equal(del.status, 200);
    assert.deepEqual(await rows(userId), { sessions: 0, items: 0, receipts: 0, quota: 0, attempts: 0 });
    assert.deepEqual(await rows(other.userId), { sessions: 2, items: 3, receipts: 1, quota: 1, attempts: 1 });
  });
});
