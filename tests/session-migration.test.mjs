import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { runner } from "node-pg-migrate";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { gradableQuestion } from "./helpers/answer-key-fixture.mjs";
import { FENCE_SQL } from "./helpers/oauth-fence-stamp.mjs";

// T10 of the A4 proposal (issue #707), slice 1a: the migration that creates the
// four practice-session tables and the trigger on attempts. Nothing reads or
// writes the tables yet, so what is proved here is the schema itself: its shape,
// every constraint taken alone, the trigger, up/down/up, the bounded lock wait,
// and the image that predates the migration running on the migrated schema.
// Synthetic rows only.

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const NEW = path.join(root, "migrations");
const MIGRATION = "1755900000000_practice-sessions";
const FILE = `${MIGRATION}.mjs`;
const FN = "academy_session_attempts_deleted";
const TABLES = ["academy_session", "academy_session_item", "academy_session_start", "academy_session_quota"];

// -- migration directories ----------------------------------------------------
// Every database below is built from a copy of the repository's migrations, so
// that migrations added after this one change nothing here: PREVIOUS is the
// schema an image that predates the migration knows, UPTO the one this slice
// ships.
const files = readdirSync(NEW)
  .filter((f) => f.endsWith(".mjs"))
  .sort();
const scratch = mkdtempSync(path.join(tmpdir(), "academy-session-migration-"));
function copyDir(name, keep, extra = {}) {
  const dir = path.join(scratch, name);
  mkdirSync(dir);
  for (const f of files.filter(keep)) cpSync(path.join(NEW, f), path.join(dir, f));
  for (const [f, body] of Object.entries(extra)) writeFileSync(path.join(dir, f), body);
  return dir;
}
const PREVIOUS = copyDir("previous", (f) => f < FILE);
const UPTO = copyDir("upto", (f) => f <= FILE);
after(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * @param {string} url
 * @param {string} dir
 * @param {"up" | "down"} [direction]
 * @param {object} [over]
 */
const migrate = (url, dir, direction = "up", over = {}) =>
  runner({
    databaseUrl: url,
    dir,
    migrationsTable: "pgmigrations",
    direction,
    ...(direction === "down" ? { count: 1 } : {}),
    singleTransaction: true,
    advisoryLockMode: "wait",
    log: () => {},
    ...over,
  });

/**
 * The cluster-level objects a migration could touch from inside a database: roles and their
 * attributes and settings, memberships, and the per-role and per-database settings. The
 * throwaway roles of oauth-pool-burst.test.mjs (academy_burst_*), created and dropped by a file
 * that may run beside this one on the same server, are not part of what is compared.
 */
const CLUSTER = {
  roles: `select rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication,
      rolbypassrls, rolconnlimit, rolvaliduntil::text until, rolconfig::text cfg
    from pg_roles where rolname !~ '^academy_burst_' order by 1`,
  memberships: `select roleid::regrole::text role, member::regrole::text member, grantor::regrole::text grantor, admin_option
    from pg_auth_members where roleid::regrole::text !~ '^academy_burst_' and member::regrole::text !~ '^academy_burst_'
    order by 1, 2, 3`,
  roleSettings: `select s.setrole::regrole::text who, s.setdatabase = 0 as every_database, s.setconfig::text cfg
    from pg_db_role_setting s
    where s.setdatabase in (0, (select oid from pg_database where datname = current_database()))
      and s.setrole::regrole::text !~ '^academy_burst_'
    order by 1, 2`,
};
const shared = await createThrowawayDb();
const SKIP = shared.skip ?? false;
/** @type {pg.Client[]} */
const clients = [];
const connect = async (url) => {
  const client = new pg.Client({ connectionString: url, statement_timeout: 60_000 });
  await client.connect();
  clients.push(client);
  return client;
};
/** @type {pg.Client} */
let c;
/** @type {pg.Client} */
let admin;
/** The roles, memberships and role settings of the cluster before this file runs any migration. */
let clusterBefore;
if (!SKIP) {
  c = await connect(shared.url);
  admin = await connect(shared.url);
  clusterBefore = await clusterState(c);
  await migrate(shared.url, UPTO);
}
after(async () => {
  for (const client of clients) await client.end().catch(() => {});
  await shared.drop();
});

/** A test on the shared database. */
const it = (name, fn) => test(name, { skip: SKIP }, fn);

/**
 * A test on a database of its own, at the schema of PREVIOUS (`to` = PREVIOUS)
 * or of this slice (`to` = UPTO).
 */
function own(name, fn, { to = PREVIOUS } = {}) {
  test(name, { skip: SKIP }, async (t) => {
    const db = await createThrowawayDb();
    if (db.skip) return t.skip(db.skip);
    const mine = [];
    const open = async () => {
      const client = new pg.Client({ connectionString: db.url, statement_timeout: 60_000 });
      await client.connect();
      mine.push(client);
      return client;
    };
    try {
      await migrate(db.url, to);
      await fn({ t, db, c: await open(), open });
    } finally {
      for (const client of mine) await client.end().catch(() => {});
      await db.drop();
    }
  });
}

// -- rows -----------------------------------------------------------------------
const uid = () => randomUUID();
const H = (ch) => ch.repeat(64);
const DAY = 86_400_000;

async function insert(table, row, client = c) {
  const cols = Object.keys(row);
  const res = await client.query(
    `insert into ${table} (${cols.map((k) => `"${k}"`).join(", ")})
     values (${cols.map((_, i) => `$${i + 1}`).join(", ")}) returning *`,
    cols.map((k) => row[k]),
  );
  return res.rows[0];
}
async function mkUser(client = c, id = `u-${uid()}`) {
  await client.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [id],
  );
  return id;
}
async function mkAttempt(userId, client = c) {
  return (
    await insert(
      "attempts",
      { user_id: userId, question_id: `q-${uid()}`, domain: "d", correct: true },
      client,
    )
  ).id;
}
const FINISHED = {
  status: "finished",
  finished_reason: "completed",
  finished_at: new Date(),
  score_correct: 1,
  score_denominator: 2,
  withdrawn_count: 0,
};
const SESSION = () => ({
  mode: "practice",
  course_id: `course-${uid().slice(0, 8)}`,
  filter: "remaining",
  status: "active",
  bank_version: H("b"),
  expires_at: new Date(Date.now() + 30 * DAY),
});
const mkSession = async (userId, over = {}, client = c) =>
  (await insert("academy_session", { ...SESSION(), user_id: userId, ...over }, client)).id;
const ITEM = (position) => ({
  position,
  question_id: `q-${uid()}`,
  question_revision: H("r"),
  content_mac: H("m"),
  option_order: ["a", "b", "c", "d"],
});
const mkItem = (sessionId, over = {}) =>
  insert("academy_session_item", { ...ITEM(over.position ?? 0), session_id: sessionId, ...over });
const answered = (attemptId) => ({
  selected_option_id: "a",
  correct: true,
  attempt_id: attemptId,
  answered_at: new Date(),
  answered_via: "web",
  action_key: uid(),
  action_hash: H("h"),
});
const mkStart = (userId, sessionId, over = {}) =>
  insert("academy_session_start", {
    user_id: userId,
    start_key: uid(),
    start_hash: H("s"),
    session_id: sessionId,
    resumed: false,
    ...over,
  });
const mkQuota = (userId, over = {}) =>
  insert("academy_session_quota", {
    user_id: userId,
    day: "2026-12-01",
    channel: "web",
    sessions: 1,
    items: 10,
    ...over,
  });

/** Runs `fn` inside a transaction that is always rolled back. */
async function inTx(fn) {
  await c.query("BEGIN");
  try {
    return await fn();
  } finally {
    await c.query("ROLLBACK");
  }
}

/**
 * The rule a refused statement broke, read from the catalogue by a second
 * connection (the first one is in an aborted transaction). An error that names
 * no rule, or a rule the catalogue does not know, is a failure: "could not
 * tell" is never "the intended rule".
 */
async function ruleOf(err) {
  assert.ok(err.constraint && err.table, `the error names no rule: ${err.message}`);
  const rel = `${err.schema ?? "public"}.${err.table}`;
  const con = await admin.query(
    `select pg_get_constraintdef(oid) def from pg_constraint where conname = $1 and conrelid = $2::regclass`,
    [err.constraint, rel],
  );
  if (con.rowCount === 1) return { table: err.table, def: con.rows[0].def };
  const idx = await admin.query(
    `select indexdef def from pg_indexes where indexname = $1 and tablename = $2 and schemaname = 'public'`,
    [err.constraint, err.table],
  );
  assert.equal(idx.rowCount, 1, `the catalogue does not know ${err.constraint} on ${rel}`);
  return {
    table: err.table,
    def: idx.rows[0].def.replace(/^CREATE (UNIQUE )?INDEX \S+ ON public\.\S+ USING btree /, "$1INDEX "),
  };
}

/** `fn` must be refused with SQLSTATE `code` by exactly the rule `def` of `table`. */
async function refused(fn, { code, table, def }) {
  /** @type {any} */
  let err;
  await inTx(async () => {
    try {
      await fn();
    } catch (e) {
      err = e;
    }
  });
  assert.ok(err, `the statements were accepted; ${code} on ${table} was expected`);
  assert.equal(err.code, code, err.message);
  const rule = await ruleOf(err);
  assert.equal(rule.table, table);
  assert.equal(rule.def, def);
}

/** `fn` must be accepted. */
const accepted = (fn) => inTx(fn);

/** Read from the catalogue: the rows of a result, and a result that has none is a failure ("could not read" is not "nothing"). */
function rows(res) {
  assert.ok(res && res.rows.length > 0, "the catalogue returned no rows");
  return res.rows;
}

/**
 * The ACLs of every relation of the migration (tables and indexes), every column of the four
 * tables and the trigger function hold the owner's own entry and no other: no PUBLIC, no
 * academy_readonly, no one else, at table, column or function level.
 */
async function onlyTheOwner(client) {
  const rel = rows(
    await client.query(
      `select c.relname, c.relacl::text acl,
              (select coalesce(array_agg(distinct pg_get_userbyid(e.grantee)::text), '{}'::text[]) from aclexplode(c.relacl) e) grantees,
              pg_get_userbyid(c.relowner)::text owner
         from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'academy\\_session%'
          and c.relkind in ('r', 'i')`,
    ),
  );
  assert.equal(rel.filter((r) => r.relname.startsWith("academy_session")).length, NEW_RELATIONS.length);
  // Whoever owns the trigger function (and the tables) can replace what runs inside every delete
  // of attempts, so the owner is the role that owns attempts, the one that ran the migration.
  const owner = rows(
    await client.query(
      `select pg_get_userbyid(relowner)::text owner from pg_class where oid = 'attempts'::regclass`,
    ),
  )[0].owner;
  for (const r of rel) {
    assert.equal(r.owner, owner, `${r.relname} is owned by the owner of attempts`);
    assert.deepEqual(
      (r.grantees ?? []).filter((g) => g !== r.owner),
      [],
      `${r.relname}: ${r.acl}`,
    );
  }
  const att = await client.query(
    `select c.relname, a.attname, a.attacl::text acl
       from pg_attribute a join pg_class c on c.oid = a.attrelid
      where c.relnamespace = 'public'::regnamespace and c.relname like 'academy\\_session%' and c.relkind = 'r'
        and a.attnum > 0 and a.attacl is not null`,
  );
  assert.deepEqual(att.rows, [], "no privilege at column level");
  const fn = rows(
    await client.query(
      `select p.proacl::text acl, pg_get_userbyid(p.proowner)::text owner,
              (select coalesce(array_agg(distinct pg_get_userbyid(e.grantee)::text), '{}'::text[]) from aclexplode(p.proacl) e) grantees
         from pg_proc p where p.proname = $1`,
      [FN],
    ),
  );
  assert.equal(fn.length, 1);
  // PUBLIC holds EXECUTE on a function unless it is revoked; an ACL of null is exactly that default.
  assert.notEqual(fn[0].acl, null, "EXECUTE on the function is revoked from PUBLIC explicitly");
  assert.equal(fn[0].owner, owner, "the trigger function is owned by the owner of attempts");
  assert.deepEqual(
    fn[0].grantees.filter((g) => g !== fn[0].owner),
    [],
    fn[0].acl,
  );
}

