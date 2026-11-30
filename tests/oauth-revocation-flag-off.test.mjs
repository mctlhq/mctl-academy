import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// W1b task 11 (#656), R24: with both flags off the new trigger on `verification`,
// which every sign-in writes, changes nothing for rows that are not codes.
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
delete process.env.ACADEMY_MCP;
delete process.env.ACADEMY_MCP_AUTH;
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
// The github provider registers only when both are set; never used against GitHub.
process.env.GITHUB_CLIENT_ID ||= "ci-dummy-client-id";
process.env.GITHUB_CLIENT_SECRET ||= "ci-dummy-client-secret";

const { initDb } = await import("../server/db.mjs");
if (!db.skip) await initDb();
const { authPool } = await import("../server/auth.mjs");
const { app } = await import("../server/app.mjs");

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false };
const CODE_PREFIX = '{"type":"authorization_code",';
const grants = async () =>
  (await authPool.query(`select count(*)::int n from academy_oauth_grant`)).rows[0].n;
const verificationIds = async () =>
  new Set((await authPool.query(`select id from verification`)).rows.map((r) => r.id));

test("R24 flags off: sign-in state is stored as before, whatever the client put in it", opt, async () => {
  let ip = 0;
  let forged = 0;
  /** @type {[string, object | undefined][]} */
  const cases = [
    ["plain", undefined],
    ["NUL in additionalData", { note: "\u0000" }],
    ["forged code prefix", { type: "authorization_code" }],
    ["forged code prefix with NUL", { type: "authorization_code", note: "\u0000" }],
  ];
  for (const [name, additionalData] of cases) {
    const before = await verificationIds();
    const res = await app.request("/api/auth/sign-in/social", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Origin: "http://localhost:8080",
        "cf-connecting-ip": `203.0.113.${++ip}`,
      },
      body: JSON.stringify({ provider: "github", callbackURL: "/", additionalData }),
    });
    assert.equal(res.status, 200, `${name}: ${await res.clone().text()}`);
    assert.match((await res.json()).url, /^https:\/\/github\.com\/login\/oauth\/authorize/, name);
    const { rows } = await authPool.query(`select id, identifier, value from verification`);
    const added = rows.filter((r) => !before.has(r.id));
    assert.equal(added.length, 1, `${name}: one state row`);
    if (added[0].value.startsWith(CODE_PREFIX)) forged += 1;
  }
  assert.equal(forged, 2, "both forged values really start with the code prefix");
  assert.equal(await grants(), 0);
});

test("R24 flags off: other verification rows are stored untouched", opt, async () => {
  const code = () => randomBytes(32).toString("base64url");
  const rows = [
    ["state:plain", "plain text"],
    [`${"s".repeat(42)}:`, `${CODE_PREFIX}"x":1}`],
    [code(), "not json {"],
    [code(), '{"type":"other"}'],
    [code(), '{"callbackURL":"/","type":"authorization_code"}'],
    [`x${code()}`, `${CODE_PREFIX}"x":1}`],
    ["short", `${CODE_PREFIX}`],
  ];
  for (const [identifier, value] of rows) {
    const id = randomUUID();
    await authPool.query(
      `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
       values ($1, $2, $3, now() + interval '1 min', now(), now())`,
      [id, identifier, value],
    );
    const stored = await authPool.query(`select identifier, value from verification where id = $1`, [id]);
    assert.deepEqual(stored.rows, [{ identifier, value }]);
  }
  assert.equal(await grants(), 0);
});
