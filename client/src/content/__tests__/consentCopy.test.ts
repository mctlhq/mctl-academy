import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as copy from "../consentCopy";
import { MCP_PERSONAL_FACTS } from "../../seo/mcpGuide.mjs";

const {
  COPY_CANNOT_READ,
  COPY_PRACTICE_WRITES,
  COPY_READS,
  PRIVACY_PARITY_SENTENCES,
  PRIVACY_PRACTICE_WRITES,
} = copy;

const privacy = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "PRIVACY.md"),
  "utf8",
);

/** The text of the "Connected apps (MCP)" section, up to the next ## heading. */
function section(): string {
  const start = privacy.indexOf("## Connected apps (MCP)");
  expect(start).toBeGreaterThan(-1);
  const next = privacy.indexOf("\n## ", start + 1);
  return privacy.slice(start, next === -1 ? undefined : next);
}

/**
 * The practice wording the owner approved on #746 (2026-12-10; Cursor and Grok added 2026-12-23), as literals: the
 * constants and PRIVACY.md could otherwise drift from it together. A change here
 * is a change of approved text.
 */
const APPROVED_PRACTICE_BLOCK = [
  "Practice access",
  "An app can also ask for practice access. Any signed-in learner can allow it from ChatGPT, Claude, Cursor or Grok. The approval page lists it separately. Allow and Deny apply to the whole request, so denying practice access also denies everything else the app asked for. If you allow it:",
  "- It can read your practice sessions: the question you are on and its options, and in the results the text of each question and whether your answer was correct.",
  "- If you also allow the write part, it can start and end practice sessions and record answers in your name. After each recorded answer it receives the option chosen, the correct option, the explanations and the source titles and links. Academy cannot tell whether you or the app chose an answer, and a recorded answer counts in your progress.",
  "- Text the app receives stays with the app and its AI model provider, and Academy cannot delete it there, not even when you delete your account.",
  "- Answers recorded through an app cannot be removed separately. They stay until you clear your history or delete your account; backups keep them for about 14 days more. Disconnecting the app does not remove them.",
];

describe("consent copy parity", () => {
  it("every disclosure sentence of the consent page occurs in PRIVACY.md's Connected apps section", () => {
    const text = section().replace(/\s+/g, " ");
    for (const sentence of PRIVACY_PARITY_SENTENCES) {
      expect(text, sentence).toContain(sentence);
    }
  });

  it("every consent sentence is held to PRIVACY.md, the write sentence through its policy form", () => {
    const held = new Set<string>(PRIVACY_PARITY_SENTENCES);
    const loose = Object.entries(copy)
      .filter(([name, value]) => name.startsWith("COPY_") && !held.has(value as string))
      .map(([name]) => name);
    expect(loose).toEqual(["COPY_PRACTICE_WRITES"]);
    expect(held.has(PRIVACY_PRACTICE_WRITES)).toBe(true);
  });

  it("the two write sentences differ only in their opening words", () => {
    const opening = "If you also allow the write part, it ";
    expect(PRIVACY_PRACTICE_WRITES.startsWith(opening)).toBe(true);
    expect(COPY_PRACTICE_WRITES).toBe(`It ${PRIVACY_PRACTICE_WRITES.slice(opening.length)}`);
  });

  it("PRIVACY.md ends its Connected apps section with the approved practice block, word for word", () => {
    const block = section().slice(section().indexOf("### "));
    const lines = block.split("\n").filter((line) => line !== "");
    expect(lines).toEqual([
      `### ${APPROVED_PRACTICE_BLOCK[0]}`,
      ...APPROVED_PRACTICE_BLOCK.slice(1),
    ]);
  });

  it("the MCP guide states the same limit of the personal endpoint as PRIVACY.md", () => {
    const limits = MCP_PERSONAL_FACTS.filter((fact) => /cannot read/.test(fact));
    expect(limits).toEqual([COPY_CANNOT_READ]);
  });

  it("no sentence denies what a practice grant allows: counts-only is about progress, visibility names the app", () => {
    const text = privacy.replace(/\s+/g, " ");
    expect(COPY_READS).toMatch(/^Of your progress, it can read counts only: /);
    expect(text.match(/.{0,30}counts only/g)).toEqual([expect.stringMatching(/Of your progress, it can read counts only$/)]);
    const visible = text.match(/visible only to you[^.]*\./g);
    expect(visible).toHaveLength(2);
    for (const sentence of visible ?? []) expect(sentence).toMatch(/ to (the|an) app you allowed\.$/);
  });
});
