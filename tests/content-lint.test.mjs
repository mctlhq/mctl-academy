/**
 * The content lint is the gate that everything else in this project leans on,
 * so each rule gets a test that proves it actually rejects — not just that a
 * good file passes.
 *
 * Fixtures are built in a temp directory rather than committed, so each case
 * states the rule it exercises right next to the assertion.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { questionFingerprint } from "../scripts/lib/question-review.mjs";
import { disclosureDigest } from "../shared/mcp-pilot-allowlist.mjs";
import { bundleOptionsAndSources } from "../scripts/lib/content-model.mjs";
import { loadQuestionBank } from "../server/academy/session/question-bank.mjs";
import { isPermittedEntry, loadPilotAllowlist } from "../server/academy/session/content-gate.mjs";

const ROOT = new URL("..", import.meta.url).pathname;
const LINT = join(ROOT, "scripts", "validate-content.mjs");

const COURSE_DEF = {
  schema_version: 1,
  id: "agentic-ai-builder",
  prepares_for: "Test Course",
  title: "Test",
  description: "Test description for course map",
  mock: { question_count: 30, time_limit_minutes: 60 },
  domains: [
    {
      id: "domain-1",
      title: "One",
      weight: 20,
      mock_questions: 6,
      objectives: [{ id: "alpha", title: "Alpha" }],
    },
    {
      id: "domain-2",
      title: "Two",
      weight: 35,
      mock_questions: 10,
      objectives: [{ id: "beta", title: "Beta" }],
    },
    {
      id: "domain-3",
      title: "Three",
      weight: 20,
      mock_questions: 6,
      objectives: [{ id: "gamma", title: "Gamma" }],
    },
    {
      id: "domain-4",
      title: "Four",
      weight: 25,
      mock_questions: 8,
      objectives: [{ id: "delta", title: "Delta" }],
    },
  ],
};

const HASH = "a".repeat(64);

const source = (over = {}) => ({
  schema_version: 1,
  id: "src-docs-agents",
  url: "https://docs.nebius.com/agents",
  title: "Agents",
  retrieved_at: "2026-08-06T10:00:00Z",
  sha256: HASH,
  objectives: ["domain-1/alpha"],
  snapshot: { bucket: "academy-source-snapshots", key: HASH },
  ...over,
});

const option = (id, correct, text) => ({
  id,
  text,
  correct,
  explanation: `Explanation for option ${id} that is long enough.`,
});

const question = (over = {}) => ({
  schema_version: 1,
  id: "q-abcdef123456",
  course_id: "agentic-ai-builder",
  status: "published",
  domain: "domain-1",
  objective: "domain-1/alpha",
  stem: "Which statement about agents is correct?",
  options: [
    option("a", true, "The correct one"),
    option("b", false, "A wrong one"),
    option("c", false, "Another wrong one"),
    option("d", false, "A third wrong one"),
  ],
  evidence: [
    { source_id: "src-docs-agents", source_sha256: HASH, excerpt: "agents run tools on your behalf" },
  ],
  authored: { by: "agent:writer", at: "2026-08-06T10:00:00Z" },
  reviewed: { by: "mashkovd", at: "2026-08-06T11:00:00Z" },
  ...over,
});

/** A fixture value for `allowlist`: a directory named like the list, which exists but cannot be read as a file. */
const AS_DIRECTORY = Symbol("a directory where the list should be");

/**
 * Runs the lint against a fixture tree. Returns { ok, output }.
 *
 * @param {{ sources?: any[], questions?: any[], receipts?: any[],
 *           coverage?: any[], manifest?: any, courseDef?: any, allowlist?: any,
 *           extraCourses?: any[], inspect?: (dir: string, result: { ok: boolean, output: string }) => void }} fixture
 */
function lint({
  sources = [source()],
  questions = [question()],
  receipts = [],
  coverage = [],
  manifest,
  courseDef = COURSE_DEF,
  extraCourses = [],
  allowlist,
  inspect,
}) {
  const dir = mkdtempSync(join(tmpdir(), "academy-lint-"));
  try {
    mkdirSync(join(dir, "courses"), { recursive: true });
    mkdirSync(join(dir, "sources"), { recursive: true });
    mkdirSync(join(dir, "questions"), { recursive: true });
    mkdirSync(join(dir, "reviews"), { recursive: true });
    receipts.forEach((r, i) => writeFileSync(join(dir, "reviews", `r${i}-review.json`), JSON.stringify(r)));
    writeFileSync(join(dir, "courses", "agentic-ai-builder.yaml"), JSON.stringify(courseDef));
    extraCourses.forEach((c) => writeFileSync(join(dir, "courses", `${c.id}.yaml`), JSON.stringify(c)));
    sources.forEach((s, i) => writeFileSync(join(dir, "sources", `s${i}.yaml`), JSON.stringify(s)));
    questions.forEach((q, i) => writeFileSync(join(dir, "questions", `q${i}.yaml`), JSON.stringify(q)));
    if (coverage.length) mkdirSync(join(dir, "coverage"), { recursive: true });
    // A string is written as-is, so a test can hand the lint unparseable YAML.
    coverage.forEach((c, i) =>
      writeFileSync(
        join(dir, "coverage", typeof c === "string" ? `bad${i}.yaml` : `${c.course_id}.yaml`),
        typeof c === "string" ? c : JSON.stringify(c),
      ),
    );
    // A string is written as-is (unparseable YAML); anything else as JSON, which is YAML. AS_DIRECTORY puts a directory
    // where the file should be: a list that exists but cannot be read.
    if (allowlist === AS_DIRECTORY) {
      mkdirSync(join(dir, "mcp-pilot-allowlist.yaml"));
    } else if (allowlist !== undefined) {
      writeFileSync(
        join(dir, "mcp-pilot-allowlist.yaml"),
        typeof allowlist === "string" ? allowlist : JSON.stringify(allowlist),
      );
    }
    if (manifest !== undefined) {
      writeFileSync(
        join(dir, "capture-manifest.yaml"),
        typeof manifest === "string" ? manifest : JSON.stringify(manifest),
      );
    }

    const run = spawnSync("node", [LINT], {
      env: { ...process.env, ACADEMY_CONTENT_DIR: dir, ACADEMY_REVIEW_DIR: join(dir, "reviews") },
      encoding: "utf8",
    });
    const result = { ok: run.status === 0, output: `${run.stdout ?? ""}${run.stderr ?? ""}` };
    // A test may look at the tree the lint accepted before it is removed (the lint-server digest parity test).
    if (inspect) inspect(dir, result);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a well-formed question passes", () => {
  const { ok, output } = lint({});
  assert.equal(ok, true, output);
});

