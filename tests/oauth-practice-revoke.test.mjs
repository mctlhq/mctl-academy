import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb, insertGrant } from "./helpers/oauth-db.mjs";
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";

// T5, revoke half (issue #746, tasks.md PR2): `oauth-client.mjs revoke-practice` is a dry run unless `--apply`;
// applied, it removes only the practice scopes from every consent that holds one, the narrowing trigger revokes that
// pair's tokens, and it reports counts only. Baseline consents, sessions and attempts stay. Synthetic data.
// Controls: a matcher that finds no row (practiceConsents in server/academy/practice-revoke.mjs) turns the dry-run
// test and the applied-run test red, each on its own. Forcing `complete = true` in scripts/oauth-client.mjs turns the
// incomplete-run test red. A `remaining` that uses the matcher's narrow predicate turns the unhandled-row test red.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});
const opt = { skip: db.skip ?? false };
const SCRIPT = new URL("../scripts/oauth-client.mjs", import.meta.url).pathname;
const cli = (args, env = {}) =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [SCRIPT, ...args],
      { env: { ...process.env, ...env } },
      (err, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }),
    );
  });

const PRACTICE = ["academy:practice.read", "academy:practice.write"];

async function user() {
  const id = randomUUID();
  await authPool.query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") VALUES ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [id],
  );
  return id;
}
async function consent(userId, clientId, scopes) {
  await authPool.query(
    `INSERT INTO "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent", "requirePKCE", scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt")
     VALUES ($1, $1, '["http://127.0.0.1:9/cb"]', 'none', false, true, '[]', '[]', '[]', now(), now()) ON CONFLICT DO NOTHING`,
    [clientId],
  );
  await authPool.query(
    `INSERT INTO "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence") VALUES ($1, $2, $3, $4, now(), now(), ${FENCE_SQL})`,
    [randomUUID(), clientId, userId, JSON.stringify(scopes)],
  );
}
/** A live access and refresh token of the pair, through the issue guard (the consent covers the scopes). */
async function tokens(userId, clientId, scopes) {
  const codeId = await insertGrant(authPool, userId, clientId);
  for (const table of ["oauthRefreshToken", "oauthAccessToken"]) {
    await authPool.query(
      `INSERT INTO "${table}" (id, token, "clientId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt")
       VALUES ($1, $1, $2, $3, $4, $5, now() + interval '1 hour', now())`,
      [randomUUID(), clientId, userId, codeId, JSON.stringify(scopes)],
    );
  }
}
async function learnerData(userId) {
  await authPool.query(
    `INSERT INTO attempts (user_id, question_id, domain, correct, attempted_at) VALUES ($1, 'q-1', 'd-1', true, now())`,
    [userId],
  );
  await authPool.query(
    `INSERT INTO academy_session (user_id, mode, course_id, filter, status, bank_version, expires_at)
     VALUES ($1, 'practice', 'c-1', 'remaining', 'active', repeat('b', 64), now() + interval '30 days')`,
    [userId],
  );
}
/** Every row this command may touch, per (user, client), as plain data. */
async function snapshot() {
  const q = async (sql) => (await authPool.query(sql)).rows;
  return {
    consents: await q(
      `SELECT "userId", "clientId", scopes FROM "oauthConsent" ORDER BY "userId", "clientId"`,
    ),
    access: await q(
      `SELECT "userId", "clientId", count(*)::int n FROM "oauthAccessToken" GROUP BY 1, 2 ORDER BY 1, 2`,
    ),
    refresh: await q(
      `SELECT "userId", "clientId", count(*)::int n FROM "oauthRefreshToken" GROUP BY 1, 2 ORDER BY 1, 2`,
    ),
    grants: await q(
      `SELECT "userId", "clientId", count(*)::int n FROM academy_oauth_grant GROUP BY 1, 2 ORDER BY 1, 2`,
    ),
    attempts: await q(`SELECT user_id, question_id, correct FROM attempts ORDER BY user_id`),
    sessions: await q(`SELECT user_id, status, course_id FROM academy_session ORDER BY user_id`),
  };
}
const pairCount = (rows, userId, clientId) =>
  rows.find((r) => r.userId === userId && r.clientId === clientId)?.n ?? 0;
const scopesOf = (snap, userId, clientId) =>
  snap.consents.find((r) => r.userId === userId && r.clientId === clientId)?.scopes;

