/**
 * The content gate of the practice tools over MCP (issue #746, decision D3): Academy question text goes to an AI host
 * only for questions the owner has permitted in writing, and only while their text is what was permitted.
 *
 * The permission is `content/mcp-pilot-allowlist.json` (under CODEOWNERS, so the owner's approval is in git):
 *
 *   { "schema_version": 1, "course_id": "<course>", "questions": [ { "id": "q-...", "digest": "<64 hex>" } ] }
 *
 * The digest covers every field a host may receive, which `questionRevision` does not: the stem, the options with
 * the key and the explanations, and the source titles and links (never the excerpts, which are not sent). The server
 * recomputes it from the loaded bank, so an edited explanation, a moved key or a changed link ends the permission for
 * that question until the owner approves the new digest. An absent, empty, malformed or unreadable list permits
 * nothing. Pure apart from reading the file once.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalJson } from "./question-bank.mjs";

/** Thrown inside a service transaction by the gate: it rolls the transaction back, so nothing is written. */
export class ContentNotPermitted extends Error {
  constructor() {
    super("content_not_permitted");
    this.name = "ContentNotPermitted";
    this.code = "content_not_permitted";
  }
}

/** @param {any} entry a BankEntry */
export function disclosureDigest(entry) {
  const q = entry.question;
  const options = [...q.options]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((o) => ({ id: o.id, text: o.text, correct: o.correct, explanation: o.explanation ?? null }));
  const sources = (Array.isArray(q.sources) ? q.sources : []).map((s) => ({
    title: s.title ?? null,
    url: s.url ?? null,
  }));
  return createHash("sha256")
    .update(canonicalJson({ id: q.id, stem: q.stem, options, sources }), "utf8")
    .digest("hex");
}

export const ALLOWLIST_FILE = new URL("../../../content/mcp-pilot-allowlist.json", import.meta.url);

/**
 * @param {URL | string} [file]
 * @returns {Map<string, string>} question id to approved digest; empty when nothing is permitted
 */
export function loadPilotAllowlist(file = ALLOWLIST_FILE) {
  /** @type {any} */
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return new Map();
  }
  const out = new Map();
  if (doc?.schema_version !== 1 || !Array.isArray(doc.questions)) return new Map();
  for (const q of doc.questions) {
    if (typeof q?.id !== "string" || !/^[0-9a-f]{64}$/.test(q?.digest ?? "")) return new Map();
    out.set(q.id, q.digest);
  }
  return out;
}

/**
 * @param {object} deps
 * @param {{ getQuestion: (id: string) => any }} deps.bank
 * @param {() => Map<string, string>} deps.allowlist read at every call, so a test or a reload can change it
 * @returns {(ctx: { session: any, items: any[] }) => void} the `gate` hook of the session service
 */
export function createContentGate({ bank, allowlist }) {
  return ({ items }) => {
    const list = allowlist();
    if (list.size === 0) throw new ContentNotPermitted();
    for (const item of items) {
      const entry = bank.getQuestion(item.questionId);
      const approved = list.get(item.questionId);
      if (
        entry === undefined ||
        approved === undefined ||
        item.questionRevision !== entry.questionRevision ||
        approved !== disclosureDigest(entry)
      ) {
        throw new ContentNotPermitted();
      }
    }
  };
}