test("rejects two correct answers", () => {
  const q = question();
  q.options[1].correct = true;
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, false);
  assert.match(output, /options/);
});

test("rejects zero correct answers", () => {
  const q = question();
  q.options[0].correct = false;
  const { ok } = lint({ questions: [q] });
  assert.equal(ok, false);
});

test("rejects an excerpt longer than 25 words", () => {
  const q = question({
    evidence: [
      {
        source_id: "src-docs-agents",
        source_sha256: HASH,
        excerpt: Array.from({ length: 26 }, (_, i) => `w${i}`).join(" "),
      },
    ],
  });
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, false);
  assert.match(output, /excerpt/);
});

test("accepts an excerpt of exactly 25 words", () => {
  const q = question({
    evidence: [
      {
        source_id: "src-docs-agents",
        source_sha256: HASH,
        excerpt: Array.from({ length: 25 }, (_, i) => `w${i}`).join(" "),
      },
    ],
  });
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, true, output);
});

test("rejects publication without review", () => {
  const q = question();
  delete q.reviewed;
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, false);
  assert.match(output, /approval is not optional/);
});

test("an agent approval needs a committed receipt for that exact revision", () => {
  const q = question({
    reviewed: { by: "agent:reviewer", at: "2026-09-06T10:00:00Z", content_sha256: HASH },
  });
  // The fingerprint is checked by reviewProblems (stale => bundle-ineligible);
  // here the receipt binding is what is under test, so stamp the real one.
  q.reviewed.content_sha256 = questionFingerprint(q);
  const receipt = (over = {}) => ({
    reviewer: "agent:reviewer",
    questions: [{ id: q.id, content_sha256: q.reviewed.content_sha256, approved: true, ...over }],
  });
  assert.equal(lint({ questions: [q], receipts: [receipt()] }).ok, true);
  const missing = lint({ questions: [q] });
  assert.equal(missing.ok, false);
  assert.match(missing.output, /without a committed review receipt/);
  const rejected = lint({ questions: [q], receipts: [receipt({ approved: false })] });
  assert.equal(rejected.ok, false);
  assert.match(rejected.output, /not an approval/);
  const otherRevision = lint({ questions: [q], receipts: [receipt({ content_sha256: "b".repeat(64) })] });
  assert.equal(otherRevision.ok, false);
  assert.match(otherRevision.output, /different revision/);
  const otherReviewer = lint({
    questions: [q],
    receipts: [{ ...receipt(), reviewer: "agent:someone-else" }],
  });
  assert.equal(otherReviewer.ok, false);
});

test("a human approval stamped from 2026-09-06 must carry the content fingerprint", () => {
  const stale = question({ reviewed: { by: "mashkovd", at: "2026-09-06T10:00:00Z" } });
  const result = lint({ questions: [stale] });
  assert.equal(result.ok, false);
  assert.match(result.output, /require content_sha256/);
  const legacy = question({ reviewed: { by: "mashkovd", at: "2026-09-05T23:59:59Z" } });
  assert.equal(lint({ questions: [legacy] }).ok, true);
});

test("rejects an authored.at in the future, before the batch promotion can throw on it", () => {
  // The author agent guesses the time of day. reviewProblems refuses an
  // approval that predates what it approves, so a forward timestamp would kill
  // the entire promotion batch after the branch was already pushed. The lint
  // runs before that push, so this is where it has to be caught.
  const ahead = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const q = question({ authored: { by: "agent:writer", at: ahead } });
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, false);
  assert.match(output, /is in the future/);

  // A timestamp half a minute ahead is clock skew, not a guess, and stays
  // accepted. Reviewed as review_ready: a published fixture carries an August
  // approval, which the ordering rule would refuse against a today timestamp.
  const skew = new Date(Date.now() + 30_000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const fresh = question({
    status: "review_ready",
    reviewed: undefined,
    authored: { by: "agent:writer", at: skew },
  });
  assert.equal(lint({ questions: [fresh] }).ok, true);
});

test("rejects a human as item author — clean-room separation", () => {
  const q = question({ authored: { by: "mashkovd", at: "2026-08-06T10:00:00Z" } });
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, false);
  assert.match(output, /CONTENT-POLICY/);
});

test("rejects duplicate option text", () => {
  const q = question();
  q.options[2].text = q.options[1].text;
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, false);
  assert.match(output, /same text/);
});

test("rejects a citation to an unknown source", () => {
  const q = question({
    evidence: [{ source_id: "src-does-not-exist", source_sha256: HASH, excerpt: "nope" }],
  });
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, false);
  assert.match(output, /unknown source/);
});

test("rejects publication when the source has no snapshot to verify against", () => {
  const s = source();
  delete s.snapshot;
  const { ok, output } = lint({ sources: [s] });
  assert.equal(ok, false);
  assert.match(output, /no snapshot/);
});