// -- the schema snapshot, for "up/down/up" and "nothing else changed" --------------
const SNAPSHOT = {
  columns: `select table_name, column_name, data_type, character_maximum_length, is_nullable, column_default
    from information_schema.columns where table_schema = 'public' order by 1, 2`,
  constraints: `select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) def
    from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2`,
  indexes: `select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2`,
  triggers: `select tgrelid::regclass::text t, tgname, tgenabled, pg_get_triggerdef(oid) def
    from pg_trigger where not tgisinternal order by 1, 2`,
  functions: `select oid::regprocedure::text f, pg_get_functiondef(oid) def, proacl::text acl, proowner::regrole::text owner,
      prosecdef, provolatile, proconfig::text cfg, obj_description(oid, 'pg_proc') descr,
      procost::text cost, prorows::text rows, proparallel, proisstrict, proleakproof, proretset
    from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f' order by 1`,
  // Every relation, index and sequence of the schema, with the attributes the DDL text does not
  // mention: privileges, storage options, persistence, row security, replica identity, comment.
  relations: `select c.relname, c.relkind, c.relacl::text acl, c.relowner::regrole::text owner, c.relpersistence,
      c.reloptions::text opts, c.relreplident, c.relrowsecurity, c.relforcerowsecurity, c.reltablespace,
      c.relispartition, obj_description(c.oid, 'pg_class') descr
    from pg_class c where c.relnamespace = 'public'::regnamespace order by 1`,
  // Column level: privileges (attacl), collation, storage, statistics target, options, comment.
  attributes: `select c.relname, a.attname, a.attacl::text acl, a.attcollation::regcollation::text coll, a.attstorage,
      a.attcompression, a.attstattarget::text stat,
      -- pg_attver is bookkeeping this server build keeps on every column and moves when a table is
      -- touched (an FK to attempts moves it on attempts); it is not a property of the column.
      (select string_agg(o, ',' order by o) from unnest(a.attoptions) o where o !~ '^pg_attver=') opts, a.attidentity, a.attgenerated,
      a.attisdropped, col_description(c.oid, a.attnum) descr
    from pg_attribute a join pg_class c on c.oid = a.attrelid
    where c.relnamespace = 'public'::regnamespace and a.attnum > 0 order by 1, a.attnum`,
  defaultAcls: `select defaclrole::regrole::text who, defaclnamespace::regnamespace::text ns, defaclobjtype::text kind,
      defaclacl::text acl from pg_default_acl order by 1, 2, 3`,
  namespaces: `select nspname, nspowner::regrole::text owner, nspacl::text acl, obj_description(oid, 'pg_namespace') descr
    from pg_namespace where nspname !~ '^pg_(toast|temp)' order by 1`,
  extensions: `select extname, extversion from pg_extension order by 1`,
  statistics: `select stxrelid::regclass::text t, stxname from pg_statistic_ext order by 1, 2`,
  policies: `select polrelid::regclass::text t, polname from pg_policy order by 1, 2`,
  rules: `select schemaname, tablename, rulename from pg_rules where schemaname = 'public' order by 1, 2, 3`,
  inherits: `select inhrelid::regclass::text child, inhparent::regclass::text parent from pg_inherits order by 1, 2`,
  types: `select typname, typtype from pg_type where typnamespace = 'public'::regnamespace order by 1`,
  migrations: `select name from pgmigrations order by name`,
  ...CLUSTER,
};
async function clusterState(client) {
  const out = {};
  for (const [k, q] of Object.entries(CLUSTER)) out[k] = (await client.query(q)).rows;
  rows({ rows: out.roles }); // a cluster always has roles: a read that returned none is not "no change"
  return out;
}
async function schema(client) {
  const out = {};
  for (const [k, q] of Object.entries(SNAPSHOT)) out[k] = (await client.query(q)).rows;
  return out;
}
/**
 * A row count and a checksum of the rows of every table that existed before this migration (every
 * base table of the schema but the migration ledger and the four new tables), so that a statement
 * that reads or rewrites any of them, not only attempts and "user", is seen. The list comes from the
 * catalogue and a list that is empty or misses a table the seed fills is a failure, not "no data".
 */
async function data(client) {
  const listed = rows(
    await client.query(
      `select table_name from information_schema.tables
        where table_schema = 'public' and table_type = 'BASE TABLE'
          and table_name <> 'pgmigrations' and table_name not like 'academy\\_session%' order by 1`,
    ),
  ).map((r) => r.table_name);
  for (const t of EVERY_TABLE) assert.ok(listed.includes(t), `${t} is a table of the schema`);
  const sums = {};
  for (const t of listed) {
    sums[t] = (
      await client.query(
        `select count(*)::int n, md5(coalesce(string_agg(x::text, '|' order by x::text), '')) sum from "${t}" x`,
      )
    ).rows[0];
  }
  return sums;
}
/** Every table that existed before this migration and is filled by seedEveryTable. */
const EVERY_TABLE = [
  "academy_oauth_grant",
  "academy_oauth_pair_fence",
  "account",
  "attempts",
  "oauthAccessToken",
  "oauthClient",
  "oauthClientAssertion",
  "oauthClientResource",
  "oauthConsent",
  "oauthRefreshToken",
  "oauthResource",
  "question_reports",
  "question_votes",
  "session",
  "user",
  "verification",
];
/**
 * One learner with a row in every table that existed before this migration (synthetic values), so
 * that the checksums of data() are not empty sums and a statement that touches any of the tables
 * shows. Returns the learner.
 */
async function seedEveryTable(client) {
  const u = await mkUser(client);
  const tag = uid();
  const q = (text, params) => client.query(text, params);
  await q(
    `insert into "session" (id, "expiresAt", token, "updatedAt", "userId") values ($1, now() + interval '1 day', $2, now(), $3)`,
    [`s-${tag}`, `tok-${tag}`, u],
  );
  await q(
    `insert into account (id, "accountId", "providerId", "userId", "updatedAt") values ($1, $1, 'github', $2, now())`,
    [`a-${tag}`, u],
  );
  await q(
    `insert into verification (id, identifier, value, "expiresAt") values ($1, $1, 'v', now() + interval '1 day')`,
    [`v-${tag}`],
  );
  await mkAttempt(u, client);
  await q(`insert into question_reports (reporter_user_id, question_id, reason) values ($1, 'q', 'r')`, [u]);
  await q(`insert into question_votes (user_id, question_id, value) values ($1, 'q', 1)`, [u]);
  await q(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "userId", "tokenEndpointAuthMethod") values ($1, $1, '["https://a.test/cb"]', $2, 'none')`,
    [`c-${tag}`, u],
  );
  await q(`insert into "oauthResource" (id, identifier, name) values ($1, $2, 'res')`, [
    `r-${tag}`,
    `https://a.test/${tag}`,
  ]);
  await q(`insert into "oauthClientResource" (id, "clientId", "resourceId") values ($1, $2, $3)`, [
    `cr-${tag}`,
    `c-${tag}`,
    `https://a.test/${tag}`,
  ]);
  await q(
    `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence") values ($1, $2, $3, '[]', now(), now(), ${FENCE_SQL})`,
    [`co-${tag}`, `c-${tag}`, u],
  );
  await q(`insert into academy_oauth_grant (code_id, "userId", "clientId") values ($1, $2, $3)`, [
    `code-${tag}`,
    u,
    `c-${tag}`,
  ]);
  await q(
    `insert into "oauthRefreshToken" (id, token, "clientId", "sessionId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt") values ($1, $2, $3, $4, $5, $6, '[]', now(), now())`,
    [`rt-${tag}`, `rth-${tag}`, `c-${tag}`, `s-${tag}`, u, `code-${tag}`],
  );
  await q(
    `insert into "oauthAccessToken" (id, token, "clientId", "sessionId", "userId", "authorizationCodeId", "refreshId", scopes, "expiresAt", "createdAt") values ($1, $2, $3, $4, $5, $6, $7, '[]', now(), now())`,
    [`at-${tag}`, `ath-${tag}`, `c-${tag}`, `s-${tag}`, u, `code-${tag}`, `rt-${tag}`],
  );
  await q(`insert into "oauthClientAssertion" (id, "expiresAt") values ($1, now() + interval '1 day')`, [
    `ca-${tag}`,
  ]);
  return u;
}
/** A learner set and some anonymous attempts, written at the previous schema. */
async function seedPrevious(client) {
  const users = [await mkUser(client), await mkUser(client)];
  for (const u of users) for (let i = 0; i < 40; i++) await mkAttempt(u, client);
  for (let i = 0; i < 5; i++) await mkAttempt(null, client);
  return users;
}

