/**
 * The write tools of /mcp/me in the application itself (issue #746, PR5): server/app.mjs booted with the pilot's values
 * as a deployment would set them, so what is shown here is the wiring (flags, receipt key, consent lock, the list and
 * the bank) and T8's revocation through the provider's own POST /api/auth/oauth2/revoke, which a ChatGPT disconnect
 * calls. Synthetic questions under the pilot's course id; the list names them by their real digests.
 *
 * The window opens today and W is today, so nothing here needs another clock than the real one.
 */
import "./helpers/client-dist-fixture.mjs";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { PILOT_COURSE, disclosureDigest } from "../shared/mcp-pilot-allowlist.mjs";
import { bootPilotAllowlist } from "../server/academy/session/content-gate.mjs";
import { FIXTURE_CATALOG, writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { settle } from "./helpers/session-locks.mjs";
import { syntheticBundle } from "./session-app/synthetic-bank.mjs";
import { ERAS } from "./session-app/eras.mjs";
import { succeeded } from "./helpers/session-result.mjs";

const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
const PILOT = randomUUID();
const TODAY = new Date().toISOString().slice(0, 10);
const bundle = syntheticBundle().map((q) => ({ ...q, course_id: PILOT_COURSE }));
const catalog = [{ ...FIXTURE_CATALOG[0], id: PILOT_COURSE, publishedQuestionCount: bundle.length }];
const generated = writeGeneratedFixture({ bundle, catalog });
const listDir = mkdtempSync(join(tmpdir(), "academy-write-list-"));
const listFile = join(listDir, "mcp-pilot-allowlist.yaml");
writeFileSync(
  listFile,
  `schema_version: 1\ncourse: ${PILOT_COURSE}\nquestions:\n${bundle
    .map((q) => `  - id: ${q.id}\n    disclosure: ${disclosureDigest(q)}\n`)
    .join("")}`,
);
Object.assign(process.env, {
  ACADEMY_MCP: "on",
  ACADEMY_MCP_AUTH: "on",
  ACADEMY_MCP_CIMD: "on",
  ACADEMY_PRACTICE_SCOPES: "on",
  ACADEMY_SESSIONS: "on",
  ACADEMY_MCP_SESSION_READ: "on",
  ACADEMY_MCP_SESSION_WRITE: "on",
  ACADEMY_MCP_PILOT_START: TODAY,
  ACADEMY_MCP_PILOT_WRITE_FROM: TODAY,
  ACADEMY_MCP_PILOT_USER: PILOT,
  ACADEMY_MCP_PILOT_CLIENT: "https://chatgpt.com/oauth/client.json",
  PUBLIC_BASE_URL: "http://localhost:8080",
  BETTER_AUTH_URL: "http://localhost:8080",
  ACADEMY_MCP_GENERATED_DIR: generated,
});
// The first caller decides the boot list, so this comes before server/auth.mjs is imported.
assert.equal(bootPilotAllowlist({ file: listFile }).state, "loaded");
const { initDb, getAppPool } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");
const { ALL, CHATGPT, ENDPOINT, account, consent, issue, pausedAt } =
  await import("./helpers/mcp-write-fixture.mjs");
const { cimdTransport } = await import("../server/academy/cimd.mjs");
// The provider may read the client's metadata document again: it gets a made-up one, and nothing leaves the process.
cimdTransport.fetch = async (/** @type {any} */ input) =>
  Response.json({
    client_id: String(input),
    client_name: "Synthetic client",
    redirect_uris: ["http://127.0.0.1:9/cb"],
    token_endpoint_auth_method: "none",
  });

/** The test's own connections: the application's pools are left to the application. */
const probe = db.skip ? undefined : new pg.Pool({ connectionString: db.url, max: 3 });
after(async () => {
  await probe?.end();
  await authPool.end().catch(() => {});
  await getAppPool()
    ?.end?.()
    .catch(() => {});
  await db.drop();
  for (const dir of [generated, listDir]) rmSync(dir, { recursive: true, force: true });
});
const opt = { skip: db.skip ?? false, timeout: 60_000 };

const call = (/** @type {any} */ c, /** @type {string} */ name, /** @type {any} */ args) =>
  c.callTool({ name, arguments: args });
const submitArgs = (/** @type {any} */ r) => {
  const s = r.structuredContent.snapshot;
  return {
    sessionId: s.sessionId,
    expectedSessionVersion: s.sessionVersion,
    questionId: s.currentItem.questionId,
    questionRevision: s.currentItem.questionRevision,
    action: "answer",
    optionId: "a",
    idempotencyKey: randomUUID(),
    viewReceipt: r._meta["ai.mctl.academy/viewReceipt"],
  };
};

// Controls for the whole file: ACADEMY_MCP_SESSION_WRITE unset: no write tool is then listed. `allowDiscovered: false`
// in mcp-practice.mjs: the start is then invalid_token, since the client is a CIMD-discovered one, as the pilot's is.
test(
  "the application serves the write tools to the pilot pair, and a token revoked mid-write records nothing",
  opt,
  async () => {
    const pool = /** @type {pg.Pool} */ (probe);
    await account(pool, PILOT);
    await consent(pool, PILOT);
    const bearer = await issue(pool, PILOT);
    const client = await ERAS.legacy(app, ENDPOINT, bearer);
    const listed = (await client.listTools()).tools.map((/** @type {any} */ t) => t.name);
    for (const name of ["academy_start_session", "academy_submit_answer", "academy_finish_session"])
      assert.ok(listed.includes(name), `${name} in ${listed}`);

    const started = await call(client, "academy_start_session", {
      courseId: PILOT_COURSE,
      idempotencyKey: randomUUID(),
      size: 3,
    });
    assert.ok(succeeded(started), JSON.stringify(started));
    const first = await call(client, "academy_submit_answer", submitArgs(started));
    assert.ok(succeeded(first), JSON.stringify(first));
    assert.equal(first.structuredContent.replayed, false);

    // The submit is inside its transaction, past its bearer check, when the client revokes the access token through the
    // provider. The pause is in the service's connection and not behind a held lock, so no lock_timeout runs while the
    // provider answers.
    // Control: skip the token re-read (createWriteAuthorizer in mcp-write-tools.mjs); the answer is then recorded.
    const appPool = /** @type {any} */ (getAppPool());
    const connect = appPool.connect;
    let revocations = 0;
    appPool.connect = async (/** @type {any[]} */ ...args) => {
      const lent = await connect.apply(appPool, args);
      // pool.query() borrows with a callback; the service's transactions do not.
      if (args.length > 0) return lent;
      return pausedAt(lent, "academy_oauth_lock_consent", async () => {
        revocations += 1;
        const revoked = await app.request("/api/auth/oauth2/revoke", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "cf-connecting-ip": "203.0.113.77",
          },
          body: new URLSearchParams({ token: bearer, client_id: CHATGPT, token_type_hint: "access_token" }),
        });
        assert.equal(revoked.status, 200, await revoked.text());
      });
    };
    let value;
    try {
      value = await call(client, "academy_submit_answer", submitArgs(first));
    } finally {
      appPool.connect = connect;
    }
    assert.equal(revocations, 1, "revoked inside the write transaction");
    assert.deepEqual(value.structuredContent, { error: { code: "invalid_token" } });

    const { rows: attempts } = await pool.query(
      `SELECT count(*)::int AS n FROM attempts WHERE user_id = $1`,
      [PILOT],
    );
    assert.equal(attempts[0].n, 1, "only the answer before the revocation");
    const { rows: consents } = await pool.query(`SELECT scopes FROM "oauthConsent" WHERE "userId" = $1`, [
      PILOT,
    ]);
    assert.deepEqual(consents, [{ scopes: ALL }], "the consent is intact");
    const next = await settle(call(client, "academy_submit_answer", submitArgs(first)));
    assert.match(String(next.error), /401|invalid_token|unauthorized/i);
  },
);
