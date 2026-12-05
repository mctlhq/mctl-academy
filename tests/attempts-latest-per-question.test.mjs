import { test, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// #675: GET /api/attempts must keep returning exactly what the plain DISTINCT ON
// statement returns, while the rows it reads stop growing with the history.
const db = await createThrowawayDb();
if (db.url) {
  process.env.DATABASE_URL = db.url;
  process.env.BETTER_AUTH_SECRET ??= "test-secret-not-used-in-production";
}
for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = () => {};

// Records the statements the application sends, so that the tests explain and
// compare what getUserAttempts really runs rather than a constant of ours.
/** @type {string[]} */
const sent = [];
const poolProto = /** @type {any} */ (pg.Pool.prototype);
const poolQuery = poolProto.query;
poolProto.query = function (/** @type {unknown[]} */ ...args) {
  if (typeof args[0] === "string") sent.push(args[0]);
  return poolQuery.apply(this, args);
};

const { app } = await import("../server/app.mjs");
const {
  getUserAttempts,
  LATEST_PER_QUESTION_SQL,
  LATEST_PER_QUESTION_FULL_SQL,
  LATEST_PER_QUESTION_HEAD_ROWS,
} = await import("../server/db.mjs");
const { authPool } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");

// Timestamps stay text, so a difference below a millisecond cannot hide.
const exact = {
  getTypeParser: (oid, format) => (oid === 1184 ? (v) => v : pg.types.getTypeParser(oid, format)),
};
const admin = db.skip
  ? null
  : new pg.Client({ connectionString: db.url, statement_timeout: 120_000, types: exact });
await admin?.connect();

after(async () => {
  await admin?.end();
  await authPool.end().catch(() => {});
  // server/db.mjs's pool has no shutdown hook; its idle clients are cut by the drop.
  await db.drop();
});

const HEAD = LATEST_PER_QUESTION_HEAD_ROWS;
const INDEX = "attempts_user_question_latest_idx";
const CREATE_INDEX = `create index ${INDEX} on attempts (user_id, question_id, attempted_at desc, id desc) include (correct, domain)`;
const opt = { skip: db.skip ?? false, timeout: 180_000 };

// Ids whose order differs between collations, plus lengths and scripts.
const ODD_IDS = [
  "a1", "A1", "a-1", "a_1", "a.1", "a 1", "_a", "-a", "~a", "Z", "z", "9", "10", "",
  " ", "é", "é", "ez", "вопрос", "Вопрос", "問", "😀", "q'quote", "q\\back", "%", "x".repeat(255),
]; // prettier-ignore

let n = 0;
async function newUser() {
  const id = `latest-${n++}`;
  await admin.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [id],
  );
  return id;
}

/** `count` rows spread over `ids`; few distinct instants, so most questions tie on their latest. */
async function fill(userId, ids, count, { instants = 7, salt = 0 } = {}) {
  await admin.query(
    `insert into attempts (user_id, question_id, domain, correct, attempted_at)
     select $1, ($2::text[])[1 + (g % cardinality($2::text[]))], 'd' || (g % 5), (g + $5) % 3 = 0,
            timestamptz '2026-03-01' + make_interval(secs => ((g * 7919 + $5) % $4) / 1000000.0)
       from generate_series(0, $3 - 1) g`,
    [userId, ids, count, instants, salt],
  );
}

const rowsOf = async (sql, userId) => (await admin.query(sql, [userId])).rows;