test("rejects publication against a drifted source", () => {
  const { ok, output } = lint({ sources: [source({ status: "drifted" })] });
  assert.equal(ok, false);
  assert.match(output, /drifted/);
});

test("rejects publication against a deprecated source", () => {
  const { ok, output } = lint({ sources: [source({ status: "deprecated" })] });
  assert.equal(ok, false);
  assert.match(output, /deprecated/);
});

test("allows a needs_review question to cite a drifted source", () => {
  // needs_review is exactly the state a question is moved to when its source
  // drifts, so the lint must accept it — it just never reaches the bundle.
  const { ok, output } = lint({
    sources: [source({ status: "drifted" })],
    questions: [question({ status: "needs_review" })],
  });
  assert.equal(ok, true, output);
});

test("allows a draft to cite a source with no snapshot", () => {
  const s = source();
  delete s.snapshot;
  const { ok, output } = lint({ sources: [s], questions: [question({ status: "draft" })] });
  assert.equal(ok, true, output);
});

test("rejects an objective that does not belong to its domain", () => {
  const { ok, output } = lint({ questions: [question({ objective: "domain-2/beta" })] });
  assert.equal(ok, false);
  assert.match(output, /does not belong/);
});

test("rejects a host that is not on the allowlist", () => {
  const { ok, output } = lint({ sources: [source({ url: "https://example.com/agents" })] });
  assert.equal(ok, false);
  assert.match(output, /allowlist/);
});

test("accepts a page inside the LeRobot docs tree", () => {
  const s = source({ url: "https://huggingface.co/docs/lerobot/il_robots.md" });
  const { ok, output } = lint({ sources: [s] });
  assert.equal(ok, true, output);
});

test("accepts Tavily API, SDK, best-practice and example pages", () => {
  for (const url of [
    "https://docs.tavily.com/agents.md",
    "https://docs.tavily.com/documentation/rate-limits.md",
    "https://docs.tavily.com/documentation/api-reference/endpoint/search.md",
    "https://docs.tavily.com/documentation/best-practices/api-key-management.md",
    "https://docs.tavily.com/sdk/python/reference.md",
    "https://docs.tavily.com/examples/quick-tutorials/crawl-api.md",
  ]) {
    const { ok, output } = lint({ sources: [source({ url })] });
    assert.equal(ok, true, `${url}\n${output}`);
  }
});

// docs.tavily.com is allowlisted for its own API documentation only; the
// third-party integration and partnership pages were never reviewed.
test("rejects Tavily pages outside the reviewed scope", () => {
  for (const url of [
    "https://docs.tavily.com/documentation/integrations/langchain.md",
    "https://docs.tavily.com/documentation/partnerships/azure.md",
    "https://docs.tavily.com/documentation/machine-payments/x402.md",
    "https://docs.tavily.com/documentation/integrations.md",
    "https://docs.tavily.com/documentation/partnerships.md",
    "https://docs.tavily.com/documentation/machine-payments.md",
    "https://docs.tavily.com/documentation/api-reference/../integrations/openai.md",
    "https://docs.tavily.com/changelog.md",
    "https://docs.tavily.com/documentation/api-reference/openapi.json",
    "https://docs.tavily.com/llms-full.txt",
    "https://app.tavily.com/playground",
    "https://tavily.com/blog",
  ]) {
    const { ok, output } = lint({ sources: [source({ url })] });
    assert.equal(ok, false, url);
    assert.match(output, /allowlist/);
  }
});

// huggingface.co is allowlisted for one path prefix only; the rest of the
// host (other libraries' docs, model cards, the blog) was never reviewed.
test("rejects a page on an allowlisted host but outside its path prefix", () => {
  for (const url of [
    "https://huggingface.co/docs/transformers/index.md",
    "https://huggingface.co/docs/lerobot/../transformers/index.md",
    "https://huggingface.co/docs/lerobotx/index.md",
    "https://huggingface.co/blog/lerobot",
  ]) {
    const { ok, output } = lint({ sources: [source({ url })] });
    assert.equal(ok, false, url);
    assert.match(output, /allowlist/);
  }
});

const NPA_SHA = "8195442868f877cbd933eaeecd23b765974de20f";
const NPA = `https://raw.githubusercontent.com/nebius/nebius-physical-ai/${NPA_SHA}/docs`;

test("accepts a nebius-physical-ai guide or cookbook pinned to a commit", () => {
  for (const url of [
    `${NPA}/workbench/guides/digital-twin.md`,
    `${NPA}/workbench/cookbooks/public-vla-training.md`,
    `${NPA}/workbench/composing-cloud-and-token-factory.md`,
    `${NPA}/quickstart.md`,
  ]) {
    const { ok, output } = lint({ sources: [source({ url })] });
    assert.equal(ok, true, `${url}\n${output}`);
  }
});

// The repository is allowlisted only at an immutable commit and only for its
// guide and cookbook pages: a branch ref moves under a recorded hash, and the
// same tree holds run evidence, dated results and internal plans.
test("rejects nebius-physical-ai pages off a pinned commit or outside the guides", () => {
  for (const url of [
    "https://raw.githubusercontent.com/nebius/nebius-physical-ai/main/docs/quickstart.md",
    `https://raw.githubusercontent.com/nebius/nebius-physical-ai/${NPA_SHA.slice(0, 12)}/docs/quickstart.md`,
    `${NPA}/architecture/evidence/token-factory-sdg/report.json`,
    `${NPA}/workbench/behavior-experiment-results-2026-09-17.md`,
    `${NPA}/workbench/cookbooks/byof-isaac-lab/README.md`,
    `${NPA}/workbench/guides/../../../README.md`,
    `https://raw.githubusercontent.com/nebius/other-repo/${NPA_SHA}/docs/quickstart.md`,
    `https://github.com/nebius/nebius-physical-ai/blob/${NPA_SHA}/docs/quickstart.md`,
  ]) {
    const { ok, output } = lint({ sources: [source({ url })] });
    assert.equal(ok, false, url);
    assert.match(output, /allowlist/);
  }
});