const RECEIPT_KEYS = [
  "action",
  "actor",
  "at",
  "failed",
  "failedCodes",
  "matched",
  "narrowed",
  "remaining",
  "result",
  "script",
];
/** Every mode prints counts only: the fixed key set, and no id or scope anywhere in the line. */
function assertCountsOnly(stdout, ids) {
  assert.deepEqual(Object.keys(JSON.parse(stdout)).sort(), RECEIPT_KEYS, "counts only");
  for (const leak of [...ids, "academy:", "progress.read", "offline_access"]) {
    assert.equal(stdout.includes(leak), false, `the output names no id or scope (${leak})`);
  }
}
/** Rows the applied run should narrow, counted the way an operator would, independent of the module. */
async function practiceRowCount() {
  const { rows } = await authPool.query(
    `SELECT count(*)::int n FROM "oauthConsent" WHERE scopes ?| $1::text[]`,
    [PRACTICE],
  );
  return rows[0].n;
}

test("T5 revoke-practice: without --apply it is a dry run that counts and changes nothing", opt, async () => {
  const learner = await user();
  await consent(learner, "rp-d", ["academy:progress.read", "offline_access", ...PRACTICE]);
  await tokens(learner, "rp-d", ["academy:progress.read", "offline_access", "academy:practice.read"]);
  await learnerData(learner);
  const expected = await practiceRowCount();
  assert.ok(expected >= 1);
  const before = await snapshot();

  const noActor = await cli(["revoke-practice"]);
  assert.equal(noActor.code, 1);
  assert.deepEqual(await snapshot(), before, "no actor: nothing written");

  const dry = await cli(["revoke-practice", "--actor=ops-test"]);
  assert.equal(dry.code, 0, dry.stderr);
  const dryBody = JSON.parse(dry.stdout);
  assert.equal(dryBody.result, "dry_run");
  assert.deepEqual(
    [dryBody.matched, dryBody.narrowed, dryBody.failed, dryBody.failedCodes, dryBody.remaining],
    [expected, 0, 0, [], expected],
  );
  assertCountsOnly(dry.stdout, [learner, "rp-d"]);
  assert.deepEqual(await snapshot(), before, "a dry run changes nothing");
});

test(
  "T5 revoke-practice --apply: only the practice scopes go and that pair's tokens with them; a rerun finds none",
  opt,
  async () => {
    const learner = await user();
    const other = await user();
    await consent(learner, "rp-a", ["academy:progress.read", "offline_access", ...PRACTICE]);
    await tokens(learner, "rp-a", ["academy:progress.read", "offline_access", "academy:practice.read"]);
    await consent(other, "rp-b", ["academy:progress.read", "offline_access"]);
    await tokens(other, "rp-b", ["academy:progress.read", "offline_access"]);
    await learnerData(learner);
    await learnerData(other);
    const expected = await practiceRowCount();
    assert.ok(expected >= 1);
    const before = await snapshot();
    assert.equal(pairCount(before.access, learner, "rp-a"), 1);
    assert.equal(pairCount(before.refresh, learner, "rp-a"), 1);

    const run = await cli(["revoke-practice", "--actor=ops-test", "--apply"]);
    assert.equal(run.code, 0, run.stderr);
    const body = JSON.parse(run.stdout);
    assert.equal(body.result, "done");
    assert.deepEqual(
      [body.matched, body.narrowed, body.failed, body.failedCodes, body.remaining],
      [expected, expected, 0, [], 0],
    );
    assertCountsOnly(run.stdout, [learner, other, "rp-a", "rp-b"]);

    const after1 = await snapshot();
    assert.deepEqual(
      scopesOf(after1, learner, "rp-a"),
      ["academy:progress.read", "offline_access"],
      "only the practice scopes are removed; progress.read survives",
    );
    assert.equal(
      pairCount(after1.access, learner, "rp-a"),
      0,
      "the narrowing trigger revoked the access token",
    );
    assert.equal(pairCount(after1.refresh, learner, "rp-a"), 0, "and the refresh token");
    assert.equal(pairCount(after1.grants, learner, "rp-a"), 0, "and the grant");
    // The baseline-only pair, its tokens, and every attempt and session are untouched.
    assert.deepEqual(scopesOf(after1, other, "rp-b"), scopesOf(before, other, "rp-b"));
    assert.equal(pairCount(after1.access, other, "rp-b"), 1);
    assert.equal(pairCount(after1.refresh, other, "rp-b"), 1);
    assert.equal(pairCount(after1.grants, other, "rp-b"), 1);
    assert.deepEqual(after1.attempts, before.attempts);
    assert.deepEqual(after1.sessions, before.sessions);

    const again = await cli(["revoke-practice", "--actor=ops-test", "--apply"]);
    assert.equal(again.code, 0, again.stderr);
    const againBody = JSON.parse(again.stdout);
    assert.deepEqual(
      [againBody.matched, againBody.narrowed, againBody.failed, againBody.remaining, againBody.result],
      [0, 0, 0, 0, "done"],
      "a rerun finds none",
    );
    assertCountsOnly(again.stdout, [learner, other, "rp-a", "rp-b"]);
    assert.deepEqual(await snapshot(), after1, "a rerun changes nothing");
  },
);

