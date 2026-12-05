import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  calculateProgressStats,
  latestPerQuestion,
  recommendDomain,
  studyPlan,
} from "../shared/progress.mjs";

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

// ---------------------------------------------------------------------------
// studyPlan (#712): every domain of a course as one step.

/**
 * domainProgress as calculateProgressStats gives it, from
 * `{ domainId: [published, solved, wrong] }`. A domain with nothing published
 * gets no row, as in the real statistics.
 */
function progressOf(spec) {
  const questions = [];
  const attempts = [];
  for (const [domain, [published, solved, wrong = 0]] of Object.entries(spec)) {
    for (let i = 0; i < published; i += 1) {
      const id = `${domain}-q${i}`;
      questions.push({ id, domain });
      if (i < solved + wrong) attempts.push({ questionId: id, correct: i < solved, attemptedAt: at(1) });
    }
  }
  return calculateProgressStats(questions, attempts).domainProgress;
}
const weightsOf = (weights = {}) => new Map(Object.entries(weights));
const catalogOf = (...ids) => ids.map((id) => ({ id }));
const idsOf = (plan) => plan.map((s) => s.domainId);
const STEP_KEYS = ["domainId", "weight", "published", "solved", "openMistakes", "unseen", "state", "next"];

test("studyPlan: work steps follow the solved ratio, not the weight", () => {
  const plan = studyPlan(
    progressOf({ a: [4, 3], b: [4, 1], c: [4, 2] }),
    weightsOf({ a: 90, b: 5, c: 5 }),
    catalogOf("a", "b", "c"),
  );
  assert.deepEqual(idsOf(plan), ["b", "c", "a"]);
  assert.deepEqual(
    plan.map((s) => s.state),
    ["work", "work", "work"],
  );
  // A ratio, not a count of solved or of open questions.
  assert.deepEqual(idsOf(studyPlan(progressOf({ a: [20, 2], b: [2, 1] }), weightsOf(), [])), ["a", "b"]);
});

test("studyPlan: an equal ratio goes to the heavier weight, then to the smaller domain id", () => {
  // Fed in reverse id order, so the input order cannot stand in for a rule.
  const rows = progressOf({ a: [2, 1], b: [4, 2], c: [2, 1], d: [6, 3] }).reverse();
  assert.deepEqual(idsOf(rows), ["d", "c", "b", "a"]);
  const plan = studyPlan(rows, weightsOf({ a: 10, b: 60, c: 10 }), catalogOf("a", "b", "c", "d"));
  // d has no weight, which counts as zero.
  assert.deepEqual(idsOf(plan), ["b", "a", "c", "d"]);
  assert.deepEqual(
    plan.map((s) => s.weight),
    [60, 10, 10, 0],
  );
});

test("studyPlan: the order is by the exact solved ratio, not by the rounded percentage of a row", () => {
  // 1 of 3 and 33 of 100 both read 33 percent; 33 of 100 is the lower ratio.
  const rows = progressOf({ x: [3, 1], y: [100, 33] });
  assert.deepEqual(
    rows.map((d) => [d.domainId, d.solvedPercent]),
    [
      ["x", 33],
      ["y", 33],
    ],
  );
  // The heavier weight sits on the higher ratio: taken as a tie, x would lead.
  const weights = weightsOf({ x: 60, y: 40 });
  const plan = studyPlan(rows, weights, catalogOf("x", "y"));
  assert.deepEqual(idsOf(plan), ["y", "x"]);
  assert.equal(recommendDomain(rows, weights).domainId, "y");
});

test("studyPlan: work first, then solved, then no published questions, the last two by domain id", () => {
  const rows = progressOf({ a: [2, 2], c: [2, 0], d: [1, 1], f: [2, 1] }).reverse();
  // The heavier weights sit on the later ids: they must not reorder a group.
  const weights = weightsOf({ a: 1, b: 1, c: 1, d: 99, e: 99, f: 1 });
  const plan = studyPlan(rows, weights, catalogOf("e", "d", "c", "b", "a", "f"));
  assert.deepEqual(
    plan.map((s) => [s.domainId, s.state]),
    [
      ["c", "work"],
      ["f", "work"],
      ["a", "solved"],
      ["d", "solved"],
      ["b", "no_published_questions"],
      ["e", "no_published_questions"],
    ],
  );
});

