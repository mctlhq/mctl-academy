/**
 * The boot of the practice-session runtime (issue #707, slice 2a): the flag, the question bank loaded once
 * at boot with the count check against the course catalogue, and the service on the app's own pool.
 *
 * `ACADEMY_SESSIONS` is exactly `on` or off ("Rollout and GO/NO-GO"). With it off nothing here runs: no file
 * is read and no route is mounted (server/app.mjs calls `loadSessionRuntime` only when the flag is on).
 * With it on, "fail closed" is the behaviour the catalogue has under `ACADEMY_MCP`: a missing or corrupt
 * bundle, a manifest mismatch, a malformed question and a catalogue whose counts disagree with the bank
 * throw, and the caller exits the process ("Implementation clarifications", line 9).
 */
import { DEFAULT_GENERATED_DIR, readVerifiedArtefacts } from "../catalog.mjs";
import { loadQuestionBank } from "./question-bank.mjs";
import { createSessionService } from "./service.mjs";

export const SESSIONS_FLAG = "ACADEMY_SESSIONS";

/** @param {Record<string, string | undefined>} env exactly `on`; any other value, unset included, is off */
export const isSessionsEnabled = (env) => env[SESSIONS_FLAG] === "on";

/**
 * The web mock-exam switch of issue #710 (A7). Exactly `on`, like every flag here, and meaningful only together
 * with ACADEMY_SESSIONS: server/app.mjs passes `mockEnabled` to the service only when both are on, so this
 * predicate alone never mounts anything.
 */
export const MOCK_SESSIONS_FLAG = "ACADEMY_MOCK_SESSIONS";

/** @param {Record<string, string | undefined>} env exactly `on`; any other value, unset included, is off */
export const isMockSessionsEnabled = (env) => env[MOCK_SESSIONS_FLAG] === "on";

/** @returns {never} */
function fail(/** @type {string} */ message) {
  throw new Error(`academy sessions: ${message}`);
}

/**
 * The counts of `course-catalog.json` against the bank, per course (slice 1b left this check for 2a): the
 * published count of each course is the number of eligible questions the bank holds for it, and its
 * availability says whether that number is above zero. The bank is built from the eligible bundle alone, so
 * this is what ties the catalogue file to it. A bank loaded from other bytes than the ones the catalogue was
 * read from is refused too.
 *
 * @param {ReturnType<typeof loadQuestionBank>} bank
 * @param {{ catalog: any[], bundleSha256: string }} artefacts the verified files, read once more
 */
export function checkBankAgainstCatalog(bank, artefacts) {
  if (bank.bankVersion !== artefacts.bundleSha256) fail("the eligible bundle changed while it was loaded");
  for (const course of artefacts.catalog) {
    const listed = bank.listQuestions(course.id);
    if (listed === undefined) fail(`${course.id}: the question bank does not list the course`);
    if (course.publishedQuestionCount !== listed.length) {
      fail(`${course.id}: publishedQuestionCount disagrees with the question bank`);
    }
    if (course.available !== listed.length > 0) fail(`${course.id}: availability disagrees with the count`);
  }
}

/**
 * Loads the bank (with the manifest check of catalog.mjs), checks it against the catalogue and builds the
 * service. Throws on anything that is not right; the caller exits.
 *
 * @param {object} options
 * @param {{ connect: () => Promise<any> } | null | undefined} options.pool the app's own pool (db.mjs)
 * @param {string} [options.dir] the directory of the generated files; defaults like the catalogue under
 *   `ACADEMY_MCP` (ACADEMY_MCP_GENERATED_DIR, else server/generated)
 * @param {string} [options.secret] input key material of the content MAC key; defaults to BETTER_AUTH_SECRET
 * @param {Parameters<typeof createSessionService>[0]["now"]} [options.now]
 * @param {Parameters<typeof createSessionService>[0]["random"]} [options.random]
 * @param {Parameters<typeof createSessionService>[0]["onPurgeError"]} [options.onPurgeError]
 * @param {boolean} [options.mockEnabled] the mock-exam policy (ACADEMY_MOCK_SESSIONS, issue #710). Off by default:
 *   the service is then built exactly as it was before the policy existed
 */
export function loadSessionRuntime({
  pool,
  dir = process.env.ACADEMY_MCP_GENERATED_DIR || DEFAULT_GENERATED_DIR,
  secret,
  now,
  random,
  onPurgeError,
  mockEnabled = false,
}) {
  // An in-memory fallback (no pool) cannot hold a session: refuse rather than serve a route that cannot work.
  if (!pool) fail("no database pool (the sessions need PostgreSQL)");
  const bank = loadQuestionBank({ dir, ...(secret === undefined ? {} : { secret }) });
  checkBankAgainstCatalog(bank, readVerifiedArtefacts(dir, fail));
  const service = createSessionService({
    pool,
    bank,
    ...(now === undefined ? {} : { now }),
    ...(random === undefined ? {} : { random }),
    ...(onPurgeError === undefined ? {} : { onPurgeError }),
    ...(mockEnabled ? { mockEnabled: true } : {}),
  });
  return { bank, service };
}
