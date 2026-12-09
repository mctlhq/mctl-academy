/**
 * Flag off is main (issue #710, proposal A7, PR1): with `mockEnabled` false (the default) the practice sessions run
 * exactly the SQL that main's service ran before the mock-exam policy existed, statement for statement, and answer
 * the same refusals. This is the property "with the flag off, behaviour is byte-identical to main" for everything a
 * learner without a mock row can reach.
 *
 * tests/fixtures/flag-off-practice-statements.json was recorded by running tests/helpers/flag-off-scenario.mjs against
 * the service of main 68fee76a (start, get, answer, replay, skip, stale answer, a mock-only action, results, a mock
 * start and a mock lookup refused, replace, finish, a second finish, results, a filtered start with its purge). This
 * file runs the same scenario on this tree with the policy off and compares. A statement added to, removed from or
 * changed in the flag-off path, in any place, fails here. If a LATER slice changes the practice SQL on purpose,
 * re-record the fixture from that slice's main and say so in its PR; do not edit it by hand to make a diff go away.
 *
 * (The "old image" of T10, which refuses mock rows, is the same service with the flag off: this file ties that
 * service to main.)
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import pg from "pg";
import { createSessionService } from "../server/academy/session/service.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { cleanBanks, lcg } from "./helpers/session-fixture.mjs";
import { runPracticeScenario, runResumeScenario } from "./helpers/flag-off-scenario.mjs";

const db = await createThrowawayDb();
const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 4 });
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
const it = (/** @type {string} */ name, /** @type {() => Promise<void>} */ fn) =>
  test(name, { skip: SKIP }, fn);

const golden = JSON.parse(
  readFileSync(new URL("./fixtures/flag-off-practice-statements.json", import.meta.url), "utf8"),
);

/** @param {string[]} a @param {string[]} b */
function firstDifference(a, b) {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i += 1)
    if (a[i] !== b[i]) return `statement ${i}: main ${JSON.stringify(a[i])} / now ${JSON.stringify(b[i])}`;
  return "none";
}

/** @param {object} over options of the service beyond the pool, bank, clock and the practice source */
const run = (over = {}) =>
  runPracticeScenario({
    pool,
    createService: (p, bank, clock) =>
      createSessionService({ pool: p, bank, now: clock.now, random: lcg(7), ...over }),
  });

it("flag off: the practice scenario runs main's statements, in main's order, and answers main's refusals", async () => {
  assert.ok(golden.statements.length > 100, "the recording is not empty");
  const got = await run({ mockEnabled: false });
  assert.deepEqual(got.codes, golden.codes);
  assert.equal(
    got.statements.length,
    golden.statements.length,
    firstDifference(golden.statements, got.statements),
  );
  assert.equal(firstDifference(golden.statements, got.statements), "none");
});

it("flag off: the default is off (no option at all is the same as mockEnabled false)", async () => {
  const got = await run();
  assert.deepEqual(got.codes, golden.codes);
  assert.equal(firstDifference(golden.statements, got.statements), "none");
});

it("flag off: the same scenario with the policy ON does differ from main (the comparison can fail)", async () => {
  const got = await run({ mockEnabled: true });
  // With the policy on, a mock start and a mock lookup are served, so their refusals disappear.
  assert.notDeepEqual(got.codes, golden.codes);
});

const resumeGolden = JSON.parse(
  readFileSync(new URL("./fixtures/flag-off-resume-statements.json", import.meta.url), "utf8"),
);

it("web start paths (new, resumed, expired then created) run main's statements next to the #746 hooks", async () => {
  assert.ok(resumeGolden.statements.length > 20, "the recording is not empty");
  const got = await runResumeScenario({
    pool,
    createService: (p, bank, clock) =>
      createSessionService({ pool: p, bank, now: clock.now, random: lcg(7) }),
  });
  assert.deepEqual(got.resumed, [false, true, false], "a new session, a resume, a creation after the expiry");
  assert.deepEqual(got.resumed, resumeGolden.resumed);
  assert.equal(firstDifference(resumeGolden.statements, got.statements), "none");
  assert.equal(got.statements.length, resumeGolden.statements.length);
});
