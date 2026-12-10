/**
 * Synthetic questions for the session-widget harness (issue #708, slice A5a). Nothing here is, or is
 * derived from, a published Academy question: the stems are generated words, the correct option of each
 * question is drawn from a seeded generator, and no file of content/ is read. A harness result is
 * therefore never bank payload (owner decision D3).
 */
import { rmSync } from "node:fs";
import { loadQuestionBank } from "../../server/academy/session/question-bank.mjs";
import { FIXTURE_CATALOG, writeGeneratedFixture } from "../helpers/academy-generated-fixture.mjs";

export const SYNTHETIC_SECRET = "a5a-synthetic-secret-not-for-production-0123456789";
export const SYNTHETIC_COURSE = "course-one";
const LETTERS = ["a", "b", "c", "d"];

/** A deterministic [0, 1) source. */
export function seeded(seed = 1) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

/**
 * @param {object} [options]
 * @param {number} [options.count] questions, split over the two domains of course-one
 * @param {number} [options.seed] seeds the correct option of every question
 * @param {(index: number, drawn: string) => string} [options.correctOf] overrides the drawn correct id
 */
export function syntheticBundle({ count = 6, seed = 11, correctOf = (_i, drawn) => drawn } = {}) {
  const random = seeded(seed);
  return Array.from({ length: count }, (_, n) => {
    const id = `q-synth${String(n).padStart(7, "0")}`;
    const correct = correctOf(n, LETTERS[Math.floor(random() * LETTERS.length)]);
    return {
      id,
      course_id: SYNTHETIC_COURSE,
      domain: n % 2 === 0 ? "domain-1" : "domain-2",
      objective: "alpha",
      objectiveTitle: "Alpha",
      stem: `Which \`widget-${n}\` setting is synthetic number ${n}?`,
      sources: [
        {
          title: `Synthetic source ${n}`,
          url: `https://example.test/synthetic/${n}`,
          excerpt: `Synthetic excerpt ${n}`,
        },
      ],
      options: LETTERS.map((optionId) => ({
        id: optionId,
        text: `Synthetic option ${optionId} of ${n}`,
        correct: optionId === correct,
        explanation: `Synthetic explanation ${optionId} of ${n}`,
      })),
    };
  });
}

const scratch = [];
/** The directory that holds a bank, for tests that remove it afterwards. */
export function writeSyntheticDir(bundle = syntheticBundle()) {
  const dir = writeGeneratedFixture({ bundle, catalog: FIXTURE_CATALOG });
  scratch.push(dir);
  return dir;
}
/** @param {ReturnType<typeof syntheticBundle>} [bundle] */
export function syntheticBank(bundle = syntheticBundle()) {
  return loadQuestionBank({ dir: writeSyntheticDir(bundle), secret: SYNTHETIC_SECRET });
}
export function cleanSyntheticBanks() {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
}
