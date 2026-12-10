import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { runner } from "node-pg-migrate";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createThrowawayDb, migrateMain, OAUTH_TABLES } from "./helpers/oauth-db.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (p) => readFileSync(path.join(root, p), "utf8");

describe("OAuth provider migration is part of the boot chain", () => {
  test("T7 the staging mechanism is retired", () => {
    assert.ok(!existsSync(path.join(root, "scripts/migrate-oauth-staged.mjs")));
    assert.ok(!existsSync(path.join(root, "migrations-staged")));
    assert.ok(!read("package.json").includes("oauth-staged"));
    assert.ok(!read(".github/workflows/ci.yml").includes("migrate-oauth-staged"));
  });

  test("T8 initDb() creates exactly the seven OAuth tables", async (t) => {
    const db = await createThrowawayDb();
    if (db.skip) return t.skip(db.skip);
    try {
      const r = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          'const { initDb } = await import("./server/db.mjs"); await initDb(); process.exit(0);',
        ],
        {
          cwd: root,
          env: { ...process.env, NODE_ENV: "test", APP_ENV: "", DATABASE_URL: db.url },
          encoding: "utf8",
          timeout: 60000,
        },
      );
      assert.equal(r.status, 0, r.stderr);
      const c = new pg.Client({ connectionString: db.url });
      await c.connect();
      try {
        const { rows } = await c.query(
          `select table_name from information_schema.tables where table_schema = 'public'`,
        );
        const names = rows.map((x) => x.table_name.toLowerCase());
        assert.ok(names.includes("pgmigrations"), "boot migrations ran");
        const oauth = names.filter((n) => n.startsWith("oauth")).sort();
        assert.deepEqual(oauth, OAUTH_TABLES.map((m) => m.toLowerCase()).sort());
        assert.ok(!names.includes("pgmigrations_oauth_staged"));
        const m = await c.query(`select name from pgmigrations where name like '%oauth%' order by name`);
        assert.deepEqual(
          m.rows.map((x) => x.name),
          [
            "1755200000000_oauth-provider-schema",
            "1755300000000_oauth-revocation",
            "1755400000000_oauth-request-fence",
            "1755600000000_oauth-ledger-lifecycle",
            "1755700000000_oauth-cimd-contacts",
            "1755800000000_oauth-cimd-client-assertion",
            "1756100000000_oauth-dcr-class",
          ],
        );
      } finally {
        await c.end();
      }
    } finally {
      await db.drop();
    }
  });

  test("T9 static guard: one OAuth migration, no seeded rows, nothing staged in the image", () => {
    const creators = readdirSync(path.join(root, "migrations")).filter((f) =>
      /create\s+table\s+"?oauth/i.test(read(`migrations/${f}`)),
    );
    assert.deepEqual(creators, ["1755200000000_oauth-provider-schema.mjs"]);
    for (const f of readdirSync(path.join(root, "migrations"))) {
      assert.doesNotMatch(read(`migrations/${f}`), /insert\s+into\s+"?oauth/i, f);
    }
    assert.ok(!read("server/db.mjs").includes("migrations-staged"));
    assert.ok(!read("scripts/migrate.mjs").includes("migrations-staged"));
    const stages = read("Dockerfile").split(/^FROM\b/im);
    const runtime = stages[stages.length - 1];
    const copies = runtime.split("\n").filter((l) => /^\s*COPY\b/i.test(l));
    assert.ok(
      copies.some((l) => /\bmigrations\s+\.\/migrations/.test(l)),
      "runtime copies migrations",
    );
    for (const line of copies) {
      // A copy of the whole build context in the runtime stage would ship it.
      assert.ok(!/^\s*COPY\s+(--[^\s]+\s+)*\.\s/i.test(line), `wholesale copy: ${line}`);
    }
  });

  test("T10 academy_readonly holds no privilege on any OAuth table", async (t) => {
    const db = await createThrowawayDb();
    if (db.skip) return t.skip(db.skip);
    const c = new pg.Client({ connectionString: db.url });
    try {
      await c.connect();
      await c.query(
        `do $$ begin if not exists (select from pg_roles where rolname='academy_readonly') then create role academy_readonly; end if; end $$`,
      );
      await migrateMain(db.url, "up");
      for (const tbl of OAUTH_TABLES) {
        const { rows } = await c.query(
          `select has_table_privilege('academy_readonly', $1, 'SELECT,INSERT,UPDATE,DELETE') as p`,
          [`"${tbl}"`],
        );
        assert.equal(rows[0].p, false, tbl);
      }
      const { rowCount } = await c.query(
        `select 1 from information_schema.column_privileges where grantee = 'academy_readonly' and table_name like 'oauth%'`,
      );
      assert.equal(rowCount, 0);
    } finally {
      await c.end().catch(() => {});
      await db.drop();
    }
  });

  // Documents rollback behaviour (design revert-matrix cell 2/3). Measured,
  // not assumed: node-pg-migrate does NOT refuse a run whose migrations/ lacks
  // an already-applied file. Rolling the image back to 0.1.103 therefore boots
  // ("No migrations to run") and leaves the seven OAuth tables in place, empty
  // and unused. Removing the schema stays a separate, deliberate down.
  test("T17 a migrations/ copy without the OAuth file still migrates and keeps the tables", async (t) => {
    const db = await createThrowawayDb();
    if (db.skip) return t.skip(db.skip);
    const dir = mkdtempSync(path.join(tmpdir(), "academy-t17-"));
    try {
      await migrateMain(db.url);
      cpSync(path.join(root, "migrations"), dir, { recursive: true });
      // Every OAuth migration is removed, and with them the later attempts
      // index migration (#667), the practice-session tables and the mock-exam migration (no OAuth table):
      // only trailing files may be missing.
      const oauthFiles = readdirSync(dir).filter((f) =>
        /oauth-(provider-schema|revocation|request-fence|ledger-lifecycle|cimd-contacts|cimd-client-assertion|dcr-class)/.test(
          f,
        ),
      );
      assert.equal(oauthFiles.length, 7, "all OAuth migrations must exist in migrations/");
      const trailing = readdirSync(dir).filter((f) => f >= "1755200000000");
      assert.deepEqual(
        trailing.filter((f) => !oauthFiles.includes(f)),
        [
          "1755500000000_attempts-user-question-latest-index.mjs",
          "1755900000000_practice-sessions.mjs",
          "1756000000000_mock-exam-sessions.mjs",
        ],
      );
      for (const f of trailing) rmSync(path.join(dir, f));
      const run = () =>
        runner({
          databaseUrl: db.url,
          dir,
          migrationsTable: "pgmigrations",
          direction: "up",
          singleTransaction: true,
          log: () => {},
        });
      await run();
      const c = new pg.Client({ connectionString: db.url });
      await c.connect();
      try {
        const { rows } = await c.query(
          `select count(*)::int n from information_schema.tables where table_schema = 'public' and table_name = any($1)`,
          [OAUTH_TABLES],
        );
        assert.equal(rows[0].n, OAUTH_TABLES.length);
      } finally {
        await c.end();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await db.drop();
    }
  });
});
