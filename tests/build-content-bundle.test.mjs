/**
 * The build-time evidence gate.
 *
 * The client bundle is the only thing a learner ever sees, and nothing in the
 * application re-checks evidence at runtime — so "unsafe content cannot reach
 * a learner" is exactly the claim "unsafe content cannot reach this file".
 * Each case below is one way content can be unsafe.
 *
 * The same file also generates the client course catalog, so its shape and its
 * availability flags are asserted here rather than trusted.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { questionFingerprint } from "../scripts/lib/question-review.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HASH = "a".repeat(64);

const course = (over = {}) => ({
  schema_version: 1,
  id: "agentic-ai-builder",
  prepares_for: "Some Vendor Certification",
  title: "Agentic AI Builder",
  description: "Course description mentioning Some Vendor.",
  mock: { question_count: 30, time_limit_minutes: 60, disclose_bank_size: true },
  domains: [
    {
      id: "domain-1",
      title: "One",
      weight: 100,
      mock_questions: 30,
      objectives: [{ id: "alpha", title: "Alpha" }],
    },
  ],
  ...over,
});

const source = (over = {}) => ({
  schema_version: 1,
  id: "src-xxx",
  url: "https://docs.nebius.com/x",
  title: "X",
  retrieved_at: "2026-08-06T10:00:00Z",
  sha256: HASH,
  status: "current",
  snapshot: { bucket: "academy-source-snapshots", key: HASH },
  objectives: ["domain-1/alpha"],
  ...over,
});

const question = (id, status, over = {}) => ({
  schema_version: 1,
  id,
  course_id: "agentic-ai-builder",
  status,
  domain: "domain-1",
  objective: "domain-1/alpha",
  stem: `Stem for ${id}`,
  options: [
    { id: "a", text: "An API key", correct: true, explanation: "Keys are issued per project." },
    { id: "b", text: "Two", correct: false, explanation: "No, that is not it." },
    { id: "c", text: "Three", correct: false, explanation: "No, that is not it." },
    { id: "d", text: "Four", correct: false, explanation: "No, that is not it." },
  ],
  evidence: [{ source_id: "src-xxx", source_sha256: HASH, excerpt: "authenticate using an API key" }],
  authored: { by: "agent:claude", at: "2026-08-06T00:00:00Z" },
  reviewed: { by: "mashkovd", at: "2026-08-06T11:00:00Z" },
  ...over,
});

function build({
  questions = [],
  sources = [source()],
  courses = [course()],
  receipts = [],
  sitemap = false,
  server = false,
  noQuestionsDir = false,
  rawQuestionFiles = /** @type {Record<string, string>} */ ({}),
  countListings = false,
  mutate = /** @type {(dir: string) => void} */ (() => {}),
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "academy-bundle-"));
  const out = join(dir, "out", "content-bundle.json");
  const catalogOut = join(dir, "out", "course-catalog.json");
  const sitemapOut = join(dir, "out", "sitemap.xml");
  const serverDir = join(dir, "out", "server-generated");
  try {
    if (!noQuestionsDir) mkdirSync(join(dir, "questions"), { recursive: true });
    mkdirSync(join(dir, "sources"), { recursive: true });
    mkdirSync(join(dir, "courses"), { recursive: true });
    mkdirSync(join(dir, "reviews"), { recursive: true });
    receipts.forEach((r, i) => writeFileSync(join(dir, "reviews", `r${i}-review.json`), JSON.stringify(r)));
    for (const c of courses) writeFileSync(join(dir, "courses", `${c.id}.yaml`), JSON.stringify(c));
    for (const s of sources) writeFileSync(join(dir, "sources", `${s.id}.yaml`), JSON.stringify(s));
    for (const q of questions) writeFileSync(join(dir, "questions", `${q.id}.yaml`), JSON.stringify(q));
    for (const [name, text] of Object.entries(rawQuestionFiles))
      writeFileSync(join(dir, "questions", name), text);
    mutate(dir);

    const env = {
      ...process.env,
      ACADEMY_CONTENT_DIR: dir,
      ACADEMY_REVIEW_DIR: join(dir, "reviews"),
      ACADEMY_BUNDLE_OUT: out,
      ACADEMY_CATALOG_OUT: catalogOut,
      ...(sitemap ? { ACADEMY_SITEMAP_OUT: sitemapOut } : {}),
      ...(server ? { ACADEMY_SERVER_GENERATED_DIR: serverDir } : {}),
    };

    // Preloaded into the build: records every listing of the question directory.
    const listingLog = join(dir, "listings.log");
    const preload = join(dir, "count-listings.mjs");
    writeFileSync(
      preload,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const real = fs.readdirSync;",
        "fs.readdirSync = (path, ...rest) => {",
        `  if (String(path) === ${JSON.stringify(join(dir, "questions"))}) fs.appendFileSync(${JSON.stringify(listingLog)}, "x");`,
        "  return real(path, ...rest);",
        "};",
        "syncBuiltinESMExports();",
      ].join("\n"),
    );
    const nodeArgs = countListings ? ["--import", pathToFileURL(preload).href] : [];

    execFileSync("node", [...nodeArgs, join(ROOT, "scripts", "build-content-bundle.mjs")], {
      env,
      stdio: "ignore",
    });
    return {
      listings: countListings ? readFileSync(listingLog, "utf8").length : null,
      bundle: JSON.parse(readFileSync(out, "utf8")),
      catalog: JSON.parse(readFileSync(catalogOut, "utf8")),
      sitemap: sitemap ? readFileSync(sitemapOut, "utf8") : null,
      serverDirExists: existsSync(serverDir),
      raw: {
        bundle: readFileSync(out, "utf8"),
        catalog: readFileSync(catalogOut, "utf8"),
      },
      server: server
        ? {
            bundle: readFileSync(join(serverDir, "eligible-bundle.json"), "utf8"),
            catalog: readFileSync(join(serverDir, "course-catalog.json"), "utf8"),
            manifest: JSON.parse(readFileSync(join(serverDir, "manifest.json"), "utf8")),
          }
        : null,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const ids = (bundle) => bundle.map((q) => q.id);

// -------------------------------------------------------------- eligibility

test("emits a published question whose evidence is intact", () => {
  const { bundle } = build({ questions: [question("q-publishe0001", "published")] });
  assert.deepEqual(ids(bundle), ["q-publishe0001"]);
});

test("withholds every non-published status, needs_review included", () => {
  const { bundle } = build({
    questions: [
      question("q-publishe0001", "published"),
      question("q-draft0001000", "draft"),
      question("q-needsrevi001", "needs_review"),
      question("q-retired00010", "retired"),
      question("q-reviewrea001", "review_ready"),
    ],
  });
  assert.deepEqual(ids(bundle), ["q-publishe0001"]);
});

test("withholds a published question citing a drifted source", () => {
  const { bundle } = build({
    questions: [question("q-drifted00010", "published")],
    sources: [source({ status: "drifted" })],
  });
  assert.deepEqual(bundle, []);
});

test("withholds a published question citing a deprecated source", () => {
  const { bundle } = build({
    questions: [question("q-deprecate001", "published")],
    sources: [source({ status: "deprecated" })],
  });
  assert.deepEqual(bundle, []);
});

test("withholds a published question citing a source that does not exist", () => {
  const { bundle } = build({
    questions: [question("q-unknownsr001", "published")],
    sources: [],
  });
  assert.deepEqual(bundle, []);
});

test("withholds a published question whose source was never snapshotted", () => {
  const { bundle } = build({
    questions: [question("q-nosnapsho001", "published")],
    sources: [source({ snapshot: undefined })],
  });
  assert.deepEqual(bundle, []);
});

test("withholds a published question with no human review recorded", () => {
  const { bundle } = build({
    questions: [question("q-unreviewe001", "published", { reviewed: undefined })],
  });
  assert.deepEqual(bundle, []);
});

test("withholds an agent-approved question whose receipt is not committed", () => {
  const q = question("q-agentappr001", "published", {
    reviewed: { by: "agent:reviewer", at: "2026-09-06T10:00:00Z", content_sha256: HASH },
  });
  q.reviewed.content_sha256 = questionFingerprint(q);
  const entry = { id: q.id, content_sha256: q.reviewed.content_sha256, approved: true };
  assert.deepEqual(ids(build({ questions: [q] }).bundle), []);
  assert.deepEqual(
    ids(build({ questions: [q], receipts: [{ reviewer: "agent:reviewer", questions: [entry] }] }).bundle),
    [q.id],
  );
  assert.deepEqual(
    ids(
      build({
        questions: [q],
        receipts: [{ reviewer: "agent:reviewer", questions: [{ ...entry, approved: false }] }],
      }).bundle,
    ),
    [],
  );
});

test("one unsafe question does not withhold its safe neighbours", () => {
  const { bundle } = build({
    questions: [
      question("q-safe00010000", "published"),
      question("q-needsrevi001", "needs_review"),
      question("q-safe00020000", "published"),
    ],
  });
  assert.deepEqual(ids(bundle).sort(), ["q-safe00010000", "q-safe00020000"]);
});

// ------------------------------------------------------------------- shape

test("emits only the fields the client needs, per question and per option", () => {
  const { bundle } = build({ questions: [question("q-publishe0002", "published")] });
  const [q] = bundle;

  assert.deepEqual(
    Object.keys(q).sort(),
    ["course_id", "domain", "id", "objective", "objectiveTitle", "sources", "options", "stem"].sort(),
  );
  assert.deepEqual(Object.keys(q.options[0]).sort(), ["correct", "explanation", "id", "text"].sort());
  assert.equal(q.objectiveTitle, "Alpha");
  assert.deepEqual(q.sources, [
    { title: "X", url: "https://docs.nebius.com/x", excerpt: "authenticate using an API key" },
  ]);
});

test("empty eligible set produces an empty array, not a missing file", () => {
  const { bundle } = build({ questions: [question("q-draft0002000", "draft")] });
  assert.deepEqual(bundle, []);
});

// ----------------------------------------------------------------- catalog

test("catalog discovers every canonical course definition", () => {
  const { catalog } = build({
    courses: [course(), course({ id: "ai-leader", title: "AI Leader" })],
  });
  assert.deepEqual(
    catalog.map((c) => c.id),
    ["agentic-ai-builder", "ai-leader"],
  );
});

test("catalog title and mock config come from canonical course metadata", () => {
  const { catalog } = build({
    courses: [
      course({
        title: "Renamed Course",
        mock: { question_count: 12, time_limit_minutes: 25, disclose_bank_size: false },
        // Moved off the helper's default 30 deliberately: the per-domain
        // mock_questions must sum to question_count, which
        // scripts/lib/validate-generated-artifacts.mjs now enforces at the
        // build boundary. Overriding only question_count would describe an
        // exam the mock builder cannot actually compose.
        domains: [
          {
            id: "domain-1",
            title: "One",
            weight: 100,
            mock_questions: 12,
            objectives: [{ id: "alpha", title: "Alpha" }],
          },
        ],
      }),
    ],
  });
  assert.equal(catalog[0].title, "Renamed Course");
  assert.equal(catalog[0].mock.questionCount, 12);
  assert.equal(catalog[0].mock.timeLimitMinutes, 25);
  assert.equal(catalog[0].mock.discloseBankSize, false);
  assert.deepEqual(catalog[0].mock.domains, [
    {
      id: "domain-1",
      title: "One",
      weight: 100,
      mockQuestions: 12,
      objectives: [{ id: "alpha", title: "Alpha" }],
    },
  ]);
});

test("publishedQuestionCount counts only questions that reached the bundle", () => {
  const { catalog } = build({
    questions: [
      question("q-publishe0001", "published"),
      question("q-publishe0002", "published"),
      question("q-needsrevi001", "needs_review"),
    ],
  });
  assert.equal(catalog[0].publishedQuestionCount, 2);
  assert.equal(catalog[0].available, true);
});

test("a course with no published questions is listed but unavailable", () => {
  const { catalog } = build({
    courses: [course(), course({ id: "ai-leader", title: "AI Leader" })],
    questions: [question("q-publishe0001", "published")],
  });
  const leader = catalog.find((c) => c.id === "ai-leader");
  assert.equal(leader.publishedQuestionCount, 0);
  assert.equal(leader.available, false);
});

// The wording course.schema.json requires of an independent track.
const DISCLAIMER =
  "An independent MCTL track, not a certification: no employer or vendor endorses it, " +
  "it confers no credential and is not affiliated with, endorsed by, or sponsored by anyone.";

// An independent track has no certification and no "Coming soon" page: with no
// published question it is in no public artefact, and it appears with its first.
/** @returns {any} */
const independentCourse = () => {
  const weights = [15, 20, 15, 15, 10, 10, 10, 5];
  const mock = [6, 8, 6, 6, 4, 4, 4, 2];
  const { prepares_for: _p, ...rest } = course();
  return {
    ...rest,
    id: "independent-track",
    track: "independent",
    title: "Independent Track Engineer",
    summary: "Independent MCTL training track. Not a certification. Ship a workload.",
    description: DISCLAIMER,
    disclaimer: { short: DISCLAIMER, full: DISCLAIMER },
    mock: { question_count: 40, time_limit_minutes: 80, disclose_bank_size: true },
    domains: weights.map((weight, i) => ({
      id: `domain-${i + 1}`,
      title: `Domain ${i + 1}`,
      weight,
      mock_questions: mock[i],
      objectives: [{ id: "alpha", title: "Alpha" }],
    })),
  };
};

test("an independent course with no published question is in no public artefact", () => {
  const { catalog, sitemap, raw, server } = build({
    courses: [course(), independentCourse()],
    questions: [question("q-publishe0001", "published")],
    sitemap: true,
    server: true,
  });
  assert.deepEqual(
    catalog.map((c) => c.id),
    ["agentic-ai-builder"],
  );
  for (const text of [raw.catalog, sitemap, server.catalog]) {
    assert.ok(!text.includes("independent-track"));
    assert.ok(!text.includes("Independent Track Engineer"));
  }
});

test("an independent course with one published question appears, with its eight domains", () => {
  const { catalog, sitemap, raw } = build({
    courses: [independentCourse()],
    questions: [question("q-publishe0001", "published", { course_id: "independent-track" })],
    sitemap: true,
  });
  assert.equal(catalog.length, 1);
  const [c] = catalog;
  assert.equal(c.id, "independent-track");
  assert.equal(c.available, true);
  assert.equal(c.publishedQuestionCount, 1);
  assert.equal(c.mock.questionCount, 40);
  assert.equal(c.mock.timeLimitMinutes, 80);
  assert.equal(c.mock.domains.length, 8);
  assert.ok(c.summary.includes("Not a certification."));
  for (const key of ["prepares_for", "description", "disclaimer", "track"]) {
    assert.ok(!raw.catalog.includes(`"${key}"`), key);
  }
  assert.ok(sitemap.includes("/courses/independent-track"));
});

test("an empty certification course is still listed as Coming soon", () => {
  const { catalog, sitemap } = build({
    courses: [course({ id: "ai-leader", title: "AI Leader" })],
    sitemap: true,
  });
  assert.equal(catalog[0].id, "ai-leader");
  assert.equal(catalog[0].available, false);
  assert.ok(sitemap.includes("/courses/ai-leader"));
});

test("a missing question directory fails the build instead of counting as zero", () => {
  assert.throws(() => build({ courses: [independentCourse()], noQuestionsDir: true }));
});

test("a question file that cannot be loaded fails the build instead of counting as zero", () => {
  for (const [name, text] of [
    ["broken.yaml", "a: ["],
    ["empty.yml", ""],
  ]) {
    assert.throws(() => build({ courses: [independentCourse()], rawQuestionFiles: { [name]: text } }), name);
  }
});

test("the question directory is listed once, so no second read can disagree", () => {
  const { listings } = build({ courses: [course(), independentCourse()], countListings: true });
  assert.equal(listings, 1);
});

test("an input that cannot be read fails the build instead of shrinking it", () => {
  const put = (sub, name, text) => (dir) => writeFileSync(join(dir, sub, name), text);
  const gone = (sub) => (dir) => rmSync(join(dir, sub), { recursive: true });
  const cases = {
    "unparseable source": put("sources", "broken.yaml", "a: ["),
    "empty source": put("sources", "empty.yaml", ""),
    "source without an id": put("sources", "noid.yaml", "url: x"),
    "source with a numeric id": put("sources", "numid.yaml", "id: 123"),
    "missing sources directory": gone("sources"),
    "unparseable receipt": put("reviews", "broken-review.json", "{"),
    "malformed receipt": put("reviews", "shape-review.json", "{}"),
    "receipt entry without an id": put("reviews", "noid-review.json", '{"reviewer":"r","questions":[{}]}'),
    "receipt entry without a decision or fingerprint": put(
      "reviews",
      "bare-review.json",
      '{"reviewer":"r","questions":[{"id":"q-one000000000"}]}',
    ),
    "receipt entry without a fingerprint": put(
      "reviews",
      "nosha-review.json",
      '{"reviewer":"r","questions":[{"id":"q-one000000000","approved":true}]}',
    ),
    "receipt entry without a decision": put(
      "reviews",
      "nodecision-review.json",
      JSON.stringify({ reviewer: "r", questions: [{ id: "q-one000000000", content_sha256: HASH }] }),
    ),
    "missing reviews directory": gone("reviews"),
    "unparseable course": put("courses", "broken.yaml", "a: ["),
    "empty course": put("courses", "empty.yaml", ""),
    "course without an id": put("courses", "noid.yaml", "title: x"),
    "missing courses directory": gone("courses"),
  };
  for (const [name, mutate] of Object.entries(cases)) {
    assert.throws(() => build({ courses: [course()], mutate }), name);
  }
});

test("a duplicate receipt entry is a content conflict, not a failed read", () => {
  const entry = { id: "q-one000000000", approved: true, content_sha256: HASH };
  const receipt = JSON.stringify({ reviewer: "r", questions: [entry] });
  const { catalog } = build({
    courses: [course()],
    mutate: (dir) => {
      writeFileSync(join(dir, "reviews", "a-review.json"), receipt);
      writeFileSync(join(dir, "reviews", "b-review.json"), receipt);
    },
  });
  assert.equal(catalog.length, 1);
});

test("a question naming no known course fails the build, published or not", () => {
  for (const course_id of ["", "no-such-course", undefined]) {
    for (const status of ["published", "draft"]) {
      const questions = [question("q-homeless0001", status, { course_id })];
      assert.throws(() => build({ questions }), `${status} ${course_id}`);
    }
  }
});

// Each of these leaves a readable file behind and only shrinks a published
// count, so without the schemas the build would succeed with the track hidden.
test("a mistyped record fails the build instead of quietly hiding a course", () => {
  const track = { course_id: "independent-track" };
  const good = () => question("q-publishe0001", "published", track);
  const cases = {
    "question status": { questions: [{ ...good(), status: "publshed" }] },
    "course track": { courses: [{ ...independentCourse(), track: "independant" }], questions: [] },
    "blank source id": { questions: [good()], sources: [source({ id: "   " })] },
    "blank receipt id": {
      questions: [good()],
      receipts: [{ reviewer: "r", questions: [{ id: "", approved: true, content_sha256: HASH }] }],
    },
  };
  for (const [name, inputs] of Object.entries(cases)) {
    assert.throws(() => build({ courses: [independentCourse()], ...inputs }), name);
  }
  assert.equal(build({ courses: [independentCourse()], questions: [good()] }).catalog.length, 1);
});

// Only the record that wins would be schema-checked, and the other one may be
// the one that was meant.
test("a second file claiming the same course or source id fails the build", () => {
  const copy = (dir, record) => (root) =>
    writeFileSync(join(root, dir, "zz-copy.yaml"), JSON.stringify(record));
  assert.throws(() => build({ mutate: copy("courses", course()) }), "courses");
  assert.throws(() => build({ mutate: copy("sources", source({ status: "drifted" })) }), "sources");
});

test("the image build runs the full content lint before building the bundle", () => {
  const steps = readFileSync(join(ROOT, "Dockerfile"), "utf8")
    .split("\n")
    .filter((line) => line.startsWith("RUN "));
  const lint = steps.indexOf("RUN bun run scripts/validate-content.mjs");
  const bundle = steps.indexOf("RUN bun run scripts/build-content-bundle.mjs");
  assert.ok(lint >= 0 && bundle > lint, steps.join("\n"));
});

test("an empty, listed question directory is a real zero", () => {
  const { catalog } = build({ courses: [course(), independentCourse()] });
  assert.deepEqual(
    catalog.map((c) => c.id),
    ["agentic-ai-builder"],
  );
});

test("no vendor certification naming leaks into the client catalog", () => {
  const { catalog } = build({
    courses: [course({ prepares_for: "Vendor Certified Widget Engineer" })],
  });
  const serialized = JSON.stringify(catalog);
  assert.ok(!serialized.includes("Vendor Certified Widget Engineer"), "prepares_for must stay in content/");
  assert.ok(!serialized.includes("prepares_for"));
  assert.ok(!serialized.includes("description"));
  assert.ok(!serialized.includes("disclaimer"));
});

test("passes a course summary through to the catalog, and omits it when absent", () => {
  const { catalog } = build({
    courses: [
      course({ summary: "Build and run agents end to end." }),
      course({ id: "ai-leader", title: "AI Leader" }),
    ],
  });
  assert.equal(
    catalog.find((c) => c.id === "agentic-ai-builder").summary,
    "Build and run agents end to end.",
  );
  assert.ok(!("summary" in catalog.find((c) => c.id === "ai-leader")));
});

test("emits sitemap.xml with all catalog courses when ACADEMY_SITEMAP_OUT is configured", () => {
  const { sitemap } = build({
    courses: [course(), course({ id: "ai-leader", title: "AI Leader" })],
    questions: [question("q-publishe0001", "published")],
    sitemap: true,
  });
  assert.match(
    sitemap,
    /<loc>https:\/\/academy\.mctl\.ai\/courses\/agentic-ai-builder<\/loc>[\s\S]*?<priority>0\.9<\/priority>/,
  );
  assert.match(
    sitemap,
    /<loc>https:\/\/academy\.mctl\.ai\/courses\/ai-leader<\/loc>[\s\S]*?<priority>0\.7<\/priority>/,
  );
  // A fixed page, not a catalog course: dropped here, it leaves the committed
  // client/public/sitemap.xml on the next build.
  assert.ok(sitemap.includes("<loc>https://academy.mctl.ai/privacy</loc>"));
  assert.ok(sitemap.includes("<loc>https://academy.mctl.ai/support</loc>"));
});

// ------------------------------------------------- internal server copy

const sha = (text) => createHash("sha256").update(text).digest("hex");

test("server copy is byte-identical to the web artefacts, with deterministic manifest hashes", () => {
  const opts = {
    questions: [question("q-publishe0001", "published")],
    server: true,
  };
  const a = build(opts);
  const b = build(opts);
  assert.equal(a.server.bundle, a.raw.bundle);
  assert.equal(a.server.catalog, a.raw.catalog);
  assert.equal(a.server.manifest.files["eligible-bundle.json"].sha256, sha(a.raw.bundle));
  assert.equal(a.server.manifest.files["course-catalog.json"].sha256, sha(a.raw.catalog));
  assert.deepEqual(a.server.manifest, b.server.manifest);
  assert.deepEqual(a.server.manifest.counts, { questions: 1, courses: 1 });
});

test("server copy carries only eligible questions: excluded and drifted never enter", () => {
  const { server } = build({
    questions: [
      question("q-publishe0001", "published"),
      question("q-draft0001000", "draft"),
      question("q-retired00010", "retired"),
    ],
    server: true,
  });
  assert.deepEqual(
    JSON.parse(server.bundle).map((q) => q.id),
    ["q-publishe0001"],
  );
  assert.equal(JSON.parse(server.catalog)[0].publishedQuestionCount, 1);
  const drifted = build({
    questions: [question("q-drifted00010", "published")],
    sources: [source({ status: "drifted" })],
    server: true,
  });
  assert.deepEqual(JSON.parse(drifted.server.bundle), []);
  assert.equal(drifted.server.manifest.counts.questions, 0);
});

test("a fixture run without an explicit server directory writes no server copy", () => {
  const { serverDirExists } = build({ questions: [question("q-publishe0001", "published")] });
  assert.equal(serverDirExists, false);
});
