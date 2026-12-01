// Review evidence for the request fence (#661), not a CI test: a random
// concurrent mix of every operation on three users and three clients. It checks
// that no effective write follows a committed change its request could not see,
// and that no duplicate or orphan appears.
//
//   DATABASE_URL=... node tests/stress/oauth-fence-stress.mjs [seconds] [workers]
//
// DATABASE_URL names a throwaway server with track_commit_timestamp=on. Exits 1
// on any violation and on any deadlock. On PostgreSQL 16 or 17 a rare deadlock
// of an account or client deletion with a code insert, a token insert or a
// revocation is the known row-lock race (docs/mcp-oauth-request-fence.md). Each
// deadlock's detail and context are printed; both statements are in the server
// log. Any other deadlock is a finding.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "../helpers/oauth-db.mjs";

const seconds = Number(process.argv[2] ?? 60);
const WORKERS = Number(process.argv[3] ?? 24);
const db = await createThrowawayDb();
await migrateMain(db.url, "up");
const admin = new pg.Client({ connectionString: db.url });
await admin.connect();
await admin.query(`
  create table t_bump (xid xid8, by_nonce text, u text, c text);
  create table t_write (xid xid8, nonce text, snap pg_snapshot, u text, c text, kind text);
  create function t_log_bump() returns trigger language plpgsql as $f$
  begin
    if new.changed_xid = pg_current_xact_id() then
      insert into t_bump values (new.changed_xid, new.changed_by, new."userId", new."clientId");
    end if;
    return null;
  end $f$;
  create trigger t_log_bump after insert or update on academy_oauth_pair_fence
    for each row execute function t_log_bump();`);

const users = [],
  clients = [];