test("studyPlan: a domain without a published question is listed as such, never as solved or a gap", () => {
  const weights = weightsOf({ a: 70, empty: 30 });
  const plan = studyPlan(progressOf({ a: [2, 2] }), weights, catalogOf("a", "empty", "empty"));
  assert.deepEqual(plan, [
    {
      domainId: "a",
      weight: 70,
      published: 2,
      solved: 2,
      openMistakes: 0,
      unseen: 0,
      state: "solved",
      next: null,
    },
    {
      domainId: "empty",
      weight: 30,
      published: 0,
      solved: 0,
      openMistakes: 0,
      unseen: 0,
      state: "no_published_questions",
      next: null,
    },
  ]);
  // A course whose only domain has nothing published is not "all solved".
  assert.deepEqual(
    studyPlan([], weightsOf(), catalogOf("only")).map((s) => s.state),
    ["no_published_questions"],
  );
  // A row that claims no published question is not solved either, and has
  // nothing to do next, whatever else it claims.
  const stale = /** @type {any} */ ({
    domainId: "z",
    totalQuestions: 0,
    attemptedQuestions: 1,
    correctQuestions: 0,
    unseenQuestions: 1,
  });
  assert.deepEqual(
    studyPlan([stale], weightsOf(), []).map((s) => [s.state, s.next]),
    [["no_published_questions", null]],
  );
});

test("studyPlan: a domain the course list does not name is still planned", () => {
  const rows = progressOf({ a: [2, 0], b: [2, 2] });
  assert.deepEqual(idsOf(studyPlan(rows, weightsOf(), [])), ["a", "b"]);
  assert.deepEqual(idsOf(studyPlan(rows, weightsOf(), catalogOf("c"))), ["a", "b", "c"]);
});

test("studyPlan: all solved gives no work step, and recommendDomain is null", () => {
  const rows = progressOf({ a: [2, 2], b: [1, 1] });
  assert.equal(recommendDomain(rows, weightsOf()), null);
  assert.deepEqual(
    studyPlan(rows, weightsOf(), catalogOf("a", "b")).map((s) => [s.domainId, s.state, s.next]),
    [
      ["a", "solved", null],
      ["b", "solved", null],
    ],
  );
  assert.deepEqual(studyPlan([], weightsOf(), []), []);
});

test("studyPlan: next is review_mistakes while a mistake is open, then practice_unseen", () => {
  const plan = studyPlan(
    progressOf({ a: [4, 1, 2], b: [3, 1], c: [2, 1, 1], d: [2, 2] }),
    weightsOf(),
    catalogOf("a", "b", "c", "d", "e"),
  );
  assert.deepEqual(Object.fromEntries(plan.map((s) => [s.domainId, [s.openMistakes, s.unseen, s.next]])), {
    // Mistakes and unseen questions both: the mistakes come first.
    a: [2, 1, "review_mistakes"],
    b: [0, 2, "practice_unseen"],
    c: [1, 0, "review_mistakes"],
    d: [0, 0, null],
    e: [0, 0, null],
  });
});

test("studyPlan: a step is exactly eight keys of counts and fixed words", () => {
  const plan = studyPlan(
    progressOf({ a: [3, 1, 1], b: [2, 2] }),
    weightsOf({ a: 60, b: 40 }),
    catalogOf("a", "b", "c"),
  );
  assert.deepEqual(
    plan.map((s) => s.state),
    ["work", "solved", "no_published_questions"],
  );
  for (const step of plan) {
    assert.deepEqual(Object.keys(step), STEP_KEYS);
    for (const key of ["weight", "published", "solved", "openMistakes", "unseen"]) {
      assert.ok(Number.isInteger(step[key]), `${step.domainId} ${key}`);
    }
    assert.ok([null, "review_mistakes", "practice_unseen"].includes(step.next));
  }
  assert.deepEqual(plan[0], {
    domainId: "a",
    weight: 60,
    published: 3,
    solved: 1,
    openMistakes: 1,
    unseen: 1,
    state: "work",
    next: "review_mistakes",
  });
});

