import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";

// #667 (G1b-B1): migration 1755500000000 builds attempts_user_question_latest_idx in
// an ordinary transaction, without touching a row; a build that cannot proceed
// leaves nothing behind.
const NAME = "attempts_user_question_latest_idx";
const MIGRATION = "1755500000000_attempts-user-question-latest-index";
const DEFINITION =
  `CREATE INDEX ${NAME} ON public.attempts USING btree ` +
  `(user_id, question_id, attempted_at DESC, id DESC) INCLUDE (correct, domain)`;

const up = (url) => migrateMain(url, "up");
// The DCR class migration (1756100000000), the mock-exam columns and table (1756000000000), the practice-session tables (1755900000000),
// the two CIMD constraint migrations (1755800000000, 1755700000000) and the ledger lifecycle
// one (#669, 1755600000000) sit on top of this one: they go down first.
const down = async (url) => {
  await migrateMain(url, "down");
  await migrateMain(url, "down");
  await migrateMain(url, "down");
  await migrateMain(url, "down");
  await migrateMain(url, "down");
  await migrateMain(url, "down");
  await migrateMain(url, "down");
};

/** A database at the new schema; `fn` gets a client and helpers. */
async function withDb(t, fn) {
  const db = await createThrowawayDb();
  if (db.skip) return t.skip(db.skip);
  const clients = [];
  const connect = async () => {
    const c = new pg.Client({ connectionString: db.url, statement_timeout: 60_000 });
    await c.connect();
    clients.push(c);
    return c;
  };
  try {
    await up(db.url);
    await fn({ db, c: await connect(), connect });
  } finally {
    for (const c of clients) await c.end().catch(() => {});
    await db.drop();
  }
}

const index = async (c) =>
  (
    await c.query(
      `select i.indexdef, x.indisvalid, x.indisready
         from pg_indexes i
         join pg_class k on k.relname = i.indexname
         join pg_index x on x.indexrelid = k.oid
        where i.tablename = 'attempts' and i.indexname = $1`,
      [NAME],
    )
  ).rows;
const recorded = async (c) =>
  (await c.query(`select 1 from pgmigrations where name = $1`, [MIGRATION])).rowCount;
const otherIndexes = async (c) =>
  (
    await c.query(
      `select indexname from pg_indexes where tablename = 'attempts' and indexname <> $1 order by 1`,
      [NAME],
    )
  ).rows.map((r) => r.indexname);
const checksum = async (c) =>
  (
    await c.query(
      `select count(*)::int n,
              md5(coalesce(string_agg(a::text, '|' order by a.id), '')) sum
         from attempts a`,
    )
  ).rows[0];

async function seed(c, rows = 300) {
  const u = randomUUID();
  await c.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [u],
  );
  await c.query(
    `insert into attempts (user_id, question_id, domain, correct, attempted_at)
     select $1, 'q' || (g % 7), 'd' || (g % 3), g % 2 = 0, timestamptz '2026-01-01' + make_interval(secs => g)
       from generate_series(1, $2::int) g`,
    [u, rows],
  );
  return u;
}

test("T1 up creates one valid index with the exact definition, down removes it, up again is idempotent", async (t) => {
  await withDb(t, async ({ db, c }) => {
    await seed(c);
    const before = await checksum(c);
    const others = await otherIndexes(c);
    assert.deepEqual(others, ["attempts_pkey"], "no other secondary index on attempts");

    const first = await index(c);
    assert.equal(first.length, 1);
    assert.equal(first[0].indexdef, DEFINITION);
    assert.equal(first[0].indisvalid, true);
    assert.equal(first[0].indisready, true);
    assert.deepEqual(await checksum(c), before);

    await down(db.url);
    assert.deepEqual(await index(c), []);
    assert.equal(await recorded(c), 0);
    assert.deepEqual(await otherIndexes(c), others);
    assert.deepEqual(await checksum(c), before);

    await up(db.url);
    assert.deepEqual(await index(c), first);
    await up(db.url);
    assert.deepEqual(await index(c), first, "a second up changes nothing");
    assert.deepEqual(await checksum(c), before);
    assert.equal(await recorded(c), 1);
  });
});

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test("T1 a valid index built out of band is found by name and kept", async (t) => {
  await withDb(t, async ({ db, c }) => {
    await seed(c);
    await down(db.url);
    await c.query(
      `create index concurrently ${NAME} on attempts (user_id, question_id, attempted_at desc, id desc) include (correct, domain)`,
    );
    const oid = (await c.query(`select '${NAME}'::regclass::oid::int o`)).rows[0].o;
    await up(db.url);
    assert.equal((await c.query(`select '${NAME}'::regclass::oid::int o`)).rows[0].o, oid, "not rebuilt");
    assert.equal((await index(c))[0].indisvalid, true);
    assert.equal(await recorded(c), 1);
  });
});

