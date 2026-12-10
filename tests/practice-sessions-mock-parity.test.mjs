import "./helpers/client-dist-fixture.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import pg from "pg";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { buildRealGeneratedDir } from "./helpers/practice-sessions-probe.mjs";

/**
 * T13 of issue #710, PR2a (A7): the server half of the parity of the mock with the client mock it replaces, through
 * the real app with ACADEMY_SESSIONS=on and ACADEMY_MOCK_SESSIONS=on and the repository's real generated bundle.
 * For equal answers the server must say what the old client mock said:
 *
 *   - the score and the per-domain `correct / total` of client/src/exam/session.ts (`scoreSession`) and of
 *     MockResultsScreen.vue (domains in the order they first appear in the mock; `total` counts every question of
 *     the domain, answered or not);
 *   - the weakest domain (client/src/exam/weakestDomain.ts, shared by both results screens): the lowest share
 *     correct, a tie to the domain that appears first, none when every domain is perfect;
 *   - the progress that the old client wrote through `recordAttempt` at submit (every question of the mock, an
 *     unanswered one as incorrect): the attempts the server serves, and progress by the one shared function
 *     (shared/progress.mjs) over them.
 *
 * The oracle below is written out from those two client files, which are Vue and TypeScript and are not imported
 * by a server test; a guard reads their sources and fails if the rule it copies was edited. The one deliberate
 * difference, A7-D2 (a mock abandoned with no answer records nothing), is not an equal-answers case and is
 * tested in practice-sessions-mock-routes.test.mjs. The availability read is checked against the same files for
 * every course. Answer keys come from the bundle file, not from the module under test. The database is a throwaway
 * one; the file skips without one, and throws under CI.
 */
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_SESSIONS = "on";
process.env.ACADEMY_MOCK_SESSIONS = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
delete process.env.ACADEMY_MCP;
delete process.env.ACADEMY_MCP_AUTH;
const GENERATED = buildRealGeneratedDir();
process.env.ACADEMY_MCP_GENERATED_DIR = GENERATED;

const { app } = await import("../server/app.mjs");
const { authPool } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { calculateProgressStats } = await import("../shared/progress.mjs");

const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
const connect = () => (pool ??= new pg.Pool({ connectionString: db.url, max: 4 }));
after(async () => {
  await pool?.end();
  rmSync(dirname(GENERATED), { recursive: true, force: true });
  await authPool.end().catch(() => {});
  await db.drop();
});
const it = (name, fn) => test(name, { skip: SKIP }, fn);

