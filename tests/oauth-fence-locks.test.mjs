import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { createConnectionsRouter } from "../server/routes/account-connections.mjs";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";

// #661: every ordered pair of operations on one (user, client) pair, the first
// held at each of its statement boundaries and trigger points while the second
// runs. Both stamps are taken before either starts, so each is stale for the
// other's change. Asserts: no deadlock, no lock timeout, revocations never
// fail, nothing stale survives a revocation.
const db = await createThrowawayDb();
const opt = { skip: db.skip ?? false, timeout: 1_800_000 };
const HOLD_KEY = 661;
let observer, A, B;
const connect = async (name) => {
  const c = new pg.Client({
    connectionString: db.url,
    application_name: name,
    statement_timeout: 20_000,
    lock_timeout: 15_000,
  });
  await c.connect();
  return c;
};

before(async () => {
  if (db.skip) return;
  await migrateMain(db.url, "up");
  observer = await connect("f-observer");
  A = await connect("f-a");
  B = await connect("f-b");
  await observer.query(`create function test_hold() returns trigger language plpgsql as $f$
    begin
      if current_setting('test.hold', true) = '1' then
        perform pg_advisory_xact_lock_shared(${HOLD_KEY});
      end if;
      if tg_op = 'DELETE' then return old; end if;
      return new;
    end $f$`);
});
after(async () => {
  for (const c of [observer, A, B]) await c?.end();
  await db.drop();
});

const q = (text, params) => observer.query(text, params);
const stamp = async () =>
  (await q(`select gen_random_uuid() || '/' || pg_current_snapshot()::text s`)).rows[0].s;
const SCOPES = JSON.stringify(["academy:progress.read", "offline_access"]);
const NARROW = JSON.stringify(["academy:progress.read"]);

/**
 * "granted": a consent, a code, a refresh and an access row (the access row names
 * no refresh row). "unconsented": nothing for the pair. "duplicated": as granted,
 * with two consent rows of the pair.
 */