test("accepts the Token Factory docs host", () => {
  const s = source({ url: "https://docs.tokenfactory.nebius.com/ai-models-inference/function-calling" });
  const { ok, output } = lint({ sources: [s] });
  assert.equal(ok, true, output);
});

// Live only once a course file has a populated objective map — before that the
// check short-circuits, so it went untested until the outline landed.
// Regression: the first 20 authored questions all put the correct answer in
// position a. Runtime shuffling hid it in the product, so only a corpus-level
// check catches it.
test("rejects a bank where one answer position dominates", () => {
  const questions = Array.from({ length: 12 }, (_, i) =>
    question({ id: `q-aaaaaaaaaa${i.toString(36)}${i.toString(36)}` }),
  );
  const { ok, output } = lint({ questions });
  assert.equal(ok, false);
  assert.match(output, /correct answers are in position/);
});

test("accepts a bank with varied answer positions", () => {
  const questions = Array.from({ length: 12 }, (_, i) => {
    const q = question({ id: `q-bbbbbbbbbb${i.toString(36)}${i.toString(36)}` });
    const target = i % 4;
    q.options = q.options.map((o, j) => ({ ...o, correct: j === target }));
    return q;
  });
  const { ok, output } = lint({ questions });
  assert.equal(ok, true, output);
});

// `published` all-"a" keys in one course, offset by drafts in other positions so
// that the bank-wide rule above stays quiet.
const skewedCourse = (published) => [
  ...Array.from({ length: published }, (_, i) =>
    question({ id: `q-cccccccccc${i.toString(36)}${i.toString(36)}` }),
  ),
  ...Array.from({ length: published }, (_, i) => {
    const q = question({ id: `q-dddddddddd${i.toString(36)}${i.toString(36)}`, status: "draft" });
    q.options = q.options.map((o, j) => ({ ...o, correct: j === 1 + (i % 3) }));
    return q;
  }),
];

test("warns, without failing, when one course keeps its published keys in one position", () => {
  const { ok, output } = lint({ questions: skewedCourse(12) });
  assert.equal(ok, true, output);
  assert.match(output, /12 of 12 published correct answers are in position "a"/);
});

test("does not warn about key positions in a course with few published questions", () => {
  const { ok, output } = lint({ questions: skewedCourse(11) });
  assert.equal(ok, true, output);
  assert.doesNotMatch(output, /published correct answers are in position/);
});

test("rejects an objective absent from the course map", () => {
  const q = question({ objective: "domain-1/not-a-real-objective" });
  const { ok, output } = lint({ questions: [q] });
  assert.equal(ok, false);
  assert.match(output, /not defined in course/);
});

test("rejects a snapshot key that does not match the source hash", () => {
  const s = source({ snapshot: { bucket: "academy-source-snapshots", key: "b".repeat(64) } });
  const { ok, output } = lint({ sources: [s] });
  assert.equal(ok, false);
  assert.match(output, /keyed by content hash/);
});

test("duplicate receipt entries for one question poison the key instead of last-write-wins", () => {
  const q = question({
    reviewed: { by: "agent:reviewer", at: "2026-09-06T10:00:00Z", content_sha256: HASH },
  });
  q.reviewed.content_sha256 = questionFingerprint(q);
  const entry = (approved) => ({ id: q.id, content_sha256: q.reviewed.content_sha256, approved });
  // A rejection followed by an approval must not resolve to the approval,
  // whether the two entries share a file or sit in two files.
  const inOneFile = lint({
    questions: [q],
    receipts: [{ reviewer: "agent:reviewer", questions: [entry(false), entry(true)] }],
  });
  assert.equal(inOneFile.ok, false);
  assert.match(inOneFile.output, /more than one receipt entry/);
  const acrossFiles = lint({
    questions: [q],
    receipts: [
      { reviewer: "agent:reviewer", questions: [entry(false)] },
      { reviewer: "agent:reviewer", questions: [entry(true)] },
    ],
  });
  assert.equal(acrossFiles.ok, false);
  assert.match(acrossFiles.output, /more than one receipt entry/);
});

// ------------------------------------------------------------ coverage plans

const covObjective = (id, over = {}) => ({
  id,
  status: "open",
  strength: "strong",
  volatile: false,
  note: "Documented end to end.",
  sources: [{ url: "https://docs.nebius.com/agents", existing: "src-docs-agents" }],
  ...over,
});

const coveragePlan = (over = {}) => ({
  schema_version: 1,
  course_id: "agentic-ai-builder",
  reviewed_at: "2026-11-14",
  objectives: ["domain-1/alpha", "domain-2/beta", "domain-3/gamma", "domain-4/delta"].map((id) =>
    covObjective(id),
  ),
  ...over,
});

const withObjectives = (mutate) => {
  const plan = coveragePlan();
  plan.objectives = mutate(plan.objectives);
  return plan;
};

test("a coverage plan listing every objective once passes", () => {
  const { ok, output } = lint({ coverage: [coveragePlan()] });
  assert.equal(ok, true, output);
});

test("rejects a coverage plan that leaves an objective out", () => {
  const { ok, output } = lint({ coverage: [withObjectives((o) => o.slice(0, 3))] });
  assert.equal(ok, false);
  assert.match(output, /objective domain-4\/delta of agentic-ai-builder is missing/);
});

test("rejects a coverage objective the course map does not define", () => {
  const { ok, output } = lint({
    coverage: [withObjectives((o) => [...o, covObjective("domain-1/omega")])],
  });
  assert.equal(ok, false);
  assert.match(output, /objective domain-1\/omega is not in course agentic-ai-builder/);
});

