import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";

// #667 (G1b-B1): migration 1755500000000 builds attempts_user_question_latest_idx
// concurrently, without touching a row, and recovers from a failed build.
const NAME = "attempts_user_question_latest_idx";
const MIGRATION = "1755500000000_attempts-user-question-latest-index";
const DEFINITION =
  `CREATE INDEX ${NAME} ON public.attempts USING btree ` +
  `(user_id, question_id, attempted_at DESC, id DESC) INCLUDE (correct, domain)`;

const up = (url) => migrateMain(url, "up");
const down = (url) => migrateMain(url, "down");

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

test("T1 a planted INVALID index of the same name is dropped and rebuilt", async (t) => {
  await withDb(t, async ({ db, c }) => {
    await seed(c);
    await down(db.url);
    // A real failed concurrent build: duplicates make a unique build fail and
    // leave an INVALID index behind.
    await assert.rejects(
      c.query(`create unique index concurrently ${NAME} on attempts (question_id)`),
      /could not create unique index/,
    );
    const planted = await index(c);
    assert.equal(planted.length, 1);
    assert.equal(planted[0].indisvalid, false);
    assert.notEqual(planted[0].indexdef, DEFINITION);
    const before = await checksum(c);

    await up(db.url);
    const rebuilt = await index(c);
    assert.equal(rebuilt.length, 1);
    assert.equal(rebuilt[0].indexdef, DEFINITION);
    assert.equal(rebuilt[0].indisvalid, true);
    assert.equal(await recorded(c), 1);
    assert.deepEqual(await checksum(c), before);
  });
});

// Two ways a long transaction can hold the concurrent build up: a writer of
// attempts (the build waits for its lock first) and a transaction that only
// holds an old snapshot (the build waits for it before it validates the index).
/** @type {Array<[string, (h: pg.Client, userId: string) => Promise<void>]>} */
const HOLDERS = [
  [
    "an open writer of attempts",
    async (h, userId) => {
      await h.query("begin");
      await h.query(
        `insert into attempts (user_id, question_id, domain, correct) values ($1, 'held', 'd', true)`,
        [userId],
      );
    },
  ],
  [
    "an open transaction with an old snapshot that touches no attempts",
    async (h) => {
      await h.query("begin isolation level repeatable read");
      await h.query(`select 1 from "user" limit 1`);
    },
  ],
];

for (const [name, hold] of HOLDERS) {
  test(`T1 ${name}: up fails within lock_timeout, no row changes, the next up recovers`, async (t) => {
    await withDb(t, async ({ db, c, connect }) => {
      const userId = await seed(c);
      await down(db.url);
      const before = await checksum(c);
      const holder = await connect();
      await hold(holder, userId);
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
        assert.fail();
      }
      assert.match(outcome.message, /lock timeout|canceling statement/);
      assert.ok(took >= 4000 && took < 15_000, `failed after ${took} ms, not after a hang`);
      assert.equal(await recorded(c), 0, "the failed migration is not recorded");
      const left = await index(c);
      assert.ok(left.length === 0 || left[0].indisvalid === false, "no valid-looking broken state");

      await holder.query("rollback");
      const afterRollback = await checksum(c);
      assert.equal(afterRollback.n, before.n, "the failed build changed no committed row");
      await up(db.url);
      const rebuilt = await index(c);
      assert.equal(rebuilt.length, 1);
      assert.equal(rebuilt[0].indexdef, DEFINITION);
      assert.equal(rebuilt[0].indisvalid, true);
      assert.equal(await recorded(c), 1);
      assert.deepEqual(await checksum(c), afterRollback);
    });
  });
}

test("T1 attempts keep accepting writes while the index is built", async (t) => {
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
    assert.ok(inserted > 0, "writes went through during the build");
    assert.equal((await index(c))[0].indisvalid, true);
    const live = (await c.query(`select count(*)::int n from attempts where question_id = 'live'`)).rows[0].n;
    assert.equal(live, inserted);
  });
});