let seeded;
/** Adversarial histories, shared by the equality tests. */
async function histories() {
  if (seeded) return seeded;
  const users = {};
  const add = async (name, build) => {
    users[name] = await newUser();
    await build(users[name]);
  };
  const many = (prefix, count) => Array.from({ length: count }, (_, i) => `${prefix}-${i}`);

  await add("empty", async () => {});
  await add("one", (u) => fill(u, ["a1"], 1));
  await add("odd", (u) => fill(u, ODD_IDS, 200));
  await add("oddHeavy", (u) => fill(u, ODD_IDS, HEAD * 3));
  for (const size of [HEAD - 1, HEAD, HEAD + 1]) {
    await add(`one question, ${size}`, (u) => fill(u, ["only"], size));
    await add(`every row its own question, ${size}`, (u) => fill(u, many("own", size), size));
  }
  // The head ends inside a question: the first one fills it but for three rows.
  await add("cut", async (u) => {
    await fill(u, ["cut-0"], HEAD - 3);
    await fill(u, ["cut-1"], 40, { instants: 1 });
    await fill(u, ["cut-2", "cut-3"], 40, { instants: 1 });
  });
  await add("wide", (u) => fill(u, [...many("w", 700), ...ODD_IDS], HEAD * 4, { instants: 100000 }));
  // Questions of other courses and retired ids are rows like any other.
  await add("mixed", (u) => fill(u, ["course-a-1", "course-b-1", "retired-1", ...many("m", 50)], HEAD * 2));
  for (let round = 0; round < 8; round++) {
    const ids = many(`r${round}`, 1 + ((round * 131) % 400)).concat(ODD_IDS.slice(round));
    await add(`random ${round}`, (u) =>
      fill(u, ids, 100 + round * 900, { instants: 1 + round, salt: round }),
    );
  }
  // Another learner whose ids sort between everyone's, and ownerless rows.
  await add("neighbour", (u) => fill(u, [...ODD_IDS, "own-0", "cut-9", "w-1", "zzzz"], HEAD * 2));
  await admin.query(
    `insert into attempts (user_id, question_id, domain, correct) values (null, 'zzzzz', 'd', true), (null, 'a1', 'd', true)`,
  );
  await admin.query("ANALYZE attempts");
  seeded = users;
  return users;
}

async function assertSameEverywhere() {
  for (const [name, userId] of Object.entries(await histories())) {
    const expected = await rowsOf(LATEST_PER_QUESTION_FULL_SQL, userId);
    const actual = await rowsOf(LATEST_PER_QUESTION_SQL, userId);
    assert.deepEqual(actual, expected, name);
    const distinct = await admin.query(
      `select count(distinct question_id)::int n from attempts where user_id = $1`,
      [userId],
    );
    assert.equal(actual.length, distinct.rows[0].n, name);
  }
}

// First on purpose: only a "valid" index state is cached, so nothing before this
// may have read through a valid index.
test("without the index getUserAttempts runs the plain statement", opt, async () => {
  const users = await histories();
  await admin.query(`drop index ${INDEX}`);
  try {
    sent.length = 0;
    const rows = await getUserAttempts(users.cut);
    assert.ok(sent.includes(LATEST_PER_QUESTION_FULL_SQL));
    assert.ok(!sent.includes(LATEST_PER_QUESTION_SQL));
    assert.equal(rows.length, 4);
  } finally {
    await admin.query(CREATE_INDEX);
    await admin.query("ANALYZE attempts");
  }
  sent.length = 0;
  await getUserAttempts(users.cut);
  assert.ok(sent.includes(LATEST_PER_QUESTION_SQL), "a repaired index is used again");
});

test("the rows and their order equal the plain statement's on adversarial histories", opt, async () => {
  await assertSameEverywhere();
});

test("they stay equal when question_id has a linguistic collation", opt, async () => {
  await histories();
  const order = async () =>
    (await admin.query(`select q from (select distinct question_id q from attempts) s order by q`)).rows.map(
      (r) => r.q,
    );
  const before = await order();
  await admin.query(`alter table attempts alter column question_id type varchar(255) collate "und-x-icu"`);
  try {
    await admin.query("ANALYZE attempts");
    assert.notDeepEqual(
      await order(),
      before,
      "the collation changes the order, so this arm tests something",
    );
    await assertSameEverywhere();
  } finally {
    await admin.query(`alter table attempts alter column question_id type varchar(255) collate "default"`);
    await admin.query("ANALYZE attempts");
  }
});

