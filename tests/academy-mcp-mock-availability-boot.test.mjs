import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { FIXTURE_CATALOG, writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

/**
 * A7-D6 of issue #710, PR2a: the boot of ACADEMY_MCP_MOCK_AVAILABILITY. With ACADEMY_MCP and the flag exactly `on`,
 * a catalogue whose mock block cannot be read stops the process (`[boot] Fatal:`, status 1): serving that course
 * with no counts would report "could not observe" as "observed absent". With the flag off, or not exactly `on`, the
 * same catalogue boots and serves the plain course of main. A readable block that says "not available" (the quotas
 * do not sum) is an answer, not a fault, and boots. Each boot is a process of its own (server/app.mjs reads its
 * flags at import), over a throwaway database that the boot migrates. Synthetic data only.
 */
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
const scratch = [];
after(async () => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
  await db.drop();
});
const it = (/** @type {string} */ name, /** @type {() => void} */ fn) => test(name, { skip: SKIP }, fn);

/** @param {(catalog: any[]) => void} edit */
const dirWith = (edit) => {
  const catalog = structuredClone(FIXTURE_CATALOG);
  edit(catalog);
  const dir = writeGeneratedFixture({ catalog });
  scratch.push(dir);
  return dir;
};

/** @param {Record<string, string | undefined>} env */
function boot(env) {
  const base = { ...process.env, PORT: "0", NODE_ENV: "test", DATABASE_URL: db.url };
  for (const k of [
    "ACADEMY_MCP",
    "ACADEMY_MCP_AUTH",
    "ACADEMY_MCP_MOCK_AVAILABILITY",
    "ACADEMY_SESSIONS",
    "ACADEMY_MOCK_SESSIONS",
    "ACADEMY_MCP_GENERATED_DIR",
    "PUBLIC_BASE_URL",
  ]) {
    delete base[k];
  }
  const merged = { ...base, ...env };
  for (const [k, v] of Object.entries(merged)) if (v === undefined) delete merged[k];
  const r = spawnSync(process.execPath, ["tests/helpers/print-mock-boot.mjs"], {
    cwd: repoRoot,
    env: /** @type {any} */ (merged),
    timeout: 60000,
    encoding: "utf8",
  });
  return { ...r, booted: r.stdout.includes("MOCK_BOOT_OK") };
}
const ON = { ACADEMY_MCP: "on", ACADEMY_MCP_MOCK_AVAILABILITY: "on" };

/** @type {Array<[string, (c: any[]) => void]>} */
const UNREADABLE = [
  ["a quota that is a string", (c) => (c[0].mock.domains[0].mockQuestions = "1")],
  ["a domain with no quota", (c) => delete c[0].mock.domains[0].mockQuestions],
  ["a missing disclosure flag", (c) => delete c[0].mock.discloseBankSize],
  ["a time limit of zero", (c) => (c[0].mock.timeLimitMinutes = 0)],
];

it("control: the flag on with a readable catalogue boots", () => {
  const r = boot({ ...ON, ACADEMY_MCP_GENERATED_DIR: dirWith(() => {}) });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.booted);
});

for (const [name, edit] of UNREADABLE) {
  it(`flag on with ${name}: the process exits at boot, nothing is served, no course without counts`, () => {
    const r = boot({ ...ON, ACADEMY_MCP_GENERATED_DIR: dirWith(edit) });
    assert.equal(r.status, 1, `exit status (stdout: ${r.stdout.slice(-300)})`);
    assert.match(r.stderr, /\[boot\] Fatal: /);
    assert.match(r.stderr, /academy mock availability: course-one: temporarily_unavailable/);
    assert.ok(!r.booted, "the app never got as far as serving");
  });

  it(`flag off with ${name}: the same catalogue boots (the plain course of main)`, () => {
    const dir = dirWith(edit);
    for (const value of [undefined, "", "off", "ON", "true", "1", " on"]) {
      const r = boot({
        ACADEMY_MCP: "on",
        ...(value === undefined ? {} : { ACADEMY_MCP_MOCK_AVAILABILITY: value }),
        ACADEMY_MCP_GENERATED_DIR: dir,
      });
      assert.equal(r.status, 0, `${JSON.stringify(value)}: ${r.stderr}`);
      assert.ok(r.booted, JSON.stringify(value));
      assert.ok(!r.stderr.includes("[boot]"), r.stderr);
    }
  });
}

it("flag on without ACADEMY_MCP: ignored with a warning, the unreadable catalogue is not even read", () => {
  const r = boot({
    ACADEMY_MCP_MOCK_AVAILABILITY: "on",
    ACADEMY_MCP_GENERATED_DIR: dirWith((c) => delete c[0].mock.discloseBankSize),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.booted);
  assert.match(r.stderr, /ACADEMY_MCP_MOCK_AVAILABILITY=on ignored: ACADEMY_MCP is not on/);
});

it("flag on with a quota that does not sum to the question count: a readable answer (quota_mismatch), it boots", () => {
  const r = boot({ ...ON, ACADEMY_MCP_GENERATED_DIR: dirWith((c) => (c[0].mock.questionCount = 5)) });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.booted);
});
