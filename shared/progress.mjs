/**
 * Pure progress projection, consumed by the Vue client (progressStore.ts) and
 * by the server (the personal MCP progress tool). No storage, sync or I/O
 * lives here: given an attempt log and a
 * question scope, it returns numbers, the same ones on every runtime.
 */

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