async function seed(kind) {
  const s = {
    userId: randomUUID(),
    clientId: `c-${randomUUID()}`,
    sessionId: randomUUID(),
    codeId: randomBytes(32).toString("base64url"),
    newCodeId: randomBytes(32).toString("base64url"),
    kind,
  };
  await q(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [s.userId],
  );
  await q(
    `insert into "session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt") values ($1, $2, $1, now() + interval '1 day', now(), now())`,
    [s.sessionId, s.userId],
  );
  await q(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "requirePKCE") values ($1, $1, '[]', 'none', true)`,
    [s.clientId],
  );
  if (kind !== "unconsented") {
    // Two rows of one pair (left by parallel first submissions before this
    // migration), stored in the opposite order to their ids.
    s.rowIds = kind === "duplicated" ? [`z-${randomUUID()}`, `a-${randomUUID()}`] : [randomUUID()];
    for (const id of s.rowIds) await run(q, consentInsert(s, await stamp(), id));
    await run(q, OPS["code insert"]({ ...s, newCodeId: s.codeId }, await stamp()));
    await run(q, OPS["refresh insert"](s));
    await run(q, OPS["access insert"](s));
  }
  return s;
}

const tokenInsert = (table) => (s) => {
  const id = randomUUID();
  return [
    [
      `insert into "${table}" (id, token, "clientId", "sessionId", "userId", "authorizationCodeId", scopes,
         "expiresAt", "createdAt") values ($1, $1, $2, $3, $4, $5, $6, now() + interval '1 hour', now())`,
      [id, s.clientId, s.sessionId, s.userId, s.codeId, SCOPES],
    ],
  ];
};
const pair = (s) => [s.userId, s.clientId];
const consentInsert = (s, st, id = randomUUID()) => [
  [
    `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
     values ($1, $2, $3, $4, now(), now(), $5)`,
    [id, s.clientId, s.userId, SCOPES, st],
  ],
];
// The provider's own update: one row, by id.
const oneRow = (index) => (s, st) => [
  [
    `update "oauthConsent" set scopes = $2, "academyFence" = $3 where id = $1`,
    [s.rowIds?.[index] ?? "none", NARROW, st],
  ],
];
const OPS = {
  "code insert": (s, st) => [
    [
      `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt")
       values ($1, $1, $2, now() + interval '1 hour', now(), now())`,
      [
        s.newCodeId,
        JSON.stringify({
          type: "authorization_code",
          query: { client_id: s.clientId, scope: "academy:progress.read" },
          userId: s.userId,
          sessionId: s.sessionId,
          academy_fence: st,
        }),
      ],
    ],
  ],
  "consent insert": (s, st) => consentInsert(s, st),
  "update row 0": oneRow(0),
  "update row 1": oneRow(1),
  "consent narrow": (s, st) => [
    [
      `update "oauthConsent" set scopes = $3, "academyFence" = $4 where "userId" = $1 and "clientId" = $2`,
      [...pair(s), NARROW, st],
    ],
  ],
  "consent rewrite wide": (s, st) => [
    [
      `update "oauthConsent" set scopes = $3, "updatedAt" = now(), "academyFence" = $4 where "userId" = $1 and "clientId" = $2`,
      [...pair(s), SCOPES, st],
    ],
  ],
  "unstamped narrow": (s) => [
    [`update "oauthConsent" set scopes = $3 where "userId" = $1 and "clientId" = $2`, [...pair(s), NARROW]],
  ],
  "consent delete": (s) => [[`delete from "oauthConsent" where "userId" = $1 and "clientId" = $2`, pair(s)]],
  // The four statements of server/routes/account-connections.mjs revokeOnce.
  "route revoke": (s) => [
    [`select academy_oauth_lock_pair($1, $2)`, pair(s)],
    [`delete from "oauthConsent" where "userId" = $1 and "clientId" = $2`, pair(s)],
    [`select academy_oauth_revoke_pair($1, $2)`, pair(s)],
    [`select academy_oauth_fence_bump($1, $2)`, pair(s)],
  ],
  "account deletion": (s) => [[`delete from "user" where id = $1`, [s.userId]]],
  "client deletion": (s) => [[`delete from "oauthClient" where "clientId" = $1`, [s.clientId]]],
  "sign-out": (s) => [[`delete from "session" where id = $1`, [s.sessionId]]],
  "access insert": tokenInsert("oauthAccessToken"),
  "refresh insert": tokenInsert("oauthRefreshToken"),
  "family delete": (s) => [
    [`delete from "oauthRefreshToken" where "userId" = $1 and "clientId" = $2`, pair(s)],
  ],
  "code-replay delete": (s) => [
    [`delete from "oauthRefreshToken" where "authorizationCodeId" = $1`, [s.codeId]],
  ],
};
const REMOVALS = ["route revoke", "consent delete", "account deletion", "client deletion"];
const MUST_SUCCEED = [...REMOVALS, "sign-out", "unstamped narrow"];
const CONSENT_WRITES = ["consent insert", "consent narrow", "consent rewrite wide"];
const STAMPED = ["code insert", "update row 0", "update row 1", ...CONSENT_WRITES];
// Operations that exist for one seed only. A stamped write of several rows is
// not an application path: the provider updates one row by id.
const applies = (kind, op) =>
  kind === "duplicated"
    ? !["consent narrow", "consent rewrite wide"].includes(op)
    : !op.startsWith("update row");
// Statements that lock several rows of a pair without the pair lock, against a
// parent deletion, which locks them in id order (#656).
const BARE_BULK = ["unstamped narrow", "consent delete"];
const PARENT = ["account deletion", "client deletion"];
// Operations that delete a pair's refresh rows and then its access rows.
const REFRESH_THEN_ACCESS = [
  "route revoke",
  "consent delete",
  "consent narrow",
  "update row 0",
  "update row 1",
  "unstamped narrow",
];

/**
 * Known and older than this migration (#656 schema), see
 * docs/mcp-oauth-request-fence.md: a sign-out deadlocks when PostgreSQL's
 * cascade order, the byte order of the internal foreign key trigger names, is
 * the unfavourable one. Returns the operations a sign-out may deadlock with on
 * this database; either side can be the victim.
 */
async function signOutDeadlocks() {
  const { rows } = await q(
    `select t.tgrelid::regclass::text parent, c.conrelid::regclass::text child
       from pg_trigger t join pg_constraint c on c.oid = t.tgconstraint
      where t.tgrelid in ('"user"'::regclass, 'session'::regclass, '"oauthClient"'::regclass)
        and c.confrelid = t.tgrelid and t.tgtype & 8 <> 0
      order by t.tgname collate "C"`,
  );
  const at = (parent, child) => {
    const i = rows.findIndex((r) => r.parent === parent && r.child === child);
    assert.notEqual(i, -1, `no cascade trigger ${parent} -> ${child}`);
    return i;
  };
  const [access, refresh] = ['"oauthAccessToken"', '"oauthRefreshToken"'];
  const sessionFirst = at('"user"', "session") < Math.min(at('"user"', refresh), at('"user"', access));
  const refreshFirst = at("session", refresh) < at("session", access);
  // A client deletion deletes both token tables in its own cascade order.
  const clientAgrees = at('"oauthClient"', refresh) < at('"oauthClient"', access) === refreshFirst;
  return [
    ...(sessionFirst ? [] : ["account deletion"]),
    ...(clientAgrees ? [] : ["client deletion"]),
    ...(refreshFirst ? [] : REFRESH_THEN_ACCESS),
  ];
}

/** "ok", "noop" (a statement meant to write wrote nothing) or the SQLSTATE. */
async function run(query, statements) {
  try {
    let wrote = 0;
    for (const [text, params] of statements) wrote += (await query(text, params)).rowCount ?? 0;
    return wrote === 0 ? "noop" : "ok";
  } catch (err) {
    return err.code ?? err.message;
  }
}

const TRIGGERS = [
  ["oauthConsent", "before insert", "aa_hold"],
  ["oauthConsent", "before insert", "zz_hold"],
  ["oauthConsent", "before update", "aa_hold"],
  ["oauthConsent", "before update", "zz_hold"],
  ["oauthConsent", "after update", "aa_hold"],
  ["oauthConsent", "after update", "zz_hold"],
  ["oauthConsent", "before delete", "aa_hold"],
  ["oauthConsent", "after delete", "aa_hold"],
  ["academy_oauth_pair_fence", "before update", "aa_hold"],
  ["academy_oauth_pair_fence", "after update", "zz_hold"],
  ["academy_oauth_pair_fence", "after delete", "zz_hold"],
  ["academy_oauth_grant", "before insert", "aa_hold"],
  ["academy_oauth_grant", "after delete", "aa_hold"],
  ["oauthRefreshToken", "before delete", "aa_hold"],
  ["user", "before delete", "aa_hold"],
  ["user", "before delete", "zz_hold"],
  ["oauthClient", "before delete", "aa_hold"],
  ["oauthClient", "before delete", "zz_hold"],
  ["verification", "before insert", "aa_hold"],
  ["verification", "before insert", "zz_hold"],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitingOrDone(app, done) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (done()) return false;
    const { rowCount } = await q(
      `select 1 from pg_stat_activity where datname = current_database() and application_name = $1
        and wait_event_type = 'Lock'`,
      [app],
    );
    if (rowCount) return true;
    await sleep(2);
  }
  throw new Error(`${app} neither waited nor finished`);
}
async function transaction(client, statements) {
  await client.query("begin");
  const out = await run((t, p) => client.query(t, p), statements);
  const failed = out !== "ok" && out !== "noop";
  await client.query(failed ? "rollback" : "commit");
  return out;
}

/** Runs A up to the hold point, then B, then the rest of A. */
async function interleave(kind, first, second, hold) {
  const s = await seed(kind);
  const [sa, sb] = [await stamp(), await stamp()];
  const a = OPS[first](s, sa);
  const b = OPS[second]({ ...s, newCodeId: randomBytes(32).toString("base64url") }, sb);
  let outB,
    doneB = false,
    waited = false,
    held = true;
  const startB = () => transaction(B, b).then((o) => ((outB = o), (doneB = true)));
  let pa, pb;
  if (hold.trigger) {
    const [table, event, name] = hold.trigger;
    await q(`create trigger ${name} ${event} on "${table}" for each row execute function test_hold()`);
    await q(`select pg_advisory_lock(${HOLD_KEY})`);
    await A.query("set test.hold = '1'");
    let doneA = false;
    pa = transaction(A, a).finally(() => (doneA = true));
    held = await waitingOrDone("f-a", () => doneA);
    if (held) {
      pb = startB();
      waited = await waitingOrDone("f-b", () => doneB);
    }
    await q(`select pg_advisory_unlock(${HOLD_KEY})`);
    const outA = await pa;
    await pb;
    await A.query("set test.hold = ''");
    await q(`drop trigger ${name} on "${table}"`);
    return held ? { s, outA, outB, waited } : null;
  }
  await A.query("begin");
  let outA = await run((t, p) => A.query(t, p), a.slice(0, hold.after));
  const early = outA !== "ok" && outA !== "noop";
  pb = startB();
  waited = await waitingOrDone("f-b", () => doneB);
  if (!early) {
    const rest = await run((t, p) => A.query(t, p), a.slice(hold.after));
    if (rest !== "ok" && rest !== "noop") outA = rest;
    else if (rest === "ok") outA = "ok";
  }
  await A.query(outA === "ok" || outA === "noop" ? "commit" : "rollback");
  await pb;
  return { s, outA, outB, waited };
}

const STATE = `select
  (select count(*) from "oauthConsent" where "userId" = $1 and "clientId" = $2)::int consents,
  (select count(*) from academy_oauth_grant where "userId" = $1 and "clientId" = $2)::int grants,
  (select count(*) from "oauthAccessToken" where "userId" = $1)::int access,
  (select count(*) from "oauthRefreshToken" where "userId" = $1)::int refresh,
  (select count(*) from academy_oauth_grant g where g."userId" = $1 and not exists
     (select 1 from "oauthConsent" k where k."userId" = g."userId" and k."clientId" = g."clientId"))::int grant_without_consent,
  (select count(*) from "oauthConsent" k where k."userId" = $1 and not exists
     (select 1 from academy_oauth_pair_fence f where f."userId" = k."userId" and f."clientId" = k."clientId"))::int consent_without_fence,
  (select count(*) from verification v where v.value like '{"type":"authorization_code",%'
     and v.value::jsonb ->> 'userId' = $1 and not exists
     (select 1 from academy_oauth_grant g where g.code_id = v.identifier))::int code_without_grant,
  (select count(*) from academy_oauth_pair_fence f where f."userId" = $1 and not exists
     (select 1 from "user" u where u.id = f."userId"))::int fence_of_deleted_user,
  (select count(*) from academy_oauth_grant where "userId" = $1 and code_id <> $3)::int new_grants,
  (select coalesce(max(jsonb_array_length(scopes)), 0) from "oauthConsent" where "userId" = $1)::int widest`;

test(
  "L1 pairwise interleavings: no deadlock, no failed revocation, nothing stale survives",
  opt,
  async () => {
    const results = [];
    const violations = [];
    const known = [];
    const preexisting = [];
    const cascadeOrder = [];
    const signOutMayDeadlock = await signOutDeadlocks();
    for (const kind of ["granted", "unconsented", "duplicated"]) {
      for (const first of Object.keys(OPS).filter((op) => applies(kind, op))) {
        // Only the number of statements is needed here.
        const n = OPS[first]({ userId: "u", clientId: "c" }, "s").length;
        /** @type {{ after?: number, trigger?: string[] }[]} */
        const holds = [
          ...Array.from({ length: n }, (_, i) => ({ after: i + 1 })),
          ...TRIGGERS.map((trigger) => ({ trigger })),
        ];
        const unreached = new Set();
        for (const second of Object.keys(OPS).filter((op) => applies(kind, op))) {
          for (const hold of holds) {
            if (unreached.has(hold)) continue;
            const r = await interleave(kind, first, second, hold);
            if (!r) {
              // The first operation never reaches this trigger, whatever the second is.
              unreached.add(hold);
              continue;
            }
            const { s, outA, outB, waited } = r;
            const st = (await q(STATE, [s.userId, s.clientId, s.codeId])).rows[0];
            const at = hold.trigger ? hold.trigger.join(" ") : `statement ${hold.after}`;
            const row = { kind, first, second, at, outA, outB, waited, ...st };
            results.push(row);
            // Known and older than this migration: see docs/mcp-oauth-request-fence.md.
            const bulkVsParent =
              kind === "duplicated" &&
              [first, second].some((o) => BARE_BULK.includes(o)) &&
              [first, second].some((o) => PARENT.includes(o));
            if (bulkVsParent && [outA, outB].includes("40P01")) {
              preexisting.push(row);
              continue;
            }
            const withSignOut = first === "sign-out" ? second : second === "sign-out" ? first : undefined;
            if (signOutMayDeadlock.includes(withSignOut) && [outA, outB].includes("40P01")) {
              cascadeOrder.push(row);
              continue;
            }
            const bad = (why) => violations.push({ why, ...row });
            for (const o of [outA, outB]) if (["40P01", "55P03", "57014"].includes(o)) bad(o);
            for (const [op, o] of [
              [first, outA],
              [second, outB],
            ]) {
              if (MUST_SUCCEED.includes(op) && !["ok", "noop"].includes(o)) bad(`${op} failed`);
            }
            for (const k of [
              "grant_without_consent",
              "consent_without_fence",
              "code_without_grant",
              "fence_of_deleted_user",
            ]) {
              if (st[k]) bad(k);
            }
            const ops = [first, second];
            // A revocation against a write stamped before it: nothing may remain.
            // A delete that matched no row removed no grant.
            const revoked = [
              [first, outA],
              [second, outB],
            ].some(([op, o]) => REMOVALS.includes(op) && o === "ok");
            if (revoked && ops.some((o) => STAMPED.includes(o))) {
              if (st.consents || st.grants) {
                // Known limit: a bare DELETE that takes no pair lock does not
                // see a consent row being inserted at the same time.
                if (ops.includes("consent delete") && ops.includes("consent insert")) known.push(row);
                else bad("survived a revocation");
              }
            }
            // Two consent changes stamped before each other: at most one lands.
            // Two creations that never saw each other: at most one row.
            if (kind === "unconsented" && ops.every((o) => o === "consent insert") && st.consents > 1) {
              bad("duplicate consent");
            }
            // A narrowing that landed is never undone by a write stamped before it.
            if (ops.includes("consent narrow") && ops.includes("consent rewrite wide")) {
              const narrowed = (first === "consent narrow" ? outA : outB) === "ok";
              if (narrowed && st.consents && st.widest > 1)
                bad("a stale write re-widened a narrowed consent");
            }
          }
        }
      }
    }
    const waits = results.filter((r) => r.waited).length;
    process.stdout.write(
      `# matrix cases=${results.length} waited=${waits} violations=${violations.length} known-bare-delete=${known.length} known-bulk-vs-parent=${preexisting.length} known-sign-out=${cascadeOrder.length}\n`,
    );
    for (const k of new Set(preexisting.map((r) => `${r.first} -> ${r.second}`)))
      process.stdout.write(`# KNOWN bulk-vs-parent ${k}\n`);
    process.stdout.write(`# sign-out may deadlock with: ${signOutMayDeadlock.join(", ") || "nothing"}\n`);
    for (const k of new Set(cascadeOrder.map((r) => `${r.first} -> ${r.second} (${r.outA}/${r.outB})`)))
      process.stdout.write(`# KNOWN sign-out ${k}\n`);
    const grouped = {};
    for (const v of violations) {
      const k = `${v.why} | ${v.kind} | ${v.first} -> ${v.second}`;
      grouped[k] ??= { n: 0, at: v.at, outA: v.outA, outB: v.outB };
      grouped[k].n++;
    }
    for (const [k, v] of Object.entries(grouped))
      process.stdout.write(`# VIOLATION ${k} ${JSON.stringify(v)}\n`);
    assert.equal(violations.length, 0);
  },
);