test(
  "GET /api/attempts answers byte for byte what the plain statement's rows serialize to",
  opt,
  async () => {
    const { cookie, userId } = await authedUser({ githubLogin: "latest-per-question" });
    const other = await authedUser({ githubLogin: "latest-per-question-other" });
    await fill(userId, [...ODD_IDS, "retired-1"], HEAD * 2, { instants: 900 });
    await fill(other.userId, ["only-theirs", "a1"], 30);
    const expected = (await authPool.query(LATEST_PER_QUESTION_FULL_SQL, [userId])).rows.map((r) => ({
      questionId: r.question_id,
      domain: r.domain,
      correct: r.correct,
      attemptedAt: r.attempted_at,
    }));
    sent.length = 0;
    // A userId in the query string is not the learner: only the session is.
    const res = await app.request(`/api/attempts?userId=${other.userId}`, { headers: { Cookie: cookie } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), JSON.stringify({ attempts: expected }));
    assert.ok(sent.includes(LATEST_PER_QUESTION_SQL));
  },
);

/** Every plan node, depth first. */
function nodes(plan, out = []) {
  out.push(plan);
  for (const child of plan.Plans ?? []) nodes(child, out);
  return out;
}

/** Runs getUserAttempts and explains the statement it sent. */
async function explainRead(userId) {
  sent.length = 0;
  const rows = await getUserAttempts(userId);
  const statements = sent.filter((s) => /FROM attempts/i.test(s) && !/pg_index/i.test(s));
  assert.equal(statements.length, 1, "one statement reads attempts");
  const { rows: out } = await admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statements[0]}`, [
    userId,
  ]);
  const plan = out[0]["QUERY PLAN"][0].Plan;
  const scans = nodes(plan).filter((x) => x["Relation Name"] === "attempts");
  return {
    rows,
    plan,
    scans,
    read: scans.reduce((sum, x) => sum + x["Actual Rows"] * x["Actual Loops"], 0),
    buffers: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"],
  };
}

test("the rows read are bounded by the questions, not by the history", opt, async () => {
  const questions = Array.from({ length: 40 }, (_, i) => `bound-${i}`);
  const heavy = await newUser();
  const heavier = await newUser();
  await fill(heavy, questions, 20_000, { instants: 1_000_000 });
  await fill(heavier, questions, 80_000, { instants: 1_000_000 });
  await admin.query("VACUUM ANALYZE attempts");
  for (const userId of [heavy, heavier]) {
    const { rows, scans, read, buffers } = await explainRead(userId);
    assert.equal(rows.length, questions.length);
    assert.ok(read <= HEAD + questions.length, `attempts rows read: ${read}`);
    assert.ok(buffers < 400, `buffers: ${buffers}`);
    for (const scan of scans) {
      assert.equal(scan["Index Name"], INDEX, scan["Node Type"]);
      assert.equal(scan["Scan Direction"], "Forward");
    }
  }
});

test("a short history is read once, with no skip per question", opt, async () => {
  const userId = await newUser();
  const questions = Array.from({ length: 600 }, (_, i) => `short-${i}`);
  await fill(userId, questions, 600);
  await admin.query("VACUUM ANALYZE attempts");
  const { rows, read, buffers } = await explainRead(userId);
  assert.equal(rows.length, 600);
  assert.equal(read, 600);
  const full = await admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${LATEST_PER_QUESTION_FULL_SQL}`, [
    userId,
  ]);
  const plain = full.rows[0]["QUERY PLAN"][0].Plan;
  const limit = plain["Shared Hit Blocks"] + plain["Shared Read Blocks"] + 4;
  assert.ok(buffers <= limit, `buffers ${buffers}, plain statement + 4: ${limit}`);
});
