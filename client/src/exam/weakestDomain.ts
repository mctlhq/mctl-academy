/**
 * The one weakest-domain rule of the mock results (issue #710, A7), used by the guest results screen, the server
 * mock results screen and their tests: the domain with the lowest share correct; a tie goes to the domain that
 * comes first in the list (the order the domains first appear in the exam); a domain with every question right
 * is never the weakest, so the result is undefined when every domain is perfect. A domain with nothing scored
 * (`total` 0, every question withdrawn) is `0 === 0`, perfect by this rule, and is skipped too.
 *
 * tests/practice-sessions-mock-parity.test.mjs copies this rule as its oracle and reads this file to guard it.
 */
export function weakestDomain<T extends { correct: number; total: number }>(
  domains: readonly T[],
): T | undefined {
  let weakest: T | undefined;
  for (const d of domains) {
    if (d.correct === d.total) continue;
    if (!weakest || d.correct / d.total < weakest.correct / weakest.total) weakest = d;
  }
  return weakest;
}
