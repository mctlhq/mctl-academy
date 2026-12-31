/**
 * The content gate of the practice tools over MCP (issue #746, D3-P): Academy question text goes to an AI host only
 * for questions the owner has permitted in writing, and only while their text is what was permitted.
 *
 * The permission is `content/mcp-pilot-allowlist.yaml` (under CODEOWNERS, so the owner's approval is in git). Its form
 * and the disclosure digest are shared/mcp-pilot-allowlist.mjs, the one implementation the content lint uses too. The
 * digest covers every field a host may receive, which `questionRevision` does not: the stem, the options with the key
 * and the explanations, and the source titles and links (never the excerpts, which are not sent). The server recomputes
 * it from the loaded bank on every call, so an edited explanation, a moved key or a changed link ends the permission
 * for that question at once.
 *
 * The file is read once, at boot, into one of three states (design.md, R26):
 *
 *   missing   the file does not exist (ENOENT, and nothing else)
 *   invalid   any other read error, unparsable YAML, another course, a repeated, malformed or extra id or digest,
 *             zero entries or more than 30
 *   loaded    1 to 30 well-formed entries of the pilot course
 *
 * Only `loaded` permits anything, and only `loaded` lets the read phase begin: the MCP tools (mcp-practice.mjs) and
 * `academy:practice.read` at the OAuth scope gate (practice-gate.mjs practiceFlagsFromEnv) both need it. There is no
 * fallback: a list that is not `loaded` is never read as an empty list that is on.
 *
 * Practice for everyone (ACADEMY_MCP_PRACTICE_OPEN on, ../pilot-config.mjs; permission D3-O in LEGAL.md): the boot
 * list is then the open list, `loaded` with no file, which permits every question the loaded bank holds, of every
 * course. The bank holds only the eligible bundle, the questions the website offers, so "every question of the bank" is
 * "every question available on the web". The file is not read in that mode.
 */
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { PILOT_COURSE, checkAllowlist, disclosureDigest } from "../../../shared/mcp-pilot-allowlist.mjs";
import { restrictBank } from "./question-bank.mjs";
import { practiceOpenFromEnv } from "../pilot-config.mjs";

/** Thrown inside a service transaction by the gate: it rolls the transaction back, so nothing is written. */
export class ContentNotPermitted extends Error {
  /** @param {RefusalReason} reason for the log only, never sent */
  constructor(reason) {
    super("content_not_permitted");
    this.name = "ContentNotPermitted";
    this.code = "content_not_permitted";
    this.reason = reason;
  }

  /** The session no longer matches the bank, so no later call can pass it. */
  get outdated() {
    return this.reason === "missing" || this.reason === "revision";
  }
}

/**
 * `list`: the question list permits nothing. `missing`: the bank no longer holds a question of the session.
 * `revision`: a question changed since the session was made. `unlisted`: the list does not permit a question.
 *
 * @typedef {"list" | "missing" | "revision" | "unlisted"} RefusalReason
 */

/**
 * Whether the stored items no longer match the loaded bank.
 *
 * @param {{ getQuestion: (id: string) => any }} bank
 * @param {any[]} items
 * @returns {"missing" | "revision" | null}
 */
export function outdatedReason(bank, items) {
  for (const item of items) {
    const entry = bank.getQuestion(item.questionId);
    if (entry === undefined || entry === null) return "missing";
    if (item.questionRevision !== entry.questionRevision) return "revision";
  }
  return null;
}

export const ALLOWLIST_FILE = new URL("../../../content/mcp-pilot-allowlist.yaml", import.meta.url);

/**
 * @typedef {{ state: "missing" | "invalid" | "loaded", course: string, entries: ReadonlyMap<string, string>,
 *   open?: boolean }} Allowlist
 *   `entries` maps a question id to its listed `sha256:` digest, and is empty unless `state` is `loaded`. `open`: the
 *   open list of practice for everyone, which permits every question of the bank, of every course; `course` is then
 *   only the course a tool description names as an example
 */

/**
 * The open list: `loaded`, no entries, every question of the bank permitted (see the header).
 * @returns {Allowlist}
 */
export const openPracticeList = () =>
  Object.freeze({ state: "loaded", course: PILOT_COURSE, entries: new Map(), open: true });

/** @param {"missing" | "invalid"} state @param {string} course @returns {Allowlist} */
const permitsNothing = (state, course) => Object.freeze({ state, course, entries: new Map() });

/**
 * Reads the list once. Never throws: every failure is a state.
 *
 * @param {URL | string} [file]
 * @param {{ course?: string }} [options] the course the list must name (the pilot's, unless a test says otherwise)
 * @returns {Allowlist}
 */
