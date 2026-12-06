/**
 * Pure progress projection, consumed by the Vue client (progressStore.ts) and
 * by the server (the personal MCP progress tool). No storage, sync or I/O
 * lives here: given an attempt log and a
 * question scope, it returns numbers, the same ones on every runtime.
 */

/**
 * What an attempt log read from the server has to be to count as read: an
 * array of rows, each an object with a string question id, a boolean
 * correctness and a finite attempt time. One row that fails fails the whole
 * log: a reader never skips rows one by one, which would turn a damaged
 * answer into a shorter history. academy_get_progress applies it to its
 * database read, the web study plan to the body of GET /api/attempts.
 *
 * @param {unknown} log
 * @returns {log is Array<{ questionId: string, correct: boolean, attemptedAt: string | Date }>}
 */
export function isAttemptLog(log) {
  return (
    Array.isArray(log) &&
    log.every(
      (r) =>
        r !== null &&
        typeof r === "object" &&
        typeof r.questionId === "string" &&
        typeof r.correct === "boolean" &&
        (typeof r.attemptedAt === "string" || r.attemptedAt instanceof Date) &&
        Number.isFinite(new Date(r.attemptedAt).getTime()),
    )
  );
}

/**
 * Reduces a raw attempt log (possibly several attempts per question, in any
 * order) down to one row per question: the most recent by `attemptedAt`.
 * On equal timestamps the later item in the input wins (`>=`).
 * The log itself stays append-only; this is a read-time view, mirroring the
 * server's `DISTINCT ON (question_id) ... ORDER BY attempted_at DESC, id DESC`.
 * It picks the same row because the server's attempt log is ordered
 * `attempted_at ASC, id ASC`, so with `>=` the last input row wins.
 *
 * @template {{ questionId: string, attemptedAt: string | Date }} A
 * @param {A[]} attempts
 * @returns {A[]}
 */
export function latestPerQuestion(attempts) {
  const latest = new Map();
  for (const a of attempts) {
    const existing = latest.get(a.questionId);
    if (!existing || new Date(a.attemptedAt).getTime() >= new Date(existing.attemptedAt).getTime()) {
      latest.set(a.questionId, a);
    }
  }
  return [...latest.values()];
}

/**
 * @typedef {object} DomainProgress
 * @property {string} domainId
 * @property {string} domainTitle
 * @property {number} totalQuestions
 * @property {number} attemptedQuestions
 * @property {number} correctQuestions
 * @property {number} accuracy
 * @property {number} solvedPercent
 * @property {number} unseenQuestions
 */

/**
 * @typedef {object} OverallProgress
 * @property {number} totalBankQuestions
 * @property {number} totalAttempted
 * @property {number} totalCorrect
 * @property {number} overallAccuracy
 * @property {number} totalMistakes
 * @property {number} totalUnseen
 * @property {number} solvedPercent
 * @property {DomainProgress[]} domainProgress
 */

/**
 * Statistics for one course.
 *
 * `bundle` is the scope, and the only scope: every number is derived by
 * intersecting attempts with those question ids, so attempts from another
 * course simply do not match. `domainTitles` comes from the generated course
 * catalog.
 *
 * @param {ReadonlyArray<{ id: string, domain: string }>} bundle
 * @param {Array<{ questionId: string, correct: boolean, attemptedAt: string | Date }>} attempts
 * @param {Record<string, string>} [domainTitles]
 * @returns {OverallProgress}
 */
export function calculateProgressStats(bundle, attempts, domainTitles = {}) {
  const attemptsMap = new Map();
  for (const a of latestPerQuestion(attempts)) {
    attemptsMap.set(a.questionId, a);
  }

  const domainGroups = new Map();

  for (const q of bundle) {
    if (!domainGroups.has(q.domain)) {
      domainGroups.set(q.domain, { total: 0, attempted: 0, correct: 0 });
    }
    const group = domainGroups.get(q.domain);
    group.total += 1;

    const attempt = attemptsMap.get(q.id);
    if (attempt) {
      group.attempted += 1;
      if (attempt.correct) {
        group.correct += 1;
      }
    }
  }

  let totalAttempted = 0;
  let totalCorrect = 0;
  let totalMistakes = 0;

  /** @type {DomainProgress[]} */
  const domainProgress = [];

  for (const [domainId, stats] of domainGroups.entries()) {
    totalAttempted += stats.attempted;
    totalCorrect += stats.correct;

    const accuracy = stats.attempted > 0 ? Math.round((stats.correct / stats.attempted) * 100) : 0;

    domainProgress.push({
      domainId,
      domainTitle: domainTitles[domainId] || domainId,
      totalQuestions: stats.total,
      attemptedQuestions: stats.attempted,
      correctQuestions: stats.correct,
      accuracy,
      solvedPercent: stats.total > 0 ? Math.round((stats.correct / stats.total) * 100) : 0,
      unseenQuestions: stats.total - stats.attempted,
    });
  }

  // Mistakes are counted inside the scope too: an open mistake in another
  // course is not this course's business.
  for (const q of bundle) {
    const attempt = attemptsMap.get(q.id);
    if (attempt && !attempt.correct) {
      totalMistakes += 1;
    }
  }

  const overallAccuracy = totalAttempted > 0 ? Math.round((totalCorrect / totalAttempted) * 100) : 0;

  return {
    totalBankQuestions: bundle.length,
    totalAttempted,
    totalCorrect,
    overallAccuracy,
    totalMistakes,
    totalUnseen: bundle.length - totalAttempted,
    solvedPercent: bundle.length > 0 ? Math.round((totalCorrect / bundle.length) * 100) : 0,
    domainProgress: domainProgress.sort((a, b) => a.domainId.localeCompare(b.domainId)),
  };
}

