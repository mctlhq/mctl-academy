/**
 * The question bank of the practice-session domain (issue #707, slice 1b).
 *
 * Internal and never serialized: it holds the answer key. Nothing imports it
 * yet, so it changes nothing in production; later slices (policy, store,
 * service) take everything they need from the object loadQuestionBank returns.
 *
 * It reads ONLY the internal copies scripts/build-content-bundle.mjs writes to
 * server/generated/, through the manifest check of catalog.mjs (one shared
 * implementation, readVerifiedArtefacts). It never reads server/questions.mjs,
 * which is the all-status historical grader. Fail closed: a missing or corrupt
 * file, a manifest mismatch, a malformed question, a question outside the
 * course catalogue, or no secret to derive the MAC key from all throw.
 *
 * Two values are computed per question, once, at load:
 *
 *   questionRevision  SHA-256 hex of the canonical JSON of
 *                     {id, course_id, domain, stem, options:[{id,text}]},
 *                     options sorted by id. No `correct`, so it is safe to
 *                     send to a client: it is not a function of the key.
 *   contentMac        HMAC-SHA-256 hex over the same fields with `correct`
 *                     added to each option. The key is HKDF-SHA-256 from the
 *                     secret: empty salt, info INFO, 32 bytes. Stored, never
 *                     sent. Rotating the secret changes every MAC.
 *
 * `bankVersion` is the manifest's SHA-256 of the eligible bundle. That file
 * holds the keys, so the value is a function of them: it is stored and never
 * sent to a client.
 *
 * The canonical form (canonicalJson) is JSON with sorted object keys and no
 * insignificant whitespace, in UTF-8. The action and start hashes of the
 * session domain use the same one.
 */
import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import {
  COURSE_ID_PATTERN,
  DEFAULT_GENERATED_DIR,
  checkManifestCounts,
  readVerifiedArtefacts,
} from "../catalog.mjs";

/** HKDF info of the MAC key. A new version string rotates every stored MAC. */
const MAC_KEY_INFO = "mctl-academy/session/content-mac/v1";
const MAC_KEY_BYTES = 32;

/** @returns {never} */
function fail(message) {
  throw new Error(`academy question bank: ${message}`);
}

const isNonEmptyString = (v) => typeof v === "string" && v.length > 0;
const isPlainObject = (v) =>
  typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));

/**
 * JSON with sorted object keys and no insignificant whitespace; the bytes
 * hashed are its UTF-8 encoding. Keys sort by UTF-16 code unit, which is the
 * default string order and not locale dependent. A value JSON cannot carry
 * throws rather than being dropped, because a silently dropped field would let
 * two different payloads hash alike. That covers undefined, a non-finite
 * number, a function, a Map or any other non-plain object, a hole in an array,
 * and a property JSON.stringify would skip: a symbol key, a non-enumerable
 * property, or a named property on an array. Only the data JSON.parse makes,
 * and plain objects and arrays like it, have a canonical form.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson: a number must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) throw new TypeError("canonicalJson: an array must have no hole");
    }
    // Dense, so its own keys are the indices plus `length`; one more is a
    // named property that the encoding below would drop.
    if (Reflect.ownKeys(value).length !== value.length + 1) {
      throw new TypeError("canonicalJson: an array must carry no named property");
    }
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const object = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(object);
    if (Reflect.ownKeys(object).length !== keys.length) {
      throw new TypeError("canonicalJson: an object must have only enumerable string keys");
    }
    return `{${keys
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  throw new TypeError(`canonicalJson: cannot encode a value of type ${typeof value}`);
}

/** Options by id, in code unit order (never localeCompare). */
const byOptionId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * @param {any} q a validated bundle question
 * @param {boolean} withKey
 */
function revisionInput(q, withKey) {
  return {
    id: q.id,
    course_id: q.course_id,
    domain: q.domain,
    stem: q.stem,
    options: [...q.options]
      .sort(byOptionId)
      .map((o) => (withKey ? { id: o.id, text: o.text, correct: o.correct } : { id: o.id, text: o.text })),
  };
}

const sha256Hex = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** @param {string} secret */
function deriveMacKey(secret) {
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), MAC_KEY_INFO, MAC_KEY_BYTES),
  );
}