test("rejects a coverage objective listed twice", () => {
  const { ok, output } = lint({ coverage: [withObjectives((o) => [...o, covObjective("domain-1/alpha")])] });
  assert.equal(ok, false);
  assert.match(output, /domain-1\/alpha is listed more than once/);
});

test("rejects coverage for an unknown course", () => {
  const { ok, output } = lint({ coverage: [coveragePlan({ course_id: "no-such-course" })] });
  assert.equal(ok, false);
  assert.match(output, /references unknown course no-such-course/);
});

test("rejects a malformed or unparseable coverage file instead of skipping it", () => {
  const missingNote = withObjectives((o) => [{ ...o[0], note: undefined }, ...o.slice(1)]);
  delete missingNote.objectives[0].note;
  for (const coverage of [
    [missingNote],
    [coveragePlan({ objectives: "all" })],
    ["objectives: [\n"],
    ["null"],
  ]) {
    const { ok } = lint({ coverage });
    assert.equal(ok, false, JSON.stringify(coverage));
  }
});

test("rejects an open objective with no source, and a missing one left open", () => {
  let r = lint({ coverage: [withObjectives((o) => [{ ...o[0], sources: [] }, ...o.slice(1)])] });
  assert.equal(r.ok, false);
  r = lint({
    coverage: [withObjectives((o) => [{ ...o[0], strength: "missing", sources: [] }, ...o.slice(1)])],
  });
  assert.equal(r.ok, false);
  r = lint({
    coverage: [
      withObjectives((o) => [{ ...o[0], status: "held", strength: "missing", sources: [] }, ...o.slice(1)]),
    ],
  });
  assert.equal(r.ok, true, r.output);
});

test("rejects a coverage URL off the allowlist", () => {
  const { ok, output } = lint({
    coverage: [
      withObjectives((o) => [{ ...o[0], sources: [{ url: "https://example.com/a.md" }] }, ...o.slice(1)]),
    ],
  });
  assert.equal(ok, false);
  assert.match(output, /example\.com\/a\.md is not on the SOURCES\.md allowlist/);
});

test("rejects an `existing` id that is unknown or names a different page", () => {
  let r = lint({
    coverage: [
      withObjectives((o) => [
        { ...o[0], sources: [{ url: "https://docs.nebius.com/agents", existing: "src-nope" }] },
        ...o.slice(1),
      ]),
    ],
  });
  assert.equal(r.ok, false);
  assert.match(r.output, /existing source src-nope does not exist/);
  r = lint({
    coverage: [
      withObjectives((o) => [
        { ...o[0], sources: [{ url: "https://docs.nebius.com/other.md", existing: "src-docs-agents" }] },
        ...o.slice(1),
      ]),
    ],
    manifest: { sources: [] },
  });
  assert.equal(r.ok, false);
  assert.match(r.output, /src-docs-agents is https:\/\/docs\.nebius\.com\/agents, not/);
});

test("a new coverage URL must be planned in the capture manifest", () => {
  const plan = withObjectives((o) => [
    { ...o[0], sources: [{ url: "https://docs.nebius.com/new-page.md" }] },
    ...o.slice(1),
  ]);
  let r = lint({ coverage: [plan] });
  assert.equal(r.ok, false);
  assert.match(r.output, /new-page\.md is neither captured nor in content\/capture-manifest\.yaml/);
  r = lint({
    coverage: [plan],
    manifest: {
      sources: [
        {
          id: "src-new-page",
          url: "https://docs.nebius.com/new-page.md",
          title: "New",
          coverage: [{ course_id: "agentic-ai-builder", objective: "domain-1/alpha" }],
        },
      ],
    },
  });
  assert.equal(r.ok, true, r.output);
});

test("rejects manifest coverage naming an objective the course does not define", () => {
  const { ok, output } = lint({
    manifest: {
      sources: [
        {
          id: "src-new-page",
          url: "https://docs.nebius.com/new-page.md",
          title: "New",
          coverage: [{ course_id: "agentic-ai-builder", objective: "domain-2/alpha" }],
        },
      ],
    },
  });
  assert.equal(ok, false);
  assert.match(output, /coverage objective domain-2\/alpha is not in course agentic-ai-builder/);
});

test("rejects a planned capture of a page already captured under another id", () => {
  const { ok, output } = lint({
    manifest: {
      sources: [
        {
          id: "src-again",
          url: "https://docs.nebius.com/agents",
          title: "Again",
          objectives: ["domain-1/alpha"],
        },
      ],
    },
  });
  assert.equal(ok, false);
  assert.match(output, /already captured as src-docs-agents/);
});

test("rejects an unparseable capture manifest", () => {
  const { ok, output } = lint({ manifest: "sources: [\n" });
  assert.equal(ok, false);
  assert.match(output, /capture-manifest\.yaml: unparseable YAML/);
});

// The course summary reaches the client catalog (the course card), so it is
// held to LEGAL.md's naming rule. Vendor names come from the course's own
// prepares_for and disclaimer, never from a list kept in the lint.
const VENDOR_COURSE = {
  ...COURSE_DEF,
  prepares_for: "Acme Test",
  disclaimer: { short: "Not affiliated with, endorsed by, or sponsored by Acme or Widgetco." },
};

test("accepts a vendor-neutral course summary", () => {
  const { ok, output } = lint({
    courseDef: { ...VENDOR_COURSE, summary: "Practise building and running agents." },
  });
  assert.equal(ok, true, output);
});

test("rejects a course summary that names the vendor from prepares_for", () => {
  const { ok, output } = lint({
    courseDef: { ...VENDOR_COURSE, summary: "Practise for the acme exam, step by step." },
  });
  assert.equal(ok, false);
  assert.match(output, /summary names "Acme"/);
});

