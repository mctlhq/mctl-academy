import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";

// The scope floor of issue #746: `oauth-client.mjs revoke-practice` revokes exactly the pairs whose consent names a
// practice scope, reports counts only, and leaves every other consent and every session alone. Synthetic data.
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
const cli = (args) =>
  new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { env: process.env }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr }),
    );
  });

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
const consents = async (userId) =>
  (await authPool.query(`SELECT "clientId" FROM "oauthConsent" WHERE "userId" = $1`, [userId])).rows.map(
    (r) => r.clientId,
  );

test(
  "revoke-practice: dry run counts, the real run revokes practice pairs only, and a rerun finds none",
  opt,
  async () => {
    const withPractice = await user();
    const readOnly = await user();
    const baseline = await user();
    await consent(withPractice, "rp-a", [
      "academy:progress.read",
      "academy:practice.read",
      "academy:practice.write",
    ]);
    await consent(readOnly, "rp-b", ["academy:progress.read", "academy:practice.read", "offline_access"]);
    await consent(baseline, "rp-c", ["academy:progress.read", "offline_access"]);
    await consent(baseline, "rp-d", ["academy:practice.write"]);

    const noActor = await cli(["revoke-practice"]);
    assert.equal(noActor.code, 1);
    assert.deepEqual(await consents(withPractice), ["rp-a"]);

    const dry = await cli(["revoke-practice", "--actor=ops-test", "--dry-run"]);
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal(JSON.parse(dry.stdout).result, "dry_run");
    assert.equal(JSON.parse(dry.stdout).pairs, 3, dry.stdout);
    assert.deepEqual(await consents(withPractice), ["rp-a"], "a dry run changes nothing");

    const run = await cli(["revoke-practice", "--actor=ops-test"]);
    assert.equal(run.code, 0, run.stderr);
    const body = JSON.parse(run.stdout);
    assert.equal(body.result, "done");
    assert.deepEqual([body.pairs, body.revoked, body.failed, body.remaining], [3, 3, 0, 0]);
    for (const leak of [withPractice, readOnly, baseline, "rp-a", "rp-b", "rp-d", "academy:practice"]) {
      assert.equal(run.stdout.includes(leak), false, "counts only");
    }
    assert.deepEqual(await consents(withPractice), []);
    assert.deepEqual(await consents(readOnly), []);
    assert.deepEqual(await consents(baseline), ["rp-c"], "a baseline-only consent is untouched");
    const again = JSON.parse((await cli(["revoke-practice", "--actor=ops-test"])).stdout);
    assert.deepEqual([again.pairs, again.revoked, again.remaining, again.result], [0, 0, 0, "done"]);
  },
);

test(
  "revoke-practice is not valid with another command's options, and is no accident of `disable`",
  opt,
  async () => {
    assert.equal((await cli(["revoke-practice", "--actor=ops-test", "--client-id=x"])).code, 1);
    assert.equal((await cli(["disable", "--actor=ops-test", "--dry-run"])).code, 1);
  },
);
