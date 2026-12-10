/**
 * What a course can say about its mock exam in numbers (issue #710, proposal A7): the counts of the one pure
 * availability function of the mock policy (session/mock-policy.mjs, `mockAvailability`), projected for the two
 * readers that are not a start:
 *
 *   - the web adapter's `GET /api/practice-sessions/mock-availability` (server/routes/practice-sessions.mjs),
 *     through the session service;
 *   - the public `academy_course` tool, behind `ACADEMY_MCP_MOCK_AVAILABILITY` (A7-D6): `withMockAvailability`
 *     below wraps the catalogue so that `getCourse` carries the counts. The flag-off catalogue is the unwrapped
 *     one, so with the flag off the tool's output and schema are those of main, byte for byte.
 *
 * The projection is an allowlist and holds counts only: no question text, no question id, no option, no key, no
 * revision and no learner. It is not a D3 payload (A4 D3 forbids question text and keys going to an AI host) and
 * needs neither a scope nor the MCP session tools (#746); it is not the mock read shape of A8.
 *
 * "Could not observe" is never "observed absent": a catalogue whose mock block cannot be read is an error here,
 * at the wrap (the boot, with the flag on), never a course reported as "unavailable" or as "available".
 */
import { mockAvailability } from "./session/mock-policy.mjs";

/**
 * The counts of one availability result, and nothing else of it.
 *
 *   available          every domain has at least its quota and the quotas sum to the question count
 *   reason             null, `deficit` (a domain is short) or `quota_mismatch`
 *   questionCount      the configured size of a mock
 *   timeLimitMinutes   the configured time limit
 *   discloseBankSize   whether the course's configuration asks that the bank size be shown (A7-D7)
 *   bankSize           the eligible unique questions of the course
 *   domains            { domainId, title, need, eligible } per domain, in the course's order
 *   deficits           the short domains as { domainId, need, eligible }
 *
 * @param {{ ok: true, [field: string]: any }} result a successful `mockAvailability`
 */
export function projectMockAvailability(result) {
  return {
    available: result.available,
    reason: result.reason,
    questionCount: result.questionCount,
    timeLimitMinutes: result.timeLimitMinutes,
    discloseBankSize: result.discloseBankSize,
    bankSize: result.bankSize,
    domains: result.domains.map((/** @type {any} */ d) => ({
      domainId: d.domainId,
      title: d.title,
      need: d.need,
      eligible: d.eligible,
    })),
    deficits: result.deficits.map((/** @type {any} */ d) => ({
      domainId: d.domainId,
      need: d.need,
      eligible: d.eligible,
    })),
  };
}

/**
 * The shape of a question bank that `mockAvailability` reads, over the catalogue of server/academy/catalog.mjs:
 * the course, its mock block and the eligible questions per domain (counted, never returned). `getQuestion` and
 * `isUnchanged` exist only because the policy asserts the bank interface; availability never calls them, so they
 * answer "no question" rather than invent one.
 *
 * @param {ReturnType<import("./catalog.mjs").loadAcademyCatalog>} catalog
 */
function bankViewOf(catalog) {
  return {
    bankVersion: "catalogue",
    getCourse: (/** @type {string} */ courseId) => {
      const course = catalog.getCourse(courseId);
      return course === undefined
        ? undefined
        : {
            id: course.id,
            title: course.title,
            domains: course.domains.map((d) => ({ id: d.id, title: d.title })),
          };
    },
    getMockConfig: (/** @type {string} */ courseId) => catalog.mockConfigOf(courseId),
    listQuestions: (/** @type {string} */ courseId, /** @type {string | null | undefined} */ domainId) => {
      const scope = catalog.progressScope(courseId);
      if (scope === undefined) return undefined;
      if (domainId === undefined || domainId === null) return scope.questions;
      if (!catalog.getCourse(courseId)?.domains.some((d) => d.id === domainId)) return undefined;
      return scope.questions.filter((q) => q.domain === domainId);
    },
    getQuestion: () => undefined,
    isUnchanged: () => false,
  };
}

/**
 * The catalogue with `mockAvailability` on every course that `getCourse` returns. Computed once, here, from the
 * eligible bundle the catalogue was verified against, and frozen: nothing is re-evaluated at request time. A
 * course whose availability cannot be read throws, so that a flag-on boot stops instead of serving a course that
 * says nothing, or something false, about its mock.
 *
 * `listCourses`, `progressScope` and `mockConfigOf` are those of the wrapped catalogue: the short entries of
 * `academy_catalog` and the personal progress tool are unchanged.
 *
 * @param {ReturnType<import("./catalog.mjs").loadAcademyCatalog>} catalog
 * @returns {ReturnType<import("./catalog.mjs").loadAcademyCatalog>}
 */
export function withMockAvailability(catalog) {
  const view = /** @type {any} */ (bankViewOf(catalog));
  /** @type {Map<string, any>} */
  const courses = new Map();
  for (const { id } of catalog.listCourses().courses) {
    const result = mockAvailability(view, id);
    if (!result.ok) throw new Error(`academy mock availability: ${id}: ${result.code}`);
    const course = /** @type {any} */ (catalog.getCourse(id));
    courses.set(
      id,
      Object.freeze({
        ...course,
        mockAvailability: Object.freeze(projectMockAvailability(/** @type {any} */ (result))),
      }),
    );
  }
  return Object.freeze({
    listCourses: catalog.listCourses,
    getCourse: (/** @type {string} */ id) => courses.get(id),
    progressScope: catalog.progressScope,
    mockConfigOf: catalog.mockConfigOf,
  });
}
