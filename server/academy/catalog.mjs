/**
 * Anonymous, read-only course catalogue for the local MCP adapter.
 *
 * Reads ONLY the internal copies scripts/build-content-bundle.mjs writes to
 * server/generated/ (eligible bundle, course catalogue, manifest of SHA-256
 * hashes). Never server/questions.mjs: that is the all-status historical
 * grader and would let withdrawn items into a denominator.
 *
 * Fail closed: a missing file, a hash that does not match the manifest, a
 * malformed shape, or a catalogue whose counts disagree with the eligible
 * bundle throws. server/app.mjs calls this at boot only when ACADEMY_MCP=on,
 * so a broken artefact stops a flag-on boot and never touches flag-off.
 *
 * Nothing here is re-evaluated at request time and nothing leaves the
 * process: the projection is built once, frozen, and served from memory.
 *
 * The projection is an allowlist, assembled field by field. It carries no
 * question id or text, no option, answer, explanation or source, no
 * certification metadata (that lives in content/ only), and no personal data.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_GENERATED_DIR = fileURLToPath(new URL("../generated", import.meta.url));

const BUNDLE_FILE = "eligible-bundle.json";
const CATALOG_FILE = "course-catalog.json";
const MANIFEST_FILE = "manifest.json";

/** Course ids are slugs; the tools bound their input with the same shape. */
export const COURSE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** @returns {never} */
function fail(message) {
  throw new Error(`academy catalog: ${message}`);
}

function readText(dir, name) {
  try {
    return readFileSync(join(dir, name), "utf8");
  } catch (err) {
    return fail(`cannot read ${name} in ${dir}: ${err.code ?? err.message}`);
  }
}

function parseJson(text, name) {
  try {
    return JSON.parse(text);
  } catch {
    return fail(`${name} is not valid JSON`);
  }
}

const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
const isCount = (v) => Number.isInteger(v) && v >= 0;

/**
 * @param {string} [dir] directory holding the three generated files
 */
