import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { runner } from "node-pg-migrate";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FENCE = "1755400000000_oauth-request-fence";
const migrate = (url, dir, over = {}) =>
  runner({
    databaseUrl: url,
    dir,
    migrationsTable: "pgmigrations",
    direction: "up",
    singleTransaction: true,
    advisoryLockMode: "wait",
    log: () => {},
    ...over,
  });
const NEW = path.join(root, "migrations");
// Later migrations may sit on top of the fence one; its down is addressed by name.
const DOWN_FENCE = { direction: /** @type {const} */ ("down"), file: FENCE, count: 1 };

/** Database at the #656 schema; `old` is the migrations directory of that image. */
async function onPrevious(t, fn) {
  const db = await createThrowawayDb();
  if (db.skip) return t.skip(db.skip);
  const old = mkdtempSync(path.join(tmpdir(), "academy-fence-previous-"));
  const clients = [];
  const connect = async () => {
    const c = new pg.Client({ connectionString: db.url, statement_timeout: 20_000 });
    await c.connect();
    clients.push(c);
    return c;
  };
  try {
    cpSync(NEW, old, { recursive: true });
    for (const f of readdirSync(old)) if (f >= FENCE) rmSync(path.join(old, f));
    await migrate(db.url, old);
    await fn({ c: await connect(), connect, db, old });
  } finally {
    for (const c of clients) await c.end().catch(() => {});
    rmSync(old, { recursive: true, force: true });
    await db.drop();
  }
}

const SNAPSHOT = {
  columns: `select table_name, column_name, data_type, is_nullable, column_default
    from information_schema.columns where table_schema = 'public' order by 1, 2`,
  constraints: `select conrelid::regclass::text t, conname, pg_get_constraintdef(oid) def
    from pg_constraint where connamespace = 'public'::regnamespace order by 1, 2`,
  indexes: `select tablename, indexname, indexdef from pg_indexes where schemaname = 'public' order by 1, 2`,
  triggers: `select tgrelid::regclass::text t, tgname, tgenabled, pg_get_triggerdef(oid) def
    from pg_trigger where not tgisinternal order by 1, 2`,
  functions: `select oid::regprocedure::text f, pg_get_functiondef(oid) def, proacl::text acl
    from pg_proc where pronamespace = 'public'::regnamespace and prokind = 'f' order by 1`,
  relations: `select relname, relkind, relacl::text acl
    from pg_class where relnamespace = 'public'::regnamespace order by 1`,
};
const schema = async (c) => {
  const out = {};
  for (const [k, q] of Object.entries(SNAPSHOT)) out[k] = (await c.query(q)).rows;
  return out;
};

