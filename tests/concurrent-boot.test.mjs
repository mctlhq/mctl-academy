import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";

// #667: several pods boot together while the attempts index migration is
// pending and attempts is being written. The runner takes a session advisory
// lock ("wait"), so waiting pods sit in pg_advisory_lock() holding a snapshot:
// a build that waits for older snapshots (CREATE INDEX CONCURRENTLY) deadlocks
// with them. All runners must finish with exit 0 and the index must be valid.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const RUNNERS = 3;
const ROUND_TIMEOUT_MS = 60_000;
const modes = {
  "scripts/migrate.mjs up": ["scripts/migrate.mjs", "up"],
  "initDb()": [
    "--input-type=module",
    "-e",
    'import { initDb } from "./server/db.mjs"; process.exit((await initDb()) ? 0 : 3)',
  ],
};

for (const [mode, args] of Object.entries(modes)) {
  test(`${RUNNERS} runners (${mode}) started together: all exit 0 and the index is valid`, async (t) => {
    const db = await createThrowawayDb();
    if (db.skip) return t.skip(db.skip);
    const writer = new pg.Client({ connectionString: db.url });
    /** @type {import("node:child_process").ChildProcess[]} */
    const children = [];
    let timer;
    try {
      await migrateMain(db.url, "up");
      await migrateMain(db.url, "down"); // the index migration is pending again
      await writer.connect();
      await writer.query(
        `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ('u', 'n', 'u@x.test', true, now(), now())`,
      );
      await writer.query(
        `insert into attempts (user_id, question_id, domain, correct) select 'u', 'q' || (g % 50), 'd', true from generate_series(1, 20000) g`,
      );
      let stop = false;
      let inserted = 0;
      const loop = (async () => {
        while (!stop) {
          await writer.query(
            `insert into attempts (user_id, question_id, domain, correct) values ('u', 'live', 'd', true)`,
          );
          inserted += 1;
        }
      })();
      const runs = Array.from(
        { length: RUNNERS },
        () =>
          new Promise((resolve) => {
            const p = spawn(process.execPath, args, {
              cwd: root,
              env: { ...process.env, DATABASE_URL: db.url, NODE_ENV: "development" },
            });
            children.push(p);
            let out = "";
            p.stdout.on("data", (d) => (out += d));
            p.stderr.on("data", (d) => (out += d));
            p.on("close", (code) =>
              resolve({
                code,
                why: (out.match(/deadlock detected|lock timeout|already running/) ?? [""])[0],
              }),
            );
          }),
      );
      // A stuck round fails; it never hangs the suite.
      const guard = new Promise((resolve) => {
        timer = setTimeout(() => resolve("hung"), ROUND_TIMEOUT_MS);
      });
      const outcome = await Promise.race([Promise.all(runs), guard]);
      stop = true;
      if (outcome === "hung") {
        for (const p of children) p.kill("SIGKILL");
        await loop.catch(() => {});
        assert.fail(`runners still running after ${ROUND_TIMEOUT_MS} ms`);
      }
      await loop;
      const idx = (
        await writer.query(
          `select x.indisvalid from pg_class k join pg_index x on x.indexrelid = k.oid where k.relname = 'attempts_user_question_latest_idx'`,
        )
      ).rows;
      assert.deepEqual(
        /** @type {any[]} */ (outcome).map((r) => r.code),
        [0, 0, 0],
        JSON.stringify(outcome),
      );
      assert.deepEqual(idx, [{ indisvalid: true }]);
      assert.ok(inserted > 0);
    } finally {
      clearTimeout(timer);
      for (const p of children) if (p.exitCode === null) p.kill("SIGKILL");
      await writer.end().catch(() => {});
      await db.drop();
    }
  });
}