/**
 * Whether a domain still has a question that is not solved.
 *
 * @param {DomainProgress} d
 * @returns {boolean}
 */
function hasOpenQuestion(d) {
  return d.correctQuestions < d.totalQuestions;
}

/**
 * The one order of the domains that still have an open question: the lowest
 * solved ratio first, then the heaviest mock weight (none counts as zero),
 * then the domain id.
 *
 * @param {ReadonlyMap<string, number>} weights mock weight by domain id
 * @returns {(a: DomainProgress, b: DomainProgress) => number}
 */
function byNeed(weights) {
  return (a, b) =>
    a.correctQuestions / a.totalQuestions - b.correctQuestions / b.totalQuestions ||
    (weights.get(b.domainId) ?? 0) - (weights.get(a.domainId) ?? 0) ||
    a.domainId.localeCompare(b.domainId);
}

/**
 * The "Recommended next" domain of one course, for the web Progress page and
 * the personal MCP dashboard: among the domains with a question not yet solved,
 * the lowest solved ratio, then the heaviest mock weight, then the domain id.
 * `null` when no domain has such a question.
 *
 * @param {ReadonlyArray<DomainProgress>} domainProgress
 * @param {ReadonlyMap<string, number>} weights mock weight by domain id
 * @returns {DomainProgress | null}
 */
export function recommendDomain(domainProgress, weights) {
  return domainProgress.filter(hasOpenQuestion).sort(byNeed(weights))[0] ?? null;
}

/**
 * One domain of a study plan. Counts and two fixed vocabularies only: no
 * title, no question and no objective.
 *
 * @typedef {object} StudyPlanStep
 * @property {string} domainId
 * @property {number} weight mock weight of the domain; zero when none is given
 * @property {number} published eligible questions of the domain
 * @property {number} solved questions whose latest attempt is correct
 * @property {number} openMistakes questions whose latest attempt is wrong
 * @property {number} unseen questions never attempted
 * @property {"work" | "solved" | "no_published_questions"} state
 * @property {"review_mistakes" | "practice_unseen" | null} next set on a `work` step only
 */

/**
 * The counts a step is made of.
 *
 * @typedef {Pick<
 *   DomainProgress,
 *   "domainId" | "totalQuestions" | "attemptedQuestions" | "correctQuestions" | "unseenQuestions"
 * >} DomainCounts
 */

/**
 * @param {DomainCounts} d
 * @param {StudyPlanStep["state"]} state
 * @param {ReadonlyMap<string, number>} weights
 * @returns {StudyPlanStep}
 */
function planStep(d, state, weights) {
  const openMistakes = d.attemptedQuestions - d.correctQuestions;
  /** @type {StudyPlanStep["next"]} */
  let next = null;
  if (state === "work") {
    if (openMistakes > 0) next = "review_mistakes";
    else if (d.unseenQuestions > 0) next = "practice_unseen";
  }
  return {
    domainId: d.domainId,
    weight: weights.get(d.domainId) ?? 0,
    published: d.totalQuestions,
    solved: d.correctQuestions,
    openMistakes,
    unseen: d.unseenQuestions,
    state,
    next,
  };
}

/**
 * The study plan of one course: every domain as one step, from the same counts
 * as the progress numbers. Pure and deterministic; nothing is stored.
 *
 * Order: the `work` steps (a question is not solved yet) in the order
 * `recommendDomain` picks by, so the first step is the recommended domain
 * whenever there is one; then the `solved` steps; then the steps with
 * `no_published_questions`. The last two groups are ordered by domain id
 * alone: a mock weight ranks only the domains that still have work.
 *
 * `courseDomains` is the course's own domain list. `calculateProgressStats`
 * knows only the domains of eligible questions, so a domain without one is
 * taken from this list and reported as having no published questions, never as
 * solved. A domain that only `domainProgress` names is planned as well.
 *
 * @param {ReadonlyArray<DomainProgress>} domainProgress
 * @param {ReadonlyMap<string, number>} weights mock weight by domain id
 * @param {ReadonlyArray<{ id: string }>} courseDomains
 * @returns {StudyPlanStep[]}
 */
export function studyPlan(domainProgress, weights, courseDomains) {
  const work = domainProgress.filter(hasOpenQuestion).sort(byNeed(weights));
  const closed = domainProgress.filter((d) => !hasOpenQuestion(d));
  // Solved needs a question to have been solved: a row without a positive
  // count of published questions is not a solved domain.
  const solved = closed.filter((d) => d.totalQuestions > 0);
  /** @type {DomainCounts[]} */
  const unpublished = closed.filter((d) => !(d.totalQuestions > 0));

  const named = new Set(domainProgress.map((d) => d.domainId));
  for (const { id } of courseDomains) {
    if (named.has(id)) continue;
    named.add(id);
    unpublished.push({
      domainId: id,
      totalQuestions: 0,
      attemptedQuestions: 0,
      correctQuestions: 0,
      unseenQuestions: 0,
    });
  }

  /** @type {(a: DomainCounts, b: DomainCounts) => number} */
  const byId = (a, b) => a.domainId.localeCompare(b.domainId);
  return [
    ...work.map((d) => planStep(d, "work", weights)),
    ...solved.sort(byId).map((d) => planStep(d, "solved", weights)),
    ...unpublished.sort(byId).map((d) => planStep(d, "no_published_questions", weights)),
  ];
}
