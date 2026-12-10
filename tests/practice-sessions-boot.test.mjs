import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import {
  FIXTURE_BUNDLE,
  FIXTURE_CATALOG,
  writeGeneratedFixture,
} from "./helpers/academy-generated-fixture.mjs";
import { buildRealGeneratedDir } from "./helpers/practice-sessions-probe.mjs";

/**
 * T11 of issue #707, slice 2a: the boot of ACADEMY_SESSIONS. With the flag exactly `on`, the question bank
 * is loaded at boot and a missing or corrupt bundle, a manifest mismatch, a malformed question and a
 * catalogue whose counts disagree with the bank each exit the process (`[boot] Fatal:`, status 1); with the
 * flag off, and ACADEMY_MCP, which reads the same files, off too, the same broken files do not stop the boot
 * and no session route is mounted ("Implementation clarifications", line 9; "Open for the owner", items 8
 * and 9). Each boot is a process of its own, because server/app.mjs is a module singleton, over a throwaway
 * database that the boot migrates.
 */
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
const scratch = [];
after(async () => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  await db.drop();
});
const it = (name, fn) => test(name, { skip: SKIP }, fn);

const BASELINE = JSON.parse(readFileSync(new URL("./fixtures/app-routes.json", import.meta.url), "utf8"));
const fixture = (over = {}) => {
  const dir = writeGeneratedFixture(over);
  scratch.push(dir);
  return dir;
};
const sha = (t) => createHash("sha256").update(t).digest("hex");
/** Replaces the text of one file and keeps the manifest's hash and size true to it. */
const rewrite = (name, text) => (files, manifest) => {
  files[name] = text;
  manifest.files[name] = { sha256: sha(text), bytes: Buffer.byteLength(text) };
};

/** @param {Record<string, string | undefined>} env */
function boot(env) {
  const base = { ...process.env, PORT: "0", NODE_ENV: "test", DATABASE_URL: db.url };
  for (const k of [
    "ACADEMY_MCP",
    "ACADEMY_MCP_AUTH",
    "ACADEMY_SESSIONS",
    "ACADEMY_MCP_GENERATED_DIR",
    "PUBLIC_BASE_URL",
  ]) {
    delete base[k];
  }
  const merged = { ...base, ...env };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  const r = spawnSync(process.execPath, ["tests/helpers/print-app-routes.mjs"], {
    cwd: repoRoot,
    env: /** @type {any} */ (merged),
    timeout: 60000,
    encoding: "utf8",
  });
  const line = /ROUTES_JSON=(.*)/.exec(r.stdout)?.[1];
  return { ...r, routes: line ? JSON.parse(line) : null };
}
const unique = (routes) => [...new Set(routes)];
const sessionRoutes = (routes) => unique(routes.filter((r) => r.includes("/api/practice-sessions"))).sort();
const FIVE = [
  "GET /api/practice-sessions/results",
  "GET /api/practice-sessions/session",
  "POST /api/practice-sessions/finish",
  "POST /api/practice-sessions/start",
  "POST /api/practice-sessions/submit",
];

it("flag on with a good bundle: the process boots, the five routes are mounted and nothing else of the route table changes", () => {
  const r = boot({ ACADEMY_SESSIONS: "on", ACADEMY_MCP_GENERATED_DIR: fixture() });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sessionRoutes(r.routes), FIVE);
  assert.deepEqual(
    r.routes.filter((x) => !x.includes("/api/practice-sessions")),
    BASELINE,
  );
  assert.match(r.stdout, /\[academy-sessions\] practice sessions: on/);
});

it("flag on with the repository's real generated bundle: it boots (the catalogue and the bank agree)", () => {
  const dir = buildRealGeneratedDir();
  scratch.push(dirname(dir));
  const r = boot({ ACADEMY_SESSIONS: "on", ACADEMY_MCP_GENERATED_DIR: dir });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(sessionRoutes(r.routes), FIVE);
});

