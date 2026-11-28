/**
 * A small hand-built "server/generated" directory for the MCP adapter tests:
 * two courses (one with content, one without), three eligible questions, and
 * a manifest whose hashes are real. Written to a temp dir, never to the repo.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const q = (id, course, domain) => ({
  id,
  course_id: course,
  domain,
  objective: `${domain}/alpha`,
  objectiveTitle: "Alpha",
  stem: `Secret stem ${id}`,
  sources: [{ title: "Private source", url: "https://example.test/doc", excerpt: "secret excerpt" }],
  options: [
    { id: "a", text: "Right", correct: true, explanation: "Secret explanation" },
    { id: "b", text: "Wrong", correct: false, explanation: "Secret explanation" },
    { id: "c", text: "Wrong", correct: false, explanation: "Secret explanation" },
    { id: "d", text: "Wrong", correct: false, explanation: "Secret explanation" },
  ],
});

export const FIXTURE_BUNDLE = [
  q("q-fixture0000001", "course-one", "domain-1"),
  q("q-fixture0000002", "course-one", "domain-1"),
  q("q-fixture0000003", "course-one", "domain-2"),
];

export const FIXTURE_CATALOG = [
  {
    id: "course-one",
    title: "Course One",
    summary: "A neutral summary.",
    publishedQuestionCount: 3,
    available: true,
    mock: {
      questionCount: 2,
      timeLimitMinutes: 10,
      discloseBankSize: true,
      domains: [
        {
          id: "domain-1",
          title: "First",
          weight: 60,
          mockQuestions: 1,
          objectives: [{ id: "alpha", title: "Alpha" }],
        },
        {
          id: "domain-2",
          title: "Second",
          weight: 40,
          mockQuestions: 1,
          objectives: [{ id: "alpha", title: "Alpha" }],
        },
      ],
    },
  },
  {
    id: "course-two",
    title: "Course Two",
    publishedQuestionCount: 0,
    available: false,
    mock: {
      questionCount: 30,
      timeLimitMinutes: 60,
      discloseBankSize: true,
      domains: [{ id: "domain-1", title: "Only", weight: 100, mockQuestions: 30, objectives: [] }],
    },
  },
];

const sha = (t) => createHash("sha256").update(t).digest("hex");

/**
 * @param {{ bundle?: unknown, catalog?: unknown, mutate?: (files: Record<string,string>, manifest: any) => void }} [over]
 * @returns {string} the directory
 */
export function writeGeneratedFixture({ bundle = FIXTURE_BUNDLE, catalog = FIXTURE_CATALOG, mutate } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "academy-generated-"));
  const files = {
    "eligible-bundle.json": JSON.stringify(bundle, null, 2) + "\n",
    "course-catalog.json": JSON.stringify(catalog, null, 2) + "\n",
  };
  const manifest = {
    schema_version: 1,
    files: Object.fromEntries(
      Object.entries(files).map(([name, text]) => [
        name,
        { sha256: sha(text), bytes: Buffer.byteLength(text) },
      ]),
    ),
    counts: {
      questions: /** @type {any[]} */ (bundle).length,
      courses: /** @type {any[]} */ (catalog).length,
    },
  };
  mutate?.(files, manifest);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return dir;
}