// ==================================================================================
// The shape the design asks for
// ==================================================================================
describe("the shape of the schema", () => {
  const COLUMNS = {
    academy_session: [
      ["id", "uuid", true, "gen_random_uuid()"],
      ["user_id", "text", true, null],
      ["mode", "text", true, null],
      ["course_id", "character varying(64)", true, null],
      ["domain_id", "character varying(32)", false, null],
      ["filter", "text", true, null],
      ["status", "text", true, null],
      ["finished_reason", "text", false, null],
      ["version", "integer", true, "1"],
      ["bank_version", "character(64)", true, null],
      ["created_at", "timestamp with time zone", true, "now()"],
      ["updated_at", "timestamp with time zone", true, "now()"],
      ["expires_at", "timestamp with time zone", true, null],
      ["finished_at", "timestamp with time zone", false, null],
      ["score_correct", "smallint", false, null],
      ["score_denominator", "smallint", false, null],
      ["withdrawn_count", "smallint", false, null],
    ],
    academy_session_item: [
      ["session_id", "uuid", true, null],
      ["position", "smallint", true, null],
      ["question_id", "character varying(255)", true, null],
      ["question_revision", "character(64)", true, null],
      ["content_mac", "character(64)", true, null],
      ["option_order", "text[]", true, null],
      ["selected_option_id", "character varying(8)", false, null],
      ["correct", "boolean", false, null],
      ["attempt_id", "uuid", false, null],
      ["skipped_at", "timestamp with time zone", false, null],
      ["answered_at", "timestamp with time zone", false, null],
      ["answered_via", "text", false, null],
      ["client_id", "text", false, null],
      ["action_key", "uuid", false, null],
      ["action_hash", "character(64)", false, null],
    ],
    academy_session_start: [
      ["user_id", "text", true, null],
      ["start_key", "uuid", true, null],
      ["start_hash", "character(64)", true, null],
      ["session_id", "uuid", true, null],
      ["resumed", "boolean", true, null],
      ["created_at", "timestamp with time zone", true, "clock_timestamp()"],
    ],
    academy_session_quota: [
      ["user_id", "text", true, null],
      ["day", "date", true, null],
      ["channel", "text", true, null],
      ["sessions", "integer", true, null],
      ["items", "integer", true, null],
    ],
  };
  const STATUS = "(status = 'finished'::text)";
  const CONSTRAINTS = {
    academy_session: [
      `c CHECK ((${STATUS} = (finished_at IS NOT NULL)))`,
      `c CHECK ((${STATUS} = (finished_reason IS NOT NULL)))`,
      `c CHECK ((${STATUS} = (score_correct IS NOT NULL)))`,
      `c CHECK ((${STATUS} = (score_denominator IS NOT NULL)))`,
      `c CHECK ((${STATUS} = (withdrawn_count IS NOT NULL)))`,
      "c CHECK ((filter = ANY (ARRAY['remaining'::text, 'mistakes'::text, 'all'::text])))",
      "c CHECK ((finished_reason = ANY (ARRAY['completed'::text, 'ended_by_learner'::text, 'content_unavailable'::text, 'replaced'::text, 'expired'::text])))",
      "c CHECK ((mode = ANY (ARRAY['practice'::text, 'mock_exam'::text])))",
      "c CHECK ((status = ANY (ARRAY['active'::text, 'finished'::text])))",
      'f FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE',
      "p PRIMARY KEY (id)",
      "u UNIQUE (id, user_id)",
    ],
    academy_session_item: [
      "c CHECK (((attempt_id IS NULL) OR (selected_option_id IS NOT NULL)))",
      "c CHECK (((skipped_at IS NULL) OR (selected_option_id IS NULL)))",
      "c CHECK ((answered_via = ANY (ARRAY['web'::text, 'mcp'::text])))",
      "f FOREIGN KEY (attempt_id) REFERENCES attempts(id) ON DELETE CASCADE",
      "f FOREIGN KEY (session_id) REFERENCES academy_session(id) ON DELETE CASCADE",
      'p PRIMARY KEY (session_id, "position")',
      "u UNIQUE (attempt_id)",
      "u UNIQUE (session_id, action_key)",
      "u UNIQUE (session_id, question_id)",
    ],
    academy_session_quota: [
      "c CHECK ((channel = ANY (ARRAY['web'::text, 'mcp'::text])))",
      'f FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE',
      "p PRIMARY KEY (user_id, day, channel)",
    ],
    academy_session_start: [
      "f FOREIGN KEY (session_id) REFERENCES academy_session(id) ON DELETE CASCADE",
      "f FOREIGN KEY (session_id, user_id) REFERENCES academy_session(id, user_id) ON DELETE CASCADE",
      'f FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE',
      "p PRIMARY KEY (user_id, start_key)",
    ],
  };
  const INDEXES = {
    academy_session: [
      "academy_session_expiry CREATE INDEX academy_session_expiry ON public.academy_session USING btree (expires_at)",
      "academy_session_id_user_id_key CREATE UNIQUE INDEX academy_session_id_user_id_key ON public.academy_session USING btree (id, user_id)",
      "academy_session_one_active CREATE UNIQUE INDEX academy_session_one_active ON public.academy_session USING btree (user_id, course_id, mode) WHERE (status = 'active'::text)",
      "academy_session_pkey CREATE UNIQUE INDEX academy_session_pkey ON public.academy_session USING btree (id)",
      "academy_session_user CREATE INDEX academy_session_user ON public.academy_session USING btree (user_id)",
    ],
    academy_session_item: [
      "academy_session_item_attempt_id_key CREATE UNIQUE INDEX academy_session_item_attempt_id_key ON public.academy_session_item USING btree (attempt_id)",
      'academy_session_item_pkey CREATE UNIQUE INDEX academy_session_item_pkey ON public.academy_session_item USING btree (session_id, "position")',
      "academy_session_item_session_id_action_key_key CREATE UNIQUE INDEX academy_session_item_session_id_action_key_key ON public.academy_session_item USING btree (session_id, action_key)",
      "academy_session_item_session_id_question_id_key CREATE UNIQUE INDEX academy_session_item_session_id_question_id_key ON public.academy_session_item USING btree (session_id, question_id)",
    ],
    academy_session_quota: [
      "academy_session_quota_day CREATE INDEX academy_session_quota_day ON public.academy_session_quota USING btree (day)",
      "academy_session_quota_pkey CREATE UNIQUE INDEX academy_session_quota_pkey ON public.academy_session_quota USING btree (user_id, day, channel)",
    ],
    academy_session_start: [
      "academy_session_start_pkey CREATE UNIQUE INDEX academy_session_start_pkey ON public.academy_session_start USING btree (user_id, start_key)",
      "academy_session_start_session CREATE INDEX academy_session_start_session ON public.academy_session_start USING btree (session_id, created_at, start_key)",
    ],
  };

  it("there are the four tables and no other table of this migration", async () => {
    const { rows } = await c.query(
      `select relname from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r','p')
         and relname like 'academy\\_session%' order by 1`,
    );
    assert.deepEqual(
      rows.map((r) => r.relname),
      [...TABLES].sort(),
    );
  });

  for (const table of TABLES) {
    it(`${table}: columns, types, nullability and defaults, in the order of the design`, async () => {
      const { rows } = await c.query(
        `select a.attname, format_type(a.atttypid, a.atttypmod) typ, a.attnotnull nn, pg_get_expr(d.adbin, d.adrelid) def
           from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`,
        [table],
      );
      assert.deepEqual(
        rows.map((r) => [r.attname, r.typ, r.nn, r.def]),
        COLUMNS[table],
      );
    });

    it(`${table}: exactly these constraints, checks and foreign keys with their cascades`, async () => {
      const { rows } = await c.query(
        `select contype::text || ' ' || pg_get_constraintdef(oid) def from pg_constraint where conrelid = $1::regclass`,
        [table],
      );
      assert.deepEqual(rows.map((r) => r.def).sort(), [...CONSTRAINTS[table]].sort());
    });

    it(`${table}: exactly these indexes`, async () => {
      const { rows } = await c.query(
        `select indexname || ' ' || indexdef d from pg_indexes where schemaname = 'public' and tablename = $1`,
        [table],
      );
      assert.deepEqual(rows.map((r) => r.d).sort(), [...INDEXES[table]].sort());
    });
  }

  it("the trigger is a statement-level AFTER DELETE on attempts with an OLD transition table, enabled", async () => {
    const { rows } = await c.query(
      `select t.tgname, t.tgenabled, t.tgtype, t.tgoldtable, t.tgnewtable, t.tgattr::text attr, p.proname,
              pg_get_triggerdef(t.oid) def
         from pg_trigger t join pg_proc p on p.oid = t.tgfoid
        where t.tgrelid = 'attempts'::regclass and not t.tgisinternal`,
    );
    assert.equal(rows.length, 1, "attempts has exactly one trigger of its own");
    const [t] = rows;
    assert.equal(t.tgname, FN);
    assert.equal(t.proname, FN);
    assert.equal(t.tgenabled, "O");
    // tgtype bits: 1 row, 2 before, 4 insert, 8 delete, 16 update, 32 truncate, 64 instead.
    assert.equal(t.tgtype, 8, "AFTER, DELETE only, statement level");
    assert.equal(t.tgoldtable, "old_attempts");
    assert.equal(t.tgnewtable, null);
    assert.equal(t.attr, "", "no column list");
    assert.equal(
      t.def,
      `CREATE TRIGGER ${FN} AFTER DELETE ON public.attempts REFERENCING OLD TABLE AS old_attempts FOR EACH STATEMENT EXECUTE FUNCTION ${FN}()`,
    );
  });

  it("the trigger function is a plain trigger function with a pinned search_path", async () => {
    const { rows } = await c.query(
      `select p.prorettype::regtype::text ret, l.lanname, p.prosecdef, p.proconfig,
              p.procost::text cost, p.prorows::text n, p.proparallel, p.provolatile, p.proisstrict, p.proleakproof,
              p.proretset
         from pg_proc p join pg_language l on l.oid = p.prolang where p.proname = $1`,
      [FN],
    );
    assert.equal(rows.length, 1);
    // The attributes of a plain CREATE FUNCTION ... LANGUAGE plpgsql: default cost, no row estimate,
    // volatile, not strict, not leakproof, parallel unsafe, returns no set.
    assert.deepEqual(
      [rows[0].cost, rows[0].n, rows[0].proparallel, rows[0].provolatile],
      ["100", "0", "u", "v"],
    );
    assert.deepEqual([rows[0].proisstrict, rows[0].proleakproof, rows[0].proretset], [false, false, false]);
    assert.equal(rows[0].ret, "trigger");
    assert.equal(rows[0].lanname, "plpgsql");
    assert.equal(rows[0].prosecdef, false);
    assert.deepEqual(rows[0].proconfig, ["search_path=public, pg_temp"]);
  });

  it("the migration changes no role, no membership and no role or database setting of the cluster", async () => {
    // Compared with the state read before this file ran its first migration: a role-level change made by
    // the migration is a cluster-level change that stays after the throwaway database is gone, and a
    // before/after pair taken on a database that already carries it would not show it.
    assert.deepEqual(await clusterState(c), clusterBefore);
  });

  it("no grant to academy_readonly, PUBLIC or anyone but the owner: tables, columns and the function", async () => {
    // The role exists in every database the migrations run on (migration 1755100000000
    // grants to it). Checked with the privileges the catalogue holds, not with the SQL text.
    const role = await c.query(`select 1 from pg_roles where rolname = 'academy_readonly'`);
    assert.equal(role.rowCount, 1, "the academy_readonly role must exist for this check to mean anything");
    for (const table of TABLES) {
      for (const who of ["academy_readonly", "public"]) {
        const { rows } = await c.query(
          `select has_table_privilege($1, $2, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') p`,
          [who, table],
        );
        assert.equal(rows[0].p, false, `${who} on ${table}`);
        const cols = await c.query(
          `select a.attname from pg_attribute a
            where a.attrelid = $2::regclass and a.attnum > 0 and not a.attisdropped
              and has_column_privilege($1, a.attrelid, a.attnum, 'SELECT,INSERT,UPDATE,REFERENCES')`,
          [who, table],
        );
        assert.deepEqual(cols.rows, [], `${who}: column privileges on ${table}`);
      }
    }
    await onlyTheOwner(c);
  });

  own(
    "a cluster with default privileges for academy_readonly and PUBLIC: still no grant on the new tables, columns and function",
    async ({ db, c }) => {
      // The OAuth siblings end with a REVOKE for this case; without one the default privileges of the
      // schema reach every table and function the migration creates.
      await c.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO academy_readonly, PUBLIC`,
      );
      await c.query(
        `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO academy_readonly`,
      );
      // The control: the default privileges do reach a table created now, so the check below can fail.
      await c.query(`CREATE TABLE default_acl_control (x int)`);
      const control = await c.query(
        `select has_table_privilege('academy_readonly', 'default_acl_control', 'SELECT') p`,
      );
      assert.equal(control.rows[0].p, true, "the default privileges are in force");
      await migrate(db.url, UPTO);
      await onlyTheOwner(c);
      for (const table of TABLES) {
        for (const who of ["academy_readonly", "public"]) {
          const { rows } = await c.query(
            `select has_table_privilege($1, $2, 'SELECT,INSERT,UPDATE,DELETE') p`,
            [who, table],
          );
          assert.equal(rows[0].p, false, `${who} on ${table}`);
        }
      }
    },
  );

  it("the tables hold no storage or catalogue attribute the DDL does not name: logged, no options, no row security, no replica identity, no collation, no statistics (design: Data model)", async () => {
    const rels = await c.query(
      `select c.relname, c.relkind, c.relpersistence, c.reloptions::text opts, c.relrowsecurity rls,
              c.relforcerowsecurity frls, c.relreplident ri, c.reltablespace ts, c.relispartition part,
              obj_description(c.oid, 'pg_class') descr, pg_get_userbyid(c.relowner)::text owner,
              (select count(*)::int from pg_inherits i where i.inhrelid = c.oid or i.inhparent = c.oid) inh,
              (select count(*)::int from pg_policy p where p.polrelid = c.oid) pol,
              (select count(*)::int from pg_statistic_ext e where e.stxrelid = c.oid) stx,
              (select count(*)::int from pg_rewrite w where w.ev_class = c.oid) rul,
              (select count(*)::int from pg_trigger g where g.tgrelid = c.oid and not g.tgisinternal) trg
         from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'academy\\_session%'
          and c.relkind in ('r', 'p', 'i') order by 1`,
    );
    assert.deepEqual(
      rows(rels)
        .map((r) => r.relname)
        .sort(),
      NEW_RELATIONS.map(([n]) => n).sort(),
      "every new relation and index is looked at",
    );
    const owner = (
      await c.query(`select pg_get_userbyid(relowner)::text o from pg_class where relname = 'attempts'`)
    ).rows[0].o;
    for (const r of rels.rows) {
      const where = `${r.relkind} ${r.relname}`;
      assert.equal(
        r.relpersistence,
        "p",
        `${where}: an UNLOGGED or temporary relation loses its rows on a crash`,
      );
      assert.equal(r.opts, null, `${where}: storage options`);
      assert.equal(r.rls, false, `${where}: row level security`);
      assert.equal(r.frls, false, `${where}: forced row level security`);
      assert.equal(r.ts, 0, `${where}: the default tablespace`);
      assert.equal(r.part, false, `${where}: partition`);
      assert.equal(r.descr, null, `${where}: comment`);
      assert.equal(r.owner, owner, `${where}: owned by the owner of attempts`);
      assert.equal(r.inh, 0, `${where}: inheritance`);
      assert.equal(r.pol, 0, `${where}: policies`);
      assert.equal(r.stx, 0, `${where}: extended statistics`);
      assert.equal(r.rul, 0, `${where}: rules`);
      assert.equal(r.trg, 0, `${where}: triggers of its own`);
      // Replica identity: the primary key (the default) on a table, none on an index.
      if (r.relkind === "r") assert.equal(r.ri, "d", `${where}: replica identity`);
    }
    // Columns: the collation, storage, statistics target, options, identity and generation of the type's default.
    const cols = await c.query(
      `select c.relname, a.attname, a.attcollation = t.typcollation default_coll, a.attstorage = t.typstorage default_storage,
              a.attcompression compression, (a.attstattarget is null or a.attstattarget = -1) default_stat,
              a.attidentity idn, a.attgenerated gen, col_description(c.oid, a.attnum) descr
         from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_type t on t.oid = a.atttypid
        where c.relname = any($1) and c.relkind = 'r' and a.attnum > 0 and not a.attisdropped`,
      [TABLES],
    );
    assert.equal(
      cols.rowCount,
      Object.values(COLUMNS).reduce((n, l) => n + l.length, 0),
      "every column of the four tables is looked at",
    );
    for (const r of cols.rows) {
      const where = `${r.relname}.${r.attname}`;
      assert.equal(r.default_coll, true, `${where}: a collation of its own`);
      assert.equal(r.default_storage, true, `${where}: storage`);
      assert.equal(r.compression, "", `${where}: compression`);
      assert.equal(r.default_stat, true, `${where}: statistics target`);
      assert.equal(r.idn, "", `${where}: identity`);
      assert.equal(r.gen, "", `${where}: generated`);
      assert.equal(r.descr, null, `${where}: comment`);
    }
    // No sequence or other relation of any kind is new beyond the tables and their indexes.
    const kinds = await c.query(
      `select relname, relkind from pg_class where relnamespace = 'public'::regnamespace
         and relname like 'academy\\_session%' and relkind not in ('r', 'i')`,
    );
    assert.deepEqual(kinds.rows, []);
  });

  // What the indexes are for (AM-1, AM-2, AM-14), asked of the planner with
  // sequential scans switched off, so that a missing index shows as a Seq Scan.
  const PLANS = [
    [
      "academy_session_user serves the deletes by learner (clear history, the trigger, the cascade from user)",
      `DELETE FROM academy_session WHERE user_id = 'u-x'`,
      "academy_session_user",
    ],
    [
      "academy_session_expiry serves the purge's selection by expires_at",
      `SELECT id FROM academy_session WHERE expires_at < now() - interval '60 days'`,
      "academy_session_expiry",
    ],
    [
      "academy_session_start_session serves every WHERE session_id on the receipts",
      `DELETE FROM academy_session_start WHERE session_id = '${uid()}'`,
      "academy_session_start_session",
    ],
    [
      "academy_session_start_session serves the receipts in the order (created_at, start_key) with no sort",
      `SELECT start_key FROM academy_session_start WHERE session_id = '${uid()}' ORDER BY created_at, start_key`,
      "academy_session_start_session",
      { noSort: true },
    ],
    [
      "academy_session_quota_day serves the purge's selection of stale quota rows by day",
      `SELECT user_id FROM academy_session_quota WHERE day < current_date - 2`,
      "academy_session_quota_day",
    ],
  ];
  for (const [name, statement, index, opts = {}] of PLANS) {
    it(name, async () => {
      const plan = await inTx(async () => {
        await c.query("SET LOCAL enable_seqscan = off");
        return (await c.query(`EXPLAIN (FORMAT JSON) ${statement}`)).rows[0]["QUERY PLAN"][0].Plan;
      });
      const nodes = (p) => [p, ...(p.Plans ?? []).flatMap(nodes)];
      const all = nodes(plan);
      assert.ok(all.length >= 1, "the plan could not be read");
      assert.deepEqual([...new Set(all.filter((n) => n["Index Name"]).map((n) => n["Index Name"]))], [index]);
      assert.equal(all.filter((n) => n["Node Type"] === "Seq Scan").length, 0);
      if (opts.noSort) assert.equal(all.filter((n) => n["Node Type"] === "Sort").length, 0);
    });
  }

  it("the default of the receipt time is the time of the insert, not of the transaction (AM-1)", async () => {
    await accepted(async () => {
      const u = await mkUser();
      const s = await mkSession(u);
      const first = await mkStart(u, s);
      // The driver truncates timestamps to milliseconds, so two inserts in the same millisecond would compare equal.
      await c.query(`select pg_sleep(0.02)`);
      const second = await mkStart(u, s);
      assert.ok(second.created_at > first.created_at, "two receipts of one transaction are ordered by time");
      const now = (await c.query(`select now() n`)).rows[0].n;
      assert.notEqual(first.created_at.getTime(), now.getTime(), "not the start of the transaction");
    });
  });
});

// ==================================================================================
// Every rule taken alone
// ==================================================================================
describe("academy_session: value sets, each value accepted and an unlisted one refused", () => {
  const SETS = [
    {
      column: "mode",
      values: ["practice", "mock_exam"],
      bad: "quiz",
      def: "CHECK ((mode = ANY (ARRAY['practice'::text, 'mock_exam'::text])))",
      row: (v) => ({ mode: v }),
    },
    {
      column: "filter",
      values: ["remaining", "mistakes", "all"],
      bad: "everything",
      def: "CHECK ((filter = ANY (ARRAY['remaining'::text, 'mistakes'::text, 'all'::text])))",
      row: (v) => ({ filter: v }),
    },
    {
      column: "status",
      values: ["active", "finished"],
      bad: "paused",
      def: "CHECK ((status = ANY (ARRAY['active'::text, 'finished'::text])))",
      row: (v) => (v === "finished" ? { ...FINISHED } : { status: v }),
      badRow: (v) => ({ status: v }),
    },
    {
      column: "finished_reason",
      values: ["completed", "ended_by_learner", "content_unavailable", "replaced", "expired"],
      bad: "abandoned",
      def: "CHECK ((finished_reason = ANY (ARRAY['completed'::text, 'ended_by_learner'::text, 'content_unavailable'::text, 'replaced'::text, 'expired'::text])))",
      row: (v) => ({ ...FINISHED, finished_reason: v }),
    },
  ];
  for (const { column, values, bad, def, row, badRow = row } of SETS) {
    for (const v of values) {
      it(`${column} = ${v} is accepted`, () =>
        accepted(async () => {
          const u = await mkUser();
          await mkSession(u, row(v));
        }));
    }
    it(`${column} = ${bad} is refused by its own check`, () =>
      refused(
        async () => {
          const u = await mkUser();
          await mkSession(u, badRow(bad));
        },
        { code: "23514", table: "academy_session", def },
      ));
  }

  it("a null filter, mode, status or course_id, bank_version or expires_at is refused (NOT NULL)", async () => {
    for (const column of ["mode", "filter", "status", "course_id", "bank_version", "expires_at", "user_id"]) {
      /** @type {any} */
      let err;
      await inTx(async () => {
        const u = await mkUser();
        try {
          await mkSession(u, { [column]: null });
        } catch (e) {
          err = e;
        }
      });
      assert.equal(err?.code, "23502", `${column}: ${err?.message}`);
      assert.equal(err.column, column);
    }
  });
});

describe("academy_session: a finished session carries its five finish values, an active one none (AM-12)", () => {
  // The five columns that the status ties together; each rule is tried alone, in both directions.
  /** @type {Array<[string, any]>} */
  const FIELDS = [
    ["finished_reason", "completed"],
    ["score_denominator", 2],
    ["finished_at", new Date()],
    ["score_correct", 1],
    ["withdrawn_count", 0],
  ];
  it("a finished session with all five is accepted, an active one with none is accepted", () =>
    accepted(async () => {
      const u = await mkUser();
      await mkSession(u, { ...FINISHED });
      await mkSession(u, {});
    }));
  for (const [field, value] of FIELDS) {
    const def = `CHECK (((status = 'finished'::text) = (${field} IS NOT NULL)))`;
    it(`finished without ${field} is refused by the check on ${field} alone`, () =>
      refused(
        async () => {
          const u = await mkUser();
          await mkSession(u, { ...FINISHED, [field]: null });
        },
        { code: "23514", table: "academy_session", def },
      ));
    it(`active with only ${field} set is refused by the check on ${field} alone`, () =>
      refused(
        async () => {
          const u = await mkUser();
          await mkSession(u, { [field]: value });
        },
        { code: "23514", table: "academy_session", def },
      ));
  }
});

describe("academy_session: one active session per learner, course and mode", () => {
  const ONE = "UNIQUE INDEX (user_id, course_id, mode) WHERE (status = 'active'::text)";
  const refuse = (fn) => refused(fn, { code: "23505", table: "academy_session", def: ONE });

  it("a second active session of the same learner, course and mode is refused", () =>
    refuse(async () => {
      const u = await mkUser();
      await mkSession(u, { course_id: "c1" });
      await mkSession(u, { course_id: "c1" });
    }));
  it("the domain is not part of the key: another domain does not make it a different session", () =>
    refuse(async () => {
      const u = await mkUser();
      await mkSession(u, { course_id: "c1", domain_id: "domain-1" });
      await mkSession(u, { course_id: "c1", domain_id: "domain-2" });
    }));
  it("the filter and the version are not part of the key either", () =>
    refuse(async () => {
      const u = await mkUser();
      await mkSession(u, { course_id: "c1", filter: "all" });
      await mkSession(u, { course_id: "c1", filter: "mistakes", version: 7 });
    }));
  it("another course is accepted", () =>
    accepted(async () => {
      const u = await mkUser();
      await mkSession(u, { course_id: "c1" });
      await mkSession(u, { course_id: "c2" });
    }));
  it("another mode is accepted", () =>
    accepted(async () => {
      const u = await mkUser();
      await mkSession(u, { course_id: "c1", mode: "practice" });
      await mkSession(u, { course_id: "c1", mode: "mock_exam" });
    }));
  it("another learner is accepted", () =>
    accepted(async () => {
      await mkSession(await mkUser(), { course_id: "c1" });
      await mkSession(await mkUser(), { course_id: "c1" });
    }));
  it("a finished session does not count: any number of them beside one active one", () =>
    accepted(async () => {
      const u = await mkUser();
      await mkSession(u, { course_id: "c1", ...FINISHED });
      await mkSession(u, { course_id: "c1", ...FINISHED, finished_reason: "replaced" });
      await mkSession(u, { course_id: "c1" });
    }));
  it("finishing the active session frees the slot", () =>
    accepted(async () => {
      const u = await mkUser();
      const first = await mkSession(u, { course_id: "c1" });
      await c.query(
        `update academy_session set status = 'finished', finished_reason = 'completed', finished_at = now(),
                score_correct = 0, score_denominator = 1, withdrawn_count = 0 where id = $1`,
        [first],
      );
      await mkSession(u, { course_id: "c1" });
    }));
});

describe("academy_session: foreign keys and the unique pair (AM-14)", () => {
  it("a session of an unknown learner is refused", () =>
    refused(() => mkSession(`u-${uid()}`), {
      code: "23503",
      table: "academy_session",
      def: 'FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE',
    }));
  it("deleting the learner deletes the sessions, items, receipts and quota rows, nobody else's", () =>
    accepted(async () => {
      const [a, b] = [await mkUser(), await mkUser()];
      const sa = await mkSession(a);
      const sb = await mkSession(b);
      await mkItem(sa);
      await mkItem(sb);
      await mkStart(a, sa);
      await mkStart(b, sb);
      await mkQuota(a);
      await mkQuota(b);
      await c.query(`delete from "user" where id = $1`, [a]);
      const left = async (table, col) =>
        (await c.query(`select count(*)::int n from ${table} where ${col} = $1`, [a])).rows[0].n;
      assert.equal(await left("academy_session", "user_id"), 0);
      assert.equal(await left("academy_session_start", "user_id"), 0);
      assert.equal(await left("academy_session_quota", "user_id"), 0);
      assert.equal(
        (await c.query(`select count(*)::int n from academy_session_item where session_id = $1`, [sa]))
          .rows[0].n,
        0,
      );
      for (const table of [
        "academy_session",
        "academy_session_item",
        "academy_session_start",
        "academy_session_quota",
      ]) {
        const col = table === "academy_session_item" ? "session_id" : "user_id";
        const val = table === "academy_session_item" ? sb : b;
        assert.equal(
          (await c.query(`select count(*)::int n from ${table} where ${col} = $1`, [val])).rows[0].n,
          1,
          table,
        );
      }
    }));
  it("the pair (id, user_id) is unique, which the composite foreign key of the receipts needs", async () => {
    const { rows } = await c.query(
      `select a.attname from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any (k.conkey)
        where k.conrelid = 'academy_session'::regclass and k.contype = 'u' order by array_position(k.conkey, a.attnum)`,
    );
    assert.deepEqual(
      rows.map((r) => r.attname),
      ["id", "user_id"],
    );
  });
});

describe("academy_session_item", () => {
  it("the same position twice in one session is refused, in two sessions it is accepted", async () => {
    await refused(
      async () => {
        const s = await mkSession(await mkUser());
        await mkItem(s, { position: 0 });
        await mkItem(s, { position: 0 });
      },
      { code: "23505", table: "academy_session_item", def: 'PRIMARY KEY (session_id, "position")' },
    );
    await accepted(async () => {
      const u = await mkUser();
      await mkItem(await mkSession(u, { course_id: "c1" }), { position: 0 });
      await mkItem(await mkSession(u, { course_id: "c2" }), { position: 0 });
    });
  });
  it("the same question twice in one session is refused, in two sessions it is accepted", async () => {
    await refused(
      async () => {
        const s = await mkSession(await mkUser());
        await mkItem(s, { position: 0, question_id: "q-same" });
        await mkItem(s, { position: 1, question_id: "q-same" });
      },
      { code: "23505", table: "academy_session_item", def: "UNIQUE (session_id, question_id)" },
    );
    await accepted(async () => {
      const u = await mkUser();
      await mkItem(await mkSession(u, { course_id: "c1" }), { question_id: "q-same" });
      await mkItem(await mkSession(u, { course_id: "c2" }), { question_id: "q-same" });
    });
  });
  it("the same action key twice in one session is refused; in two sessions, or as null twice, it is accepted", async () => {
    const key = uid();
    await refused(
      async () => {
        const s = await mkSession(await mkUser());
        await mkItem(s, { position: 0, action_key: key });
        await mkItem(s, { position: 1, action_key: key });
      },
      { code: "23505", table: "academy_session_item", def: "UNIQUE (session_id, action_key)" },
    );
    await accepted(async () => {
      const u = await mkUser();
      await mkItem(await mkSession(u, { course_id: "c1" }), { action_key: key });
      await mkItem(await mkSession(u, { course_id: "c2" }), { action_key: key });
    });
    await accepted(async () => {
      const s = await mkSession(await mkUser());
      await mkItem(s, { position: 0 });
      await mkItem(s, { position: 1 });
      await mkItem(s, { position: 2 });
    });
  });
  it("one attempt can belong to one item only; items without an attempt can be many", async () => {
    await refused(
      async () => {
        const u = await mkUser();
        const a = await mkAttempt(u);
        const s = await mkSession(u);
        await mkItem(s, { position: 0, ...answered(a) });
        await mkItem(s, { position: 1, ...answered(a) });
      },
      { code: "23505", table: "academy_session_item", def: "UNIQUE (attempt_id)" },
    );
    await refused(
      async () => {
        const u = await mkUser();
        const a = await mkAttempt(u);
        await mkItem(await mkSession(u, { course_id: "c1" }), { ...answered(a) });
        await mkItem(await mkSession(u, { course_id: "c2" }), { ...answered(a) });
      },
      { code: "23505", table: "academy_session_item", def: "UNIQUE (attempt_id)" },
    );
    await accepted(async () => {
      const u = await mkUser();
      const s = await mkSession(u);
      for (let i = 0; i < 3; i++) await mkItem(s, { position: i, ...answered(await mkAttempt(u)) });
    });
  });
  it("an attempt needs a selected option; a selected option without an attempt is accepted (mock_exam is reserved)", async () => {
    await refused(
      async () => {
        const u = await mkUser();
        const s = await mkSession(u);
        await mkItem(s, { attempt_id: await mkAttempt(u) });
      },
      {
        code: "23514",
        table: "academy_session_item",
        def: "CHECK (((attempt_id IS NULL) OR (selected_option_id IS NOT NULL)))",
      },
    );
    await accepted(async () => {
      const u = await mkUser();
      const s = await mkSession(u);
      await mkItem(s, { position: 0, ...answered(await mkAttempt(u)) });
      await mkItem(s, { position: 1, selected_option_id: "b" });
      await mkItem(s, { position: 2 });
    });
  });
  it("a skipped item has no selected option; skipped alone, selected alone and neither are accepted", async () => {
    await refused(
      async () => {
        const s = await mkSession(await mkUser());
        await mkItem(s, { skipped_at: new Date(), selected_option_id: "a" });
      },
      {
        code: "23514",
        table: "academy_session_item",
        def: "CHECK (((skipped_at IS NULL) OR (selected_option_id IS NULL)))",
      },
    );
    await accepted(async () => {
      const s = await mkSession(await mkUser());
      await mkItem(s, { position: 0, skipped_at: new Date() });
      await mkItem(s, { position: 1, selected_option_id: "c" });
      await mkItem(s, { position: 2 });
    });
  });
  for (const v of ["web", "mcp", null]) {
    it(`answered_via = ${v} is accepted`, () =>
      accepted(async () => {
        await mkItem(await mkSession(await mkUser()), { answered_via: v });
      }));
  }
  it("answered_via = sms is refused by its own check", () =>
    refused(
      async () => {
        await mkItem(await mkSession(await mkUser()), { answered_via: "sms" });
      },
      {
        code: "23514",
        table: "academy_session_item",
        def: "CHECK ((answered_via = ANY (ARRAY['web'::text, 'mcp'::text])))",
      },
    ));
  it("an item of an unknown session is refused", () =>
    refused(() => mkItem(uid()), {
      code: "23503",
      table: "academy_session_item",
      def: "FOREIGN KEY (session_id) REFERENCES academy_session(id) ON DELETE CASCADE",
    }));
  it("an item of an unknown attempt is refused", () =>
    refused(
      async () => {
        const s = await mkSession(await mkUser());
        await mkItem(s, { ...answered(uid()) });
      },
      {
        code: "23503",
        table: "academy_session_item",
        def: "FOREIGN KEY (attempt_id) REFERENCES attempts(id) ON DELETE CASCADE",
      },
    ));
  it("deleting a session deletes its items and receipts and no attempt", () =>
    accepted(async () => {
      const u = await mkUser();
      const a = await mkAttempt(u);
      const s = await mkSession(u);
      await mkItem(s, { position: 0, ...answered(a) });
      await mkItem(s, { position: 1 });
      await mkStart(u, s);
      await mkStart(u, s, { resumed: true });
      await c.query(`delete from academy_session where id = $1`, [s]);
      assert.equal(
        (await c.query(`select count(*)::int n from academy_session_item where session_id = $1`, [s])).rows[0]
          .n,
        0,
      );
      assert.equal(
        (await c.query(`select count(*)::int n from academy_session_start where session_id = $1`, [s]))
          .rows[0].n,
        0,
      );
      assert.equal((await c.query(`select count(*)::int n from attempts where id = $1`, [a])).rows[0].n, 1);
    }));
  it("deleting an attempt deletes the item that names it and leaves the session and the other items (the foreign key alone)", () =>
    accepted(async () => {
      const u = await mkUser();
      const a = await mkAttempt(u);
      const s = await mkSession(u);
      await mkItem(s, { position: 0, ...answered(a) });
      await mkItem(s, { position: 1 });
      // The trigger would delete the whole session; with it off only the cascade is left to see.
      await c.query(`alter table attempts disable trigger ${FN}`);
      await c.query(`delete from attempts where id = $1`, [a]);
      const items = await c.query(
        `select position from academy_session_item where session_id = $1 order by 1`,
        [s],
      );
      assert.deepEqual(
        items.rows.map((r) => r.position),
        [1],
      );
      assert.equal(
        (await c.query(`select count(*)::int n from academy_session where id = $1`, [s])).rows[0].n,
        1,
      );
    }));
});

describe("academy_session_start", () => {
  it("a receipt key is unique per learner; the same key for another learner is accepted", async () => {
    const key = uid();
    await refused(
      async () => {
        const u = await mkUser();
        const s = await mkSession(u);
        await mkStart(u, s, { start_key: key });
        await mkStart(u, s, { start_key: key });
      },
      { code: "23505", table: "academy_session_start", def: "PRIMARY KEY (user_id, start_key)" },
    );
    await refused(
      async () => {
        const u = await mkUser();
        await mkStart(u, await mkSession(u, { course_id: "c1" }), { start_key: key });
        await mkStart(u, await mkSession(u, { course_id: "c2" }), { start_key: key });
      },
      { code: "23505", table: "academy_session_start", def: "PRIMARY KEY (user_id, start_key)" },
    );
    await accepted(async () => {
      const [a, b] = [await mkUser(), await mkUser()];
      await mkStart(a, await mkSession(a), { start_key: key });
      await mkStart(b, await mkSession(b), { start_key: key });
    });
  });
  it("many receipts of one session, resumed ones included, are accepted", () =>
    accepted(async () => {
      const u = await mkUser();
      const s = await mkSession(u);
      await mkStart(u, s);
      for (let i = 0; i < 5; i++) await mkStart(u, s, { resumed: true });
    }));
  it("a receipt whose user_id is not the owner of its session is refused by the composite key alone", () =>
    refused(
      async () => {
        const [owner, other] = [await mkUser(), await mkUser()];
        const s = await mkSession(owner);
        // The learner exists and the session exists: only the pair does not.
        await mkStart(other, s);
      },
      {
        code: "23503",
        table: "academy_session_start",
        def: "FOREIGN KEY (session_id, user_id) REFERENCES academy_session(id, user_id) ON DELETE CASCADE",
      },
    ));
  it("a receipt by the owner is accepted", () =>
    accepted(async () => {
      const u = await mkUser();
      await mkStart(u, await mkSession(u));
    }));
  it("a receipt of an unknown session is refused by a foreign key to the session", async () => {
    /** @type {any} */
    let err;
    await inTx(async () => {
      const u = await mkUser();
      try {
        await mkStart(u, uid());
      } catch (e) {
        err = e;
      }
    });
    assert.equal(err?.code, "23503", err?.message);
    const rule = await ruleOf(err);
    assert.equal(rule.table, "academy_session_start");
    assert.match(
      rule.def,
      /^FOREIGN KEY \(session_id(, user_id)?\) REFERENCES academy_session\(id(, user_id)?\) ON DELETE CASCADE$/,
    );
  });
  it("a receipt of an unknown learner is refused", async () => {
    /** @type {any} */
    let err;
    await inTx(async () => {
      const u = await mkUser();
      const s = await mkSession(u);
      try {
        await mkStart(`u-${uid()}`, s);
      } catch (e) {
        err = e;
      }
    });
    assert.equal(err?.code, "23503", err?.message);
    assert.equal((await ruleOf(err)).table, "academy_session_start");
  });
  it("deleting the learner deletes the receipts", () =>
    accepted(async () => {
      const u = await mkUser();
      await mkStart(u, await mkSession(u));
      await c.query(`delete from "user" where id = $1`, [u]);
      assert.equal(
        (await c.query(`select count(*)::int n from academy_session_start where user_id = $1`, [u])).rows[0]
          .n,
        0,
      );
    }));
});

describe("academy_session_quota", () => {
  it("one row per learner, day and channel: a repeat is refused, another channel, day or learner is accepted", async () => {
    await refused(
      async () => {
        const u = await mkUser();
        await mkQuota(u);
        await mkQuota(u);
      },
      { code: "23505", table: "academy_session_quota", def: "PRIMARY KEY (user_id, day, channel)" },
    );
    await accepted(async () => {
      const [a, b] = [await mkUser(), await mkUser()];
      await mkQuota(a, { channel: "web" });
      await mkQuota(a, { channel: "mcp" });
      await mkQuota(a, { channel: "web", day: "2026-12-02" });
      await mkQuota(b, { channel: "web" });
    });
  });
  for (const v of ["web", "mcp"]) {
    it(`channel = ${v} is accepted`, () =>
      accepted(async () => {
        await mkQuota(await mkUser(), { channel: v });
      }));
  }
  it("channel = sms is refused by its own check", () =>
    refused(
      async () => {
        await mkQuota(await mkUser(), { channel: "sms" });
      },
      {
        code: "23514",
        table: "academy_session_quota",
        def: "CHECK ((channel = ANY (ARRAY['web'::text, 'mcp'::text])))",
      },
    ));
  it("a row of an unknown learner is refused", () =>
    refused(() => mkQuota(`u-${uid()}`), {
      code: "23503",
      table: "academy_session_quota",
      def: 'FOREIGN KEY (user_id) REFERENCES "user"(id) ON DELETE CASCADE',
    }));
});

// ==================================================================================
// The trigger on attempts
// ==================================================================================
describe("the trigger on attempts: what an old clear erases and what survives", () => {
  const counts = async (u) =>
    (
      await c.query(
        `select (select count(*) from attempts where user_id = $1)::int attempts,
                (select count(*) from academy_session where user_id = $1)::int sessions,
                (select count(*) from academy_session_item i join academy_session s on s.id = i.session_id where s.user_id = $1)::int items,
                (select count(*) from academy_session_start where user_id = $1)::int receipts,
                (select count(*) from academy_session_quota where user_id = $1)::int quota`,
        [u],
      )
    ).rows[0];

  /**
   * A learner with answers, a finished session and sessions that hold no
   * answer (one active and skip-only, one finished and skip-only), another
   * learner with an answered session, and a third learner with a skip-only
   * session and no attempt at all.
   */
  async function world() {
    const [A, B, C] = [await mkUser(), await mkUser(), await mkUser()];
    const [a1, a2, b1] = [await mkAttempt(A), await mkAttempt(A), await mkAttempt(B)];
    const S1 = await mkSession(A, { course_id: "course-1" });
    await mkItem(S1, { position: 0, ...answered(a1) });
    await mkItem(S1, { position: 1 });
    const S2 = await mkSession(A, { course_id: "course-2", ...FINISHED });
    await mkItem(S2, { position: 0, ...answered(a2) });
    const S3 = await mkSession(A, { course_id: "course-3" });
    await mkItem(S3, { position: 0, skipped_at: new Date() });
    const S4 = await mkSession(A, {
      course_id: "course-4",
      ...FINISHED,
      finished_reason: "ended_by_learner",
    });
    await mkItem(S4, { position: 0, skipped_at: new Date() });
    await mkStart(A, S1);
    await mkStart(A, S1, { resumed: true });
    await mkStart(A, S2);
    await mkQuota(A, { channel: "web" });
    await mkQuota(A, { channel: "mcp" });
    const SB = await mkSession(B);
    await mkItem(SB, { position: 0, ...answered(b1) });
    await mkStart(B, SB);
    await mkQuota(B);
    const SC = await mkSession(C);
    await mkItem(SC, { position: 0, skipped_at: new Date() });
    await mkStart(C, SC);
    await mkQuota(C);
    const was = {
      A: { attempts: 2, sessions: 4, items: 5, receipts: 3, quota: 2 },
      B: { attempts: 1, sessions: 1, items: 1, receipts: 1, quota: 1 },
      C: { attempts: 0, sessions: 1, items: 1, receipts: 1, quota: 1 },
    };
    assert.deepEqual(await counts(A), was.A);
    assert.deepEqual(await counts(B), was.B);
    assert.deepEqual(await counts(C), was.C);
    return { A, B, C, was, ids: { a1, a2, b1, S1, SC } };
  }
  // pg_stat_xact_user_functions also holds the counts of earlier transactions of this connection
  // that have not been flushed yet, so the calls of a statement are a difference.
  const calls = async () =>
    (
      await c.query(
        `select coalesce(sum(calls), 0)::int n from pg_stat_xact_user_functions where funcname = $1`,
        [FN],
      )
    ).rows[0].n;
  const callsOf = async (statement, params) => {
    await c.query(`SET LOCAL track_functions = 'pl'`);
    const before = await calls();
    await c.query(statement, params);
    return (await calls()) - before;
  };

  it("the old clear (DELETE FROM attempts WHERE user_id = $1) removes every session of that learner, finished and skip-only ones included, with their items and receipts", () =>
    inTx(async () => {
      const { A, B, C, was } = await world();
      await c.query(`DELETE FROM attempts WHERE user_id = $1`, [A]);
      assert.deepEqual(await counts(A), { attempts: 0, sessions: 0, items: 0, receipts: 0, quota: 2 });
      assert.deepEqual(await counts(B), was.B);
      assert.deepEqual(await counts(C), was.C);
    }));

  it("the quota rows survive the clear, the web and the mcp one alike, and so does the user", () =>
    inTx(async () => {
      const { A } = await world();
      await c.query(`DELETE FROM attempts WHERE user_id = $1`, [A]);
      const q = await c.query(`select channel from academy_session_quota where user_id = $1 order by 1`, [A]);
      assert.deepEqual(
        q.rows.map((r) => r.channel),
        ["mcp", "web"],
      );
      assert.equal((await c.query(`select count(*)::int n from "user" where id = $1`, [A])).rows[0].n, 1);
    }));

  it("a skip-only session survives a clear that deleted no attempt of that learner", () =>
    inTx(async () => {
      const { A, C, was } = await world();
      await c.query(`DELETE FROM attempts WHERE user_id = $1`, [C]);
      assert.deepEqual(await counts(C), was.C, "C has no attempt: the clear deleted nothing");
      await c.query(`DELETE FROM attempts WHERE user_id = 'nobody'`);
      await c.query(`DELETE FROM attempts WHERE false`);
      assert.deepEqual(await counts(C), was.C);
      await c.query(`DELETE FROM attempts WHERE user_id = $1`, [A]);
      assert.deepEqual(await counts(C), was.C, "the clear of another learner leaves it");
    }));

  it("the same session goes as soon as the clear deletes one attempt of the learner", () =>
    inTx(async () => {
      const { C } = await world();
      await mkAttempt(C);
      await c.query(`DELETE FROM attempts WHERE user_id = $1`, [C]);
      assert.deepEqual(await counts(C), { attempts: 0, sessions: 0, items: 0, receipts: 0, quota: 1 });
    }));

  it("one statement over two learners removes both learners' sessions in one call of the function", () =>
    inTx(async () => {
      const { A, B, C, was } = await world();
      assert.equal(
        await callsOf(`DELETE FROM attempts WHERE user_id IN ($1, $2)`, [A, B]),
        1,
        "3 attempts of two learners, one statement, one call",
      );
      assert.equal((await counts(A)).sessions, 0);
      assert.equal((await counts(B)).sessions, 0);
      assert.deepEqual(await counts(C), was.C);
    }));

  it("a statement that deletes no row still fires and deletes nothing", () =>
    inTx(async () => {
      const { A, B, C, was } = await world();
      assert.equal(await callsOf(`DELETE FROM attempts WHERE user_id = 'nobody'`), 1);
      for (const [u, w] of [
        [A, was.A],
        [B, was.B],
        [C, was.C],
      ])
        assert.deepEqual(await counts(u), w);
    }));

  it("anonymous attempts (no learner) delete no session; beside a learner's they delete that learner's only", () =>
    inTx(async () => {
      const { A, B, C, was } = await world();
      await mkAttempt(null);
      await mkAttempt(null);
      await c.query(`DELETE FROM attempts WHERE user_id IS NULL`);
      for (const [u, w] of [
        [A, was.A],
        [B, was.B],
        [C, was.C],
      ])
        assert.deepEqual(await counts(u), w);
      await mkAttempt(null);
      await c.query(`DELETE FROM attempts WHERE user_id IS NULL OR user_id = $1`, [A]);
      assert.equal((await counts(A)).sessions, 0);
      assert.deepEqual(await counts(B), was.B);
      assert.deepEqual(await counts(C), was.C);
    }));

  it("an insert or an update of attempts deletes no session", () =>
    inTx(async () => {
      const { A, B, C, was } = await world();
      await mkAttempt(A);
      await mkAttempt(C);
      await c.query(`UPDATE attempts SET correct = NOT correct WHERE user_id = $1`, [B]);
      assert.equal((await counts(A)).sessions, was.A.sessions);
      assert.equal((await counts(B)).sessions, was.B.sessions);
      assert.equal((await counts(C)).sessions, was.C.sessions);
    }));

  it("deleting the account removes attempts, sessions, items, receipts and quota rows without an error, and nobody else's", () =>
    inTx(async () => {
      const { A, B, C, was } = await world();
      await c.query(`DELETE FROM "user" WHERE id = $1`, [A]);
      assert.deepEqual(await counts(A), { attempts: 0, sessions: 0, items: 0, receipts: 0, quota: 0 });
      assert.deepEqual(await counts(B), was.B);
      assert.deepEqual(await counts(C), was.C);
    }));

  it("deleting a learner's sessions first (the new clear) and then the attempts is fine, and deletes no attempt by itself", () =>
    inTx(async () => {
      const { A, B, was } = await world();
      await c.query(`DELETE FROM academy_session WHERE user_id = $1`, [A]);
      assert.deepEqual(await counts(A), { attempts: 2, sessions: 0, items: 0, receipts: 0, quota: 2 });
      await c.query(`DELETE FROM attempts WHERE user_id = $1`, [A]);
      assert.deepEqual(await counts(A), { attempts: 0, sessions: 0, items: 0, receipts: 0, quota: 2 });
      assert.deepEqual(await counts(B), was.B);
    }));

  // The rollout precondition of a function with invoker rights. The migration runs at boot with the
  // application's own DATABASE_URL, so the role that deletes attempts owns the session tables. A
  // role that does not (a maintenance role, a changed application role) fails every DELETE on
  // attempts, one that matches no row included, until it holds SELECT and DELETE on academy_session.
  // This pins that behaviour, so that changing it (SECURITY DEFINER, a grant) is a decision.
  own(
    "a role that is not the owner cannot delete attempts until it holds SELECT and DELETE on academy_session",
    async ({ c }) => {
      const role = `academy_sessmig_${uid().replaceAll("-", "").slice(0, 12)}`;
      const asRole = async (statement, params) => {
        await c.query("BEGIN");
        try {
          await c.query(`SET LOCAL ROLE "${role}"`);
          return await c.query(statement, params);
        } finally {
          await c.query("ROLLBACK");
        }
      };
      const u = await mkUser(c);
      const a = await mkAttempt(u, c);
      const session = await mkSession(u, {}, c);
      await insert("academy_session_item", { ...ITEM(0), session_id: session, ...answered(a) }, c);
      await c.query(`CREATE ROLE "${role}"`);
      try {
        await c.query(`GRANT SELECT, DELETE ON attempts TO "${role}"`);
        const denied = async (who) =>
          assert.rejects(asRole(`DELETE FROM attempts WHERE user_id = $1`, [who]), (/** @type {any} */ e) => {
            assert.equal(e.code, "42501");
            assert.match(e.message, /permission denied for table academy_session/);
            return true;
          });
        await denied(u);
        await denied("nobody");
        await c.query(`GRANT SELECT, DELETE ON academy_session TO "${role}"`);
        // The cascade to items and receipts runs with the rights of the table owner: nothing else is needed.
        await c.query("BEGIN");
        try {
          await c.query(`SET LOCAL ROLE "${role}"`);
          await c.query(`DELETE FROM attempts WHERE user_id = $1`, [u]);
          await c.query(`RESET ROLE`);
          assert.equal(
            (await c.query(`select count(*)::int n from academy_session where user_id = $1`, [u])).rows[0].n,
            0,
          );
          assert.equal((await c.query(`select count(*)::int n from academy_session_item`)).rows[0].n, 0);
        } finally {
          await c.query("ROLLBACK");
        }
      } finally {
        await c.query(`DROP OWNED BY "${role}"`);
        await c.query(`DROP ROLE "${role}"`);
      }
    },
    { to: UPTO },
  );
});

// ==================================================================================
// up, down, up
// ==================================================================================
/** A migration file for a directory built by copyDir: the module around `body`. */
const probe = (body) => `export const shorthands = undefined;\n${body}\n`;
/** A statement that stops the run and says what lock_timeout the transaction has by then. */
const raise = (what) =>
  `DO $$ BEGIN RAISE EXCEPTION 'probe ${what} lock_timeout=%', current_setting('lock_timeout'); END $$;`;

const NEW_RELATIONS = [
  ...TABLES.map((n) => [n, "r"]),
  ...[
    "academy_session_expiry",
    "academy_session_id_user_id_key",
    "academy_session_one_active",
    "academy_session_pkey",
    "academy_session_user",
    "academy_session_item_attempt_id_key",
    "academy_session_item_pkey",
    "academy_session_item_session_id_action_key_key",
    "academy_session_item_session_id_question_id_key",
    "academy_session_quota_day",
    "academy_session_quota_pkey",
    "academy_session_start_pkey",
    "academy_session_start_session",
  ].map((n) => [n, "i"]),
];

describe("up, down, up", () => {
  own(
    "up adds the four tables, the indexes, the function and the trigger, and changes nothing that existed",
    async ({ db, c }) => {
      await seedPrevious(c);
      await seedEveryTable(c);
      const previous = await schema(c);
      const before = await data(c);
      for (const [table, sum] of Object.entries(before)) {
        assert.ok(sum.n > 0, `${table} holds a row, so a statement that rewrites or deletes it shows`);
      }
      assert.equal(previous.migrations.length, files.filter((f) => f < FILE).length);

      await migrate(db.url, UPTO);
      const applied = await schema(c);

      // What is new, exactly.
      const known = (list, key) => new Set(list.map(key));
      assert.deepEqual(
        applied.relations
          .filter((r) => !known(previous.relations, (x) => x.relname).has(r.relname))
          .map((r) => [r.relname, r.relkind])
          .sort(),
        [...NEW_RELATIONS].sort(),
      );
      assert.deepEqual(
        applied.triggers
          .filter((t) => !previous.triggers.some((p) => p.tgname === t.tgname && p.t === t.t))
          .map((t) => [t.t, t.tgname]),
        [["attempts", FN]],
      );
      assert.deepEqual(
        applied.functions.filter((f) => !previous.functions.some((p) => p.f === f.f)).map((f) => f.f),
        [`${FN}()`],
      );
      assert.equal(applied.migrations.length, previous.migrations.length + 1);
      assert.ok(applied.migrations.some((m) => m.name === MIGRATION));

      // What existed is untouched: every column, constraint, index, trigger, function and privilege
      // of every old relation, attempts and "user" first among them (no column of attempts changes).
      const old = (rows, key) => rows.filter((r) => !String(r[key]).startsWith("academy_session"));
      assert.deepEqual(old(applied.columns, "table_name"), previous.columns);
      assert.deepEqual(old(applied.constraints, "t"), previous.constraints);
      assert.deepEqual(old(applied.indexes, "tablename"), previous.indexes);
      assert.deepEqual(
        applied.triggers.filter((t) => t.tgname !== FN),
        previous.triggers,
      );
      assert.deepEqual(
        applied.functions.filter((f) => f.f !== `${FN}()`),
        previous.functions,
      );
      assert.deepEqual(
        applied.relations.filter((r) => !NEW_RELATIONS.some(([n]) => n === r.relname)),
        previous.relations,
      );
      // The attributes the DDL text never mentions, read from the catalogue: the privileges of every
      // column (attacl), collation, storage and statistics of every column, and per relation the
      // owner, persistence, options, row security, replica identity and comment. A grant or a
      // revoke at column level, a changed option or a comment on an old relation shows here.
      assert.deepEqual(
        applied.attributes.filter((r) => !NEW_RELATIONS.some(([n]) => n === r.relname)),
        previous.attributes,
      );
      assert.ok(
        previous.attributes.some((a) => a.relname === "attempts" && a.acl !== null),
        "the previous schema has column privileges on attempts (for academy_readonly), so the check above can fail",
      );
      // Cluster-wide and schema-wide objects: default privileges, namespaces, extensions, and the
      // statistics objects, policies, rules and inheritance links of every relation (none is new).
      for (const k of [
        "defaultAcls",
        "namespaces",
        "extensions",
        "statistics",
        "policies",
        "rules",
        "inherits",
        "roles",
        "memberships",
        "roleSettings",
      ]) {
        assert.deepEqual(applied[k], previous[k], k);
      }
      assert.deepEqual(
        applied.types.filter((r) => !/^_?academy_session/.test(r.typname)),
        previous.types,
      );
      const attemptsColumns = (s) => s.columns.filter((r) => r.table_name === "attempts");
      assert.deepEqual(attemptsColumns(applied), attemptsColumns(previous));
      assert.ok(attemptsColumns(applied).length >= 6);
      assert.deepEqual(await data(c), before, "no row of any existing table is changed or rewritten");

      // Down gives back exactly the schema that was there, and the rows.
      await migrate(db.url, UPTO, "down");
      assert.deepEqual(
        await schema(c),
        previous,
        "down removes the tables, indexes, function and trigger and nothing else",
      );
      assert.deepEqual(await data(c), before);

      // Up again gives back exactly the schema of the first up; a further up has nothing to do.
      await migrate(db.url, UPTO);
      assert.deepEqual(await schema(c), applied);
      await migrate(db.url, UPTO);
      assert.deepEqual(await schema(c), applied);
      assert.deepEqual(await data(c), before);
    },
  );

  own(
    "down with sessions, items, receipts and quota rows present removes them and leaves every attempt and learner",
    async ({ db, c }) => {
      await migrate(db.url, UPTO);
      await seedEveryTable(c);
      const users = [await mkUser(c), await mkUser(c)];
      for (const u of users) {
        const a = await mkAttempt(u, c);
        const s = await mkSession(u, {}, c);
        await insert("academy_session_item", { ...ITEM(0), session_id: s, ...answered(a) }, c);
        await insert(
          "academy_session_start",
          { user_id: u, start_key: uid(), start_hash: H("s"), session_id: s, resumed: false },
          c,
        );
        await insert(
          "academy_session_quota",
          { user_id: u, day: "2026-12-01", channel: "web", sessions: 1, items: 1 },
          c,
        );
      }
      const before = await data(c);
      await migrate(db.url, UPTO, "down");
      assert.deepEqual(await data(c), before);
      const left = await c.query(`select relname from pg_class where relname like 'academy\\_session%'`);
      assert.deepEqual(left.rows, []);
      assert.equal((await c.query(`select 1 from pg_proc where proname = $1`, [FN])).rowCount, 0);
      assert.equal((await c.query(`select 1 from pg_trigger where tgname = $1`, [FN])).rowCount, 0);
      assert.equal((await c.query(`select 1 from pgmigrations where name = $1`, [MIGRATION])).rowCount, 0);
      // And the clear of the old image is the plain statement again.
      await c.query(`DELETE FROM attempts WHERE user_id = $1`, [users[0]]);
      assert.equal((await data(c)).attempts.n, before.attempts.n - 1);
    },
  );

  own(
    "up leaves lock_timeout as it found it for the migrations that follow in the same transaction",
    async ({ db, c }) => {
      const withProbe = copyDir("after-probe", (f) => f <= FILE, {
        "1755900000001_probe-after.mjs": probe(
          `export function up(pgm) { pgm.sql(\`${raise("after")}\`); }\nexport function down() {}`,
        ),
      });
      const initial = (await c.query(`show lock_timeout`)).rows[0].lock_timeout;
      await assert.rejects(migrate(db.url, withProbe), (/** @type {any} */ e) => {
        assert.match(e.message, /probe after lock_timeout=/);
        assert.equal(
          e.message.match(/probe after lock_timeout=(\S+)/)[1],
          initial,
          "the 5 s of the migration is not left behind",
        );
        return true;
      });
      assert.equal(
        (await c.query(`select 1 from pgmigrations where name = $1`, [MIGRATION])).rowCount,
        0,
        "the probe rolled the run back",
      );
    },
  );
  own(
    "down leaves lock_timeout as it found it for the migrations that follow in the same transaction",
    async ({ db, c }) => {
      const withProbe = copyDir("before-probe", (f) => f <= FILE, {
        "1755899999999_probe-before.mjs": probe(
          `export function up() {}\nexport function down(pgm) { pgm.sql(\`${raise("before")}\`); }`,
        ),
      });
      await migrate(db.url, withProbe);
      const initial = (await c.query(`show lock_timeout`)).rows[0].lock_timeout;
      // The newest migration goes first (this one), then the probe, which reads the setting.
      await assert.rejects(migrate(db.url, withProbe, "down", { count: 2 }), (/** @type {any} */ e) => {
        assert.match(e.message, /probe before lock_timeout=/);
        assert.equal(e.message.match(/probe before lock_timeout=(\S+)/)[1], initial);
        return true;
      });
      assert.equal(
        (await c.query(`select 1 from pgmigrations where name = $1`, [MIGRATION])).rowCount,
        1,
        "rolled back whole",
      );
    },
  );

  // The same, for every setting, not only lock_timeout: the SET LOCAL of this migration lasts to the
  // end of the transaction, which spans every pending migration. A probe before it stores all of
  // pg_settings in a temporary table of the connection, a probe after it names what differs.
  const STORE = `CREATE TEMP TABLE probe_settings AS SELECT name, setting FROM pg_settings;`;
  const DIFFER = `DO $$ BEGIN RAISE EXCEPTION 'probe settings stored=% differ=[%]',
    (SELECT count(*) FROM probe_settings),
    (SELECT coalesce(string_agg(s.name || '=' || s.setting, ',' ORDER BY s.name), '')
       FROM pg_settings s JOIN probe_settings p USING (name) WHERE s.setting IS DISTINCT FROM p.setting); END $$;`;
  /** @param {any} e */
  const settingsDiff = (e) => {
    const m = /probe settings stored=(\d+) differ=\[(.*)\]/.exec(e.message);
    assert.ok(m, `the probes did not report: ${e.message}`);
    assert.ok(Number(m[1]) > 100, "the settings were not read");
    return m[2];
  };
  own(
    "up leaves every setting as it found it for the migrations that follow in the same transaction",
    async ({ db }) => {
      const withProbes = copyDir("settings-up", (f) => f <= FILE, {
        "1755899999999_probe-store.mjs": probe(
          `export function up(pgm) { pgm.sql(\`${STORE}\`); }\nexport function down() {}`,
        ),
        "1755900000001_probe-differ.mjs": probe(
          `export function up(pgm) { pgm.sql(\`${DIFFER}\`); }\nexport function down() {}`,
        ),
      });
      await assert.rejects(migrate(db.url, withProbes), (/** @type {any} */ e) => {
        assert.equal(settingsDiff(e), "", "no setting differs after this migration");
        return true;
      });
    },
  );
  own(
    "down leaves every setting as it found it for the migrations that follow in the same transaction",
    async ({ db }) => {
      const withProbes = copyDir("settings-down", (f) => f <= FILE, {
        "1755899999999_probe-differ.mjs": probe(
          `export function up() {}\nexport function down(pgm) { pgm.sql(\`${DIFFER}\`); }`,
        ),
        "1755900000001_probe-store.mjs": probe(
          `export function up() {}\nexport function down(pgm) { pgm.sql(\`${STORE}\`); }`,
        ),
      });
      await migrate(db.url, withProbes);
      // Newest first: the store probe, this migration, then the probe that compares.
      await assert.rejects(migrate(db.url, withProbes, "down", { count: 3 }), (/** @type {any} */ e) => {
        assert.equal(settingsDiff(e), "", "no setting differs after this migration's down");
        return true;
      });
    },
  );
});