export function loadAcademyCatalog(dir = process.env.ACADEMY_MCP_GENERATED_DIR || DEFAULT_GENERATED_DIR) {
  const manifestText = readText(dir, MANIFEST_FILE);
  const manifest = parseJson(manifestText, MANIFEST_FILE);
  if (manifest?.schema_version !== 1 || typeof manifest.files !== "object" || manifest.files === null) {
    fail("manifest has an unsupported shape");
  }

  const texts = {};
  for (const name of [BUNDLE_FILE, CATALOG_FILE]) {
    const text = readText(dir, name);
    const expected = manifest.files[name];
    if (!expected || typeof expected.sha256 !== "string") fail(`manifest does not list ${name}`);
    const actual = createHash("sha256").update(text).digest("hex");
    if (actual !== expected.sha256) fail(`${name} does not match its manifest hash`);
    if (expected.bytes !== Buffer.byteLength(text)) fail(`${name} does not match its manifest size`);
    texts[name] = text;
  }

  const bundle = parseJson(texts[BUNDLE_FILE], BUNDLE_FILE);
  const catalog = parseJson(texts[CATALOG_FILE], CATALOG_FILE);
  if (!Array.isArray(bundle) || !Array.isArray(catalog)) fail("bundle and catalogue must be arrays");

  // Counts come from the eligible bundle, so an excluded or retired question
  // cannot be in any denominator here.
  const perCourse = new Map();
  const perDomain = new Map();
  const questionsByCourse = new Map();
  const seenIds = new Set();
  for (const q of bundle) {
    if (!isNonEmptyString(q?.course_id) || !isNonEmptyString(q?.domain))
      fail("bundle item without course/domain");
    if (!isNonEmptyString(q.id)) fail("bundle item without an id");
    if (seenIds.has(q.id)) fail(`duplicate question id in the eligible bundle`);
    seenIds.add(q.id);
    if (!questionsByCourse.has(q.course_id)) questionsByCourse.set(q.course_id, []);
    questionsByCourse.get(q.course_id).push(Object.freeze({ id: q.id, domain: q.domain }));
    perCourse.set(q.course_id, (perCourse.get(q.course_id) ?? 0) + 1);
    const key = `${q.course_id}/${q.domain}`;
    perDomain.set(key, (perDomain.get(key) ?? 0) + 1);
  }
  if (manifest.counts?.questions !== bundle.length || manifest.counts?.courses !== catalog.length) {
    fail("manifest counts do not match the artefacts");
  }

  const courses = new Map();
  const scopes = new Map();
  for (const c of catalog) {
    if (!isNonEmptyString(c?.id) || !COURSE_ID_PATTERN.test(c.id) || !isNonEmptyString(c.title)) {
      fail("catalogue course without a valid id/title");
    }
    if (courses.has(c.id)) fail(`duplicate course ${c.id}`);
    if (!isCount(c.publishedQuestionCount) || typeof c.available !== "boolean") fail(`${c.id}: bad counts`);
    if (c.publishedQuestionCount !== (perCourse.get(c.id) ?? 0)) {
      fail(`${c.id}: publishedQuestionCount disagrees with the eligible bundle`);
    }
    if (c.available !== c.publishedQuestionCount > 0) fail(`${c.id}: availability disagrees with the count`);
    const mock = c.mock;
    if (!mock || !Array.isArray(mock.domains)) fail(`${c.id}: missing mock configuration`);
    if (!isCount(mock.questionCount) || !isCount(mock.timeLimitMinutes))
      fail(`${c.id}: bad mock configuration`);
    const seenDomains = new Set();
    const domains = mock.domains.map((d) => {
      if (!isNonEmptyString(d?.id) || !isNonEmptyString(d.title) || !isCount(d.weight)) {
        fail(`${c.id}: bad domain`);
      }
      if (seenDomains.has(d.id)) fail(`${c.id}: duplicate domain ${d.id}`);
      seenDomains.add(d.id);
      return Object.freeze({
        id: d.id,
        title: d.title,
        weight: d.weight,
        publishedQuestionCount: perDomain.get(`${c.id}/${d.id}`) ?? 0,
      });
    });
    const domainTotal = domains.reduce((n, d) => n + d.publishedQuestionCount, 0);
    if (domainTotal !== c.publishedQuestionCount)
      fail(`${c.id}: domain counts disagree with the course count`);

    scopes.set(
      c.id,
      Object.freeze({
        questions: Object.freeze(questionsByCourse.get(c.id) ?? []),
        domainTitles: Object.freeze(Object.fromEntries(domains.map((d) => [d.id, d.title]))),
      }),
    );
    courses.set(
      c.id,
      Object.freeze({
        id: c.id,
        title: c.title,
        ...(typeof c.summary === "string" ? { summary: c.summary } : {}),
        available: c.available,
        publishedQuestionCount: c.publishedQuestionCount,
        domains: Object.freeze(domains),
        mock: Object.freeze({ questionCount: mock.questionCount, timeLimitMinutes: mock.timeLimitMinutes }),
      }),
    );
  }
  for (const id of perCourse.keys()) {
    if (!courses.has(id)) fail(`eligible bundle names unknown course ${id}`);
  }

  const list = [...courses.values()];
  return Object.freeze({
    /** Short entries, one per course, in catalogue order. */
    listCourses: () => ({
      courses: list.map(({ id, title, summary, available, publishedQuestionCount }) => ({
        id,
        title,
        ...(summary === undefined ? {} : { summary }),
        available,
        publishedQuestionCount,
      })),
    }),
    /** @param {string} id */
    getCourse: (id) => courses.get(id),
    /**
     * Internal, never serialized: the eligible question ids with their
     * domains and the domain titles of one course, the scope
     * calculateProgressStats needs. Used only by the personal progress tool.
     *
     * @param {string} id
     * @returns {{ questions: ReadonlyArray<{ id: string, domain: string }>, domainTitles: Readonly<Record<string, string>> } | undefined}
     */
    progressScope: (id) => scopes.get(id),
  });
}
