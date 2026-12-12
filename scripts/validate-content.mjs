#!/usr/bin/env node
/**
 * Content lint.
 *
 * Two layers. JSON Schema covers shape: field types, the four-option rule, the
 * 25-word excerpt cap, the status enum. This script covers everything schema
 * cannot express — cross-file references, the course objective map, and the
 * clean-room authorship rule.
 *
 * Deliberately has no network dependency and reads no secrets, so it runs
 * identically on a fork pull request. Verbatim citation verification is a
 * separate step: it needs the private snapshot store, and therefore cannot run
 * on a fork at all. See CONTRIBUTING.md.
 *
 * Exit code 1 on any error. Warnings do not fail the run.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, basename, resolve } from "node:path";
// The 2020-12 build specifically: the question schema's single-correct-answer
// rule uses minContains/maxContains, which draft-07 (ajv's default export)
// does not implement — it would silently ignore them and pass a four-correct
// question.
import Ajv from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { parse as parseYaml } from "yaml";
import {
  isAllowedSourceUrl,
  checkBundleEligibility,
  defaultReviewDir,
  loadReviewReceipts,
  receiptProblems,
  UNUSABLE_SOURCE_STATUSES,
  bundleOptionsAndSources,
} from "./lib/content-model.mjs";
import { PILOT_COURSE, checkAllowlist, disclosureDigest } from "../shared/mcp-pilot-allowlist.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
// Overridable so the test suite can point the linter at fixture trees and
// assert it actually rejects them. Schemas always come from the real tree —
// a test that validated against its own copy of the schema would prove
// nothing about the schema shipped to contributors.
const CONTENT = process.env.ACADEMY_CONTENT_DIR
  ? resolve(process.env.ACADEMY_CONTENT_DIR)
  : join(ROOT, "content");
const SCHEMAS = join(ROOT, "content", "schemas");
// Independent review receipts (docs/content/*-review.json). An agent approval
// is only as good as the committed record of the separate review that granted
// it; the loader and the rule live in content-model.mjs so the bundle builder
// applies exactly the same check at write time.
const REVIEWS = resolve(defaultReviewDir(CONTENT));

const errors = [];
const warnings = [];

const err = (file, msg) => errors.push(`${file}: ${msg}`);
const warn = (file, msg) => warnings.push(`${file}: ${msg}`);

/**
 * Item authors must be agents. CONTENT-POLICY.md separates authorship from
 * approval because the maintainer has seen the real exam; a human name in
 * `authored.by` is that separation collapsing, which is a policy failure
 * rather than a typo. Approval is recorded in `reviewed.by`, where a human
 * name is exactly what belongs.
 */
const AGENT_AUTHOR = /^agent:[a-z0-9][a-z0-9-]*$/;

const reviewReceipts = loadReviewReceipts(REVIEWS, err);

function loadYamlDir(dir) {
  const path = join(CONTENT, dir);
  if (!existsSync(path)) return [];
  return readdirSync(path)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .map((f) => {
      const file = `content/${dir}/${f}`;
      try {
        return { file, name: basename(f), data: parseYaml(readFileSync(join(path, f), "utf8")) };
      } catch (e) {
        err(file, `unparseable YAML: ${e.message}`);
        return null;
      }
    })
    .filter(Boolean);
}

const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
const validators = {};
for (const kind of ["course", "source", "question", "lesson", "coverage"]) {
  const schema = JSON.parse(readFileSync(join(SCHEMAS, `${kind}.schema.json`), "utf8"));
  validators[kind] = ajv.compile(schema);
}

/**
 * Names a course file attributes to a vendor: the words of `prepares_for`
 * that the vendor-neutral `title` does not use (e.g. the vendor prefix), and
 * every party the short disclaimer disowns ("... sponsored by A or B.").
 */
