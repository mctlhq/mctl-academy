import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createThrowawayDb, OAUTH_TABLES } from "./helpers/staged-oauth-db.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (p) => readFileSync(path.join(root, p), "utf8");

describe("staged OAuth migration stays out of the boot path", () => {
  test("T7 the staged script refuses production before connecting", () => {
    for (const env of [{ NODE_ENV: "production" }, { APP_ENV: "production" }]) {
      const r = spawnSync(process.execPath, ["scripts/migrate-oauth-staged.mjs", "up"], {
        cwd: root,
        // An unreachable URL: a refusal must come first, not a connection error.
        env: {
          ...process.env,
          NODE_ENV: "",
          APP_ENV: "",
          DATABASE_URL: "postgresql://x:y@127.0.0.1:1/z",
          ...env,
        },
        encoding: "utf8",
        timeout: 10000,
      });
      assert.equal(r.status, 1, JSON.stringify(env));
      assert.match(r.stderr, /Refusing to run/);
    }
  });

  test("T7b the staged script rejects an unknown direction before connecting", () => {
    for (const arg of ["dwon", "--help"]) {
      const r = spawnSync(process.execPath, ["scripts/migrate-oauth-staged.mjs", arg], {
        cwd: root,
        env: { ...process.env, NODE_ENV: "", APP_ENV: "", DATABASE_URL: "postgresql://x:y@127.0.0.1:1/z" },
        encoding: "utf8",
        timeout: 10000,
      });
      assert.equal(r.status, 1, arg);
      assert.match(r.stderr, /Unknown direction/, arg);
    }
  });

  test("T8 initDb() creates no OAuth table and no staged bookkeeping table", async (t) => {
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
        for (const m of OAUTH_TABLES) assert.ok(!names.includes(m.toLowerCase()), m);
        assert.ok(!names.includes("pgmigrations_oauth_staged"));
      } finally {
        await c.end();
      }
    } finally {
      await db.drop();
    }
  });

  test("T9 static guard: nothing OAuth in migrations/, nothing staged in the boot path or image", () => {
    for (const f of readdirSync(path.join(root, "migrations"))) {
      const body = read(`migrations/${f}`);
      for (const m of OAUTH_TABLES) assert.ok(!body.includes(m), `${f} mentions ${m}`);
    }
    assert.ok(!read("server/db.mjs").includes("migrations-staged"));
    assert.ok(!read("scripts/migrate.mjs").includes("migrations-staged"));
    const stages = read("Dockerfile").split(/^FROM\b/im);
    const runtime = stages[stages.length - 1];
    for (const line of runtime.split("\n")) {
      if (/^\s*COPY\b/i.test(line)) {
        assert.ok(!line.includes("migrations-staged"), line);
        // A copy of the whole build context in the runtime stage would ship it.
        assert.ok(!/^\s*COPY\s+(--[^\s]+\s+)*\.\s/i.test(line), `wholesale copy: ${line}`);
      }
    }
  });
});
