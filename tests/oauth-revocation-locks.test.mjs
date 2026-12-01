import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";
import "./helpers/client-dist-fixture.mjs";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// W1b task 11 (#656), R22: lock order. The first operation is paused by a
// test-only trigger that waits on an advisory lock; the second one must then be
// seen waiting on a lock before the first is released, so a run in which the two
// never contend fails. Every wait is bounded.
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
const { app } = await import("../server/app.mjs");
const { createConnectionsRouter } = await import("../server/routes/account-connections.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { BASE, makeFlow } = await import("./helpers/mcp-oauth-flow.mjs");
const flow = makeFlow({ app, authPool });

const HOLD_KEY = 656;
const TIMEOUTS = { statement_timeout: 10_000, lock_timeout: 10_000, connectionTimeoutMillis: 10_000 };

if (!db.skip) {
  await authPool.query(`
    create function test_hold() returns trigger language plpgsql as $f$
    begin
      if current_setting('test.hold', true) = '1' then perform pg_advisory_xact_lock(${HOLD_KEY}); end if;
      if TG_OP = 'DELETE' then return OLD; end if;
      return NEW;
    end $f$`);
}

after(async () => {
  await authPool.end().catch(() => {});
  await db.drop();
});

const opt = { skip: db.skip ?? false, timeout: 120_000 };
const SCOPES = '["academy:progress.read","offline_access"]';

let seq = 0;
/** A learner with a consent, a grant, a refresh row and a session-bound access row. */
async function seed() {
  const n = seq++;
  const u = await authedUser({ githubLogin: `l${n}` });
  const clientId = `l${n}-client`;
  await flow.createClient(clientId);
  const sessionId = (await authPool.query(`select id from "session" where "userId" = $1`, [u.userId])).rows[0]
    .id;
  const s = { ...u, clientId, sessionId, codeId: newCodeId(), newCodeId: newCodeId() };
  await authPool.query(
    `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
     values ($1, $2, $3, $4, now(), now(), ${FENCE_SQL})`,
    [randomUUID(), clientId, u.userId, SCOPES],
  );
  await authPool.query(...codeInsert(s, s.codeId));
  const refresh = tokenInsert(s, "oauthRefreshToken");
  await authPool.query(...refresh);
  await authPool.query(...tokenInsert(s, "oauthAccessToken"));
  await authPool.query(`update "oauthAccessToken" set "refreshId" = $1 where "userId" = $2`, [
    refresh[1][0],
    u.userId,
  ]);
  return s;
}
const newCodeId = () => randomBytes(32).toString("base64url");
/** @returns {[string, string[]]} */
function codeInsert(s, codeId) {
  const value = JSON.stringify({
    type: "authorization_code",
    query: { client_id: s.clientId, scope: "academy:progress.read" },
    userId: s.userId,
    sessionId: s.sessionId,
  });
  return [
    // Stamped as its own statement starts, like a request that begins here.
    `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
     values ($1, $1, rtrim($2, '}') || ',"academy_fence":"' || ${FENCE_SQL} || '"}', now() + interval '1 hour', now(), now())`,
    [codeId, value],
  ];
}
/** @returns {[string, string[]]} */
function tokenInsert(s, table) {
  const id = randomUUID();
  return [
    `insert into "${table}" (id, token, "clientId", "sessionId", "userId", "authorizationCodeId", scopes,
       "expiresAt", "createdAt") values ($1, $1, $2, $3, $4, $5, $6, now() + interval '1 hour', now())`,
    [id, s.clientId, s.sessionId, s.userId, s.codeId, SCOPES],
  ];
}

const pair = (s) => [s.userId, s.clientId];
/** The statements of each operation; the account deletion is the route's own statement. */
const OPS = {
  "access insert": (s) => [tokenInsert(s, "oauthAccessToken")],
  "refresh insert": (s) => [tokenInsert(s, "oauthRefreshToken")],
  "code insert": (s) => [codeInsert(s, s.newCodeId)],
  "account deletion": (s) => [[`delete from "user" where id = $1`, [s.userId]]],
  "client deletion": (s) => [[`delete from "oauthClient" where "clientId" = $1`, [s.clientId]]],
  narrowing: (s) => [
    [
      `update "oauthConsent" set scopes = '["offline_access"]' where "userId" = $1 and "clientId" = $2`,
      pair(s),
    ],
  ],
  "consent delete": (s) => [[`delete from "oauthConsent" where "userId" = $1 and "clientId" = $2`, pair(s)]],
  "sign-out (session delete)": (s) => [[`delete from "session" where id = $1`, [s.sessionId]]],
  "refresh-family delete": (s) => [
    [`delete from "oauthRefreshToken" where "userId" = $1 and "clientId" = $2`, pair(s)],
  ],
  "code-replay delete": (s) => [
    [`delete from "oauthRefreshToken" where "authorizationCodeId" = $1`, [s.codeId]],
  ],
};

const connect = async (name) => {
  const c = new pg.Client({ connectionString: db.url, application_name: name, ...TIMEOUTS });
  await c.connect();
  return c;
};
async function runStatements(client, statements) {
  try {
    for (const [text, params] of statements) await client.query(text, params);
    return "ok";
  } catch (err) {
    return err.code ?? err.message;
  }
}
/** The second operation on its own named connection; resolves "ok" or the SQLSTATE. */
async function secondOperation(name, s) {
  if (name === "revoke") {
    // The real route, with its retry disabled so a deadlock stays visible.
    const pool = new pg.Pool({ connectionString: db.url, application_name: "r22-b", max: 1, ...TIMEOUTS });
    let sqlstate = null;
    const router = new Hono().route(
      "/",
      createConnectionsRouter({
        revokeRetries: 0,
        getSession: async () => ({ user: { id: s.userId } }),
        pool: {
          connect: async () => {
            const c = await pool.connect();
            const real = c.query.bind(c);
            return {
              query: (/** @type {string} */ text, /** @type {any[]} */ params) =>
                real(text, params).catch((/** @type {any} */ err) => {
                  sqlstate ??= err.code;
                  throw err;
                }),
              release: (err) => c.release(err),
            };
          },
        },
      }),
    );
    try {
      const res = await router.request(`/${s.clientId}`, { method: "DELETE", headers: { Origin: BASE } });
      return res.status === 204 ? "ok" : (sqlstate ?? `HTTP ${res.status}`);
    } finally {
      await pool.end();
    }
  }
  if (name === "real sign-out") {
    const res = await app.request("/api/auth/sign-out", {
      method: "POST",
      headers: { Cookie: s.cookie, Origin: BASE, "content-type": "application/json" },
      body: "{}",
    });
    return res.status === 200 ? "ok" : `HTTP ${res.status}`;
  }
  const client = await connect("r22-b");
  try {
    return await runStatements(client, OPS[name](s));
  } finally {
    await client.end();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Polls until `application` shows a matching wait or `done()`; bounded to five seconds. */
async function waitsFor(observer, application, matches, done) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !done()) {
    const { rows } = await observer.query(
      `select wait_event_type, wait_event from pg_stat_activity
        where datname = current_database() and application_name = $1`,
      [application],
    );
    if (rows.some(matches)) return true;
    await sleep(10);
  }
  return false;
}

const INVARIANTS = `
  select
   (select count(*) from "oauthAccessToken" t where t."userId" = $1 and not exists
      (select 1 from academy_oauth_grant g where g.code_id = t."authorizationCodeId"))::int "access without grant",
   (select count(*) from "oauthRefreshToken" t where t."userId" = $1 and not exists
      (select 1 from academy_oauth_grant g where g.code_id = t."authorizationCodeId"))::int "refresh without grant",
   (select count(*) from academy_oauth_grant g where g."userId" = $1 and not exists
      (select 1 from "oauthConsent" k where k."userId" = g."userId" and k."clientId" = g."clientId"))::int
      "grant without consent",
   (select count(*) from verification v where v.identifier = any($2) and not exists
      (select 1 from academy_oauth_grant g where g.code_id = v.identifier))::int "code without grant",
   (select count(*) from "oauthAccessToken" t where t."sessionId" = $3 and not exists
      (select 1 from "session" x where x.id = t."sessionId"))::int "token naming a deleted session",
   (select count(*) from "oauthRefreshToken" t where t."sessionId" = $3 and not exists
      (select 1 from "session" x where x.id = t."sessionId"))::int "refresh naming a deleted session"`;

/**
 * Runs `first`, paused by a trigger on `table` (`event`; `zz_` fires after the
 * guard's own BEFORE triggers, `aa_` before the cascade's), then `second`.
 */
async function interleave({ first, table, event, trigger = "aa_hold", second, contend = true }) {
  const s = await seed();
  const observer = await connect("r22-observer");
  const a = await connect("r22-a");
  /** @type {any} */
  let outcome;
  try {
    await observer.query(
      `create trigger ${trigger} ${event} on "${table}" for each row execute function test_hold()`,
    );
    await observer.query(`select pg_advisory_lock(${HOLD_KEY})`);
    await a.query("set test.hold = '1'");
    let aDone = false;
    const pa = runStatements(a, OPS[first](s)).finally(() => (aDone = true));
    let pb;
    try {
      const held = await waitsFor(
        observer,
        "r22-a",
        (w) => w.wait_event === "advisory",
        () => aDone,
      );
      let bDone = false;
      let contended = false;
      if (held) {
        pb = secondOperation(second, s).finally(() => (bDone = true));
        if (contend)
          contended = await waitsFor(
            observer,
            "r22-b",
            (w) => w.wait_event_type === "Lock",
            () => bDone,
          );
        else await pb;
      }
      outcome = { held, contended };
    } finally {
      await observer.query(`select pg_advisory_unlock(${HOLD_KEY})`);
    }
    outcome.first = await pa;
    outcome.second = pb ? await pb : "not run";
    const { rows } = await observer.query(INVARIANTS, [s.userId, [s.codeId, s.newCodeId], s.sessionId]);
    outcome.broken = Object.entries(rows[0])
      .filter(([, n]) => n > 0)
      .map(([k]) => k);
  } finally {
    await observer.query(`drop trigger if exists ${trigger} on "${table}"`);
    await a.end();
    await observer.end();
  }
  return { case: `${first} held at ${table} ${event} vs ${second}`, ...outcome };
}

/** Runs every case and compares them at once, so a failure shows each SQLSTATE. */
async function expectClean(cases) {
  const got = [];
  for (const c of cases) got.push(await interleave(c));
  const want = got.map((g, i) => ({
    case: g.case,
    held: true,
    contended: cases[i].contend ?? true,
    first: "ok",
    second: "ok",
    broken: [],
  }));
  // The message names every outcome, including the SQLSTATE, of each failed case.
  const failed = got.filter((g, i) => JSON.stringify(g) !== JSON.stringify(want[i]));
  assert.deepEqual(got, want, `failed cases: ${JSON.stringify(failed)}`);
}

const heldInsert = (first, second) => ({
  first,
  second,
  table: {
    "access insert": "oauthAccessToken",
    "refresh insert": "oauthRefreshToken",
    "code insert": "verification",
  }[first],
  event: "BEFORE INSERT",
  trigger: "zz_hold",
});
const INSERTS = ["access insert", "refresh insert", "code insert"];

test("R22a account deletion against an insert held after the guard took its locks", opt, () =>
  expectClean(INSERTS.map((i) => heldInsert(i, "account deletion"))),
);

test("R22a revoke and narrowing wait for an insert held after the guard took its locks", opt, () =>
  expectClean(["revoke", "narrowing"].flatMap((op) => INSERTS.map((i) => heldInsert(i, op)))),
);

test("R22b client deletion against an insert held after the guard took its locks", opt, () =>
  expectClean(INSERTS.map((i) => heldInsert(i, "client deletion"))),
);

test("R22c a consent removal held in its cascade against account deletion, and both deletions", opt, () =>
  expectClean([
    { first: "narrowing", table: "oauthConsent", event: "AFTER UPDATE", second: "account deletion" },
    { first: "consent delete", table: "oauthConsent", event: "AFTER DELETE", second: "account deletion" },
    {
      first: "account deletion",
      table: "oauthRefreshToken",
      event: "BEFORE DELETE",
      second: "client deletion",
    },
    {
      first: "client deletion",
      table: "oauthRefreshToken",
      event: "BEFORE DELETE",
      second: "account deletion",
    },
  ]),
);

test("R22d revoke and narrowing against held sign-out, family delete and code-replay delete", opt, () =>
  expectClean(
    ["revoke", "narrowing"].flatMap((second) => [
      { first: "sign-out (session delete)", table: "oauthRefreshToken", event: "BEFORE UPDATE", second },
      { first: "refresh-family delete", table: "oauthRefreshToken", event: "BEFORE DELETE", second },
      { first: "code-replay delete", table: "oauthRefreshToken", event: "BEFORE DELETE", second },
    ]),
  ),
);

// Behaviour check only: sign-out is not expected to block on a held insert.
test("R22e sign-out while a token insert is held succeeds and no token names the session", opt, async () => {
  const got = [];
  for (const insert of ["access insert", "refresh insert"]) {
    got.push(await interleave({ ...heldInsert(insert, "real sign-out"), contend: false }));
  }
  for (const g of got) {
    assert.equal(g.held, true, g.case);
    assert.equal(g.second, "ok", g.case);
    assert.deepEqual(g.broken, [], g.case);
  }
});