test("rejects a course summary that names a party the disclaimer disowns", () => {
  const { ok, output } = lint({
    courseDef: { ...VENDOR_COURSE, summary: "Connect agents to the Widgetco API." },
  });
  assert.equal(ok, false);
  assert.match(output, /summary names "Widgetco"/);
});

test("rejects a course summary longer than one card sentence", () => {
  const { ok, output } = lint({ courseDef: { ...COURSE_DEF, summary: "word ".repeat(60) } });
  assert.equal(ok, false);
  assert.match(output, /summary/);
});

test("a vendor name in prepares_for still matches with a mark or possessive attached", () => {
  for (const prepares_for of ["Acme® Test", "Acme's Test"]) {
    const { ok, output } = lint({
      courseDef: { ...COURSE_DEF, prepares_for, summary: "Practise for the Acme exam, step by step." },
    });
    assert.equal(ok, false, prepares_for);
    assert.match(output, /summary names "Acme"/);
  }
});

test("rejects a domain title or objective title that names the vendor from prepares_for", () => {
  const { ok: okDomain, output: outputDomain } = lint({
    courseDef: {
      ...VENDOR_COURSE,
      domains: [
        {
          id: "domain-1",
          title: "Acme Cloud Architecture",
          weight: 100,
          mock_questions: 30,
          objectives: [{ id: "alpha", title: "Valid objective title" }],
        },
      ],
    },
  });
  assert.equal(okDomain, false);
  assert.match(outputDomain, /domain domain-1 title names "Acme"/);

  const { ok: okObj, output: outputObj } = lint({
    courseDef: {
      ...VENDOR_COURSE,
      domains: [
        {
          id: "domain-1",
          title: "Cloud Architecture",
          weight: 100,
          mock_questions: 30,
          objectives: [{ id: "alpha", title: "Configuring Acme clusters" }],
        },
      ],
    },
  });
  assert.equal(okObj, false);
  assert.match(outputObj, /objective alpha title names "Acme"/);
});

// An independent track prepares for no certification: `track: independent`, no
// `prepares_for`. Without a track a course is a certification, as before.
const INDEPENDENT_COURSE = {
  schema_version: 1,
  id: "independent-track",
  track: "independent",
  title: "Independent Track Engineer",
  description: "An independent track. Not a certification; no employer or vendor endorses it.",
  summary: "Independent MCTL training track. Not a certification. Ship a workload.",
  disclaimer: {
    short: "Independent track. Not a certification; no employer or vendor endorses it.",
    full: "Independent track. Not a certification; no employer or vendor endorses it. It confers no credential. It is not affiliated with, endorsed by, or sponsored by any vendor.",
  },
  mock: { question_count: 40, time_limit_minutes: 80, disclose_bank_size: true },
  domains: [15, 20, 15, 15, 10, 10, 10, 5].map((weight, i) => ({
    id: `domain-${i + 1}`,
    title: `Independent domain ${i + 1}`,
    weight,
    mock_questions: [6, 8, 6, 6, 4, 4, 4, 2][i],
    objectives: [{ id: `ind-obj-${i + 1}`, title: `Independent objective ${i + 1}` }],
  })),
};

test("accepts an eight-domain independent course with no prepares_for", () => {
  const { ok, output } = lint({ extraCourses: [INDEPENDENT_COURSE] });
  assert.equal(ok, true, output);
});

test("an independent course may use its own title in its public text", () => {
  const { ok, output } = lint({
    extraCourses: [
      {
        ...INDEPENDENT_COURSE,
        summary: "Independent MCTL training track. Not a certification. Independent Track Engineer.",
      },
    ],
  });
  assert.equal(ok, true, output);
});

test("rejects an independent course whose public notices do not say it is independent", () => {
  for (const patch of [
    { summary: "MCTL training track. Not a certification. Ship a workload." },
    { disclaimer: { short: "Not a certification; no vendor endorses it." } },
  ]) {
    const { ok, output } = lint({ extraCourses: [{ ...INDEPENDENT_COURSE, ...patch }] });
    assert.equal(ok, false, JSON.stringify(patch));
    assert.match(output, /independent-track\.yaml/);
  }
});

test("rejects an independent course that carries prepares_for", () => {
  const { ok, output } = lint({
    extraCourses: [{ ...INDEPENDENT_COURSE, prepares_for: "Independent Track Engineer" }],
  });
  assert.equal(ok, false);
  assert.match(output, /independent-track\.yaml/);
});

test("a course with no track and no prepares_for is still rejected (certification default)", () => {
  const { track: _track, ...noTrack } = INDEPENDENT_COURSE;
  const { ok, output } = lint({ extraCourses: [noTrack] });
  assert.equal(ok, false);
  assert.match(output, /prepares_for/);
});

test("rejects an unknown track value", () => {
  const { ok } = lint({ extraCourses: [{ ...INDEPENDENT_COURSE, track: "vendor" }] });
  assert.equal(ok, false);
});

test("rejects an independent course whose public text names a vendor certification or vendor", () => {
  for (const text of ["Prepares you for Acme Test.", "Runs on acme hardware today."]) {
    for (const field of ["summary", "domainTitle", "objectiveTitle"]) {
      const course = structuredClone(INDEPENDENT_COURSE);
      if (field === "summary") course.summary = text;
      if (field === "domainTitle") course.domains[0].title = text;
      if (field === "objectiveTitle") course.domains[0].objectives[0].title = text;
      const { ok, output } = lint({ courseDef: VENDOR_COURSE, extraCourses: [course] });
      assert.equal(ok, false, `${field}: ${text}`);
      assert.match(output, /independent-track\.yaml/, `${field}: ${text}`);
    }
  }
});