const SCOPES = ["academy:progress.read", "offline_access"];
async function addUser(c) {
  const u = { id: randomUUID(), session: randomUUID() };
  await c.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1,'n',$1||'@x.test',true,now(),now())`,
    [u.id],
  );
  await addSession(c, u);
  return u;
}
async function addSession(c, u) {
  u.session = randomUUID();
  await c.query(
    `insert into "session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt") values ($1,$2,$1,now()+interval '1 day',now(),now())`,
    [u.session, u.id],
  );
}
async function addClient(c) {
  const id = `c-${randomUUID()}`;
  await c.query(
    `insert into "oauthClient" (id,"clientId","redirectUris","tokenEndpointAuthMethod","requirePKCE") values ($1,$1,'[]','none',true)`,
    [id],
  );
  return id;
}
for (let i = 0; i < 3; i++) users.push(await addUser(admin));
for (let i = 0; i < 3; i++) clients.push(await addClient(admin));

const stats = {},
  errors = {},
  liveCodes = [];
const rnd = (n) => Math.floor(Math.random() * n);
const pick = (a) => a[rnd(a.length)];
function worker(client) {
  const q = (t, p) => client.query(t, p);
  const jitter = async () => {
    if (rnd(3) === 0) await q(`select pg_sleep($1)`, [rnd(4) / 1000]);
  };
  const takeStamp = async () => {
    const nonce = randomUUID();
    const snap = (await q(`select pg_current_snapshot()::text s`)).rows[0].s;
    return { nonce, snap, stamp: `${nonce}/${snap}` };
  };
  const logWrite = (r, s, u, c2, kind) =>
    r.rowCount
      ? q(`insert into t_write values ($1,$2,$3,$4,$5,$6)`, [r.rows[0].x, s.nonce, s.snap, u, c2, kind])
      : null;
  // A stamped statement and its log entry in one transaction.
  async function stamped(s, u, c2, kind, text, params) {
    await q("begin");
    try {
      const r = await q(`${text} returning pg_current_xact_id()::text x`, params);
      await jitter();
      await logWrite(r, s, u, c2, kind);
      await q("commit");
      return r.rowCount;
    } catch (err) {
      await q("rollback");
      throw err;
    }
  }
  async function code(s, u, c2, scopes) {
    const id = randomBytes(32).toString("base64url");
    const value = JSON.stringify({
      type: "authorization_code",
      query: { client_id: c2, scope: scopes.join(" ") },
      userId: u.id,
      sessionId: u.session,
      academy_fence: s.stamp,
    });
    const n = await stamped(
      s,
      u.id,
      c2,
      "code",
      `insert into verification (id,identifier,value,"expiresAt","createdAt","updatedAt") values ($1,$1,$2,now()+interval '1 hour',now(),now())`,
      [id, value],
    );
    if (n) {
      liveCodes.push({ id, u, c: c2 });
      if (liveCodes.length > 40) liveCodes.shift();
    }
    return n;
  }
  const OPS = {
    async authorize(u, c2) {
      const s = await takeStamp();
      await jitter();
      const found = (
        await q(`select scopes from "oauthConsent" where "userId"=$1 and "clientId"=$2 limit 1`, [u.id, c2])
      ).rows[0];
      if (!found) return 0;
      await jitter();
      return code(s, u, c2, [found.scopes[0]]);
    },
    async consent(u, c2) {
      const s = await takeStamp();
      await jitter();
      const found = (
        await q(`select id from "oauthConsent" where "userId"=$1 and "clientId"=$2 limit 1`, [u.id, c2])
      ).rows[0];
      await jitter();
      const scopes = rnd(2) ? SCOPES : [SCOPES[0]];
      if (found)
        await stamped(
          s,
          u.id,
          c2,
          "update",
          `update "oauthConsent" set scopes=$2,"updatedAt"=now(),"academyFence"=$3 where id=$1`,
          [found.id, JSON.stringify(scopes), s.stamp],
        );
      else
        await stamped(
          s,
          u.id,
          c2,
          "insert",
          `insert into "oauthConsent" (id,"clientId","userId",scopes,"createdAt","updatedAt","academyFence") values ($1,$2,$3,$4,now(),now(),$5)`,
          [randomUUID(), c2, u.id, JSON.stringify(scopes), s.stamp],
        );
      await jitter();
      return code(s, u, c2, [scopes[0]]);
    },
    async revoke(u, c2) {
      await q("begin");
      try {
        for (const f of [
          `select academy_oauth_lock_pair($1,$2)`,
          `delete from "oauthConsent" where "userId"=$1 and "clientId"=$2`,
          `select academy_oauth_revoke_pair($1,$2)`,
          `select academy_oauth_fence_bump($1,$2)`,
        ]) {
          await q(f, [u.id, c2]);
          await jitter();
        }
        await q("commit");
        return 1;
      } catch (err) {
        await q("rollback");
        throw err;
      }
    },
    async unstampedNarrow(u, c2) {
      return (
        await q(`update "oauthConsent" set scopes=$3 where "userId"=$1 and "clientId"=$2`, [
          u.id,
          c2,
          JSON.stringify([SCOPES[0]]),
        ])
      ).rowCount;
    },
    async tokens() {
      const k = pick(liveCodes);
      if (!k) return 0;
      const table = rnd(2) ? "oauthAccessToken" : "oauthRefreshToken";
      const id = randomUUID();
      return (
        await q(
          `insert into "${table}" (id,token,"clientId","sessionId","userId","authorizationCodeId",scopes,"expiresAt","createdAt") values ($1,$1,$2,$3,$4,$5,$6,now()+interval '1 hour',now())`,
          [id, k.c, k.u.session, k.u.id, k.id, JSON.stringify([SCOPES[0]])],
        )
      ).rowCount;
    },
    async familyDelete(u, c2) {
      return (await q(`delete from "oauthRefreshToken" where "userId"=$1 and "clientId"=$2`, [u.id, c2]))
        .rowCount;
    },
    async signOut(u) {
      await q(`delete from "session" where id=$1`, [u.session]);
      await addSession(client, u);
      return 1;
    },
    async deleteAccount(u) {
      await q(`delete from "user" where id=$1`, [u.id]);
      const i = users.indexOf(u);
      if (i >= 0) users[i] = await addUser(client);
      return 1;
    },
    async deleteClient(u, c2) {
      await q(`delete from "oauthClient" where "clientId"=$1`, [c2]);
      const i = clients.indexOf(c2);
      if (i >= 0) clients[i] = await addClient(client);
      return 1;
    },
  };
  const WEIGHTS = {
    authorize: 30,
    consent: 30,
    revoke: 15,
    unstampedNarrow: 4,
    tokens: 20,
    familyDelete: 3,
    signOut: 3,
    deleteAccount: 1,
    deleteClient: 1,
  };
  const bag = Object.entries(WEIGHTS).flatMap(([k, n]) => Array(n).fill(k));
  return async (until) => {
    while (Date.now() < until) {
      const name = pick(bag),
        u = pick(users),
        c2 = pick(clients);
      try {
        const n = await OPS[name](u, c2);
        (stats[name] ??= { ran: 0, wrote: 0 }).ran++;
        if (n) stats[name].wrote++;
      } catch (err) {
        let k = `${name} ${err.code ?? err.message}`;
        if (err.code === "P0001") {
          const gone = (
            await client.query(
              `select (select count(*) from "user" where id=$1)::int u, (select count(*) from "oauthClient" where "clientId"=$2)::int c`,
              [u.id, c2],
            )
          ).rows[0];
          if (name !== "tokens") k += ` [${err.message}] parentGone=${!gone.u || !gone.c}`;
        }
        errors[k] = (errors[k] ?? 0) + 1;
        if (err.code === "40P01") console.error(err.detail, err.where);
      }
    }
  };
}
const conns = [];
for (let i = 0; i < WORKERS; i++) {
  const k = new pg.Client({ connectionString: db.url, statement_timeout: 20000, lock_timeout: 15000 });
  await k.connect();
  conns.push(k);
}
const until = Date.now() + seconds * 1000;
let dup = 0,
  orphan = 0;
const monitor = (async () => {
  while (Date.now() < until) {
    const r = (
      await admin.query(`select
      (select count(*) from (select 1 from "oauthConsent" group by "userId","clientId" having count(*)>1) d)::int dup,
      ((select count(*) from academy_oauth_grant g where not exists (select 1 from "oauthConsent" k where k."userId"=g."userId" and k."clientId"=g."clientId"))
       + (select count(*) from "oauthAccessToken" t where not exists (select 1 from academy_oauth_grant g where g.code_id=t."authorizationCodeId"))
       + (select count(*) from "oauthRefreshToken" t where not exists (select 1 from academy_oauth_grant g where g.code_id=t."authorizationCodeId"))
       + (select count(*) from verification v where v.value like '{"type":"authorization_code",%' and not exists (select 1 from academy_oauth_grant g where g.code_id=v.identifier))
       + (select count(*) from "oauthConsent" k where not exists (select 1 from academy_oauth_pair_fence f where f."userId"=k."userId" and f."clientId"=k."clientId"))
       + (select count(*) from academy_oauth_pair_fence f where not exists (select 1 from "user" u where u.id=f."userId")))::int orphan`)
    ).rows[0];
    dup = Math.max(dup, r.dup);
    orphan = Math.max(orphan, r.orphan);
    await new Promise((res) => setTimeout(res, 100));
  }
})();
await Promise.all([...conns.map((k) => worker(k)(until)), monitor]);
const v = (
  await admin.query(`select count(*)::int n from t_write w join t_bump x on x.u=w.u and x.c=w.c
   where x.by_nonce is distinct from w.nonce and not pg_visible_in_snapshot(x.xid, w.snap)
     and pg_xact_commit_timestamp(x.xid::xid) < pg_xact_commit_timestamp(w.xid::xid)`)
).rows[0].n;
const totals = (
  await admin.query(`select (select count(*) from t_write)::int writes, (select count(*) from t_bump)::int bumps,
  (select deadlocks from pg_stat_database where datname=current_database())::int deadlocks,
  current_setting('server_version') version`)
).rows[0];
console.log(
  JSON.stringify({ ...totals, staleWrites: v, maxDuplicatePairs: dup, maxOrphans: orphan, stats, errors }),
);
for (const k of conns) await k.end();
await admin.end();
await db.drop();
process.exit(v || dup || orphan || totals.deadlocks ? 1 : 0);
