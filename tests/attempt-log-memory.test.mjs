// Memory fallback: imports only server/db.mjs and never calls initDb(), so the
// module-level pool stays null and every function runs on memAttempts.
import { describe, mock, after } from "node:test";
import { randomUUID } from "node:crypto";
import {
  getUserAttempts,
  getUserAttemptLog,
  getUserLatestAttemptsIn,
  recordUserAttempt,
} from "../server/db.mjs";
import { attemptLogCases } from "./helpers/attempt-log-cases.mjs";

mock.timers.enable({ apis: ["Date"], now: 0 });
after(() => mock.timers.reset());

describe("attempt log (memory store)", () => {
  attemptLogCases({
    store: "memory",
    newUser: async () => randomUUID(),
    seed: async (userId, rows) => {
      for (const r of rows) {
        mock.timers.setTime(Date.parse(r.attemptedAt));
        await recordUserAttempt({
          userId,
          questionId: r.questionId,
          domain: r.domain,
          correct: r.correct,
        });
      }
    },
    getUserAttempts,
    getUserAttemptLog,
    getUserLatestAttemptsIn,
  });
});
