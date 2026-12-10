/**
 * The MCP practice pilot's question list (issue #746, design.md "Content gate and allowlist"): its form, and the
 * disclosure digest that binds each listed question to the text the owner permitted. One implementation for the content
 * lint (scripts/validate-content.mjs) and the server (server/academy/session/content-gate.mjs), so the two can never
 * disagree about a digest or a well-formed list.
 *
 *   # content/mcp-pilot-allowlist.yaml
 *   schema_version: 1
 *   course: agentic-ai-builder
 *   questions:            # 0 to 30 entries
 *     - id: q-xxxxxxxxxxxx
 *       disclosure: sha256:<64 hex>
 *
 * The digest is SHA-256 of the canonical JSON of `{ id, stem, options: [{ id, text, correct, explanation }],
 * sources: [{ title, url }] }`, the fields a host may receive, taken from the bundle form of the question in bundle
 * order. Source excerpts are dropped (they are never sent). Nothing is normalised: a field the bundle does not carry is
 * not a field the digest can encode, so canonicalJson throws and the question is not permitted.
 *
 * Pure apart from hashing: no I/O, no logging.
 */
import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical-json.mjs";

export const ALLOWLIST_SCHEMA_VERSION = 1;
/** The one course of the pilot (D3-P). */
export const PILOT_COURSE = "agentic-ai-builder";
/** At most this many questions (D3-P). */
export const MAX_ALLOWLIST_ENTRIES = 30;
/** The question id rule of content/schemas/question.schema.json. */
export const QUESTION_ID_RE = /^q-[a-z0-9]{12}$/;
export const DISCLOSURE_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * The disclosure digest of one question in its bundle form (server/generated, client/src/content-bundle.json).
 *
 * @param {{ id: string, stem: string, options: Array<{ id: string, text: string, correct: boolean, explanation: string }>,
 *   sources: Array<{ title: string, url: string }> }} question
 * @returns {string} `sha256:<64 hex>`
 */
export function disclosureDigest(question) {
  const payload = {
    id: question.id,
    stem: question.stem,
    options: question.options.map((o) => ({
      id: o.id,
      text: o.text,
      correct: o.correct,
      explanation: o.explanation,
    })),
    sources: question.sources.map((s) => ({ title: s.title, url: s.url })),
  };
  return `sha256:${createHash("sha256").update(canonicalJson(payload), "utf8").digest("hex")}`;
}

const isPlainObject = (/** @type {unknown} */ v) =>
  typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const sameKeys = (/** @type {object} */ o, /** @type {string[]} */ keys) =>
  Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));

/**
 * The form of a parsed list. Fail closed: an unknown key, another course, a malformed or repeated id, a malformed
 * digest or more than MAX_ALLOWLIST_ENTRIES entries is a problem, and any problem means the list permits nothing. Zero
 * entries is well formed here (the lint accepts it); the server additionally needs at least one to load the list.
 *
 * @param {unknown} doc
 * @param {{ course?: string }} [options] the course the list must name; PILOT_COURSE unless a test says otherwise
 * @returns {{ problems: string[], entries: Map<string, string> }} question id to listed digest; empty on any problem
 */
export function checkAllowlist(doc, { course = PILOT_COURSE } = {}) {
  /** @type {string[]} */
  const problems = [];
  /** @type {Map<string, string>} */
  const entries = new Map();
  if (!isPlainObject(doc)) return { problems: ["the list is not a mapping"], entries: new Map() };
  const d = /** @type {Record<string, unknown>} */ (doc);
  if (!sameKeys(d, ["schema_version", "course", "questions"])) {
    problems.push("the list must have exactly schema_version, course and questions");
  }
  if (d.schema_version !== ALLOWLIST_SCHEMA_VERSION) {
    problems.push(`schema_version must be ${ALLOWLIST_SCHEMA_VERSION}`);
  }
  if (d.course !== course) problems.push(`course must be ${course}`);
  if (!Array.isArray(d.questions)) {
    problems.push("questions must be a list");
  } else {
    if (d.questions.length > MAX_ALLOWLIST_ENTRIES) {
      problems.push(`at most ${MAX_ALLOWLIST_ENTRIES} questions, found ${d.questions.length}`);
    }
    d.questions.forEach((q, i) => {
      if (!isPlainObject(q) || !sameKeys(q, ["id", "disclosure"])) {
        problems.push(`questions[${i}] must have exactly id and disclosure`);
        return;
      }
      if (typeof q.id !== "string" || !QUESTION_ID_RE.test(q.id)) {
        problems.push(`questions[${i}].id is not a question id`);
        return;
      }
      if (typeof q.disclosure !== "string" || !DISCLOSURE_RE.test(q.disclosure)) {
        problems.push(`questions[${i}].disclosure is not sha256:<64 hex>`);
        return;
      }
      if (entries.has(q.id)) {
        problems.push(`questions[${i}].id ${q.id} is listed twice`);
        return;
      }
      entries.set(q.id, q.disclosure);
    });
  }
  return problems.length > 0 ? { problems, entries: new Map() } : { problems, entries };
}