test(
  "revoke-practice --apply: a row it cannot narrow leaves the run incomplete, exit 3, with the SQLSTATE and no id",
  opt,
  async () => {
    const learner = await user();
    await consent(learner, "rp-e", ["academy:progress.read", ...PRACTICE]);
    // Hold the pair lock the command takes, and give the command a lock_timeout: its UPDATE fails with 55P03,
    // which is not retryable.
    const holder = await authPool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT academy_oauth_lock_pair($1, $2)", [learner, "rp-e"]);
      const run = await cli(["revoke-practice", "--actor=ops-test", "--apply"], {
        PGOPTIONS: "-c lock_timeout=300",
      });
      assert.equal(run.code, 3, `incomplete exits 3: ${run.stdout} ${run.stderr}`);
      const body = JSON.parse(run.stdout);
      assert.equal(body.result, "incomplete");
      assert.ok(body.failed >= 1, "the locked row failed");
      assert.ok(body.remaining >= 1, "and still holds a practice scope");
      assert.deepEqual(body.failedCodes, ["55P03"], "the cause is the SQLSTATE");
      assertCountsOnly(run.stdout, [learner, "rp-e"]);
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
    // Released, the rerun completes.
    const rerun = await cli(["revoke-practice", "--actor=ops-test", "--apply"]);
    assert.equal(rerun.code, 0, rerun.stderr);
    assert.equal(JSON.parse(rerun.stdout).remaining, 0);
  },
);

test(
  "revoke-practice: a practice-scoped row the matcher cannot handle counts as remaining, never as clean",
  opt,
  async () => {
    // A consent row with no user: the matcher skips it (no pair to lock), so it must keep the run incomplete.
    await consent(null, "rp-f", ["academy:progress.read", "academy:practice.write"]);
    try {
      const run = await cli(["revoke-practice", "--actor=ops-test", "--apply"]);
      assert.equal(run.code, 3, run.stdout);
      const body = JSON.parse(run.stdout);
      assert.equal(body.result, "incomplete");
      assert.equal(body.failed, 0);
      assert.equal(body.remaining, 1, "the unhandled row is counted");
      const dry = JSON.parse((await cli(["revoke-practice", "--actor=ops-test"])).stdout);
      assert.equal(dry.matched, 0);
      assert.equal(dry.remaining, 1, "the dry run reports it too");
    } finally {
      await authPool.query(`DELETE FROM "oauthConsent" WHERE "clientId" = 'rp-f' AND "userId" IS NULL`);
    }
  },
);

test(
  "revoke-practice takes only its own options: no --dry-run, no option of another command",
  opt,
  async () => {
    const learner = await user();
    await consent(learner, "rp-c", ["academy:progress.read", "academy:practice.read"]);
    const before = await snapshot();
    for (const args of [
      ["revoke-practice", "--actor=ops-test", "--apply", "--client-id=x"],
      ["revoke-practice", "--actor=ops-test", "--apply", "--dry-run"],
      ["revoke-practice", "--actor=ops-test", "--apply=yes"],
      ["revoke-practice", "--actor=bad actor!", "--apply"],
      ["disable", "--actor=ops-test", "--apply"],
    ]) {
      assert.equal((await cli(args)).code, 1, args.join(" "));
    }
    assert.deepEqual(await snapshot(), before, "a refused invocation writes nothing");
  },
);