test("L2 a rolled back revocation leaves the fence as it was", opt, async () => {
  const s = await seed("granted");
  const st = await stamp();
  const before = (await q(`select * from academy_oauth_pair_fence where "userId" = $1`, [s.userId])).rows;
  await A.query("begin");
  for (const [t, p] of OPS["route revoke"](s)) await A.query(t, p);
  let done = false;
  const pb = transaction(B, OPS["code insert"](s, st)).finally(() => (done = true));
  assert.equal(await waitingOrDone("f-b", () => done), true, "the code insert waits for the revocation");
  await A.query("rollback");
  assert.equal(await pb, "ok");
  assert.deepEqual(
    (await q(`select * from academy_oauth_pair_fence where "userId" = $1`, [s.userId])).rows,
    before,
  );
});

test("L3 code inserts of one pair do not wait on each other", opt, async () => {
  const s = await seed("granted");
  await A.query("begin");
  assert.equal(await run((t, p) => A.query(t, p), OPS["code insert"]({ ...s }, await stamp())), "ok");
  const other = { ...s, newCodeId: randomBytes(32).toString("base64url") };
  assert.equal(await transaction(B, OPS["code insert"](other, await stamp())), "ok");
  await A.query("rollback");
});

/** Holds `first` uncommitted, starts `second`, asserts it waits, then commits. */
async function waitsBehind(first, second) {
  await A.query("begin");
  const outA = await run((t, p) => A.query(t, p), first);
  let done = false;
  const pb = second().finally(() => (done = true));
  const waited = await waitingOrDone("f-b", () => done);
  await A.query("commit");
  return { outA, outB: await pb, waited };
}

