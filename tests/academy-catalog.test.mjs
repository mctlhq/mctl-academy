import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import {
  FIXTURE_BUNDLE,
  FIXTURE_CATALOG,
  writeGeneratedFixture,
} from "./helpers/academy-generated-fixture.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

test("projects counts and domains from the eligible bundle", () => {
  const catalog = loadAcademyCatalog(writeGeneratedFixture());
  const list = catalog.listCourses().courses;
  assert.deepEqual(
    list.map((c) => [c.id, c.available, c.publishedQuestionCount]),
    [
      ["course-one", true, 3],
      ["course-two", false, 0],
    ],
  );
  assert.deepEqual(catalog.getCourse("course-one").domains, [
    { id: "domain-1", title: "First", weight: 60, publishedQuestionCount: 2 },
    { id: "domain-2", title: "Second", weight: 40, publishedQuestionCount: 1 },
  ]);
  assert.equal(catalog.getCourse("nope"), undefined);
});

test("the projection carries no question, answer, source or objective data", () => {
  const catalog = loadAcademyCatalog(writeGeneratedFixture());
  const text = JSON.stringify([catalog.listCourses(), catalog.getCourse("course-one")]);
  for (const leak of [
    "q-fixture",
    "Secret",
    "Right",
    "excerpt",
    "example.test",
    "correct",
    "explanation",
    "objective",
    "sources",
    "stem",
  ]) {
    assert.ok(!text.includes(leak), `leaked ${leak}`);
  }
});

test("excluded content cannot enter a denominator: a count that disagrees with the bundle is refused", () => {
  const inflated = structuredClone(FIXTURE_CATALOG);
  inflated[0].publishedQuestionCount = 4;
  assert.throws(
    () => loadAcademyCatalog(writeGeneratedFixture({ catalog: inflated })),
    /disagrees with the eligible bundle/,
  );
});

test("fails closed on a missing file, a hash mismatch and a missing manifest entry", () => {
  const missing = writeGeneratedFixture();
  unlinkSync(join(missing, "eligible-bundle.json"));
  assert.throws(() => loadAcademyCatalog(missing), /cannot read eligible-bundle.json/);

  const drifted = writeGeneratedFixture({
    mutate: (files) => {
      files["course-catalog.json"] += " ";
    },
  });
  assert.throws(() => loadAcademyCatalog(drifted), /does not match its manifest hash/);

  const unlisted = writeGeneratedFixture({
    mutate: (_files, manifest) => {
      delete manifest.files["eligible-bundle.json"];
    },
  });
  assert.throws(() => loadAcademyCatalog(unlisted), /does not list eligible-bundle.json/);

  assert.throws(() => loadAcademyCatalog(join(tmpdir(), "academy-no-such-dir")), /cannot read manifest.json/);
});

test("fails closed on a corrupt manifest and on an unknown course in the bundle", () => {
  const corrupt = writeGeneratedFixture();
  writeFileSync(join(corrupt, "manifest.json"), "{not json");
  assert.throws(() => loadAcademyCatalog(corrupt), /not valid JSON/);

  const orphan = [...FIXTURE_BUNDLE, { ...FIXTURE_BUNDLE[0], id: "q-orphan00000001", course_id: "ghost" }];
  assert.throws(
    () => loadAcademyCatalog(writeGeneratedFixture({ bundle: orphan })),
    /unknown course ghost|manifest|disagrees/,
  );
});

test("loads what the real builder writes for the real content", () => {
  const dir = mkdtempSync(join(tmpdir(), "academy-real-build-"));
  try {
    execFileSync("node", [join(ROOT, "scripts", "build-content-bundle.mjs")], {
      env: {
        ...process.env,
        ACADEMY_BUNDLE_OUT: join(dir, "web", "content-bundle.json"),
        ACADEMY_CATALOG_OUT: join(dir, "web", "course-catalog.json"),
        ACADEMY_SERVER_GENERATED_DIR: join(dir, "generated"),
      },
      stdio: "ignore",
    });
    const catalog = loadAcademyCatalog(join(dir, "generated"));
    const { courses } = catalog.listCourses();
    assert.ok(courses.length > 0);
    assert.equal(courses.reduce((n, c) => n + c.publishedQuestionCount, 0) > 0, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects a course that lists the same mock domain id twice", () => {
  const dup = structuredClone(FIXTURE_CATALOG);
  dup[0].mock.domains[1].id = dup[0].mock.domains[0].id;
  assert.throws(
    () => loadAcademyCatalog(writeGeneratedFixture({ catalog: dup })),
    /course-one: duplicate domain domain-1/,
  );
});

test("progressScope: known course, empty course, unknown id; listCourses/getCourse stay id-free", () => {
  const catalog = loadAcademyCatalog(writeGeneratedFixture());
  assert.deepEqual(catalog.progressScope("course-one"), {
    questions: [
      { id: "q-fixture0000001", domain: "domain-1" },
      { id: "q-fixture0000002", domain: "domain-1" },
      { id: "q-fixture0000003", domain: "domain-2" },
    ],
    domainTitles: { "domain-1": "First", "domain-2": "Second" },
  });
  assert.deepEqual(catalog.progressScope("course-two"), {
    questions: [],
    domainTitles: { "domain-1": "Only" },
  });
  assert.equal(catalog.progressScope("nope"), undefined);
  assert.ok(Object.isFrozen(catalog.progressScope("course-one").questions));
  const text = JSON.stringify([catalog.listCourses(), catalog.getCourse("course-one")]);
  assert.ok(!text.includes("q-fixture"));
});

test("progressScope fails closed on a duplicate or missing question id", () => {
  const dup = structuredClone(FIXTURE_BUNDLE);
  dup[1].id = dup[0].id;
  assert.throws(() => loadAcademyCatalog(writeGeneratedFixture({ bundle: dup })), /duplicate question id/);
  const missing = structuredClone(FIXTURE_BUNDLE);
  delete missing[0].id;
  assert.throws(() => loadAcademyCatalog(writeGeneratedFixture({ bundle: missing })), /without an id/);
});