function courseVendorNames(course) {
  const titleWords = new Set(
    String(course.title ?? "")
      .toLowerCase()
      .split(/\s+/),
  );
  const names = new Set(
    String(course.prepares_for ?? "")
      .split(/\s+/)
      // "Acme®" or "Acme's" must still match a plain "Acme" in a summary.
      .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/['’]s$/u, ""))
      .filter((w) => w.length > 1 && !titleWords.has(w.toLowerCase())),
  );
  const disowned = /sponsored by (.+?)\.?$/i.exec(String(course.disclaimer?.short ?? ""))?.[1];
  for (const party of disowned?.split(/,\s*|\s+or\s+|\s+and\s+/) ?? []) {
    if (party.trim()) names.add(party.trim());
  }
  return names;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ------------------------------------------------------------------ courses

// content/courses/*.yaml is the single source of truth for course metadata:
// ids, titles, domain weights, the objective map and mock composition. There
// is no second catalog — the client's is generated from these files by
// scripts/build-content-bundle.mjs.
const courses = new Map();
const allKnownObjectives = new Set();

{
  const courseFiles = loadYamlDir("courses");
  if (courseFiles.length === 0) {
    err("content/courses", "no course definitions found — every question would be orphaned");
  }
  // Every certification and vendor name the certification courses carry. An
  // independent track has no `prepares_for` of its own, so it adds nothing
  // here, but its public text is still scanned for these names (LEGAL.md).
  const certificationNames = new Set();
  for (const { data } of courseFiles) {
    if (data?.track === "independent" || typeof data?.prepares_for !== "string") continue;
    certificationNames.add(data.prepares_for);
    for (const name of courseVendorNames(data)) certificationNames.add(name);
  }
  for (const { file, data } of courseFiles) {
    if (!validators.course(data)) {
      for (const e of validators.course.errors) err(file, `${e.instancePath || "/"} ${e.message}`);
      continue;
    }
    if (courses.has(data.id)) err(file, `duplicate course id ${data.id}`);

    // Free-text course fields that reach the client catalog (`summary`,
    // domain titles, and objective titles) must obey LEGAL.md's naming rule:
    // no vendor or certification name. Vendor names are read from the fields
    // that legitimately carry them, so a new course or vendor needs no list
    // kept here.
    const independent = data.track === "independent";
    const vendorNames = courseVendorNames(data);
    if (independent) {
      for (const name of certificationNames) {
        if (name.includes(" ")) continue;
        vendorNames.add(name);
      }
    }
    const checkVendorNeutral = (text, fieldName) => {
      if (typeof text !== "string") return;
      for (const name of vendorNames) {
        if (new RegExp(`\\b${escapeRegExp(name)}\\b`, "i").test(text)) {
          err(
            file,
            `${fieldName} names ${JSON.stringify(name)}; it reaches the client catalog and must stay vendor-neutral (LEGAL.md)`,
          );
        }
      }
      if (independent) {
        for (const name of certificationNames) {
          if (name.includes(" ") && text.toLowerCase().includes(name.toLowerCase())) {
            err(file, `${fieldName} names the certification ${JSON.stringify(name)} (LEGAL.md)`);
          }
        }
      }
      if (typeof data.prepares_for === "string" && text.includes(data.prepares_for)) {
        err(
          file,
          `${fieldName} repeats prepares_for; the certification name must stay in content/ (LEGAL.md)`,
        );
      }
    };

    if (independent) checkVendorNeutral(data.title, "title");
    if (typeof data.summary === "string") {
      checkVendorNeutral(data.summary, "summary");
    }

    for (const d of data.domains ?? []) {
      checkVendorNeutral(d.title, `domain ${d.id} title`);
      for (const o of d.objectives ?? []) {
        checkVendorNeutral(o.title, `objective ${o.id ?? o} title`);
      }
    }

    const objectives = new Set();
    let weightSum = 0;
    let mockSum = 0;

    for (const d of data.domains ?? []) {
      weightSum += d.weight ?? 0;
      mockSum += d.mock_questions ?? 0;
      for (const o of d.objectives ?? []) {
        const objFull = `${d.id}/${o.id ?? o}`;
        objectives.add(objFull);
        allKnownObjectives.add(objFull);
      }
    }

    if (weightSum !== 100) {
      err(file, `domain weights sum to ${weightSum}, expected 100`);
    }
    if (mockSum !== data.mock?.question_count) {
      err(file, `mock_questions sum to ${mockSum} but mock.question_count is ${data.mock?.question_count}`);
    }

    courses.set(data.id, { data, objectives });
  }
}

// ----------------------------------------------------------------- sources

const sources = loadYamlDir("sources");
const sourceIds = new Set();
const sourcesById = new Map();

for (const { file, data } of sources) {
  if (!validators.source(data)) {
    for (const e of validators.source.errors) err(file, `${e.instancePath || "/"} ${e.message}`);
    continue;
  }
  if (sourceIds.has(data.id)) err(file, `duplicate source id ${data.id}`);
  sourceIds.add(data.id);
  sourcesById.set(data.id, data);

  if (!isAllowedSourceUrl(data.url)) {
    err(file, `${data.url} is not on the SOURCES.md allowlist`);
  }
  if (data.snapshot && data.snapshot.key !== data.sha256) {
    err(file, "snapshot.key must equal sha256 — snapshots are keyed by content hash");
  }
  for (const o of data.objectives ?? []) {
    if (allKnownObjectives.size && !allKnownObjectives.has(o)) {
      err(file, `objective ${o} is not defined in any course map`);
    }
  }
  for (const c of data.coverage ?? []) {
    const course = courses.get(c.course_id);
    if (!course) {
      err(file, `coverage references unknown course ${c.course_id}`);
    } else if (!course.objectives.has(c.objective)) {
      err(file, `coverage objective ${c.objective} is not in course ${c.course_id}`);
    }
  }
}

// --------------------------------------------------------- capture manifest

// The manifest is not content -- nothing in it reaches the bundle -- but its
// course-aware `coverage` rows decide which objective a new record will be
// mapped to, and capture-sources.yml copies them into the record verbatim.
// Catch a wrong course or objective here, in review, rather than in the lint
// step at the end of a capture run that has already fetched and stored pages.
const manifestRows = new Map(); // url -> row id
{
  const file = "content/capture-manifest.yaml";
  const path = join(CONTENT, "capture-manifest.yaml");
  if (existsSync(path)) {
    let doc = null;
    try {
      doc = parseYaml(readFileSync(path, "utf8"));
    } catch (e) {
      err(file, `unparseable YAML: ${e.message}`);
    }
    if (doc !== null && !Array.isArray(doc?.sources)) {
      err(file, "has no `sources` list");
    }
    const seenIds = new Set();
    for (const row of Array.isArray(doc?.sources) ? doc.sources : []) {
      const label = `${file} row ${row?.id ?? "?"}`;
      if (!row || typeof row.id !== "string" || typeof row.url !== "string") {
        err(file, `row ${JSON.stringify(row?.id ?? null)} needs a string id and url`);
        continue;
      }
      if (seenIds.has(row.id)) err(file, `duplicate row id ${row.id}`);
      seenIds.add(row.id);
      if (manifestRows.has(row.url))
        err(file, `${row.url} is listed twice (${manifestRows.get(row.url)}, ${row.id})`);
      manifestRows.set(row.url, row.id);
      if (!isAllowedSourceUrl(row.url)) err(label, `${row.url} is not on the SOURCES.md allowlist`);
      // A page already captured under another id would be snapshotted twice
      // and cited under two names. Reuse the record instead. Only rows not yet
      // captured are checked: the Builder recovery deliberately re-captured a
      // few Token Factory pages under new ids, and those records stand.
      if (!sourcesById.has(row.id)) {
        for (const [id, src] of sourcesById) {
          if (src.url === row.url) err(label, `${row.url} is already captured as ${id}`);
        }
      }
      if (row.coverage !== undefined) {
        if (!Array.isArray(row.coverage) || row.coverage.length === 0) {
          err(label, "coverage must be a non-empty list of {course_id, objective}");
          continue;
        }
        for (const c of row.coverage) {
          const course = courses.get(c?.course_id);
          if (!course) err(label, `coverage references unknown course ${c?.course_id}`);
          else if (!course.objectives.has(c?.objective)) {
            err(label, `coverage objective ${c?.objective} is not in course ${c?.course_id}`);
          }
        }
        // With both lists present the workflow writes `objectives` as given and
        // derives nothing, so a coverage objective missing from it would leave
        // the new record claiming a course objective its own objective list
        // does not name.
        if (row.objectives !== undefined) {
          const listed = new Set(Array.isArray(row.objectives) ? row.objectives : []);
          for (const c of row.coverage) {
            if (!listed.has(c?.objective)) {
              err(label, `coverage objective ${c?.objective} is not in the row's objectives`);
            }
          }
        }
      } else if (!Array.isArray(row.objectives) || row.objectives.length === 0) {
        err(label, "needs `objectives` or course-aware `coverage`");
      }
    }
  }
}

// ----------------------------------------------------------- coverage plans

// content/coverage/<course>.yaml: which pages cover each objective of one
// course map. Every objective must be accounted for exactly once -- a missing
// one is an objective nobody checked, which is not the same as one with no
// source (that is `strength: missing`, `status: held`).
{
  const seenCourses = new Set();
  for (const { file, name, data } of loadYamlDir("coverage")) {
    if (!validators.coverage(data)) {
      for (const e of validators.coverage.errors) err(file, `${e.instancePath || "/"} ${e.message}`);
      continue;
    }
    if (name.replace(/\.ya?ml$/, "") !== data.course_id) {
      err(file, `file name must be ${data.course_id}.yaml`);
    }
    if (seenCourses.has(data.course_id)) err(file, `duplicate coverage for course ${data.course_id}`);
    seenCourses.add(data.course_id);

    const course = courses.get(data.course_id);
    if (!course) {
      err(file, `references unknown course ${data.course_id}`);
      continue;
    }

    const listed = new Set();
    for (const o of data.objectives) {
      if (listed.has(o.id)) err(file, `objective ${o.id} is listed more than once`);
      listed.add(o.id);
      if (!course.objectives.has(o.id)) err(file, `objective ${o.id} is not in course ${data.course_id}`);

      const urls = new Set();
      for (const s of o.sources) {
        if (urls.has(s.url)) err(file, `${o.id} lists ${s.url} twice`);
        urls.add(s.url);
        if (!isAllowedSourceUrl(s.url)) {
          err(file, `${o.id}: ${s.url} is not on the SOURCES.md allowlist`);
          continue;
        }
        if (s.existing !== undefined) {
          const src = sourcesById.get(s.existing);
          if (!src) err(file, `${o.id}: existing source ${s.existing} does not exist`);
          else if (src.url !== s.url) err(file, `${o.id}: ${s.existing} is ${src.url}, not ${s.url}`);
        } else if (!manifestRows.has(s.url) && ![...sourcesById.values()].some((src) => src.url === s.url)) {
          // Neither captured nor planned: the objective would rest on a page
          // nobody is going to snapshot.
          err(file, `${o.id}: ${s.url} is neither captured nor in content/capture-manifest.yaml`);
        }
      }
    }
    for (const objective of course.objectives) {
      if (!listed.has(objective)) err(file, `objective ${objective} of ${data.course_id} is missing`);
    }
  }
}

// ------------------------------------------------------ questions, lessons

function checkEvidence(file, data) {
  for (const ev of data.evidence ?? []) {
    if (!sourceIds.has(ev.source_id)) {
      err(file, `cites unknown source ${ev.source_id}`);
      continue;
    }
    const src = sources.find((s) => s.data.id === ev.source_id).data;
    if (!src.snapshot) {
      if (data.status === "published" || data.status === "review_ready") {
        err(file, `cannot be ${data.status}: source ${ev.source_id} has no snapshot to verify against`);
      }
    }
    // Both terminal source states withdraw everything citing them. drifted:
    // the upstream document changed and the citation is no longer known to
    // hold. deprecated: the document is gone, so it can never be re-verified.
    // Either way a published item is unsafe, and the fix is to mark the item
    // needs_review and re-author it — not to hide it at runtime.
    if (UNUSABLE_SOURCE_STATUSES.has(src.status) && data.status === "published") {
      err(file, `cannot be published: source ${ev.source_id} is ${src.status} and needs re-verification`);
    }
  }
}

/**
 * The lint half of the build-time evidence gate: a question the repository
 * marks published must also be one the bundle builder would emit. Without
 * this the two could disagree — the lint would pass a state whose only
 * observable effect is that a question silently vanishes from the client.
 */
function checkBundleAgreement(file, data) {
  if (data.status !== "published") return;
  const { eligible, reasons } = checkBundleEligibility(data, sourcesById, reviewReceipts);
  if (!eligible) {
    err(file, `is published but would be withheld from the client bundle: ${reasons.join("; ")}`);
  }
}

function checkObjective(file, data) {
  if (!data.objective?.startsWith(`${data.domain}/`)) {
    err(file, `objective ${data.objective} does not belong to ${data.domain}`);
  }
  const course = courses.get(data.course_id);
  if (!course) {
    err(file, `references unknown course_id ${data.course_id}`);
  } else if (!course.objectives.has(data.objective)) {
    err(file, `objective ${data.objective} is not defined in course ${data.course_id}`);
  }
}

function checkLifecycle(file, data) {
  if (data.status === "published" && !data.reviewed) {
    err(file, "published without a `reviewed` block — approval is not optional");
  }
  for (const problem of receiptProblems(data, reviewReceipts)) err(file, problem);
  // The author agent has no clock: it is told the date and invents the time of
  // day. reviewProblems refuses an approval that predates what it approves, so
  // a guessed timestamp a few hours forward would make approve-pr-questions
  // throw for the WHOLE batch -- in its phase-1 validation, after the author
  // job already pushed the branch, leaving an orphan branch and no PR. Catch it
  // here, in the gate that runs before the push. The tolerance absorbs clock
  // skew between the runner and whatever stamped the file.
  if (data.authored?.at) {
    const at = Date.parse(data.authored.at);
    if (Number.isFinite(at) && at > Date.now() + 60_000) {
      err(file, `authored.at ${data.authored.at} is in the future`);
    }
  }
  if (data.authored && !AGENT_AUTHOR.test(data.authored.by)) {
    err(
      file,
      `authored.by "${data.authored.by}" is not an agent identifier (agent:<name>). ` +
        "CONTENT-POLICY.md: items are authored by agents; approval belongs in `reviewed`, not `authored`.",
    );
  }
}

const questions = loadYamlDir("questions");
const questionIds = new Set();

for (const { file, data } of questions) {
  if (!validators.question(data)) {
    for (const e of validators.question.errors) err(file, `${e.instancePath || "/"} ${e.message}`);
    continue;
  }
  if (questionIds.has(data.id)) err(file, `duplicate question id ${data.id}`);
  questionIds.add(data.id);

  checkObjective(file, data);
  checkEvidence(file, data);
  checkLifecycle(file, data);
  checkBundleAgreement(file, data);

  // Schema pins the option count and the single correct answer, but cannot
  // compare option contents to each other.
  const ids = data.options.map((o) => o.id);
  if (new Set(ids).size !== 4)
    err(file, `option ids must be a, b, c, d exactly once — got ${ids.join(", ")}`);

  const texts = data.options.map((o) => o.text.trim().toLowerCase());
  if (new Set(texts).size !== texts.length) {
    err(file, "two options have the same text — a duplicate option makes the item unanswerable");
  }
}

// The MCP pilot's question list (issue #746, D3-P). Optional: no file is no
// permission. When present it must be well formed (shared/mcp-pilot-allowlist.mjs,
// the rule the server loads it by, except that zero entries is accepted here),
// name questions of the pilot course that the bundle ships (the one
// eligibility rule of content-model.mjs), and carry each question's current
// disclosure digest. A stale digest or a withdrawn question fails the lint, so
// the PR that edits or withdraws a listed question has to unlist it; listing it
// again is a new permission.
{
  const file = "content/mcp-pilot-allowlist.yaml";
  let text = null;
  try {
    text = readFileSync(join(CONTENT, "mcp-pilot-allowlist.yaml"), "utf8");
  } catch (e) {
    if (e?.code !== "ENOENT") err(file, `cannot be read: ${e.message}`);
  }
  if (text !== null) {
    let doc;
    let parsed = false;
    try {
      doc = parseYaml(text, { uniqueKeys: true });
      parsed = true;
    } catch (e) {
      err(file, `is not valid YAML: ${e.message}`);
    }
    if (parsed) {
      const { problems, entries } = checkAllowlist(doc, { course: PILOT_COURSE });
      for (const problem of problems) err(file, problem);
      const byId = new Map(questions.map(({ data }) => [data?.id, data]));
      for (const [id, listed] of entries) {
        const q = byId.get(id);
        if (!q || q.course_id !== PILOT_COURSE) {
          err(file, `${id} is not a question of ${PILOT_COURSE}`);
          continue;
        }
        const { eligible, reasons } = checkBundleEligibility(q, sourcesById, reviewReceipts);
        if (!eligible) {
          err(
            file,
            `${id}: listed but withheld from the bundle (unlist it, and list it again only with a new permission): ${reasons.join("; ")}`,
          );
          continue;
        }
        let current;
        try {
          current = disclosureDigest({ id: q.id, stem: q.stem, ...bundleOptionsAndSources(q, sourcesById) });
        } catch (e) {
          err(file, `${id}: its disclosure digest cannot be computed: ${e.message}`);
          continue;
        }
        if (current !== listed) {
          err(
            file,
            `${id}: stale disclosure digest (the question changed since it was listed; unlist it, and list it again only with a new permission)`,
          );
        }
      }
    }
  }
}

// A course with nothing publishable is legitimate — it is how a course is
// added before its content exists — but it ships to learners as "Coming soon"
// and cannot be selected, which is worth saying out loud rather than leaving
// an author to discover it in the UI.
for (const [courseId] of courses) {
  const publishable = questions.filter(
    ({ data }) =>
      data.course_id === courseId && checkBundleEligibility(data, sourcesById, reviewReceipts).eligible,
  ).length;
  if (publishable === 0) {
    warn(`content/courses/${courseId}.yaml`, "no publishable questions — course will show as unavailable");
  }
}

// Answer-position bias across the whole bank.
//
// Caught for real: the first 20 authored questions all had the correct answer
// in position a. The application shuffles options at attempt time, so this was
// invisible in the product — but the bank is public, a static course preview
// renders unshuffled, and a corpus with a degenerate pattern is a sign the
// authoring process is not varying distractors on purpose.
//
// Threshold is deliberately loose: with a small bank, real imbalance is
// expected, and this should fire on a systematic pattern rather than on noise.
if (questions.length >= 12) {
  const positions = new Map();
  for (const { data } of questions) {
    const correct = data.options?.find((o) => o.correct);
    if (correct) positions.set(correct.id, (positions.get(correct.id) ?? 0) + 1);
  }
  for (const [id, count] of positions) {
    const share = count / questions.length;
    if (share > 0.5) {
      err(
        "content/questions",
        `${Math.round(share * 100)}% of correct answers are in position "${id}" ` +
          `(${count} of ${questions.length}) — vary the placement`,
      );
    }
  }
}

// The same bias per course. The bank-wide share can look acceptable while one
// course keeps nearly every key in one position, which an export or any host
// that renders stored order would give away. A warning, not an error: courses
// already published are skewed, and reordering their options changes
// content_sha256, so it goes through review (#749).
for (const [courseId] of courses) {
  const keys = questions
    .filter(({ data }) => data?.course_id === courseId && data.status === "published")
    .map(({ data }) => data.options?.find((o) => o.correct)?.id)
    .filter(Boolean);
  if (keys.length < 12) continue;
  for (const id of new Set(keys)) {
    const count = keys.filter((k) => k === id).length;
    if (count / keys.length > 0.5) {
      warn(
        `content/courses/${courseId}.yaml`,
        `${count} of ${keys.length} published correct answers are in position "${id}" — ` +
          "vary the placement of new questions",
      );
    }
  }
}

const lessons = loadYamlDir("lessons");
const lessonIds = new Set();

for (const { file, data } of lessons) {
  if (!validators.lesson(data)) {
    for (const e of validators.lesson.errors) err(file, `${e.instancePath || "/"} ${e.message}`);
    continue;
  }
  if (lessonIds.has(data.id)) err(file, `duplicate lesson id ${data.id}`);
  lessonIds.add(data.id);

  checkObjective(file, data);
  checkEvidence(file, data);
  checkLifecycle(file, data);
}

// ------------------------------------------------------------------ report

for (const w of warnings) console.warn(`warn  ${w}`);
for (const e of errors) console.error(`error ${e}`);

const counts = `${sources.length} sources, ${questions.length} questions, ${lessons.length} lessons`;

if (errors.length) {
  console.error(`\nContent lint failed: ${errors.length} error(s) across ${counts}.`);
  process.exit(1);
}
console.log(`Content lint passed: ${counts}${warnings.length ? `, ${warnings.length} warning(s)` : ""}.`);