test("T1 a valid index built out of band is kept without taking any lock, even behind an open writer", async (t) => {
  await withDb(t, async ({ db, c, connect }) => {
    const userId = await seed(c);
    await down(db.url);
    await c.query(
      `create index concurrently ${NAME} on attempts (user_id, question_id, attempted_at desc, id desc) include (correct, domain)`,
    );
    const oid = (await c.query(`select '${NAME}'::regclass::oid::int o`)).rows[0].o;
    const holder = await connect();
    await holder.query("begin");
    await holder.query(
      `insert into attempts (user_id, question_id, domain, correct) values ($1, 'held', 'd', true)`,
      [userId],
    );
    const started = Date.now();
    // Only the index migration is pending behind the writer: the later ones are not this test's
    // business, and the practice-session tables (1755900000000) take a lock of their own on
    // attempts, which an open writer holds up by design.
    await runner({
      databaseUrl: db.url,
      dir: path.join(root, "migrations"),
      migrationsTable: "pgmigrations",
      direction: "up",
      count: 1,
      singleTransaction: true,
      advisoryLockMode: "wait",
      log: () => {},
    });
    assert.ok(Date.now() - started < 3000, "did not wait for the writer");
    assert.equal((await c.query(`select '${NAME}'::regclass::oid::int o`)).rows[0].o, oid);
    assert.equal(await recorded(c), 1);
    await holder.query("rollback");
  });
});

test("T1 a valid index of the same name with another definition fails the migration and is left alone", async (t) => {
  await withDb(t, async ({ db, c }) => {
    await seed(c);
    await down(db.url);
    await c.query(`create index ${NAME} on attempts (user_id, question_id)`);
    const before = (await index(c))[0];
    assert.equal(before.indisvalid, true);
    await assert.rejects(up(db.url), /exists with another definition/);
    assert.equal(await recorded(c), 0);
    assert.deepEqual(await index(c), [before]);
    // Same columns and include list, but another order.
    await c.query(`drop index ${NAME}`);
    await c.query(
      `create index ${NAME} on attempts (user_id, question_id, attempted_at, id) include (correct, domain)`,
    );
    await assert.rejects(up(db.url), /exists with another definition/);
    await c.query(`drop index ${NAME}`);
    await up(db.url);
    assert.equal((await index(c))[0].indexdef, DEFINITION);
  });
});

for (const [what, make] of [
  [
    "an index of that name on another table",
    `create table other_table (x int); create index ${NAME} on other_table (x)`,
  ],
  ["a plain table of that name", `create table ${NAME} (x int)`],
]) {
  test(`T1 ${what} makes the migration fail and leaves no index on attempts`, async (t) => {
    await withDb(t, async ({ db, c }) => {
      await seed(c);
      await down(db.url);
      await c.query(make);
      await assert.rejects(up(db.url), /already exists/);
      assert.equal(await recorded(c), 0, "not recorded as applied");
      assert.equal(
        (
          await c.query(
            `select 1 from pg_index i join pg_class k on k.oid = i.indexrelid where i.indrelid = 'attempts'::regclass and k.relname = $1`,
            [NAME],
          )
        ).rowCount,
        0,
        "no index on attempts",
      );
    });
  });
}

test("T1 down gives up within lock_timeout behind an open reader of attempts, then works", async (t) => {
  await withDb(t, async ({ db, c, connect }) => {
    await seed(c);
    const reader = await connect();
    await reader.query("begin");
    await reader.query(`select count(*) from attempts`);
    const started = Date.now();
    const running = down(db.url).then(
      () => "finished",
      (e) => e,
    );
    const outcome = await Promise.race([running, new Promise((r) => setTimeout(r, 20_000, "hung"))]);
    const took = Date.now() - started;
    if (typeof outcome === "string") {
      await reader.query("rollback");
      await running;
      assert.fail(
        `down ${outcome === "hung" ? "was still waiting after 20 s" : "succeeded behind the reader"}`,
      );
    }
    assert.match(outcome.message, /lock timeout|canceling statement/);
    assert.ok(took >= 4000 && took < 15_000, `failed after ${took} ms`);
    assert.equal(await recorded(c), 1, "still recorded as applied");
    assert.equal((await index(c)).length, 1, "the index is still there");
    await reader.query("rollback");
    await down(db.url);
    assert.deepEqual(await index(c), []);
    assert.equal(await recorded(c), 0);
  });
});