/** @param {unknown} v @param {string} what */
function checkQuestion(v, what) {
  const q = /** @type {any} */ (v);
  if (!isPlainObject(q)) fail(`${what} is not an object`);
  for (const field of ["id", "course_id", "domain", "stem"]) {
    if (!isNonEmptyString(q[field])) fail(`${what} has no ${field}`);
  }
  if (!Array.isArray(q.options) || q.options.length === 0) fail(`${what} has no options`);
  const seen = new Set();
  let correct = 0;
  for (const o of q.options) {
    if (!isPlainObject(o) || !isNonEmptyString(o.id) || !isNonEmptyString(o.text)) {
      fail(`${what} has a malformed option`);
    }
    if (typeof o.correct !== "boolean") fail(`${what} has an option without a boolean correct`);
    if (seen.has(o.id)) fail(`${what} repeats option id ${o.id}`);
    seen.add(o.id);
    if (o.correct) correct += 1;
  }
  if (correct !== 1) fail(`${what} must have exactly one correct option, has ${correct}`);
}

/** @param {any} value @returns {any} */
function deepFreeze(value) {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * @typedef {object} BankEntry
 * @property {string} id
 * @property {string} courseId
 * @property {string} domain
 * @property {string} questionRevision public: hex, safe to send to a client
 * @property {string} contentMac keyed: hex, stored and never sent
 * @property {any} question the frozen bundle record: stem, options with
 *   `correct` and explanations, sources. Never serialized to a client whole.
 */

/**
 * @param {object} [options]
 * @param {string} [options.dir] directory holding the three generated files;
 *   defaults like loadAcademyCatalog (ACADEMY_MCP_GENERATED_DIR, else
 *   server/generated)
 * @param {string} [options.secret] input key material of the MAC key;
 *   defaults to BETTER_AUTH_SECRET
 */
export function loadQuestionBank({
  dir = process.env.ACADEMY_MCP_GENERATED_DIR || DEFAULT_GENERATED_DIR,
  secret = process.env.BETTER_AUTH_SECRET,
} = {}) {
  if (!isNonEmptyString(secret)) fail("no secret to derive the content MAC key from (BETTER_AUTH_SECRET)");
  const { manifest, bundle, catalog, bundleSha256 } = readVerifiedArtefacts(dir, fail);
  checkManifestCounts(manifest, bundle, catalog, fail);

  // The course catalogue: which courses and domains exist, whether or not
  // they hold an eligible question. "Listed with nothing to select" and "not
  // listed" are different answers to a start, so both are kept apart below.
  /** @type {Map<string, { id: string, title: string, domains: ReadonlyArray<{ id: string, title: string }> }>} */
  const courses = new Map();
  /**
   * The mock configuration of each course as the catalogue carries it (A7): kept as read, frozen, and judged
   * by the mock policy when it is used, so that a course whose mock block is odd cannot stop the boot of the
   * practice sessions.
   *
   * @type {Map<string, any>}
   */
  const mockConfigs = new Map();
  for (const c of catalog) {
    if (!isNonEmptyString(c?.id) || !COURSE_ID_PATTERN.test(c.id) || !isNonEmptyString(c.title)) {
      fail("catalogue course without a valid id/title");
    }
    if (courses.has(c.id)) fail(`duplicate course ${c.id}`);
    if (!Array.isArray(c.mock?.domains)) fail(`${c.id}: missing mock domains`);
    const seen = new Set();
    const domains = c.mock.domains.map((d) => {
      if (!isNonEmptyString(d?.id) || !isNonEmptyString(d.title)) fail(`${c.id}: bad domain`);
      if (seen.has(d.id)) fail(`${c.id}: duplicate domain ${d.id}`);
      seen.add(d.id);
      return Object.freeze({ id: d.id, title: d.title });
    });
    courses.set(c.id, Object.freeze({ id: c.id, title: c.title, domains: Object.freeze(domains) }));
    mockConfigs.set(
      c.id,
      deepFreeze({
        questionCount: c.mock.questionCount,
        timeLimitMinutes: c.mock.timeLimitMinutes,
        discloseBankSize: c.mock.discloseBankSize,
        domains: c.mock.domains.map((d) => ({
          id: d.id,
          title: d.title,
          weight: d.weight,
          mockQuestions: d.mockQuestions,
        })),
      }),
    );
  }

  const macKey = deriveMacKey(secret);

  /** @type {Map<string, BankEntry>} */
  const byId = new Map();
  /** @type {Map<string, BankEntry[]>} course id -> entries in bundle order */
  const byCourse = new Map();
  /** @type {Map<string, Map<string, BankEntry[]>>} course id -> domain id -> entries */
  const byDomain = new Map();
  for (const course of courses.values()) {
    byCourse.set(course.id, []);
    byDomain.set(course.id, new Map(course.domains.map((d) => [d.id, []])));
  }
  bundle.forEach((raw, index) => {
    checkQuestion(raw, `bundle item ${index}`);
    if (byId.has(raw.id)) fail("duplicate question id in the eligible bundle");
    const course = courses.get(raw.course_id);
    if (!course) fail(`eligible bundle names unknown course ${raw.course_id}`);
    const domainEntries = byDomain.get(raw.course_id)?.get(raw.domain);
    if (!domainEntries) fail(`eligible bundle names a domain that ${raw.course_id} does not list`);

    const question = deepFreeze(structuredClone(raw));
    const entry = Object.freeze({
      id: question.id,
      courseId: question.course_id,
      domain: question.domain,
      questionRevision: sha256Hex(canonicalJson(revisionInput(question, false))),
      contentMac: createHmac("sha256", macKey)
        .update(canonicalJson(revisionInput(question, true)), "utf8")
        .digest("hex"),
      question,
    });
    byId.set(entry.id, entry);
    byCourse.get(entry.courseId)?.push(entry);
    domainEntries.push(entry);
  });
  for (const list of [...byCourse.values(), ...[...byDomain.values()].flatMap((m) => [...m.values()])]) {
    Object.freeze(list);
  }

  /** Compared in constant time; a value of another length is simply different. */
  const sameMac = (stored, current) => {
    if (typeof stored !== "string") return false;
    const a = Buffer.from(stored, "utf8");
    const b = Buffer.from(current, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  };

  return Object.freeze({
    /** The manifest SHA-256 of the eligible bundle: 64 lowercase hex, stored as `bank_version`, never sent. */
    bankVersion: bundleSha256,
    /**
     * A course of the catalogue, with its domains and their titles, or
     * undefined when the catalogue does not list it. A listed course may hold
     * no eligible question.
     *
     * @param {string} courseId
     */
    getCourse: (courseId) => courses.get(courseId),
    /**
     * The mock block of a course of the catalogue (`questionCount`, `timeLimitMinutes`, `discloseBankSize`
     * and the domains with their `mockQuestions`), as the catalogue holds it and unjudged, or undefined when
     * the catalogue does not list the course. It holds no question and no key.
     *
     * @param {string} courseId
     */
    getMockConfig: (courseId) => mockConfigs.get(courseId),
    /**
     * The eligible questions of a course, or of one of its domains, in bundle
     * order. undefined means the catalogue does not list that course, or that
     * domain for that course; an empty array means it is listed and holds
     * nothing eligible. Callers must not read one as the other.
     *
     * @param {string} courseId
     * @param {string | null} [domainId] absent or null: the whole course
     * @returns {ReadonlyArray<BankEntry> | undefined}
     */
    listQuestions: (courseId, domainId) =>
      domainId === undefined || domainId === null
        ? byCourse.get(courseId)
        : byDomain.get(courseId)?.get(domainId),
    /**
     * The entry of an eligible question, undefined for any other id.
     *
     * @param {string} questionId
     * @returns {BankEntry | undefined}
     */
    getQuestion: (questionId) => byId.get(questionId),
    /**
     * An item is unchanged only if its question is eligible here and both the
     * public revision and the keyed MAC it stored still match.
     *
     * @param {string} questionId
     * @param {string} storedRevision
     * @param {string} storedMac
     */
    isUnchanged: (questionId, storedRevision, storedMac) => {
      const entry = byId.get(questionId);
      return (
        entry !== undefined &&
        storedRevision === entry.questionRevision &&
        sameMac(storedMac, entry.contentMac)
      );
    },
  });
}

/**
 * A view of a bank that lists only the questions `allow` accepts, for the selection of a new session (the
 * history lookup and the planner alike; issue #746). Everything else is the bank's own, so a projection that is
 * given the full bank still reads every stored item. `undefined` (a course or domain the catalogue does not list)
 * stays `undefined`, and a listed course that the filter empties is an empty list: the two are different answers.
 *
 * @template {{ listQuestions: (courseId: string, domainId?: string | null) => ReadonlyArray<any> | undefined }} B
 * @param {B} bank
 * @param {(entry: any) => boolean} allow
 * @returns {B}
 */
export function restrictBank(bank, allow) {
  if (typeof allow !== "function") throw new TypeError("allow must be a function");
  return Object.freeze({
    ...bank,
    listQuestions: (/** @type {string} */ courseId, /** @type {string | null | undefined} */ domainId) => {
      const listed = bank.listQuestions(courseId, domainId);
      return listed === undefined ? undefined : Object.freeze(listed.filter((entry) => allow(entry)));
    },
  });
}