describe("down drops with no CASCADE: an unexpected dependent fails it loudly", () => {
  const CASES = [
    [
      "a view on academy_session",
      `CREATE VIEW dep_view AS SELECT id FROM academy_session`,
      "DROP VIEW dep_view",
    ],
    [
      "a view on academy_session_item",
      `CREATE VIEW dep_view AS SELECT session_id FROM academy_session_item`,
      "DROP VIEW dep_view",
    ],
    [
      "a view on academy_session_start",
      `CREATE VIEW dep_view AS SELECT start_key FROM academy_session_start`,
      "DROP VIEW dep_view",
    ],
    [
      "a view on academy_session_quota",
      `CREATE VIEW dep_view AS SELECT day FROM academy_session_quota`,
      "DROP VIEW dep_view",
    ],
    [
      "a foreign key to academy_session",
      `CREATE TABLE dep_fk (s uuid REFERENCES academy_session (id))`,
      "DROP TABLE dep_fk",
    ],
    [
      "a trigger of another table that uses the function",
      `CREATE TABLE dep_t (x int); CREATE TRIGGER dep_trg AFTER INSERT ON dep_t FOR EACH ROW EXECUTE FUNCTION ${FN}()`,
      "DROP TABLE dep_t",
    ],
  ];
  own(
    "each dependent makes down fail with 2BP01, changes nothing, and down goes through once it is gone",
    async ({ db, c }) => {
      const applied = await schema(c);
      for (const [what, create, cleanup] of CASES) {
        await c.query(create);
        const withDependent = await schema(c);
        await assert.rejects(
          migrate(db.url, UPTO, "down"),
          (/** @type {any} */ e) => {
            assert.equal(e.code, "2BP01", `${what}: ${e.message}`);
            return true;
          },
          what,
        );
        assert.deepEqual(await schema(c), withDependent, `${what}: the failed down left no trace`);
        assert.equal(
          (await c.query(`select 1 from pgmigrations where name = $1`, [MIGRATION])).rowCount,
          1,
          `${what}: still recorded`,
        );
        await c.query(cleanup);
        assert.deepEqual(await schema(c), applied, `${what}: back to the migrated schema`);
      }
      await migrate(db.url, UPTO, "down");
      assert.equal((await c.query(`select 1 from pgmigrations where name = $1`, [MIGRATION])).rowCount, 0);
    },
    { to: UPTO },
  );
});