test("rejects an independent course without the non-certification notice or disclaimer", () => {
  const cases = {
    "no summary": { summary: undefined },
    "summary without the notice": { summary: "Ship a workload." },
    "no disclaimer": { disclaimer: undefined },
    "disclaimer without the notice": { disclaimer: { short: "Independent track." } },
  };
  for (const [name, patch] of Object.entries(cases)) {
    const { ok, output } = lint({ extraCourses: [{ ...INDEPENDENT_COURSE, ...patch }] });
    assert.equal(ok, false, name);
    assert.match(output, /independent-track\.yaml/, name);
  }
});

test("rejects an independent course whose notices omit a required statement", () => {
  const { description, disclaimer } = INDEPENDENT_COURSE;
  const drop = (text, phrase) => {
    assert.ok(text.includes(phrase), phrase);
    return text.replace(phrase, "");
  };
  const cases = {
    "no description": { description: undefined },
    "description without endorsement": {
      description: drop(description, "no employer or vendor endorses it"),
    },
    "no full disclaimer": { disclaimer: { short: disclaimer.short } },
    "full without the credential sentence": {
      disclaimer: { ...disclaimer, full: drop(disclaimer.full, "It confers no credential.") },
    },
    "full without endorsement": {
      disclaimer: { ...disclaimer, full: drop(disclaimer.full, "no employer or vendor endorses it") },
    },
    "full without non-affiliation": {
      disclaimer: {
        ...disclaimer,
        full: drop(disclaimer.full, "not affiliated with, endorsed by, or sponsored by any vendor"),
      },
    },
    "short without endorsement": {
      disclaimer: { ...disclaimer, short: drop(disclaimer.short, "no employer or vendor endorses it") },
    },
    "summary without the fixed sentence": {
      summary: "Independent training track. Not a certification. Ship a workload.",
    },
  };
  for (const [name, patch] of Object.entries(cases)) {
    const { ok, output } = lint({ extraCourses: [{ ...INDEPENDENT_COURSE, ...patch }] });
    assert.equal(ok, false, name);
    assert.match(output, /independent-track\.yaml/, name);
  }
});

test("rejects an independent course whose title names a vendor", () => {
  const { ok, output } = lint({
    courseDef: VENDOR_COURSE,
    extraCourses: [{ ...INDEPENDENT_COURSE, title: "Acme Engineer" }],
  });
  assert.equal(ok, false);
  assert.match(output, /title names "Acme"/);
});

test("rejects an independent course whose weights or mock quotas do not add up", () => {
  const weights = structuredClone(INDEPENDENT_COURSE);
  weights.domains[7].weight = 1;
  const a = lint({ extraCourses: [weights] });
  assert.equal(a.ok, false);
  assert.match(a.output, /weights sum to 96/);
  const mock = structuredClone(INDEPENDENT_COURSE);
  mock.domains[7].mock_questions = 1;
  const b = lint({ extraCourses: [mock] });
  assert.equal(b.ok, false);
  assert.match(b.output, /mock_questions sum to 39/);
});