/** A learner with a consent and a code, written as the #656 schema accepts it. */
async function previousData(c) {
  const u = randomUUID();
  const code = randomBytes(32).toString("base64url");
  await c.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [u],
  );
  await c.query(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "requirePKCE") values ($1, $1, '[]', 'none', true)`,
    [`c-${u}`],
  );
  await c.query(
    `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt") values ($1, $2, $3, '["a"]', now(), now())`,
    [randomUUID(), `c-${u}`, u],
  );
  await c.query(...codeRow(u, code));
  return { u, client: `c-${u}`, code };
}
function codeRow(u, code, fence) {
  const value = JSON.stringify({
    type: "authorization_code",
    query: { client_id: `c-${u}`, scope: "a" },
    userId: u,
    ...(fence ? { academy_fence: fence } : {}),
  });
  return [
    `insert into verification (id, identifier, value, "expiresAt", "createdAt", "updatedAt") values ($1, $1, $2, now() + interval '1 hour', now(), now())`,
    [code, value],
  ];
}
const recorded = async (c) => (await c.query(`select 1 from pgmigrations where name = $1`, [FENCE])).rowCount;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waiting = async (c) =>
  (
    await c.query(
      `select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
    )
  ).rowCount > 0;

test("M1 up backfills every pair, keeps stored grants, and refuses unstamped writes", (t) =>
  onPrevious(t, async ({ c, db }) => {
    const a = await previousData(c);
    const verification = (await c.query(`select * from verification order by id`)).rows;
    // A database whose default privileges would expose every new table.
    await c.query(`do $$ begin
      if not exists (select 1 from pg_roles where rolname = 'academy_readonly') then
        create role academy_readonly;
      end if;
    end $$;
    alter default privileges in schema public grant select on tables to academy_readonly, public`);
    await migrate(db.url, NEW);
    assert.deepEqual((await c.query(`select * from academy_oauth_pair_fence`)).rows, [
      { userId: a.u, clientId: a.client, changed_xid: null, changed_by: null, changed_cluster: null },
    ]);
    for (const role of ["public", "academy_readonly"]) {
      const { rows } = await c.query(
        `select has_table_privilege($1, 'academy_oauth_pair_fence', 'select, insert, update, delete') p`,
        [role],
      );
      assert.equal(rows[0].p, false, role);
    }
    assert.deepEqual((await c.query(`select * from verification order by id`)).rows, verification);
    assert.equal(
      (await c.query(`select 1 from academy_oauth_grant where code_id = $1`, [a.code])).rowCount,
      1,
    );
    // An image without the stamp: fails closed.
    await assert.rejects(c.query(...codeRow(a.u, "A".repeat(43))), /incomplete value/);
    // A stamped code for a pre-migration consent is issued.
    const s = (await c.query(`select 'n/' || pg_current_snapshot()::text s`)).rows[0].s;
    assert.equal((await c.query(...codeRow(a.u, "B".repeat(43), s))).rowCount, 1);
    await c.query(`delete from "user" where id = $1`, [a.u]);
    assert.equal((await c.query(`select 1 from academy_oauth_pair_fence`)).rowCount, 0);
  }));

test("M2 down restores the previous schema exactly, with rows present, and up applies again", (t) =>
  onPrevious(t, async ({ c, db, old }) => {
    const previous = await schema(c);
    await previousData(c);
    await migrate(db.url, NEW);
    const applied = await schema(c);
    // The old image boots on the new schema...
    await migrate(db.url, old);
    // ...but cannot run this migration's down: it does not have the file.
    await assert.rejects(migrate(db.url, old, DOWN_FENCE), /have been deleted/);
    assert.equal(await recorded(c), 1);
    // The DCR class migration, the mock-exam migration, the practice-session tables, the ledger lifecycle (#669) and attempts index
    // (#667) migrations sit on top of the fence one and change the schema snapshot:
    // they go down first.
    await migrate(db.url, NEW, {
      direction: "down",
      file: "1756100000000_oauth-dcr-class",
      count: 1,
    });
    await migrate(db.url, NEW, {
      direction: "down",
      file: "1756000000000_mock-exam-sessions",
      count: 1,
    });
    await migrate(db.url, NEW, {
      direction: "down",
      file: "1755900000000_practice-sessions",
      count: 1,
    });
    await migrate(db.url, NEW, {
      direction: "down",
      file: "1755800000000_oauth-cimd-client-assertion",
      count: 1,
    });
    await migrate(db.url, NEW, {
      direction: "down",
      file: "1755700000000_oauth-cimd-contacts",
      count: 1,
    });
    await migrate(db.url, NEW, {
      direction: "down",
      file: "1755600000000_oauth-ledger-lifecycle",
      count: 1,
    });
    await migrate(db.url, NEW, {
      direction: "down",
      file: "1755500000000_attempts-user-question-latest-index",
      count: 1,
    });
    await migrate(db.url, NEW, DOWN_FENCE);
    assert.equal(await recorded(c), 0);
    assert.deepEqual(await schema(c), previous);
    await migrate(db.url, NEW);
    assert.deepEqual(await schema(c), applied);
  }));

for (const table of ["oauthConsent", "user", "oauthClient"]) {
  test(`M3 a held writer of ${table} makes up fail on lock_timeout, nothing changed`, (t) =>
    onPrevious(t, async ({ c, connect, db }) => {
      const a = await previousData(c);
      const previous = await schema(c);
      const holder = await connect();
      await holder.query("begin");
      await holder.query(
        {
          oauthConsent: `update "oauthConsent" set "updatedAt" = now() where "userId" = '${a.u}'`,
          user: `update "user" set name = 'x' where id = '${a.u}'`,
          oauthClient: `update "oauthClient" set "updatedAt" = now() where "clientId" = '${a.client}'`,
        }[table],
      );
      const started = Date.now();
      await assert.rejects(migrate(db.url, NEW), /lock timeout/);
      const took = Date.now() - started;
      await holder.query("rollback");
      assert.ok(took >= 4500 && took < 15_000, String(took));
      assert.equal(await recorded(c), 0);
      assert.deepEqual(await schema(c), previous);
    }));
}

for (const direction of /** @type {const} */ (["up", "down"])) {
  test(`M4 ${direction} waits behind an open account deletion without a deadlock`, (t) =>
    onPrevious(t, async ({ c, connect, db }) => {
      const a = await previousData(c);
      if (direction === "down") await migrate(db.url, NEW);
      const holder = await connect();
      await holder.query("begin");
      await holder.query(`select 1 from "user" where id = $1 for update`, [a.u]);
      await holder.query(`select 1 from "user" limit 1`);
      let done = false;
      const running = migrate(db.url, NEW, direction === "down" ? DOWN_FENCE : {}).finally(
        () => (done = true),
      );
      while (!done && !(await waiting(c))) await sleep(5);
      await holder.query(`delete from "user" where id = $1`, [a.u]);
      await holder.query("commit");
      await running;
      assert.equal(await recorded(c), direction === "up" ? 1 : 0);
    }));

  test(`M4 ${direction} against a transaction that read user and then writes it`, (t) =>
    onPrevious(t, async ({ c, connect, db }) => {
      const a = await previousData(c);
      if (direction === "down") await migrate(db.url, NEW);
      const holder = await connect();
      await holder.query("begin");
      await holder.query(`select 1 from "user"`);
      let done = false;
      /** @type {any} */
      let failure = null;
      const running = migrate(db.url, NEW, direction === "down" ? DOWN_FENCE : {})
        .catch((e) => (failure = e))
        .finally(() => (done = true));
      while (!done && !(await waiting(c))) await sleep(5);
      let holderError = null;
      await holder
        .query(`update "user" set name = 'y' where id = $1`, [a.u])
        .catch((e) => (holderError = e.code));
      await holder.query(holderError ? "rollback" : "commit");
      await running;
      assert.equal(holderError, null, "the application transaction is not the deadlock victim");
      assert.doesNotMatch(String(failure?.message), /deadlock/);
    }));
}