test("studyPlan: the first step is the recommended domain, and the work order is that rule repeated", () => {
  // [published, solved, wrong] of one domain; [0, 0] is a domain with no row.
  // The ratios are 0, 1/3, 11/25, 4/9, 1/2, 2/3 and 1: several equal ones from
  // different counts, and 11/25 and 4/9, which differ and both read 44 percent.
  const shapes = [
    [0, 0],
    [2, 0],
    [2, 1],
    [2, 1, 1],
    [2, 2],
    [4, 2],
    [3, 0, 3],
    [3, 1],
    [3, 2],
    [9, 4],
    [25, 11],
  ];
  const weightCases = [{}, { a: 50, b: 50, c: 50 }, { a: 10, b: 30, c: 60 }, { a: 60, c: 10 }];
  const seen = { recommended: 0, none: 0 };
  for (const a of shapes) {
    for (const b of shapes) {
      for (const c of shapes) {
        for (const weightCase of weightCases) {
          for (const reversed of [false, true]) {
            const rows = progressOf({ a, b, c });
            if (reversed) rows.reverse();
            const weights = weightsOf(weightCase);
            const plan = studyPlan(rows, weights, catalogOf("a", "b", "c"));
            const label = JSON.stringify({ a, b, c, weightCase, reversed });
            assert.deepEqual(idsOf(plan).sort(), ["a", "b", "c"], label);

            const top = recommendDomain(rows, weights);
            if (top) {
              seen.recommended += 1;
              assert.deepEqual([plan[0].domainId, plan[0].state], [top.domainId, "work"], label);
            } else {
              seen.none += 1;
              assert.ok(
                plan.every((s) => s.state !== "work"),
                label,
              );
            }
            // What recommendDomain picks, again and again, from what is left.
            const order = [];
            let left = rows;
            for (let next = top; next; next = recommendDomain(left, weights)) {
              order.push(next.domainId);
              left = left.filter((d) => d.domainId !== next.domainId);
            }
            assert.deepEqual(idsOf(plan.filter((s) => s.state === "work")), order, label);
            // Only a work step asks for something, and it always does.
            for (const s of plan) assert.equal(s.next !== null, s.state === "work", label);
          }
        }
      }
    }
  }
  assert.ok(seen.recommended > 1000 && seen.none > 50, JSON.stringify(seen));
});

test("studyPlan leaves its inputs in place and gives the same plan again", () => {
  const rows = progressOf({ a: [2, 2], b: [2, 0], c: [2, 1] }).reverse();
  const catalog = catalogOf("d", "c", "b", "a");
  for (const value of [...rows, ...catalog]) Object.freeze(value);
  Object.freeze(rows);
  Object.freeze(catalog);
  const weights = weightsOf({ a: 1, b: 2, c: 3, d: 4 });
  const first = studyPlan(rows, weights, catalog);
  assert.deepEqual(idsOf(first), ["b", "c", "a", "d"]);
  assert.deepEqual(idsOf(rows), ["c", "b", "a"]);
  assert.deepEqual(
    catalog.map((d) => d.id),
    ["d", "c", "b", "a"],
  );
  assert.equal(JSON.stringify(studyPlan(rows, weights, catalog)), JSON.stringify(first));
});

test("studyPlan: the parity fixture's expected plans, byte for byte", () => {
  const f = JSON.parse(readFileSync(new URL("./fixtures/progress-parity.json", import.meta.url), "utf8"));
  const cases = [
    { ...f, name: "main" },
    ...f.tie.weightCases.map((weightCase, i) => ({ ...f.tie, ...weightCase, name: `tie ${i}` })),
    { ...f.emptyDomain, name: "empty domain" },
  ];
  assert.equal(cases.length, 4);
  for (const c of cases) {
    // What the server answers for the rows: the latest attempt per question.
    assert.deepEqual(
      latestPerQuestion(c.rows.map(({ id: _id, ...attempt }) => attempt)),
      c.apiAttempts,
      c.name,
    );
    const stats = calculateProgressStats(c.scope, c.apiAttempts, c.domainTitles);
    assert.deepEqual(stats, c.expected, c.name);
    // The course's domains are the keys of its weights, with or without a row.
    const plan = studyPlan(
      stats.domainProgress,
      weightsOf(c.domainWeights),
      catalogOf(...Object.keys(c.domainWeights)),
    );
    assert.equal(JSON.stringify(plan), JSON.stringify(c.expectedPlan), c.name);
    assert.equal(plan[0].domainId, c.expectedRecommendation, c.name);
    assert.deepEqual(
      Object.fromEntries(plan.filter((s) => s.published > 0).map((s) => [s.domainId, s.openMistakes])),
      c.expectedOpenMistakes,
      c.name,
    );
  }
  // Both surfaces are compared with these plans, so between them the plans
  // hold every state, and a domain the progress numbers have no row for.
  assert.deepEqual(
    f.emptyDomain.expectedPlan.map((s) => [s.domainId, s.state]),
    [
      ["domain-2", "work"],
      ["domain-1", "solved"],
      ["domain-3", "no_published_questions"],
    ],
  );
  assert.ok(!f.emptyDomain.scope.some((q) => q.domain === "domain-3"));
  assert.ok(!f.emptyDomain.expected.domainProgress.some((d) => d.domainId === "domain-3"));
  assert.ok(f.emptyDomain.apiAttempts.some((a) => a.domain === "domain-3" && a.correct));
});
