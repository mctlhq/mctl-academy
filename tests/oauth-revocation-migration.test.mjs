import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { runner } from "node-pg-migrate";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";

// W1b task 11 (#656): migration 1755300000000 refuses existing OAuth rows, gives
// up on a held lock, and its down() restores the previous schema.
const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const REVOCATION = "1755300000000_oauth-revocation";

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

/** Runs `fn` on a database migrated up to, not including, the revocation. */
async function onPreviousSchema(t, fn) {
  const db = await createThrowawayDb();
  if (db.skip) return t.skip(db.skip);
  const dir = mkdtempSync(path.join(tmpdir(), "academy-previous-migrations-"));
  let c;
  try {
    cpSync(path.join(root, "migrations"), dir, { recursive: true });
    for (const f of readdirSync(dir)) {
      if (f >= REVOCATION) rmSync(path.join(dir, f));
    }
    await migrate(db.url, dir);
    c = new pg.Client({ connectionString: db.url, statement_timeout: 20_000 });
    await c.connect();
    // Only the revocation migration, however many follow it later.
    const apply = () => migrate(db.url, path.join(root, "migrations"), { count: 1 });
    await fn({ c, db, apply });
  } finally {
    await c?.end();
    rmSync(dir, { recursive: true, force: true });
    await db.drop();
  }
}

const recorded = async (c) =>
  (await c.query(`select 1 from pgmigrations where name = $1`, [REVOCATION])).rowCount;
const sessionAction = async (c) =>
  (
    await c.query(
      `select confdeltype from pg_constraint
        where conrelid = '"oauthAccessToken"'::regclass and confrelid = '"session"'::regclass`,
    )
  ).rows.map((r) => r.confdeltype);

const PARENTS = [
  `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
   values ('u', 'n', 'u@example.test', true, now(), now())`,
  `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "requirePKCE")
   values ('c', 'c', '[]', 'none', true)`,
];
const ROWS = {
  oauthConsent: `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt")
    values ('k', 'c', 'u', '[]', now(), now())`,
  oauthRefreshToken: `insert into "oauthRefreshToken" (id, token, "clientId", "userId", scopes, "expiresAt", "createdAt")
    values ('r', 'h', 'c', 'u', '[]', now(), now())`,
  oauthAccessToken: `insert into "oauthAccessToken" (id, token, "clientId", "userId", scopes, "expiresAt", "createdAt")
    values ('a', 'h', 'c', 'u', '[]', now(), now())`,
};

describe("OAuth revocation migration", () => {
  for (const [table, insert] of Object.entries(ROWS)) {
    test(`R25 a row in ${table} aborts it, unrecorded, row kept`, (t) =>
      onPreviousSchema(t, async ({ c, apply }) => {
        for (const statement of [...PARENTS, insert]) await c.query(statement);
        await assert.rejects(apply(), /refusing to migrate/);
        assert.equal(await recorded(c), 0);
        assert.equal((await c.query(`select 1 from "${table}"`)).rowCount, 1);
        assert.deepEqual(await sessionAction(c), ["n"], "the FK is still SET NULL");
      }));
  }

  test("R25 a held read on session makes it fail on lock_timeout", (t) =>
    onPreviousSchema(t, async ({ c, db, apply }) => {
      const reader = new pg.Client({ connectionString: db.url });
      await reader.connect();
      try {
        await reader.query("begin");
        await reader.query(`select * from "session"`);
        let done = false;
        /** @type {any} */
        let error = null;
        const running = apply()
          .catch((e) => (error = e))
          .finally(() => (done = true));
        let waited = false;
        const deadline = Date.now() + 15_000;
        while (!done && Date.now() < deadline) {
          const { rowCount } = await c.query(
            `select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`,
          );
          waited ||= rowCount > 0;
          await new Promise((r) => setTimeout(r, 50));
        }
        const finishedWhileHeld = done;
        await reader.query("rollback");
        await running;
        assert.equal(waited, true, "the migration waited on a lock");
        assert.equal(finishedWhileHeld, true, "the wait is bounded");
        assert.match(String(error?.message), /lock timeout/);
        assert.equal(await recorded(c), 0);
        assert.deepEqual(await sessionAction(c), ["n"]);
      } finally {
        await reader.end();
      }
    }));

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
    for (const [k, query] of Object.entries(SNAPSHOT)) out[k] = (await c.query(query)).rows;
    return out;
  };

  test("down() restores the previous schema exactly, and up applies again", (t) =>
    onPreviousSchema(t, async ({ c, db, apply }) => {
      const previous = await schema(c);
      await apply();
      const applied = await schema(c);
      assert.notDeepEqual(applied.triggers, previous.triggers, "the snapshot sees the migration");
      assert.deepEqual(await sessionAction(c), ["c"]);
      await migrate(db.url, path.join(root, "migrations"), { direction: "down", file: REVOCATION, count: 1 });
      assert.equal(await recorded(c), 0);
      assert.deepEqual(await schema(c), previous);
      await apply();
      assert.deepEqual(await schema(c), applied);
    }));
});