// ==================================================================================
// Locks
// ==================================================================================
describe("the lock the migration takes", () => {
  /**
   * Runs `direction` on `dir` (whose last migration to run sleeps 3 s inside the transaction), reads
   * the relation locks the backend of that run holds while it sleeps, and returns them. Observed
   * on the backend of the run itself, picked by a name no other client can carry: two runs on one
   * server must not see each other. (application_name is cut at 63 bytes: a longer name would
   * never match what the server stores.)
   */
  async function footprint({ db, c }, dir, direction, over = {}) {
    const app = `lockprobe-${uid()}`;
    const url = new URL(db.url);
    url.searchParams.set("application_name", app);
    const running = migrate(url.toString(), dir, direction, over).then(
      () => null,
      (e) => e,
    );
    let locks = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !locks) {
      const sleeping = await c.query(
        `select pid from pg_stat_activity
          where application_name = $1 and datname = current_database() and state = 'active' and query like '%pg_sleep%'`,
        [app],
      );
      if (sleeping.rowCount > 1) assert.fail(`${sleeping.rowCount} backends carry the unique name ${app}`);
      if (sleeping.rowCount === 1) {
        locks = (
          await c.query(
            `select cl.relname, l.mode
               from pg_locks l join pg_class cl on cl.oid = l.relation
              where l.pid = $1 and l.locktype = 'relation' and l.granted
                and cl.relnamespace = 'public'::regnamespace and cl.relkind in ('r', 'p')
              order by 1, 2`,
            [sleeping.rows[0].pid],
          )
        ).rows;
      } else {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    const outcome = await running;
    assert.equal(outcome, null, outcome?.message);
    assert.ok(locks, "the migration was never seen waiting inside its transaction");
    // The run's own bookkeeping row is written in this transaction (a lock on a table created in the
    // transaction is not listed): proof that these are the locks of the migration's backend.
    assert.deepEqual(
      locks.filter((l) => l.relname === "pgmigrations"),
      [{ relname: "pgmigrations", mode: "RowExclusiveLock" }],
      `the locks of the migration's backend were not seen: ${JSON.stringify(locks)}`,
    );
    return locks.filter((l) => !TABLES.includes(l.relname) && l.relname !== "pgmigrations");
  }

  own(
    "up holds SHARE ROW EXCLUSIVE on attempts and user until it commits, and locks no other existing table",
    async (ctx) => {
      const hold = copyDir("hold-probe", (f) => f <= FILE, {
        "1755900000001_probe-hold.mjs": probe(
          "export function up(pgm) { pgm.sql(`SELECT pg_sleep(3);`); }\nexport function down() {}",
        ),
      });
      // Measured: the foreign keys read both tables (ACCESS SHARE) and hold them against writers
      // (SHARE ROW EXCLUSIVE) until the commit. No other existing table is locked at all.
      assert.deepEqual(await footprint(ctx, hold, "up"), [
        { relname: "attempts", mode: "AccessShareLock" },
        { relname: "attempts", mode: "ShareRowExclusiveLock" },
        { relname: "user", mode: "AccessShareLock" },
        { relname: "user", mode: "ShareRowExclusiveLock" },
      ]);
    },
  );

  own(
    "down holds ACCESS EXCLUSIVE on attempts and user until it commits, and locks no other existing table",
    async (ctx) => {
      // A probe that sorts before the migration: up runs it first and down runs it last, so its
      // sleep comes after the migration's own down, in the same transaction (singleTransaction).
      const hold = copyDir("hold-probe-down", (f) => f <= FILE, {
        "1755899999999_probe-hold.mjs": probe(
          "export function up() {}\nexport function down(pgm) { pgm.sql(`SELECT pg_sleep(3);`); }",
        ),
      });
      await migrate(ctx.db.url, hold);
      // Measured: the drops of the trigger and the foreign keys take ACCESS EXCLUSIVE on both tables
      // (the sessions' own tables go away with them); attempts is also read (ACCESS SHARE).
      assert.deepEqual(await footprint(ctx, hold, "down", { count: 2 }), [
        { relname: "attempts", mode: "AccessExclusiveLock" },
        { relname: "attempts", mode: "AccessShareLock" },
        { relname: "user", mode: "AccessExclusiveLock" },
      ]);
      const { rows } = await ctx.c.query(
        `select name from pgmigrations where name like '%probe-hold%' or name = $1`,
        [MIGRATION],
      );
      assert.deepEqual(rows, [], "down of both migrations went through");
    },
  );

  /**
   * Runs `direction` on UPTO behind `hold` (a statement a second connection runs in an open
   * transaction); it must give up on lock_timeout, not hang, and leave nothing. The wait is
   * timed from the moment the migration's backend is seen waiting for a lock (pg_stat_activity),
   * not from the start of the run, so the setup of the run is not counted: it gives up at the
   * 5 s of the design, within 4.9 s and 6 s, which a 4.5 s, a 7 s, a 10 s or a 30 s timeout is not.
   */
  async function blocked({ t, db, c, open, hold, direction, expect: { then } }) {
    const holder = await open();
    await holder.query("BEGIN");
    await holder.query(hold);
    const app = `lockwait-${uid()}`;
    const url = new URL(db.url);
    url.searchParams.set("application_name", app);
    const running = migrate(url.toString(), UPTO, direction).then(
      () => "finished",
      (e) => e,
    );
    let waitingSince = null;
    for (let deadline = Date.now() + 20_000; !waitingSince && Date.now() < deadline;) {
      const waiting = await c.query(
        `select 1 from pg_stat_activity
          where application_name = $1 and datname = current_database() and wait_event_type = 'Lock'`,
        [app],
      );
      if (waiting.rowCount > 0) waitingSince = Date.now();
      else await new Promise((r) => setTimeout(r, 20));
    }
    if (!waitingSince) {
      const early = await Promise.race([running, new Promise((r) => setTimeout(r, 100, "still running"))]);
      await holder.query("ROLLBACK");
      await running;
      assert.fail(
        `the migration was never seen waiting for a lock (${typeof early === "string" ? early : early.message})`,
      );
    }
    const outcome = await Promise.race([running, new Promise((r) => setTimeout(r, 20_000, "hung"))]);
    const took = Date.now() - waitingSince;
    if (typeof outcome === "string") {
      await holder.query("ROLLBACK");
      await running;
      assert.fail(
        `${direction} ${outcome === "hung" ? "was still waiting after 20 s" : "went through behind the holder"}`,
      );
    }
    t.diagnostic(`${direction} gave up ${took} ms after it began to wait: ${outcome.message}`);
    assert.match(outcome.message, /lock timeout/);
    assert.ok(
      took >= 4900 && took < 6000,
      `${direction} gave up ${took} ms after it began to wait, lock_timeout is 5 s`,
    );
    await then(outcome);
    await holder.query("ROLLBACK");
  }

  for (const [what, hold] of [
    [
      "an open writer of attempts",
      `INSERT INTO attempts (user_id, question_id, domain, correct) VALUES (NULL, 'held', 'd', true)`,
    ],
    ["an open writer of user", `UPDATE "user" SET name = 'held' WHERE id = 'held-user'`],
  ]) {
    own(
      `up gives up on lock_timeout behind ${what}, leaves nothing and is not recorded, then goes through`,
      async (ctx) => {
        const { db, c } = ctx;
        await mkUser(c, "held-user");
        const previous = await schema(c);
        await blocked({
          ...ctx,
          hold,
          direction: "up",
          expect: {
            then: async () => {
              assert.deepEqual(
                await schema(c),
                previous,
                "not a table, index, function or trigger is left, nothing is recorded",
              );
            },
          },
        });
        await migrate(db.url, UPTO);
        assert.equal((await c.query(`select 1 from pgmigrations where name = $1`, [MIGRATION])).rowCount, 1);
        assert.equal(
          (await c.query(`select count(*)::int n from pg_class where relname = 'academy_session'`)).rows[0].n,
          1,
        );
      },
    );
  }

  own(
    "down gives up on lock_timeout behind an open reader of attempts, changes nothing, then goes through",
    async (ctx) => {
      const { db, c } = ctx;
      await migrate(db.url, UPTO);
      const applied = await schema(c);
      await blocked({
        ...ctx,
        hold: `SELECT count(*) FROM attempts`,
        direction: "down",
        expect: {
          then: async () => {
            assert.deepEqual(await schema(c), applied, "still migrated, still recorded");
          },
        },
      });
      await migrate(db.url, UPTO, "down");
      assert.equal((await c.query(`select 1 from pgmigrations where name = $1`, [MIGRATION])).rowCount, 0);
    },
    { to: UPTO },
  );
});

// ==================================================================================
// The image that predates the migration, on the migrated schema
// ==================================================================================
describe("an image that predates the migration, on the migrated schema", () => {
  own(
    "its migration runner finds nothing to run, changes no row of pgmigrations and no object, and cannot run this down",
    async ({ db, c }) => {
      await seedPrevious(c);
      await migrate(db.url, UPTO);
      const rows = async () => (await c.query(`select id, name, run_on from pgmigrations order by id`)).rows;
      const migrations = await rows();
      const applied = await schema(c);
      assert.equal(migrations.length, files.filter((f) => f < FILE).length + 1);

      // The runner of that image has the migrations it was built with: none of this one.
      assert.deepEqual(await migrate(db.url, PREVIOUS), []);
      assert.deepEqual(await migrate(db.url, PREVIOUS), []);
      assert.deepEqual(await rows(), migrations);
      assert.deepEqual(await schema(c), applied);
      // It does not know this migration's definition, so it cannot take it down.
      await assert.rejects(migrate(db.url, PREVIOUS, "down"), /have been deleted/);
      assert.deepEqual(await rows(), migrations);
      assert.deepEqual(await schema(c), applied);
    },
  );

  // The routes of that image are the routes of this repository, except Clear history: slice 1f
  // replaced it (sessions first, under the learner and user locks; tests/session-erasure.test.mjs).
  // The old image's clear is the one statement below, run as it ran, so that what the trigger
  // erases and what survives (T10) is still shown against the old statement, not the new one.
  describe("its application code, the real routes, and its clear history as the statement it ran", async () => {
    const db = await createThrowawayDb();
    after(() => db.drop());
    /** @type {any} */
    let h = null;
    const live = (name, fn) => test(name, { skip: db.skip ?? false }, fn);
    const Q1 = gradableQuestion(0);
    const Q2 = gradableQuestion(1);

    async function boot() {
      if (h) return h;
      await migrate(db.url, UPTO);
      const before = process.env.DATABASE_URL;
      process.env.DATABASE_URL = db.url;
      try {
        await import("./helpers/client-dist-fixture.mjs");
        const { app } = await import("../server/app.mjs");
        const { authedUser } = await import("./helpers/auth-test-helper.mjs");
        const { authPool } = await import("../server/auth.mjs");
        h = { app, authedUser, pool: authPool };
      } finally {
        process.env.DATABASE_URL = before;
      }
      return h;
    }
    const ask = async (cookie, method, path, body) => {
      const { app } = await boot();
      return app.request(path, {
        method,
        headers: {
          Cookie: cookie,
          Origin: "http://localhost",
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    };
    const answer = (cookie, q, right = true) =>
      ask(cookie, "POST", "/api/attempts", {
        questionId: q.id,
        optionId: right ? q.correctOptionId : q.wrongOptionId,
      });
    /** Clear history of the image that predates the migration (and slice 1f): one statement. */
    const oldClear = (pool, userId) => pool.query(`DELETE FROM attempts WHERE user_id = $1;`, [userId]);
    const rowsOf = async (pool, userId) =>
      (
        await pool.query(
          `select (select count(*) from attempts where user_id = $1)::int attempts,
                  (select count(*) from academy_session where user_id = $1)::int sessions,
                  (select count(*) from academy_session_item i join academy_session s on s.id = i.session_id where s.user_id = $1)::int items,
                  (select count(*) from academy_session_start where user_id = $1)::int receipts,
                  (select count(*) from academy_session_quota where user_id = $1)::int quota,
                  (select count(*) from "user" where id = $1)::int users`,
          [userId],
        )
      ).rows[0];
    /** Sessions of a learner who answered through the old routes: answered, finished, skip-only active and finished. */
    async function seedSessions(pool, userId) {
      const attempts = (
        await pool.query(`select id from attempts where user_id = $1 order by attempted_at`, [userId])
      ).rows;
      assert.ok(attempts.length >= 2, "the learner answered through the old routes first");
      const mk = (over) =>
        insert("academy_session", { ...SESSION(), user_id: userId, ...over }, pool).then((r) => r.id);
      const S1 = await mk({ course_id: "course-1" });
      await insert("academy_session_item", { ...ITEM(0), session_id: S1, ...answered(attempts[0].id) }, pool);
      await insert("academy_session_item", { ...ITEM(1), session_id: S1 }, pool);
      const S2 = await mk({ course_id: "course-2", ...FINISHED });
      await insert("academy_session_item", { ...ITEM(0), session_id: S2, ...answered(attempts[1].id) }, pool);
      const S3 = await mk({ course_id: "course-3" });
      await insert("academy_session_item", { ...ITEM(0), session_id: S3, skipped_at: new Date() }, pool);
      const S4 = await mk({ course_id: "course-4", ...FINISHED, finished_reason: "ended_by_learner" });
      await insert("academy_session_item", { ...ITEM(0), session_id: S4, skipped_at: new Date() }, pool);
      await insert(
        "academy_session_start",
        { user_id: userId, start_key: uid(), start_hash: H("s"), session_id: S1, resumed: false },
        pool,
      );
      await insert(
        "academy_session_start",
        { user_id: userId, start_key: uid(), start_hash: H("s"), session_id: S1, resumed: true },
        pool,
      );
      await insert(
        "academy_session_quota",
        { user_id: userId, day: "2026-12-01", channel: "web", sessions: 1, items: 10 },
        pool,
      );
      await insert(
        "academy_session_quota",
        { user_id: userId, day: "2026-12-01", channel: "mcp", sessions: 1, items: 10 },
        pool,
      );
    }
    const FULL = { attempts: 2, sessions: 4, items: 5, receipts: 2, quota: 2, users: 1 };

    live(
      "boots on the migrated schema from the database, not from memory, and serves the old routes",
      async () => {
        const { authedUser, pool } = await boot();
        const { app } = await boot();
        const ready = await app.request("/readyz");
        assert.equal(ready.status, 200);
        assert.equal(
          (await ready.json()).db,
          "postgres",
          "a memory fallback would pass every other check here",
        );
        const { cookie, userId } = await authedUser({ githubLogin: `old-image-${uid()}` });
        assert.equal((await answer(cookie, Q1)).status, 201);
        assert.equal((await answer(cookie, Q2, false)).status, 201);
        assert.equal((await rowsOf(pool, userId)).attempts, 2, "the attempts are rows of the database");
        const list = await ask(cookie, "GET", "/api/attempts");
        assert.equal(list.status, 200);
        const { attempts } = await list.json();
        assert.deepEqual(
          attempts.map((a) => Object.keys(a).sort()),
          [
            ["attemptedAt", "correct", "domain", "questionId"],
            ["attemptedAt", "correct", "domain", "questionId"],
          ],
        );
      },
    );

    live(
      "the old clear history deletes every session of the learner with its items and receipts, skip-only ones too, keeps the quota rows and every other learner's rows",
      async () => {
        const { authedUser, pool } = await boot();
        const a = await authedUser({ githubLogin: `old-clear-a-${uid()}` });
        const b = await authedUser({ githubLogin: `old-clear-b-${uid()}` });
        for (const u of [a, b]) {
          await answer(u.cookie, Q1);
          await answer(u.cookie, Q2, false);
          await seedSessions(pool, u.userId);
        }
        assert.deepEqual(await rowsOf(pool, a.userId), FULL);
        const res = await oldClear(pool, a.userId);
        assert.equal(res.rowCount, 2, "the clear deleted the two attempts of the learner");
        assert.deepEqual(await rowsOf(pool, a.userId), {
          attempts: 0,
          sessions: 0,
          items: 0,
          receipts: 0,
          quota: 2,
          users: 1,
        });
        assert.deepEqual(await rowsOf(pool, b.userId), FULL, "another learner's rows are all still there");
      },
    );

    live(
      "the old clear history of a learner who has sessions and no attempt leaves a skip-only session standing; with one attempt it takes it",
      async () => {
        const { authedUser, pool } = await boot();
        const u = await authedUser({ githubLogin: `old-skip-${uid()}` });
        const s = await insert(
          "academy_session",
          { ...SESSION(), user_id: u.userId, course_id: "course-3" },
          pool,
        );
        await insert("academy_session_item", { ...ITEM(0), session_id: s.id, skipped_at: new Date() }, pool);
        await insert(
          "academy_session_quota",
          { user_id: u.userId, day: "2026-12-01", channel: "web", sessions: 1, items: 10 },
          pool,
        );
        const only = { attempts: 0, sessions: 1, items: 1, receipts: 0, quota: 1, users: 1 };
        assert.deepEqual(await rowsOf(pool, u.userId), only);
        const first = await oldClear(pool, u.userId);
        assert.equal(first.rowCount, 0);
        assert.deepEqual(
          await rowsOf(pool, u.userId),
          only,
          "the clear deleted no attempt of this learner: the session survives",
        );
        assert.equal((await answer(u.cookie, Q1)).status, 201);
        const second = await oldClear(pool, u.userId);
        assert.equal(second.rowCount, 1);
        assert.deepEqual(await rowsOf(pool, u.userId), {
          attempts: 0,
          sessions: 0,
          items: 0,
          receipts: 0,
          quota: 1,
          users: 1,
        });
      },
    );

    live(
      "account deletion removes the learner, the attempts, sessions, items, receipts and quota rows and nobody else's",
      async () => {
        const { authedUser, pool } = await boot();
        const a = await authedUser({ githubLogin: `old-del-a-${uid()}` });
        const b = await authedUser({ githubLogin: `old-del-b-${uid()}` });
        for (const u of [a, b]) {
          await answer(u.cookie, Q1);
          await answer(u.cookie, Q2, false);
          await seedSessions(pool, u.userId);
        }
        const res = await ask(a.cookie, "DELETE", "/api/account");
        assert.equal(res.status, 200);
        assert.equal((await res.json()).success, true);
        assert.deepEqual(await rowsOf(pool, a.userId), {
          attempts: 0,
          sessions: 0,
          items: 0,
          receipts: 0,
          quota: 0,
          users: 0,
        });
        assert.deepEqual(await rowsOf(pool, b.userId), FULL);
      },
    );

    live(
      "account deletion of a learner who has only skip-only sessions and no attempt works too",
      async () => {
        const { authedUser, pool } = await boot();
        const u = await authedUser({ githubLogin: `old-del-skip-${uid()}` });
        const s = await insert("academy_session", { ...SESSION(), user_id: u.userId }, pool);
        await insert("academy_session_item", { ...ITEM(0), session_id: s.id, skipped_at: new Date() }, pool);
        await insert(
          "academy_session_start",
          { user_id: u.userId, start_key: uid(), start_hash: H("s"), session_id: s.id, resumed: false },
          pool,
        );
        await insert(
          "academy_session_quota",
          { user_id: u.userId, day: "2026-12-01", channel: "web", sessions: 1, items: 1 },
          pool,
        );
        const res = await ask(u.cookie, "DELETE", "/api/account");
        assert.equal(res.status, 200);
        assert.deepEqual(await rowsOf(pool, u.userId), {
          attempts: 0,
          sessions: 0,
          items: 0,
          receipts: 0,
          quota: 0,
          users: 0,
        });
      },
    );
  });
});