test("rejects a manifest row whose coverage names an objective outside its own objectives", () => {
  const row = (objectives) => ({
    id: "src-new-page",
    url: "https://docs.nebius.com/new-page.md",
    title: "New",
    objectives,
    coverage: [{ course_id: "agentic-ai-builder", objective: "domain-1/alpha" }],
  });
  let r = lint({ manifest: { sources: [row(["domain-2/beta"])] } });
  assert.equal(r.ok, false);
  assert.match(r.output, /coverage objective domain-1\/alpha is not in the row's objectives/);
  r = lint({ manifest: { sources: [row(["domain-1/alpha", "domain-2/beta"])] } });
  assert.equal(r.ok, true, r.output);
});

test("a question citing a record covered for its course through `coverage` passes", () => {
  // The record's bare objectives belong to another course; only its
  // course-aware coverage maps it to this course's objective.
  const { ok, output } = lint({
    sources: [
      source({
        objectives: ["domain-2/beta"],
        coverage: [{ course_id: "agentic-ai-builder", objective: "domain-1/alpha" }],
      }),
    ],
  });
  assert.equal(ok, true, output);
});

// ------------------------------------------------------------ MCP pilot list

/** The disclosure digest of the fixture question as the bundle would carry it (title and url of its one source). */
const fixtureDigest = (q = question(), src = source()) =>
  disclosureDigest({
    id: q.id,
    stem: q.stem,
    options: q.options,
    sources: [{ title: src.title, url: src.url }],
  });
const pilotList = (questions) => ({ schema_version: 1, course: "agentic-ai-builder", questions });

test("MCP pilot list: no file, zero entries and a current digest all pass", () => {
  assert.equal(lint({}).ok, true, "no file");
  const empty = lint({ allowlist: pilotList([]) });
  assert.equal(empty.ok, true, empty.output);
  const current = lint({ allowlist: pilotList([{ id: "q-abcdef123456", disclosure: fixtureDigest() }]) });
  assert.equal(current.ok, true, current.output);
});

// Only ENOENT is "no file"; any other read error is a failed read, never "no permission and nothing to check".
// Control: treat every read error as ENOENT (validate-content.mjs).
test("MCP pilot list: a list that exists but cannot be read fails the lint", () => {
  const { ok, output } = lint({ allowlist: AS_DIRECTORY });
  assert.equal(ok, false, output);
  assert.match(output, /mcp-pilot-allowlist\.yaml: cannot be read/);
});

test("MCP pilot list: a stale digest fails the lint", () => {
  // Listed with the digest of the question as it was; then one explanation changed.
  const listed = fixtureDigest();
  const edited = question();
  edited.options[2].explanation = "An edited explanation that is long enough.";
  const { ok, output } = lint({
    questions: [edited],
    allowlist: pilotList([{ id: "q-abcdef123456", disclosure: listed }]),
  });
  assert.equal(ok, false, "a stale digest must fail");
  assert.match(output, /q-abcdef123456: stale disclosure digest/);
});

// Each row passes the lint without the list, and its digest is current, so the list is the only thing that can fail it.
// Control: drop the checkBundleEligibility call of the list check (validate-content.mjs); every row then passes.
test("MCP pilot list: a listed question the bundle withholds fails the lint", () => {
  const drifted = source({ status: "drifted" });
  /** @type {Array<[string, any, any, RegExp]>} */
  const cases = [
    ["needs_review", question({ status: "needs_review" }), source(), /status is needs_review, not published/],
    ["retired", question({ status: "retired" }), source(), /status is retired, not published/],
    [
      "quarantined for drift",
      question({ status: "needs_review" }),
      drifted,
      /source src-docs-agents is drifted/,
    ],
  ];
  for (const [label, q, src, reason] of cases) {
    const fixture = { questions: [q], sources: [src] };
    const without = lint(fixture);
    assert.equal(without.ok, true, `${label}, not listed: ${without.output}`);
    const { ok, output } = lint({
      ...fixture,
      allowlist: pilotList([{ id: q.id, disclosure: fixtureDigest(q, src) }]),
    });
    assert.equal(ok, false, label);
    const errors = output.split("\n").filter((l) => l.startsWith("error "));
    assert.equal(errors.length, 1, `${label}: ${output}`);
    assert.match(errors[0], /mcp-pilot-allowlist\.yaml: q-abcdef123456: listed but withheld from the bundle/);
    assert.match(errors[0], reason, label);
  }
});

test("MCP pilot list: every malformed form fails the lint", () => {
  const good = { id: "q-abcdef123456", disclosure: fixtureDigest() };
  const thirtyOne = Array.from({ length: 31 }, (_, i) => ({
    id: `q-${String(i).padStart(12, "0")}`,
    disclosure: `sha256:${"0".repeat(64)}`,
  }));
  /** @type {Array<[string, any, RegExp]>} */
  const cases = [
    ["another course", { ...pilotList([good]), course: "physical-ai" }, /course must be agentic-ai-builder/],
    ["schema_version 2", { ...pilotList([good]), schema_version: 2 }, /schema_version must be 1/],
    ["an extra key", { ...pilotList([good]), note: "x" }, /exactly schema_version, course and questions/],
    ["a duplicate id", pilotList([good, good]), /listed twice/],
    ["31 entries", pilotList(thirtyOne), /at most 30 questions, found 31/],
    ["a bad id", pilotList([{ ...good, id: "q-ABC" }]), /is not a question id/],
    ["a bare hex digest", pilotList([{ ...good, disclosure: "0".repeat(64) }]), /is not sha256:<64 hex>/],
    ["an unknown question", pilotList([{ ...good, id: "q-zzzzzzzzzzzz" }]), /is not a question of/],
    ["unparseable YAML", "schema_version: [1\n", /is not valid YAML/],
    ["not a mapping", "- 1\n", /is not a mapping/],
  ];
  for (const [label, allowlist, message] of cases) {
    const { ok, output } = lint({ allowlist });
    assert.equal(ok, false, label);
    assert.match(output, message, label);
  }
});

// One function for the lint and the server, checked end to end: the digest the lint accepts for a question (computed
// over the YAML question through bundleOptionsAndSources) is the digest the server recomputes over the question its
// bank loads from the bundle the real builder writes, so the listed question is permitted. The options are out of id
// order on purpose. Control: sort the options by id in the bank (question-bank.mjs) or in bundleOptionsAndSources;
// the server then refuses the listed question (or the lint rejects the list), with no other test turning red.
test("MCP pilot list: the lint-accepted digest permits the question in the server's bank", () => {
  const q = question();
  q.options = [q.options[1], q.options[0], q.options[3], q.options[2]];
  const src = source();
  const digest = disclosureDigest({
    id: q.id,
    stem: q.stem,
    ...bundleOptionsAndSources(q, new Map([[src.id, src]])),
  });
  let checked = false;
  const { ok, output } = lint({
    questions: [q],
    sources: [src],
    allowlist: pilotList([{ id: q.id, disclosure: digest }]),
    inspect: (dir, result) => {
      if (!result.ok) return;
      const out = mkdtempSync(join(tmpdir(), "academy-parity-"));
      try {
        const build = spawnSync("node", [join(ROOT, "scripts", "build-content-bundle.mjs")], {
          env: {
            ...process.env,
            ACADEMY_CONTENT_DIR: dir,
            ACADEMY_REVIEW_DIR: join(dir, "reviews"),
            ACADEMY_BUNDLE_OUT: join(out, "web", "content-bundle.json"),
            ACADEMY_CATALOG_OUT: join(out, "web", "course-catalog.json"),
            ACADEMY_SERVER_GENERATED_DIR: join(out, "generated"),
          },
          encoding: "utf8",
        });
        assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
        const bank = loadQuestionBank({ dir: join(out, "generated"), secret: "parity-test-secret" });
        const entry = bank.getQuestion(q.id);
        assert.ok(entry, "the fixture question is in the bundle");
        const list = loadPilotAllowlist(join(dir, "mcp-pilot-allowlist.yaml"));
        assert.equal(list.state, "loaded");
        assert.equal(isPermittedEntry(list, entry), true, "the server permits what the lint accepted");
        checked = true;
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    },
  });
  assert.equal(ok, true, output);
  assert.equal(checked, true, "the server side ran");
});

test("rejects a licensed source that retains no license", () => {
  const url =
    "https://raw.githubusercontent.com/argoproj/argo-rollouts/0c1c2cd923e07bb3b64cd8f3c0d61d8a66198d32/docs/features/analysis.md";
  const { ok, output } = lint({ sources: [source({ url })] });
  assert.equal(ok, false);
  assert.match(output, /requires LICENSE to be retained/);
});
