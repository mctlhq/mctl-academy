// Memory fallback: imports only server/db.mjs and never calls initDb(), so the
// module-level pool stays null and every function runs on memAttempts.
import { describe, it, mock, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  deleteUserAttempts,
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

describe("clear history (memory store)", () => {
  it("deletes only the attempts of the learner and answers with their number", async () => {
    const [mine, other] = [randomUUID(), randomUUID()];
    for (const { userId, n } of [
      { userId: mine, n: 3 },
      { userId: other, n: 2 },
    ]) {
      for (let i = 0; i < n; i++) {
        await recordUserAttempt({ userId, questionId: `q-${i}`, domain: "d", correct: true });
      }
    }
    assert.equal(await deleteUserAttempts(mine), 3);
    assert.deepEqual(await getUserAttempts(mine), []);
    assert.equal((await getUserAttempts(other)).length, 2, "another learner's attempts stay");
    assert.equal(await deleteUserAttempts(mine), 0, "nothing left to delete");
  });
});