test("L4 a code insert waits for an uncommitted change it holds no consent row against", opt, async () => {
  const s = await seed("granted");
  const st = await stamp();
  const r = await waitsBehind([[`select academy_oauth_fence_bump($1, $2)`, pair(s)]], () =>
    transaction(B, OPS["code insert"](s, st)),
  );
  assert.deepEqual(r, { outA: "ok", outB: "noop", waited: true });
});

test("L5 a consent update waits for an uncommitted change to another row of the pair", opt, async () => {
  const s = await seed("granted");
  // Two rows of one pair, as parallel first submissions before this migration left them.
  const other = randomUUID();
  await run(q, [
    [
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
       values ($1, $2, $3, $4, now(), now(), $5)`,
      [other, s.clientId, s.userId, SCOPES, await stamp()],
    ],
  ]);
  const st = await stamp();
  const r = await waitsBehind(
    [[`update "oauthConsent" set scopes = $2 where id = $1`, [other, NARROW]]],
    () =>
      transaction(B, [
        [
          `update "oauthConsent" set scopes = scopes || '["extra:scope"]'::jsonb, "academyFence" = $2
            where "userId" = $1 and id <> $3`,
          [s.userId, st, other],
        ],
      ]),
  );
  assert.deepEqual(r, { outA: "ok", outB: "noop", waited: true });
});

test("L6 the connections route waits for an uncommitted first consent and removes it", opt, async () => {
  const s = await seed("unconsented");
  const pool = new pg.Pool({
    connectionString: db.url,
    application_name: "f-b",
    max: 1,
    statement_timeout: 20_000,
    lock_timeout: 15_000,
  });
  const router = new Hono().route(
    "/",
    createConnectionsRouter({ pool, revokeRetries: 0, getSession: async () => ({ user: { id: s.userId } }) }),
  );
  try {
    const r = await waitsBehind(OPS["consent insert"](s, await stamp()), async () => {
      const res = await router.request(`/${s.clientId}`, {
        method: "DELETE",
        headers: { Origin: "http://localhost:8080", "cf-connecting-ip": "203.0.113.9" },
      });
      return res.status;
    });
    assert.deepEqual(r, { outA: "ok", outB: 204, waited: true });
    assert.equal(
      (await q(`select 1 from "oauthConsent" where "userId" = $1`, [s.userId])).rowCount,
      0,
      "nothing survives the revocation",
    );
  } finally {
    await pool.end();
  }
});

test("L7 no change lands between a consent write's check and its own record", opt, async () => {
  const s = await seed("granted");
  const st = await stamp();
  // A statement trigger fires before the record's row is locked by the UPDATE:
  // only the check's own row lock can hold the other change off here.
  await q(
    `create trigger aa_hold before update on academy_oauth_pair_fence for each statement execute function test_hold()`,
  );
  let locked = false;
  try {
    await q(`select pg_advisory_lock(${HOLD_KEY})`);
    locked = true;
    await A.query("set test.hold = '1'");
    let doneA = false;
    const pa = transaction(A, OPS["consent narrow"](s, st)).finally(() => (doneA = true));
    const held = await waitingOrDone("f-a", () => doneA);
    let doneB = false;
    const pb = transaction(B, [[`select academy_oauth_fence_bump($1, $2)`, pair(s)]]).finally(
      () => (doneB = true),
    );
    const waited = await waitingOrDone("f-b", () => doneB);
    await q(`select pg_advisory_unlock(${HOLD_KEY})`);
    locked = false;
    assert.deepEqual(
      { held, waited, outA: await pa, outB: await pb },
      { held: true, waited: true, outA: "ok", outB: "ok" },
    );
    const record = await q(`select changed_by from academy_oauth_pair_fence where "userId" = $1`, [s.userId]);
    assert.deepEqual(record.rows, [{ changed_by: null }], "the later change is not overwritten");
  } finally {
    if (locked) await q(`select pg_advisory_unlock(${HOLD_KEY})`);
    await A.query("set test.hold = ''");
    await q(`drop trigger aa_hold on academy_oauth_pair_fence`);
  }
});

const ROUTE = OPS["route revoke"];
/** @type {[string, (s: any, st: string) => any[], string, string][]} */
const INSERTS = [
  ["code insert", (s, st) => OPS["code insert"](s, st), "L8", "L9"],
  ["token insert", (s) => OPS["refresh insert"](s), "L10", "L11"],
];
for (const [name, insert, queued, waits] of INSERTS) {
  // Rows stored in the opposite order to their ids; a third session holds one of
  // them so that both operations queue up before either has finished locking.
  for (const blocked of [0, 1]) {
    test(
      `${queued} duplicate rows: a ${name} and a revocation do not deadlock (row ${blocked} held)`,
      opt,
      async () => {
        const s = await seed("duplicated");
        const st = await stamp();
        const C = await connect("f-c");
        try {
          await C.query("begin");
          await C.query(`select 1 from "oauthConsent" where id = $1 for update`, [s.rowIds[blocked]]);
          let doneA = false;
          const pa = transaction(A, insert(s, st)).finally(() => (doneA = true));
          assert.equal(await waitingOrDone("f-a", () => doneA), true);
          let doneB = false;
          const pb = transaction(B, ROUTE(s)).finally(() => (doneB = true));
          assert.equal(await waitingOrDone("f-b", () => doneB), true);
          await C.query("commit");
          const [outA, outB] = [await pa, await pb];
          assert.equal(outB, "ok", "the revocation succeeds");
          assert.notEqual(outA, "40P01");
        } finally {
          await C.end();
        }
      },
    );
  }
  test(`${waits} a ${name} waits for the pair lock before it locks any consent row`, opt, async () => {
    const s = await seed("duplicated");
    const st = await stamp();
    await B.query("begin");
    await B.query(`select academy_oauth_lock_pair($1, $2)`, pair(s));
    let done = false;
    const pa = transaction(A, insert(s, st)).finally(() => (done = true));
    try {
      assert.equal(await waitingOrDone("f-a", () => done), true);
      const free = await q(`select id from "oauthConsent" where "userId" = $1 for update nowait`, [s.userId]);
      assert.equal(free.rowCount, 2);
    } finally {
      await B.query("commit");
    }
    assert.equal(await pa, "ok");
  });
}
