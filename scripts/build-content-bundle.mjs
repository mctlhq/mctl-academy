#!/usr/bin/env node
/**
 * Build-time content artefacts for the client.
 *
 * Emits three files, all safe by construction:
 *
 *   client/src/content-bundle.json   every question eligible to be shown to a
 *                                    learner, carrying its canonical course_id
 *   client/src/course-catalog.json   the vendor-neutral course catalog and per
 *                                    -course mock configuration, derived from
 *                                    content/courses/*.yaml
 *   client/public/sitemap.xml        dynamic XML sitemap listing catalog
 *                                    course URLs and root learning routes
 *
 * Eligibility is scripts/lib/content-model.mjs's rule, not a local
 * reimplementation: published, human-reviewed, every cited source resolvable,
 * snapshotted, and neither drifted nor deprecated. A question that fails any
 * of it never reaches the bundle, so the application never has to re-check
 * evidence state at runtime and no network request stands between a learner
 * and a safe question. Marking a source drifted and rebuilding is the
 * withdrawal mechanism.
 *
 * Only public source links and short excerpts reach answer feedback. Private
 * snapshots, author/reviewer metadata and snapshot keys stay out of the bundle.
 *
 * The catalog exposes only vendor-neutral fields. `prepares_for`, the course
 * description and the disclaimer name a certification vendor and stay in
 * content/ — LEGAL.md forbids them in nav labels, URLs, page titles or images.
 *
 * It also emits an internal, server-readable copy under server/generated/
 * (eligible-bundle.json, course-catalog.json, manifest.json): the exact bytes
 * written for the web, plus a manifest of their SHA-256 hashes. It is built
 * from the same validated run, never from a second eligibility rule, and is
 * read only by the opt-in local MCP adapter (ACADEMY_MCP=on). When
 * ACADEMY_BUNDLE_OUT points elsewhere (a test fixture), the server copy is
 * skipped unless ACADEMY_SERVER_GENERATED_DIR names an isolated directory.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { bundleOptionsAndSources, loadCourses, partitionQuestions } from "./lib/content-model.mjs";
import { compileContentSchemas, schemaProblems } from "./lib/content-schemas.mjs";
import { validateGeneratedArtifacts } from "./lib/validate-generated-artifacts.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CONTENT = process.env.ACADEMY_CONTENT_DIR
  ? resolve(process.env.ACADEMY_CONTENT_DIR)
  : join(ROOT, "content");
const OUT = process.env.ACADEMY_BUNDLE_OUT
  ? resolve(process.env.ACADEMY_BUNDLE_OUT)
  : join(ROOT, "client", "src", "content-bundle.json");
const CATALOG_OUT = process.env.ACADEMY_CATALOG_OUT
  ? resolve(process.env.ACADEMY_CATALOG_OUT)
  : join(ROOT, "client", "src", "course-catalog.json");
const SERVER_OUT_DIR = process.env.ACADEMY_SERVER_GENERATED_DIR
  ? resolve(process.env.ACADEMY_SERVER_GENERATED_DIR)
  : process.env.ACADEMY_BUNDLE_OUT || process.env.ACADEMY_CATALOG_OUT
    ? null
    : join(ROOT, "server", "generated");
const SITEMAP_OUT = process.env.ACADEMY_SITEMAP_OUT
  ? resolve(process.env.ACADEMY_SITEMAP_OUT)
  : process.env.ACADEMY_BUNDLE_OUT
    ? null
    : join(ROOT, "client", "public", "sitemap.xml");

// The published count below decides whether an independent course is public at
// all, so the question directory must be listable: a missing or unreadable one
// fails the build, and an empty directory that was listed is a real zero. The
// directory is listed once, inside the loader, so no second read can disagree.
const readFailures = [];
const onLoadError = (file, msg, { policy = false } = {}) => {
  console.warn(`warn  ${file}: ${msg}`);
  if (!policy) readFailures.push(`${file}: ${msg}`);
};
let partition;
let courses;
try {
  partition = partitionQuestions(CONTENT, onLoadError, undefined, { requireInputs: true });
  courses = loadCourses(CONTENT, onLoadError, { required: true });
} catch (e) {
  console.error(`ERROR: cannot load content: ${e.message}`);
  process.exit(1);
}
if (readFailures.length) {
  console.error(`ERROR: ${readFailures.length} content input(s) could not be read:`);
  for (const failure of readFailures) console.error(`  - ${failure}`);
  process.exit(1);
}
const { eligible, excluded, total, listed, sourcesById } = partition;

// A file that was listed but not loaded (unreadable, unparseable, empty, or
// gone by the time it was read) must not count as zero.
if (total !== listed) {
  console.error(`ERROR: loaded ${total} of ${listed} question files`);
  process.exit(1);
}

// Every record must be well formed, withheld ones included: a mistyped status,
// track or id does not fail eligibility loudly, it just shrinks a published
// count, and that count decides whether an independent course is public.
const validators = compileContentSchemas();
const records = [
  ...[...courses.values()].map((data) => ({ kind: "course", label: data.id, data })),
  ...[...sourcesById.values()].map((data) => ({ kind: "source", label: data.id, data })),
  ...[...eligible, ...excluded].map(({ file, data }) => ({ kind: "question", label: file, data })),
];
const malformed = records.flatMap(({ kind, label, data }) =>
  schemaProblems(validators[kind], data).map((problem) => `${kind} ${label}: ${problem}`),
);
if (malformed.length) {
  console.error(`ERROR: ${malformed.length} schema violation(s) in content/:`);
  for (const problem of malformed) console.error(`  - ${problem}`);
  process.exit(1);
}

// Every question, withheld ones included, must belong to a canonical course.
// A damaged course_id also invalidates the review fingerprint, so the question
// would drop out quietly and take its course's published count with it.
const homeless = [...eligible, ...excluded].filter(({ data }) => !courses.has(data.course_id));
if (homeless.length) {
  console.error(`ERROR: ${homeless.length} question(s) name no known course_id:`);
  for (const { file, data } of homeless) console.error(`  - ${file}: ${JSON.stringify(data.course_id)}`);
  process.exit(1);
}

const objectiveTitles = new Map();
for (const course of courses.values()) {
  for (const domain of course.domains ?? []) {
    for (const objective of domain.objectives ?? []) {
      objectiveTitles.set(`${course.id}/${domain.id}/${objective.id}`, objective.title);
    }
  }
}
const bundle = eligible.map(({ data: q }) => {
  const { sources, options } = bundleOptionsAndSources(q, sourcesById);
  return {
    id: q.id,
    course_id: q.course_id,
    domain: q.domain,
    objective: q.objective,
    stem: q.stem,
    objectiveTitle: objectiveTitles.get(`${q.course_id}/${q.objective}`) ?? q.objective,
    sources,
    options,
  };
});

// ---------------------------------------------------------------- catalog

const publishedByCourse = new Map();
for (const q of bundle) {
  publishedByCourse.set(q.course_id, (publishedByCourse.get(q.course_id) ?? 0) + 1);
}

const catalog = [...courses.values()]
  // An independent track with no published question is in no public artefact:
  // not the catalog (so not the web or MCP catalog, /llms.txt or the course
  // page) and not the sitemap. It follows from the content alone, so the
  // course appears with its first published question. Certification courses
  // keep their "Coming soon" listing.
  .filter((course) => course.track !== "independent" || (publishedByCourse.get(course.id) ?? 0) > 0)
  .map((course) => {
    const publishedQuestionCount = publishedByCourse.get(course.id) ?? 0;
    return {
      id: course.id,
      title: course.title,
      // The one free-text course field the client gets: a vendor-neutral
      // sentence for the course card. Optional, so it is omitted rather than
      // emitted empty; the content lint keeps vendor names out of it.
      ...(typeof course.summary === "string" ? { summary: course.summary } : {}),
      publishedQuestionCount,
      // A course with no eligible questions is listed but not selectable. As
      // soon as content lands for it this flips on its own — no TypeScript
      // change, no second catalog to keep in step.
      available: publishedQuestionCount > 0,
      mock: {
        questionCount: course.mock?.question_count ?? 30,
        timeLimitMinutes: course.mock?.time_limit_minutes ?? 60,
        discloseBankSize: course.mock?.disclose_bank_size ?? true,
        domains: (course.domains ?? []).map((d) => ({
          id: d.id,
          title: d.title,
          weight: d.weight,
          mockQuestions: d.mock_questions,
          objectives: (d.objectives ?? []).map((o) => ({
            id: o.id,
            title: o.title,
          })),
        })),
      },
    };
  })
  .sort((a, b) => a.id.localeCompare(b.id));

// Output-contract check, before either file is written: a malformed artefact
// must fail the build rather than land on disk, where the next dev/test/build
// run would import it and the client would assert it into a type it no longer
// matches. See scripts/lib/validate-generated-artifacts.mjs for why this is
// not a restatement of the source-side schema checks.
const contractErrors = validateGeneratedArtifacts(bundle, catalog);
if (contractErrors.length > 0) {
  console.error(
    `ERROR: generated artefacts failed their output contract (${contractErrors.length} problem(s)):`,
  );
  for (const problem of contractErrors) console.error(`  - ${problem}`);
  process.exit(1);
}

const bundleBytes = JSON.stringify(bundle, null, 2) + "\n";
const catalogBytes = JSON.stringify(catalog, null, 2) + "\n";
mkdirSync(join(OUT, ".."), { recursive: true });
writeFileSync(OUT, bundleBytes);
mkdirSync(join(CATALOG_OUT, ".."), { recursive: true });
writeFileSync(CATALOG_OUT, catalogBytes);

if (SERVER_OUT_DIR) {
  const sha256 = (text) => createHash("sha256").update(text).digest("hex");
  const manifest = {
    schema_version: 1,
    files: {
      "eligible-bundle.json": { sha256: sha256(bundleBytes), bytes: Buffer.byteLength(bundleBytes) },
      "course-catalog.json": { sha256: sha256(catalogBytes), bytes: Buffer.byteLength(catalogBytes) },
    },
    counts: { questions: bundle.length, courses: catalog.length },
  };
  mkdirSync(SERVER_OUT_DIR, { recursive: true });
  writeFileSync(join(SERVER_OUT_DIR, "eligible-bundle.json"), bundleBytes);
  writeFileSync(join(SERVER_OUT_DIR, "course-catalog.json"), catalogBytes);
  writeFileSync(join(SERVER_OUT_DIR, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

if (SITEMAP_OUT) {
  const sitemapLines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    "  <url>",
    "    <loc>https://academy.mctl.ai/</loc>",
    "    <changefreq>daily</changefreq>",
    "    <priority>1.0</priority>",
    "  </url>",
    "  <url>",
    "    <loc>https://academy.mctl.ai/practice</loc>",
    "    <changefreq>weekly</changefreq>",
    "    <priority>0.8</priority>",
    "  </url>",
    "  <url>",
    "    <loc>https://academy.mctl.ai/mcp-guide</loc>",
    "    <changefreq>monthly</changefreq>",
    "    <priority>0.6</priority>",
    "  </url>",
    "  <url>",
    "    <loc>https://academy.mctl.ai/privacy</loc>",
    "    <changefreq>monthly</changefreq>",
    "    <priority>0.3</priority>",
    "  </url>",
    "  <url>",
    "    <loc>https://academy.mctl.ai/support</loc>",
    "    <changefreq>monthly</changefreq>",
    "    <priority>0.3</priority>",
    "  </url>",
    "  <url>",
    "    <loc>https://academy.mctl.ai/terms</loc>",
    "    <changefreq>monthly</changefreq>",
    "    <priority>0.3</priority>",
    "  </url>",
    ...catalog.flatMap((c) => [
      "  <url>",
      `    <loc>https://academy.mctl.ai/courses/${c.id}</loc>`,
      "    <changefreq>weekly</changefreq>",
      `    <priority>${c.available ? "0.9" : "0.7"}</priority>`,
      "  </url>",
    ]),
    "</urlset>",
    "",
  ];
  mkdirSync(join(SITEMAP_OUT, ".."), { recursive: true });
  writeFileSync(SITEMAP_OUT, sitemapLines.join("\n"));
}

for (const { file, reasons } of excluded) {
  console.log(`skip  ${file}: ${reasons.join("; ")}`);
}
console.log(
  `Content bundle written to ${OUT} — ${bundle.length}/${total} questions eligible.\n` +
    `Course catalog written to ${CATALOG_OUT} — ` +
    catalog.map((c) => `${c.id}:${c.publishedQuestionCount}`).join(", "),
);
