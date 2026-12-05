import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateProgressStats, latestPerQuestion, recommendDomain } from "../shared/progress.mjs";

const at = (s) => `2026-01-01T00:00:${String(s).padStart(2, "0")}Z`;
const att = (questionId, correct, s, domain = "d1") => ({ questionId, domain, correct, attemptedAt: at(s) });

const bank = [
  { id: "q1", domain: "d1" },
  { id: "q2", domain: "d1" },
  { id: "q3", domain: "d2" },
  { id: "q4", domain: "d2" },
];

test("latestPerQuestion keeps the newest row; on a tie the later input row wins", () => {
  const rows = [att("q1", false, 5), att("q1", true, 9), att("q2", true, 3), att("q2", false, 3)];
  const out = latestPerQuestion(rows);
  assert.equal(out.length, 2);
  assert.equal(out.find((a) => a.questionId === "q1").correct, true);
  assert.equal(out.find((a) => a.questionId === "q2").correct, false);
  assert.deepEqual(latestPerQuestion([]), []);
});

test("empty log: everything unseen, zeroed percentages", () => {
  const stats = calculateProgressStats(bank, [], { d1: "One" });
  assert.deepEqual(stats, {
    totalBankQuestions: 4,
    totalAttempted: 0,
    totalCorrect: 0,
    overallAccuracy: 0,
    totalMistakes: 0,
    totalUnseen: 4,
    solvedPercent: 0,
    domainProgress: [
      {
        domainId: "d1",
        domainTitle: "One",
        totalQuestions: 2,
        attemptedQuestions: 0,
        correctQuestions: 0,
        accuracy: 0,
        solvedPercent: 0,
        unseenQuestions: 2,
      },
      {
        domainId: "d2",
        domainTitle: "d2",
        totalQuestions: 2,
        attemptedQuestions: 0,
        correctQuestions: 0,
        accuracy: 0,
        solvedPercent: 0,
        unseenQuestions: 2,
      },
    ],
  });
  assert.equal(calculateProgressStats([], []).solvedPercent, 0);
});

test("mixed courses and retired ids are ignored; accuracy, coverage and solved stay distinct", () => {
  const attempts = [
    att("q1", true, 1),
    att("q2", false, 2),
    att("q3", true, 3, "d2"),
    att("other-course-q", true, 4),
    att("retired-q", false, 5),
    att("q2", true, 6), // later retry flips q2 to correct
    att("q4", false, 7, "d2"),
  ];
  const stats = calculateProgressStats(bank, attempts, {});
  assert.equal(stats.totalAttempted, 4);
  assert.equal(stats.totalCorrect, 3);
  assert.equal(stats.totalMistakes, 1);
  assert.equal(stats.totalUnseen, 0);
  assert.equal(stats.overallAccuracy, 75);
  assert.equal(stats.solvedPercent, 75);
  const d2 = stats.domainProgress.find((d) => d.domainId === "d2");
  assert.deepEqual(
    [d2.attemptedQuestions, d2.correctQuestions, d2.accuracy, d2.solvedPercent],
    [2, 1, 50, 50],
  );
});

test("accuracy (of attempted) differs from solved (of the whole bank)", () => {
  const stats = calculateProgressStats(bank, [att("q1", true, 1)], {});
  assert.equal(stats.overallAccuracy, 100);
  assert.equal(stats.solvedPercent, 25);
  assert.equal(stats.totalUnseen, 3);
});

test("tied timestamps resolve to the later row, as in the client", () => {
  const stats = calculateProgressStats(bank, [att("q1", true, 4), att("q1", false, 4)], {});
  assert.equal(stats.totalMistakes, 1);
  assert.equal(stats.totalCorrect, 0);
});

test("Date and ISO-string logs give deep-equal stats, including a tie", () => {
  const iso = [att("q1", false, 5), att("q1", true, 5), att("q2", true, 3)];
  const dates = iso.map((a) => ({ ...a, attemptedAt: new Date(a.attemptedAt) }));
  assert.deepEqual(calculateProgressStats(bank, dates, {}), calculateProgressStats(bank, iso, {}));
});

const dom = (domainId, correctQuestions, totalQuestions) =>
  /** @type {any} */ ({ domainId, correctQuestions, totalQuestions });
const pick = (domains, weights = {}) =>
  recommendDomain(domains, new Map(Object.entries(weights)))?.domainId ?? null;

test("recommendDomain: the lowest solved ratio wins over a heavier weight", () => {
  assert.equal(pick([dom("a", 3, 4), dom("b", 1, 4), dom("c", 2, 4)], { a: 90, b: 5, c: 5 }), "b");
  // A ratio, not a count of solved or of open questions.
  assert.equal(pick([dom("a", 2, 20), dom("b", 1, 2)]), "a");
});

test("recommendDomain: an equal ratio goes to the heavier weight", () => {
  assert.equal(pick([dom("a", 1, 2), dom("b", 2, 4)], { a: 10, b: 60 }), "b");
  assert.equal(pick([dom("a", 1, 2), dom("b", 2, 4)], { a: 60, b: 10 }), "a");
  // A domain without a weight counts as zero.
  assert.equal(pick([dom("a", 0, 2), dom("b", 0, 2)], { b: 1 }), "b");
});

test("recommendDomain: an equal ratio and weight goes to the smaller domain id", () => {
  assert.equal(pick([dom("b", 0, 2), dom("a", 0, 3)], { a: 50, b: 50 }), "a");
});

test("recommendDomain: a solved domain is never picked; all solved or empty is null", () => {
  assert.equal(pick([dom("a", 2, 2), dom("b", 3, 4)], { a: 99 }), "b");
  assert.equal(pick([dom("a", 2, 2), dom("b", 4, 4)]), null);
  assert.equal(pick([]), null);
  assert.equal(recommendDomain(calculateProgressStats([], []).domainProgress, new Map()), null);
});

test("recommendDomain leaves its input in place", () => {
  const domains = [dom("b", 1, 2), dom("a", 0, 2)];
  pick(domains);
  assert.deepEqual(
    domains.map((d) => d.domainId),
    ["b", "a"],
  );
});