const badBundleQuestion = (mutate) => {
  const bundle = structuredClone(FIXTURE_BUNDLE);
  mutate(bundle);
  return { bundle };
};
/** @type {[string, () => string | undefined, RegExp][]} */
const BROKEN = [
  [
    "a missing bundle file",
    () => fixture({ mutate: (files) => delete files["eligible-bundle.json"] }),
    /cannot read eligible-bundle\.json/,
  ],
  [
    "a missing catalogue file",
    () => fixture({ mutate: (files) => delete files["course-catalog.json"] }),
    /cannot read course-catalog\.json/,
  ],
  ["a missing manifest", () => join(fixture(), "no-such-subdirectory"), /cannot read manifest\.json/],
  [
    "a directory that does not exist",
    () => "/nonexistent-academy-generated-dir",
    /cannot read manifest\.json/,
  ],
  [
    "a corrupt bundle (its hash differs from the manifest)",
    () => fixture({ mutate: (files) => (files["eligible-bundle.json"] += " ") }),
    /eligible-bundle\.json does not match its manifest hash/,
  ],
  [
    "a corrupt catalogue (its hash differs from the manifest)",
    () => fixture({ mutate: (files) => (files["course-catalog.json"] += " ") }),
    /course-catalog\.json does not match its manifest hash/,
  ],
  [
    "a bundle whose size differs from the manifest",
    () => fixture({ mutate: (_f, m) => (m.files["eligible-bundle.json"].bytes += 1) }),
    /does not match its manifest size/,
  ],
  [
    "a manifest that does not list the bundle",
    () => fixture({ mutate: (_f, m) => delete m.files["eligible-bundle.json"] }),
    /manifest does not list eligible-bundle\.json/,
  ],
  [
    "a manifest of an unsupported shape",
    () => fixture({ mutate: (_f, m) => (m.schema_version = 2) }),
    /manifest has an unsupported shape/,
  ],
  [
    "a manifest that counts other questions",
    () => fixture({ mutate: (_f, m) => (m.counts.questions = 99) }),
    /manifest counts do not match/,
  ],
  [
    "a manifest that counts other courses",
    () => fixture({ mutate: (_f, m) => (m.counts.courses = 5) }),
    /manifest counts do not match/,
  ],
  [
    "a bundle that is not an array",
    () => fixture({ mutate: rewrite("eligible-bundle.json", "{}\n") }),
    /bundle and catalogue must be arrays/,
  ],
  [
    "a bundle that is not JSON",
    () => fixture({ mutate: rewrite("eligible-bundle.json", "not json\n") }),
    /eligible-bundle\.json is not valid JSON/,
  ],
  [
    "a question with no correct option",
    () => fixture(badBundleQuestion((b) => b[0].options.forEach((o) => (o.correct = false)))),
    /must have exactly one correct option/,
  ],
  [
    "a question of a course the catalogue does not list",
    () => fixture(badBundleQuestion((b) => (b[0].course_id = "no-such-course"))),
    /unknown course no-such-course/,
  ],
  [
    "a question of a domain its course does not list",
    () => fixture(badBundleQuestion((b) => (b[0].domain = "domain-9"))),
    /domain that course-one does not list/,
  ],
  [
    "a catalogue whose published count is one too high (the count check)",
    () =>
      fixture({
        catalog: FIXTURE_CATALOG.map((c) =>
          c.id === "course-one" ? { ...c, publishedQuestionCount: 4 } : c,
        ),
      }),
    /course-one: publishedQuestionCount disagrees with the question bank/,
  ],
  [
    "a catalogue whose published count is one too low (the count check)",
    () =>
      fixture({
        catalog: FIXTURE_CATALOG.map((c) =>
          c.id === "course-one" ? { ...c, publishedQuestionCount: 2 } : c,
        ),
      }),
    /course-one: publishedQuestionCount disagrees with the question bank/,
  ],
  [
    "a catalogue that counts questions for a course the bank holds none of (the count check)",
    () =>
      fixture({
        catalog: FIXTURE_CATALOG.map((c) =>
          c.id === "course-two" ? { ...c, publishedQuestionCount: 1, available: true } : c,
        ),
      }),
    /course-two: publishedQuestionCount disagrees with the question bank/,
  ],
  [
    "a catalogue that marks a course with questions unavailable (the count check)",
    () =>
      fixture({
        catalog: FIXTURE_CATALOG.map((c) => (c.id === "course-one" ? { ...c, available: false } : c)),
      }),
    /course-one: availability disagrees with the count/,
  ],
  [
    "a catalogue that marks an empty course available (the count check)",
    () =>
      fixture({
        catalog: FIXTURE_CATALOG.map((c) => (c.id === "course-two" ? { ...c, available: true } : c)),
      }),
    /course-two: availability disagrees with the count/,
  ],
];

