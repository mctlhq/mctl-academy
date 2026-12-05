import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { isAttemptLog } from "../shared/progress.mjs";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { registerProgressTool } from "../server/academy/progress-tool.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// The study plan on the web Progress page (#712) and the one rule its read of
// GET /api/attempts shares with academy_get_progress. Synthetic rows only.

const row = (over = {}) => ({
  questionId: "q-fixture0000001",
  domain: "domain-1",
  correct: true,
  attemptedAt: "2026-01-01T00:00:00Z",
  ...over,
});

/** Rows that make a log unreadable, one reason each. */
const BAD_ROWS = {
  "a null row": null,
  "a row that is not an object": "q-fixture0000001",
  "an empty object": {},
  "no question id": row({ questionId: undefined }),
  "a numeric question id": row({ questionId: 7 }),
  "no correctness": row({ correct: undefined }),
  "correctness as a number": row({ correct: 1 }),
  "correctness as a string": row({ correct: "true" }),
  "no attempt time": row({ attemptedAt: undefined }),
  "a numeric attempt time": row({ attemptedAt: 0 }),
  "an attempt time that is no date": row({ attemptedAt: "not a date" }),
  "an invalid Date": row({ attemptedAt: new Date("not a date") }),
};

describe("the attempt log rule", () => {
  test("accepts an array of complete rows, with a string or a Date as the time", () => {
    for (const log of [
      [],
      [row()],
      [row(), row({ correct: false, attemptedAt: new Date(0) })],
      [row({ domain: undefined, extra: "kept" })],
    ]) {
      assert.equal(isAttemptLog(log), true, JSON.stringify(log));
    }
  });

  test("refuses anything that is not an array", () => {
    for (const log of [undefined, null, {}, "[]", 0, { length: 0 }]) {
      assert.equal(isAttemptLog(log), false, String(JSON.stringify(log)));
    }
  });

  test("one bad row fails the whole log, wherever it stands", () => {
    for (const [name, bad] of Object.entries(BAD_ROWS)) {
      for (const log of [[bad], [bad, row()], [row(), bad]]) {
        assert.equal(isAttemptLog(log), false, name);
      }
    }
  });

  test("academy_get_progress refuses a read with such a row as progress_unavailable", async (t) => {
    const catalog = loadAcademyCatalog(writeGeneratedFixture());
    t.mock.method(console, "error", () => {});
    for (const [name, bad] of Object.entries(BAD_ROWS)) {
      /** @type {any} */
      let handler;
      const server = { registerTool: (_name, _config, fn) => (handler = fn) };
      registerProgressTool(/** @type {any} */ (server), {
        catalog,
        getUserLatestAttemptsIn: async () => [row(), bad],
      });
      const res = await handler(
        { courseId: "course-one" },
        { authInfo: { extra: { userId: "synthetic-user" } } },
      );
      assert.equal(res.isError, true, name);
      assert.equal(res.structuredContent.error.code, "progress_unavailable", name);
    }
  });
});
