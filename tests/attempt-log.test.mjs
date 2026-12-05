// Postgres: server/app.mjs runs initDb() against the CI database.
import { describe } from "node:test";
import { app } from "../server/app.mjs";
import { authPool } from "../server/auth.mjs";
import { getUserAttempts, getUserAttemptLog, getUserLatestAttemptsIn } from "../server/db.mjs";
import { authedUser } from "./helpers/auth-test-helper.mjs";
import { attemptLogCases } from "./helpers/attempt-log-cases.mjs";

const cookies = new Map();
let n = 0;

describe("attempt log (postgres)", () => {
  attemptLogCases({
    store: "postgres",
    newUser: async () => {
      const { cookie, userId } = await authedUser({ githubLogin: `attempt-log-${process.pid}-${n++}` });
      cookies.set(userId, cookie);
      return userId;
    },
    seed: async (userId, rows) => {
      for (const r of rows) {
        await authPool.query(
          `INSERT INTO attempts (id, user_id, question_id, domain, correct, attempted_at)
           VALUES ($1, $2, $3, $4, $5, $6);`,
          [r.id, userId, r.questionId, r.domain, r.correct, r.attemptedAt],
        );
      }
    },
    getUserAttempts,
    getUserAttemptLog,
    getUserLatestAttemptsIn,
    restAttempts: async (userId) => {
      const res = await app.request("/api/attempts", { headers: { Cookie: cookies.get(userId) } });
      return (await res.json()).attempts ?? [];
    },
    rawRows: async (userId) =>
      (await authPool.query(`SELECT * FROM attempts WHERE user_id = $1 ORDER BY id;`, [userId])).rows,
  });
});