for (const [name, makeDir, message] of BROKEN) {
  it(`flag on with ${name}: the process exits at boot, nothing is served`, () => {
    const r = boot({ ACADEMY_SESSIONS: "on", ACADEMY_MCP_GENERATED_DIR: makeDir() });
    assert.equal(r.status, 1, `exit status (stdout: ${r.stdout.slice(-300)})`);
    assert.match(r.stderr, /\[boot\] Fatal: academy (sessions|question bank|catalog): /);
    assert.match(r.stderr, message);
    assert.equal(r.routes, null, "the app never got as far as a route table");
    assert.ok(!r.stdout.includes("practice sessions: on"));
  });

  it(`flag off, ACADEMY_MCP off, with ${name}: the boot is not stopped and no session route is mounted`, () => {
    const r = boot({ ACADEMY_MCP_GENERATED_DIR: makeDir() });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.routes, BASELINE, "the route table is the unchanged baseline");
    assert.ok(!r.stdout.includes("[academy-sessions]") && !r.stderr.includes("[academy-sessions]"));
    assert.ok(!r.stderr.includes("[boot]"), r.stderr);
  });
}

it("only the exact string on turns the flag on: any other value is off, even with a broken bundle", () => {
  const broken = fixture({ mutate: (_f, m) => (m.counts.questions = 99) });
  for (const value of [undefined, "", "off", "ON", "On", "true", "1", "yes", " on", "on ", "enabled"]) {
    const r = boot({ ACADEMY_SESSIONS: value, ACADEMY_MCP_GENERATED_DIR: broken });
    assert.equal(r.status, 0, `${JSON.stringify(value)}: ${r.stderr}`);
    assert.deepEqual(r.routes, BASELINE, JSON.stringify(value));
  }
});

it("flag off with a good bundle: still no session route, and no log line of the sessions", () => {
  const r = boot({ ACADEMY_MCP_GENERATED_DIR: fixture() });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.routes, BASELINE);
  assert.ok(!/academy-sessions|practice sessions/.test(r.stdout + r.stderr));
});

// ------------------------------------------------------------- the runtime, without a process

const { checkBankAgainstCatalog, isSessionsEnabled, loadSessionRuntime } =
  await import("../server/academy/session/runtime.mjs");
const { loadQuestionBank } = await import("../server/academy/session/question-bank.mjs");
const { readVerifiedArtefacts } = await import("../server/academy/catalog.mjs");

test("the runtime refuses a bank loaded from other bytes than the catalogue it is checked against", () => {
  const dir = fixture();
  const bank = loadQuestionBank({ dir, secret: "unit-test-secret-literal-0123456789" });
  const artefacts = readVerifiedArtefacts(dir);
  assert.doesNotThrow(() => checkBankAgainstCatalog(bank, artefacts));
  assert.throws(
    () => checkBankAgainstCatalog(bank, { ...artefacts, bundleSha256: "0".repeat(64) }),
    /eligible bundle changed while it was loaded/,
  );
  // A course the catalogue lists and the bank does not know.
  assert.throws(
    () =>
      checkBankAgainstCatalog(bank, {
        ...artefacts,
        catalog: [...artefacts.catalog, { id: "course-three", publishedQuestionCount: 0, available: false }],
      }),
    /course-three: the question bank does not list the course/,
  );
});

test("the runtime does not build a service on no pool, and reads the flag exactly", () => {
  for (const pool of [null, undefined]) {
    assert.throws(
      () => loadSessionRuntime({ pool, dir: fixture(), secret: "unit-test-secret-literal-0123456789" }),
      /no database pool/,
    );
  }
  assert.equal(isSessionsEnabled({ ACADEMY_SESSIONS: "on" }), true);
  for (const value of [undefined, "", "off", "ON", "true", "1", " on"]) {
    assert.equal(isSessionsEnabled({ ACADEMY_SESSIONS: value }), false, JSON.stringify(value));
  }
  const { service } = loadSessionRuntime({
    pool: { connect: async () => assert.fail("no connection at boot") },
    dir: fixture(),
    secret: "unit-test-secret-literal-0123456789",
  });
  assert.deepEqual(Object.keys(service).sort(), ["finish", "get", "purge", "results", "start", "submit"]);
});