test("T1 an INVALID index of the same name fails the migration with a clear error, then recovers", async (t) => {
  await withDb(t, async ({ db, c }) => {
    await seed(c);
    await down(db.url);
    // A real failed concurrent build: duplicates make a unique build fail and
    // leave an INVALID index behind.
    await assert.rejects(
      c.query(`create unique index concurrently ${NAME} on attempts (question_id)`),
      /could not create unique index/,
    );
    assert.equal((await index(c))[0].indisvalid, false);
    const before = await checksum(c);
    await assert.rejects(up(db.url), /exists but is not valid.*CONCURRENTLY that is still running/);
    assert.equal(await recorded(c), 0);
    assert.equal((await index(c))[0].indisvalid, false, "left as it was for the operator");
    assert.deepEqual(await checksum(c), before);

    await c.query(`drop index ${NAME}`);
    await up(db.url);
    const rebuilt = await index(c);
    assert.equal(rebuilt[0].indexdef, DEFINITION);
    assert.equal(rebuilt[0].indisvalid, true);
    assert.equal(await recorded(c), 1);
  });
});

test("T1 an open writer of attempts: up fails within lock_timeout, leaves no index and no record, the next up works", async (t) => {
  await withDb(t, async ({ db, c, connect }) => {
    const userId = await seed(c);
    await down(db.url);
    const before = await checksum(c);
    const holder = await connect();
    await holder.query("begin");
    await holder.query(
      `insert into attempts (user_id, question_id, domain, correct) values ($1, 'held', 'd', true)`,
      [userId],
    );
    const started = Date.now();
    const running = up(db.url).then(
      () => "finished",
      (e) => e,
    );
    // A build that does not give up would wait for the holder for ever.
    const outcome = await Promise.race([running, new Promise((r) => setTimeout(r, 20_000, "hung"))]);
    const took = Date.now() - started;
    if (typeof outcome === "string") {
      await holder.query("rollback");
      await running;
      assert.fail(
        `up ${outcome === "hung" ? "was still waiting after 20 s" : "succeeded behind the holder"}`,
      );
    }
    assert.match(outcome.message, /lock timeout|canceling statement/);
    assert.ok(took >= 4000 && took < 15_000, `failed after ${took} ms`);
    assert.equal(await recorded(c), 0, "the failed migration is not recorded");
    assert.deepEqual(await index(c), [], "a failed build in a transaction leaves nothing");

    await holder.query("rollback");
    assert.deepEqual(await checksum(c), before);
    await up(db.url);
    assert.equal((await index(c))[0].indexdef, DEFINITION);
    assert.equal(await recorded(c), 1);
  });
});

test("T1 open readers and old snapshots do not hold the build up", async (t) => {
  await withDb(t, async ({ db, c, connect }) => {
    await seed(c);
    await down(db.url);
    const reader = await connect();
    await reader.query("begin isolation level repeatable read");
    await reader.query(`select count(*) from attempts`);
    const started = Date.now();
    await up(db.url);
    assert.ok(Date.now() - started < 4000, "built without waiting for the reader");
    assert.equal((await index(c))[0].indisvalid, true);
    await reader.query("rollback");
  });
});

test("T1 writes made while the index is built all succeed", async (t) => {
  await withDb(t, async ({ db, c, connect }) => {
    const userId = await seed(c, 20_000);
    await down(db.url);
    const writer = await connect();
    let stop = false;
    let inserted = 0;
    const loop = (async () => {
      while (!stop) {
        await writer.query(
          `insert into attempts (user_id, question_id, domain, correct) values ($1, 'live', 'd', true)`,
          [userId],
        );
        inserted += 1;
      }
    })();
    try {
      await up(db.url);
    } finally {
      stop = true;
      await loop;
    }
    assert.ok(inserted > 0, "writes went through around the build");
    assert.equal((await index(c))[0].indisvalid, true);
    const live = (await c.query(`select count(*)::int n from attempts where question_id = 'live'`)).rows[0].n;
    assert.equal(live, inserted);
  });
});

test("T1 the lock_timeout of the build does not leak into later migrations or the session", async (t) => {
  const db = await createThrowawayDb();
  if (db.skip) return t.skip(db.skip);
  const dir = mkdtempSync(path.join(tmpdir(), "academy-lock-timeout-"));
  try {
    cpSync(path.join(root, "migrations"), dir, { recursive: true });
    writeFileSync(
      path.join(dir, "1755900000001_probe-lock-timeout.mjs"),
      `export const shorthands = undefined;
export function up(pgm) {
  pgm.sql("DO $$ BEGIN IF current_setting('lock_timeout') <> '0' THEN RAISE EXCEPTION 'lock_timeout leaked: %', current_setting('lock_timeout'); END IF; END $$;");
}
export function down() {}
`,
    );
    await runner({
      databaseUrl: db.url,
      dir,
      migrationsTable: "pgmigrations",
      direction: "up",
      singleTransaction: true,
      advisoryLockMode: "wait",
      log: () => {},
    });
    const c = new pg.Client({ connectionString: db.url });
    await c.connect();
    try {
      assert.equal(await recorded(c), 1);
      assert.equal(
        (await c.query(`select 1 from pgmigrations where name like '%probe-lock-timeout'`)).rowCount,
        1,
      );
    } finally {
      await c.end();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await db.drop();
  }
});