export function loadPilotAllowlist(file = ALLOWLIST_FILE, { course = PILOT_COURSE } = {}) {
  /** @type {string} */
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    return permitsNothing(/** @type {any} */ (err)?.code === "ENOENT" ? "missing" : "invalid", course);
  }
  /** @type {unknown} */
  let doc;
  try {
    doc = parseYaml(text, { uniqueKeys: true });
  } catch {
    return permitsNothing("invalid", course);
  }
  const { problems, entries } = checkAllowlist(doc, { course });
  if (problems.length > 0 || entries.size === 0) return permitsNothing("invalid", course);
  return Object.freeze({ state: "loaded", course, entries });
}

/** The boot line of the list: its state, never its content. @param {Allowlist} list */
export const allowlistBootLine = (list) => `[boot] allowlist: ${list.state}`;

/** @type {Allowlist | undefined} */
let bootList;

/**
 * The list of this process, read once at boot whatever the flags say (design.md: "the server loads the file at boot as
 * missing/invalid/loaded"). One load serves both readers of the read phase: the OAuth scope gate (server/auth.mjs,
 * which refuses `academy:practice.read` unless the list is `loaded`) and the MCP adapter (mcp-practice.mjs). Reading it
 * is pure: it changes no response. The server's boot (server/app.mjs) writes its line, allowlistBootLine, once; this
 * function writes nothing, so a script that only imports server/auth.mjs prints nothing extra.
 *
 * The first call decides; later calls return the same list without reading again. The argument exists so a test can
 * boot the server on a fixture list by calling this before it imports server/auth.mjs; production passes none.
 *
 * With ACADEMY_MCP_PRACTICE_OPEN on in `env` the first call returns the open list and reads no file.
 *
 * @param {{ file?: URL | string, env?: Record<string, string | undefined> }} [options]
 * @returns {Allowlist}
 */
export function bootPilotAllowlist({ file = ALLOWLIST_FILE, env = process.env } = {}) {
  bootList ??= practiceOpenFromEnv(env) ? openPracticeList() : loadPilotAllowlist(file);
  return bootList;
}

/**
 * The one per-question rule of the content gate, shared by the gate (items of a stored or planned session) and the
 * candidate filter (the bank a new MCP session is selected from), so the two can never disagree: the list is loaded,
 * the question is in the bank and in the list's course, it is listed, and its text is still the text whose digest was
 * listed.
 *
 * @param {Allowlist} list
 * @param {any} entry a BankEntry, or undefined for a question the bank does not hold
 * @returns {boolean}
 */
export function isPermittedEntry(list, entry) {
  if (list?.state !== "loaded" || entry === undefined || entry === null) return false;
  // The open list: the question is in the loaded bank, which holds only what the website offers.
  if (list.open === true) return true;
  if (entry.courseId !== list.course) return false;
  const listed = list.entries.get(entry.id);
  if (listed === undefined) return false;
  try {
    return listed === disclosureDigest(entry.question);
  } catch {
    // A question whose disclosed fields cannot be encoded is not the question that was permitted.
    return false;
  }
}

/**
 * @param {object} deps
 * @param {{ getQuestion: (id: string) => any }} deps.bank
 * @param {() => Allowlist} deps.allowlist read at every call
 * @returns {(tx: any, ctx: { session: any, items: any[], replayed: boolean }) => void} the `gate` hook of the
 *   session service; the content gate reads nothing through `tx`
 */
export function createContentGate({ bank, allowlist }) {
  return (_tx, { items }) => {
    const list = allowlist();
    if (list?.state !== "loaded") throw new ContentNotPermitted("list");
    const outdated = outdatedReason(bank, items);
    if (outdated !== null) throw new ContentNotPermitted(outdated);
    for (const item of items) {
      if (!isPermittedEntry(list, bank.getQuestion(item.questionId)))
        throw new ContentNotPermitted("unlisted");
    }
  };
}

/**
 * The `bankFor` hook of an MCP start: the bank restricted by the same predicate as the gate. A list that permits
 * nothing gives an empty course, which the planner answers `no_eligible_questions`.
 *
 * @param {object} deps
 * @param {any} deps.bank the full question bank
 * @param {() => Allowlist} deps.allowlist read at every call
 * @returns {(courseId: string) => any}
 */
export function createCandidateFilter({ bank, allowlist }) {
  return () => {
    const list = allowlist();
    return restrictBank(bank, (entry) => isPermittedEntry(list, entry));
  };
}