const BUNDLE = JSON.parse(readFileSync(`${GENERATED}/eligible-bundle.json`, "utf8"));
const CATALOG = JSON.parse(readFileSync(`${GENERATED}/course-catalog.json`, "utf8"));
const COURSE = "agentic-ai-builder";
const COURSE_QUESTIONS = BUNDLE.filter((q) => q.course_id === COURSE);
const byId = new Map(BUNDLE.map((q) => [q.id, q]));
const rightOf = (id) => byId.get(id).options.find((o) => o.correct).id;
const wrongOf = (id) => byId.get(id).options.find((o) => !o.correct).id;
const ORIGIN = "http://localhost:8080";
const P = "/api/practice-sessions";
let counter = 1;
let keySeq = 1;
const nextKey = () => `dddddddd-0000-4000-8000-${String(keySeq++).padStart(12, "0")}`;
async function api(cookie, method, path, body) {
  const res = await app.request(path, {
    method,
    headers: {
      cookie,
      "cf-connecting-ip": `198.51.100.${(counter++ % 250) + 1}`,
      ...(body === undefined ? {} : { "content-type": "application/json", origin: ORIGIN }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

// ---------------------------------------------------------------- the old client

/**
 * `scoreSession` + MockResultsScreen.vue, written out. `questions` are in navigation order, `selected` maps a
 * question id to the chosen option id (absent: unanswered), `keyOf` the correct option of a question.
 *
 * @param {Array<{ id: string, domain: string }>} questions
 * @param {Record<string, string | undefined>} selected
 * @param {(id: string) => string} keyOf
 */
function oldClient(questions, selected, keyOf) {
  const perQuestion = questions.map((q) => ({
    id: q.id,
    domain: q.domain,
    selected: selected[q.id],
    isCorrect: selected[q.id] !== undefined && selected[q.id] === keyOf(q.id),
  }));
  const byDomain = new Map();
  for (const p of perQuestion) {
    const entry = byDomain.get(p.domain) ?? { id: p.domain, correct: 0, total: 0 };
    entry.total += 1;
    if (p.isCorrect) entry.correct += 1;
    byDomain.set(p.domain, entry);
  }
  const domains = [...byDomain.values()];
  /** @type {{ id: string, correct: number, total: number } | undefined} */
  let weakest;
  for (const d of domains) {
    if (d.correct === d.total) continue;
    if (!weakest || d.correct / d.total < weakest.correct / weakest.total) weakest = d;
  }
  return {
    correctCount: perQuestion.filter((p) => p.isCorrect).length,
    totalCount: perQuestion.length,
    domains,
    weakest,
    // MockFlow.handleSubmit: recordAttempt(questionId, domain, isCorrect, selected ?? null) for every question.
    attempts: perQuestion.map((p) => ({ questionId: p.id, domain: p.domain, correct: p.isCorrect })),
  };
}

/** The same rule applied to the domains of the server's summary (what the next client screen would compute). */
function weakestOfServer(domains) {
  let weakest;
  for (const d of domains) {
    if (d.correct === d.total) continue;
    if (!weakest || d.correct / d.total < weakest.correct / weakest.total) weakest = d;
  }
  return weakest;
}

it("guard: the rules this file copies are still the ones the client files hold", () => {
  const session = readFileSync(new URL("../client/src/exam/session.ts", import.meta.url), "utf8");
  const screen = readFileSync(
    new URL("../client/src/exam/components/MockResultsScreen.vue", import.meta.url),
    "utf8",
  );
  const flow = readFileSync(new URL("../client/src/exam/components/MockFlow.vue", import.meta.url), "utf8");
  // The weakest-domain rule lives in one shared module (issue #710, PR2b), used by the guest results screen and by
  // the server mock's results screen: the guard reads the module, and that the guest screen still uses it.
  const rule = readFileSync(new URL("../client/src/exam/weakestDomain.ts", import.meta.url), "utf8");
  assert.ok(
    screen.includes('import { weakestDomain } from "../weakestDomain";') &&
      screen.includes("weakestDomain(domains.value)"),
    "MockResultsScreen.vue no longer uses the shared weakest-domain rule",
  );
  for (const [text, fragment] of [
    [session, "isCorrect: Boolean(correctOption) && selectedOptionId === correctOption?.id"],
    [session, "totalCount: perQuestion.length"],
    [rule, "if (d.correct === d.total) continue;"],
    [rule, "d.correct / d.total < weakest.correct / weakest.total"],
    [screen, "entry.total += 1;"],
    [screen, 'if (row.outcome === "correct") entry.correct += 1;'],
    [
      flow,
      "recordAttempt(scored.questionId, question.domain, scored.isCorrect, scored.selectedOptionId ?? null);",
    ],
  ]) {
    assert.ok(text.includes(fragment), `the client no longer says: ${fragment}`);
  }
});

// -------------------------------------------------------------------- the runs

/**
 * Plays one mock of COURSE for a new learner and returns what the server answers next to the old client's view of
 * the same answers.
 *
 * @param {(domainIndex: number, positionInDomain: number, quota: number) => "right" | "wrong" | "none"} plan
 */
async function play(plan) {
  const L = await authedUser({ githubLogin: `t13-mock-${keySeq}` });
  const started = await api(L.cookie, "POST", `${P}/start`, {
    idempotencyKey: nextKey(),
    courseId: COURSE,
    mode: "mock_exam",
  });
  assert.equal(started.status, 200, JSON.stringify(started.body));
  let snap = started.body.snapshot;
  // The questions, from the rows (a get returns one card at a time; the limit per learner is 60 a minute).
  const rows = (
    await connect().query(
      `SELECT position, question_id, question_revision, domain_id FROM academy_session_item WHERE session_id = $1 ORDER BY position`,
      [snap.sessionId],
    )
  ).rows;
  const domainOrder = [...new Set(rows.map((r) => r.domain_id))];
  const quota = (d) => rows.filter((r) => r.domain_id === d).length;
  /** @type {Record<string, string | undefined>} */
  const selected = {};
  const seen = new Map();
  for (const r of rows) {
    const di = domainOrder.indexOf(r.domain_id);
    const n = seen.get(r.domain_id) ?? 0;
    seen.set(r.domain_id, n + 1);
    const verdict = plan(di, n, quota(r.domain_id));
    if (verdict === "none") continue;
    const optionId = verdict === "right" ? rightOf(r.question_id) : wrongOf(r.question_id);
    const res = await api(L.cookie, "POST", `${P}/submit`, {
      sessionId: snap.sessionId,
      expectedSessionVersion: snap.sessionVersion,
      questionId: r.question_id,
      questionRevision: r.question_revision,
      action: "answer",
      optionId,
      idempotencyKey: nextKey(),
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    snap = res.body.snapshot;
    selected[r.question_id] = optionId;
  }
  const fin = await api(L.cookie, "POST", `${P}/finish`, {
    sessionId: snap.sessionId,
    expectedSessionVersion: snap.sessionVersion,
  });
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  let summary;
  const items = [];
  for (let cursor = 0; cursor !== null;) {
    const page = await api(
      L.cookie,
      "GET",
      `${P}/results?sessionId=${snap.sessionId}&cursor=${cursor}&limit=10`,
    );
    assert.equal(page.status, 200);
    summary = page.body.summary;
    items.push(...page.body.items);
    cursor = page.body.nextCursor;
  }
  const attempts = (await api(L.cookie, "GET", "/api/attempts")).body.attempts;
  const questions = rows.map((r) => ({ id: r.question_id, domain: r.domain_id }));
  return { questions, selected, summary, items, attempts, client: oldClient(questions, selected, rightOf) };
}

const shape = (list) =>
  list
    .map(({ questionId, domain, correct }) => ({ questionId, domain, correct }))
    .sort((a, b) => (a.questionId < b.questionId ? -1 : 1));

/** Everything T13 compares, for one run. */
function assertParity(run, label) {
  const { client, summary } = run;
  assert.equal(run.questions.length, 30, `${label}: the mock has the configured size`);
  assert.deepEqual(
    summary.score,
    { correct: client.correctCount, denominator: client.totalCount },
    `${label}: score`,
  );
  assert.deepEqual(
    summary.domains.map((d) => ({ id: d.domainId, correct: d.correct, total: d.total })),
    client.domains,
    `${label}: per-domain correct / total, in the client's order`,
  );
  for (const d of summary.domains) {
    assert.equal(d.correct + d.incorrect + d.unanswered, d.total, `${label}: ${d.domainId} adds up`);
    assert.equal(d.withdrawn, 0);
    assert.equal(typeof d.title, "string");
  }
  const weakest = weakestOfServer(summary.domains);
  assert.equal(weakest?.domainId, client.weakest?.id, `${label}: weakest domain`);
  // The attempts the old client wrote at submit are the attempts the server wrote at its finalization.
  assert.deepEqual(shape(run.attempts), shape(client.attempts), `${label}: attempts`);
  assert.equal(run.attempts.length, 30, `${label}: every question of the mock, once`);
  const progress = (attempts) => calculateProgressStats(COURSE_QUESTIONS, attempts);
  assert.deepEqual(
    progress(run.attempts),
    progress(client.attempts.map((a) => ({ ...a, attemptedAt: "2026-01-01T00:00:00Z" }))),
    `${label}: progress`,
  );
  // The results items say the same per question.
  for (const item of run.items) {
    const want = run.selected[item.questionId];
    if (want === undefined) assert.equal(item.status, "unanswered", `${label}: ${item.questionId}`);
    else assert.equal(item.selectedOptionId, want, `${label}: ${item.questionId}`);
  }
}

it("T13: distinct domains, answers right, wrong and unanswered: score, domains, weakest domain, attempts, progress", async () => {
  // domain 1 all right, domain 2 half right and half wrong, domain 3 one right and the rest unanswered, domain 4 untouched.
  const run = await play((d, n) =>
    d === 0
      ? "right"
      : d === 1
        ? n % 2 === 0
          ? "right"
          : "wrong"
        : d === 2
          ? n === 0
            ? "right"
            : "none"
          : "none",
  );
  assertParity(run, "distinct");
  assert.equal(run.client.weakest?.id, "domain-4", "written out: 0 of 8 is the lowest share");
  assert.deepEqual(
    run.summary.domains.map((d) => [d.domainId, d.correct, d.incorrect, d.unanswered, d.total]),
    [
      ["domain-1", 6, 0, 0, 6],
      ["domain-2", 5, 5, 0, 10],
      ["domain-3", 1, 0, 5, 6],
      ["domain-4", 0, 0, 8, 8],
    ],
  );
  assert.deepEqual(run.summary.score, { correct: 12, denominator: 30 });
});

it("T13: a tie in the weakest share goes to the domain that appears first", async () => {
  // domain 1 and domain 3 have the same quota (6): five right and one wrong in each, the other domains perfect.
  const run = await play((d, n, quota) => ((d === 0 || d === 2) && n === quota - 1 ? "wrong" : "right"));
  assertParity(run, "tie");
  assert.deepEqual(
    run.summary.domains.map((d) => [d.domainId, d.correct, d.total]),
    [
      ["domain-1", 5, 6],
      ["domain-2", 10, 10],
      ["domain-3", 5, 6],
      ["domain-4", 8, 8],
    ],
  );
  assert.equal(run.client.weakest?.id, "domain-1", "written out: a tie goes to the first");
});

it("T13: every answer right: no weakest domain, a perfect score, thirty attempts", async () => {
  const run = await play(() => "right");
  assertParity(run, "perfect");
  assert.equal(run.client.weakest, undefined);
  assert.deepEqual(run.summary.score, { correct: 30, denominator: 30 });
});

it("T13: the availability read of every course equals the counts of the generated files", async () => {
  const L = await authedUser({ githubLogin: "t13-availability" });
  for (const course of CATALOG) {
    const res = await api(L.cookie, "GET", `${P}/mock-availability?courseId=${course.id}`);
    assert.equal(res.status, 200, course.id);
    const domains = course.mock.domains.map((d) => ({
      domainId: d.id,
      title: d.title,
      need: d.mockQuestions,
      eligible: BUNDLE.filter((q) => q.course_id === course.id && q.domain === d.id).length,
    }));
    const deficits = domains
      .filter((d) => d.eligible < d.need)
      .map(({ domainId, need, eligible }) => ({ domainId, need, eligible }));
    const quotaSum = domains.reduce((n, d) => n + d.need, 0);
    assert.deepEqual(
      res.body,
      {
        courseId: course.id,
        available: deficits.length === 0 && quotaSum === course.mock.questionCount,
        reason:
          quotaSum !== course.mock.questionCount ? "quota_mismatch" : deficits.length > 0 ? "deficit" : null,
        questionCount: course.mock.questionCount,
        timeLimitMinutes: course.mock.timeLimitMinutes,
        discloseBankSize: course.mock.discloseBankSize,
        bankSize: BUNDLE.filter((q) => q.course_id === course.id).length,
        domains,
        deficits,
      },
      course.id,
    );
  }
  // The start agrees with the read: a course whose read says unavailable answers mock_unavailable with the same counts.
  const unavailable = CATALOG.find((c) => {
    const eligible = (d) => BUNDLE.filter((q) => q.course_id === c.id && q.domain === d.id).length;
    return c.mock.domains.some((d) => eligible(d) < d.mockQuestions);
  });
  if (unavailable) {
    const start = await api(L.cookie, "POST", `${P}/start`, {
      idempotencyKey: nextKey(),
      courseId: unavailable.id,
      mode: "mock_exam",
    });
    const read = await api(L.cookie, "GET", `${P}/mock-availability?courseId=${unavailable.id}`);
    assert.equal(start.status, 409);
    assert.equal(start.body.error, "mock_unavailable");
    assert.deepEqual(start.body.deficits, read.body.deficits);
  }
});
