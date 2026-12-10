/**
 * T10 of the A7 proposal (issue #710): the additive migration of the mock exam, `1756000000000_mock-exam-sessions`.
 * Its shape, up / down / up with the schema identical to the schema before and after, what `down` keeps (practice
 * sessions, every attempt) and removes (mock sessions with their items and receipts), the bounded lock wait, the
 * constraints of the receipt table each taken alone, and the image that predates the policy (the service with the
 * policy off, which is the A4 behaviour byte for byte) running on a migrated schema that holds mock rows.
 *
 * Every database is built from a copy of the repository's migrations, so migrations added later change nothing
 * here. The file runs on whichever server DATABASE_URL names, and is run on PostgreSQL 16 and 17.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { runner } from "node-pg-migrate";
import { SessionError } from "../server/academy/session/service.mjs";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { cleanBanks, key, newUser } from "./helpers/session-fixture.mjs";
import { act, courseM, keyOf, mockBankOf, mockService, rowsOf, startMock } from "./helpers/mock-fixture.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FILE = "1756000000000_mock-exam-sessions.mjs";
const files = readdirSync(path.join(root, "migrations"))
  .filter((f) => f.endsWith(".mjs"))
  .sort();
const scratch = mkdtempSync(path.join(tmpdir(), "academy-mock-migration-"));
const copyDir = (/** @type {string} */ name, /** @type {(f: string) => boolean} */ keep) => {
  const dir = path.join(scratch, name);
  mkdirSync(dir);
  for (const f of files.filter(keep)) cpSync(path.join(root, "migrations", f), path.join(dir, f));
  return dir;
};
const PREVIOUS = copyDir("previous", (f) => f < FILE);
const UPTO = copyDir("upto", (f) => f <= FILE);
after(() => {
  rmSync(scratch, { recursive: true, force: true });
  cleanBanks();
});

const migrate = (/** @type {string} */ url, /** @type {string} */ dir, direction = "up", over = {}) =>
  runner({
    databaseUrl: url,
    dir,
    migrationsTable: "pgmigrations",
    direction: /** @type {any} */ (direction),
    ...(direction === "down" ? { count: 1 } : {}),
    singleTransaction: true,
    advisoryLockMode: "wait",
    log: () => {},
    ...over,
  });

/** A test on a database of its own, at the schema of `to`. */
function own(
  /** @type {string} */ name,
  /** @type {(ctx: { db: any, pool: pg.Pool, open: () => Promise<pg.Client> }) => Promise<void>} */ fn,
  to = UPTO,
) {
  test(name, async (t) => {
    const db = await createThrowawayDb();
    if (db.skip) return t.skip(db.skip);
    /** @type {pg.Client[]} */
    const mine = [];
    const pool = new pg.Pool({ connectionString: db.url, max: 6 });
    pool.on("error", () => {});
    try {
      await migrate(db.url, to);
      await fn({
        db,
        pool,
        open: async () => {
          const c = new pg.Client({ connectionString: db.url, statement_timeout: 60_000 });
          await c.connect();
          mine.push(c);
          return c;
        },
      });
    } finally {
      for (const c of mine) await c.end().catch(() => {});
      await pool.end();
      await db.drop();
    }
  });
}

/** The schema of the session tables as text: columns, constraints, indexes, triggers, grants. */
async function schema(/** @type {pg.Pool} */ pool) {
  const q = async (/** @type {string} */ sql) => (await pool.query(sql)).rows;
  const tables =
    "('academy_session','academy_session_item','academy_session_start','academy_session_quota','academy_session_action','attempts')";
  return JSON.stringify({
    columns:
      await q(`SELECT table_name, column_name, data_type, character_maximum_length, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema='public' AND table_name IN ${tables} ORDER BY 1, ordinal_position`),
    constraints:
      await q(`SELECT conrelid::regclass::text t, conname, pg_get_constraintdef(oid) d FROM pg_constraint
      WHERE conrelid::regclass::text IN ${tables} ORDER BY 1, 2`),
    indexes: await q(
      `SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND tablename IN ${tables} ORDER BY 1, 2`,
    ),
    triggers: await q(
      `SELECT tgrelid::regclass::text t, tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid::regclass::text IN ${tables} ORDER BY 1, 2`,
    ),
    grants: await q(`SELECT table_name, grantee, privilege_type FROM information_schema.role_table_grants
      WHERE table_schema='public' AND table_name IN ${tables} ORDER BY 1, 2, 3`),
  });
}

const bank = mockBankOf([courseM()]);
let keys = 80000;
const nextKey = () => key(keys++);

/** A mock with one answer and a practice session of another learner; returns what a test needs. */
async function seed(/** @type {pg.Pool} */ pool) {
  const svc = mockService(pool, bank);
  const learner = await newUser(pool);
  const { snapshot } = await svc.start(learner, startMock(nextKey()));
  const items = await rowsOf.items(pool, snapshot.sessionId);
  const item = (await svc.get(learner, { sessionId: snapshot.sessionId, position: 0 })).snapshot.currentItem;
  await svc.submit(
    learner,
    act(snapshot, "answer", nextKey(), item, { optionId: keyOf(items[0].question_id) }),
  );
  // Finalize it: the attempts must survive a down.
  await svc.finish(learner, { sessionId: snapshot.sessionId, expectedSessionVersion: 2 });
  // A second, unfinished mock for another learner.
  const other = await newUser(pool);
  const unfinished = (await svc.start(other, startMock(nextKey()))).snapshot;
  // A practice session of a third learner.
  const practiceUser = await newUser(pool);
  const practice = (
    await svc.start(practiceUser, { idempotencyKey: nextKey(), courseId: "course-m", size: 3, filter: "all" })
  ).snapshot;
  return {
    svc,
    learner,
    mock: snapshot.sessionId,
    other,
    unfinished: unfinished.sessionId,
    practiceUser,
    practice: practice.sessionId,
  };
}
const COUNT = async (
  /** @type {pg.Pool} */ pool,
  /** @type {string} */ sql,
  /** @type {any[]} */ args = [],
) => Number((await pool.query(sql, args)).rows[0].n);

own("T10 the server is PostgreSQL 16 or later, and the version is recorded", async ({ pool }) => {
  const v = Number((await pool.query(`SHOW server_version_num`)).rows[0].server_version_num);
  console.log(`# T10 server_version_num ${v}`);
  assert.ok(v >= 160000);
});

own(
  "T10 shape: three columns on the items and a receipt table with its keys, checks and grants",
  async ({ pool }) => {
    const cols = (
      await pool.query(
        `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_name = 'academy_session_item' AND column_name IN ('domain_id','flagged','finalized_withdrawn') ORDER BY 1`,
      )
    ).rows;
    assert.deepEqual(cols, [
      { column_name: "domain_id", data_type: "character varying", is_nullable: "YES", column_default: null },
      { column_name: "finalized_withdrawn", data_type: "boolean", is_nullable: "YES", column_default: null },
      { column_name: "flagged", data_type: "boolean", is_nullable: "NO", column_default: "false" },
    ]);
    const defs = (
      await pool.query(
        `SELECT pg_get_constraintdef(oid) d FROM pg_constraint WHERE conrelid = 'academy_session_action'::regclass ORDER BY 1`,
      )
    ).rows.map((r) => r.d);
    assert.deepEqual(defs, [
      'CHECK (("position" >= 0))',
      "CHECK ((resulting_version >= 2))",
      "FOREIGN KEY (session_id) REFERENCES academy_session(id) ON DELETE CASCADE",
      "PRIMARY KEY (session_id, action_key)",
    ]);
    const grants = (
      await pool.query(
        `SELECT grantee FROM information_schema.role_table_grants WHERE table_name = 'academy_session_action' AND grantee IN ('PUBLIC','academy_readonly')`,
      )
    ).rows;
    assert.deepEqual(grants, []);
  },
);

own(
  "T10 grants: on a cluster whose default privileges reach academy_readonly and PUBLIC, the receipt table is still granted to neither",
  async ({ db, pool }) => {
    // The default privileges of the schema would reach every table the migration creates; the migration's own
    // REVOKE is the only thing that keeps the receipt table (action keys and hashes) from the dashboard role. The
    // control below shows the default privileges are in force, so the check can fail.
    await pool.query(
      `ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO academy_readonly, PUBLIC`,
    );
    await pool.query(`CREATE TABLE default_acl_control (x int)`);
    const control = await pool.query(
      `SELECT has_table_privilege('academy_readonly', 'default_acl_control', 'SELECT') a,
              has_table_privilege('public', 'default_acl_control', 'SELECT') p`,
    );
    assert.deepEqual(control.rows[0], { a: true, p: true }, "the default privileges are in force");
    await migrate(db.url, UPTO);
    for (const who of ["academy_readonly", "public"]) {
      const { rows } = await pool.query(
        `SELECT has_table_privilege($1, 'academy_session_action', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') p`,
        [who],
      );
      assert.equal(rows[0].p, false, `${who} on academy_session_action`);
      const cols = await pool.query(
        `SELECT a.attname FROM pg_attribute a
          WHERE a.attrelid = 'academy_session_action'::regclass AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege($1, a.attrelid, a.attnum, 'SELECT,INSERT,UPDATE,REFERENCES')`,
        [who],
      );
      assert.deepEqual(cols.rows, [], `${who}: column privileges`);
    }
  },
  PREVIOUS,
);

own(
  "T10 constraints: each of the receipt table's constraints, taken alone, refuses its own violation",
  async ({ pool }) => {
    const svc = mockService(pool, bank);
    const learner = await newUser(pool);
    const { snapshot } = await svc.start(learner, startMock(nextKey()));
    const insert = (/** @type {any[]} */ v) =>
      pool.query(
        `INSERT INTO academy_session_action (session_id, action_key, action_hash, position, resulting_version) VALUES ($1,$2,$3,$4,$5)`,
        v,
      );
    const ok = [snapshot.sessionId, randomUUID(), "a".repeat(64), 0, 2];
    await insert(ok);
    const code = (/** @type {any[]} */ v) =>
      insert(v).then(
        () => "accepted",
        (e) => e.code,
      );
    assert.equal(await code(ok), "23505", "the primary key");
    assert.equal(
      await code([snapshot.sessionId, randomUUID(), "a".repeat(64), -1, 2]),
      "23514",
      "position >= 0",
    );
    assert.equal(
      await code([snapshot.sessionId, randomUUID(), "a".repeat(64), 0, 1]),
      "23514",
      "resulting_version >= 2",
    );
    assert.equal(await code([randomUUID(), randomUUID(), "a".repeat(64), 0, 2]), "23503", "the foreign key");
    assert.equal(
      await code([snapshot.sessionId, randomUUID(), "a".repeat(65), 0, 2]),
      "22001",
      "a hash of at most 64 characters",
    );
    assert.equal(await code([snapshot.sessionId, null, "a".repeat(64), 0, 2]), "23502", "not null");
    await pool.query(`DELETE FROM academy_session WHERE id = $1`, [snapshot.sessionId]);
    assert.equal(await COUNT(pool, `SELECT count(*) n FROM academy_session_action`), 0, "the cascade");
  },
);

own(
  "T10 up on existing rows: practice sessions are unchanged and get the column defaults",
  async ({ pool }) => {
    // A practice session written by the A4 schema, then the migration on top of it.
    await pool.query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public;`);
    await migrate(/** @type {any} */ (pool).options.connectionString, PREVIOUS);
    const svc = mockService(pool, bank, { mockEnabled: false });
    const learner = await newUser(pool);
    const { snapshot } = await svc.start(learner, {
      idempotencyKey: nextKey(),
      courseId: "course-m",
      size: 4,
      filter: "all",
    });
    const before = (await rowsOf.items(pool, snapshot.sessionId)).map((r) => r.question_id);
    await migrate(/** @type {any} */ (pool).options.connectionString, UPTO);
    const after_ = await rowsOf.items(pool, snapshot.sessionId);
    assert.deepEqual(
      after_.map((r) => r.question_id),
      before,
    );
    for (const r of after_) {
      assert.equal(r.domain_id, null);
      assert.equal(r.flagged, false);
      assert.equal(r.finalized_withdrawn, null);
    }
    // The A4 image still serves it, and so does the new image.
    assert.equal(
      (await svc.get(learner, { sessionId: snapshot.sessionId })).snapshot.sessionId,
      snapshot.sessionId,
    );
    assert.equal(
      (await mockService(pool, bank).get(learner, { sessionId: snapshot.sessionId })).snapshot.sessionId,
      snapshot.sessionId,
    );
  },
  PREVIOUS,
);

own(
  "T10 up, down, up: the schema is the schema before after a down, and the same after the second up; attempts and practice sessions survive, mock sessions go",
  async ({ pool, db }) => {
    const afterUp = await schema(pool);
    const seeded = await seed(pool);
    const attempts = await rowsOf.attempts(pool, seeded.learner);
    assert.equal(
      attempts.length,
      7,
      "the finished mock recorded 7 attempts (1 answered, 6 unanswered incorrect)",
    );
    const practiceItems = await rowsOf.items(pool, seeded.practice);
    assert.ok((await COUNT(pool, `SELECT count(*) n FROM academy_session_action`)) >= 1);

    await migrate(db.url, UPTO, "down");
    const afterDown = await schema(pool);
    // The same schema as an image that predates the migration sees.
    const previous = await createThrowawayDb();
    try {
      await migrate(previous.url, PREVIOUS);
      const p = new pg.Pool({ connectionString: previous.url, max: 2 });
      try {
        assert.equal(afterDown, await schema(p));
      } finally {
        await p.end();
      }
    } finally {
      await previous.drop();
    }
    assert.equal(await COUNT(pool, `SELECT count(*) n FROM academy_session WHERE mode = 'mock_exam'`), 0);
    assert.equal(
      await COUNT(pool, `SELECT count(*) n FROM academy_session WHERE id = $1`, [seeded.practice]),
      1,
    );
    assert.equal(
      await COUNT(pool, `SELECT count(*) n FROM academy_session_item WHERE session_id = $1`, [
        seeded.practice,
      ]),
      practiceItems.length,
    );
    assert.equal(
      await COUNT(pool, `SELECT count(*) n FROM attempts WHERE user_id = $1`, [seeded.learner]),
      7,
      "attempts are untouched by a down",
    );
    assert.equal(
      await COUNT(pool, `SELECT count(*) n FROM academy_session_item WHERE session_id = ANY($1)`, [
        [seeded.mock, seeded.unfinished],
      ]),
      0,
    );
    assert.equal((await pool.query(`SELECT to_regclass('academy_session_action') r`)).rows[0].r, null);

    await migrate(db.url, UPTO);
    assert.equal(await schema(pool), afterUp);
    // And the mock works again on the restored schema.
    const svc = mockService(pool, bank);
    const again = await newUser(pool);
    assert.equal((await svc.start(again, startMock(nextKey()))).snapshot.mode, "mock_exam");
  },
);

own(
  "T10 lock: a migration behind a long reader gives up inside its own lock timeout and leaves nothing behind",
  async ({ pool, db, open }) => {
    await migrate(db.url, UPTO, "down");
    const before = await schema(pool);
    const reader = await open();
    await reader.query("BEGIN");
    await reader.query(`SELECT count(*) FROM academy_session_item`); // ACCESS SHARE held
    const started = Date.now();
    const err = await migrate(db.url, UPTO).then(
      () => null,
      (e) => e,
    );
    const took = Date.now() - started;
    await reader.query("ROLLBACK");
    assert.ok(err, "the migration waited behind the reader and failed");
    assert.equal(/lock timeout/.test(String(err.message)), true, String(err.message));
    assert.ok(took >= 4500 && took < 15_000, `took ${took} ms`);
    assert.equal(await schema(pool), before, "nothing was left behind");
    // Without the reader it goes through.
    await migrate(db.url, UPTO);
    assert.equal(
      (await pool.query(`SELECT to_regclass('academy_session_action') r`)).rows[0].r,
      "academy_session_action",
    );
  },
);

own(
  "T10 the image that predates the policy (mockEnabled off) refuses every route on a mock row and never purges an unfinished one",
  async ({ pool }) => {
    const seeded = await seed(pool);
    const old = mockService(pool, bank, { mockEnabled: false });
    const oldInTheFuture = mockService(pool, bank, {
      mockEnabled: false,
      now: () => new Date(Date.now() + 400 * 86_400_000),
    });
    const refusedWith = async (/** @type {() => Promise<any>} */ fn) => {
      const e = await fn().then(
        () => assert.fail("served"),
        (x) => x,
      );
      assert.ok(e instanceof SessionError, String(e?.stack));
      return e.code;
    };
    const body = (/** @type {number} */ n) => ({
      sessionId: seeded.unfinished,
      expectedSessionVersion: 1,
      questionId: "x",
      questionRevision: "y",
      action: "answer",
      optionId: "a",
      idempotencyKey: key(n),
    });
    assert.equal(
      await refusedWith(() => old.start(seeded.other, startMock(nextKey()))),
      "mode_not_available",
    );
    assert.equal(
      await refusedWith(() => old.get(seeded.other, { sessionId: seeded.unfinished })),
      "mode_not_available",
    );
    assert.equal(await refusedWith(() => old.submit(seeded.other, body(1))), "mode_not_available");
    assert.equal(
      await refusedWith(() =>
        old.finish(seeded.other, { sessionId: seeded.unfinished, expectedSessionVersion: 1 }),
      ),
      "mode_not_available",
    );
    assert.equal(
      await refusedWith(() => old.results(seeded.other, { sessionId: seeded.unfinished })),
      "mode_not_available",
    );
    // The practice session of the same schema is served as before by the old image.
    assert.equal(
      (await old.get(seeded.practiceUser, { sessionId: seeded.practice })).snapshot.mode,
      "practice",
    );
    // Far in the future its purge removes the stale practice session and leaves the unfinished mock.
    await oldInTheFuture.purge();
    assert.equal(
      await COUNT(pool, `SELECT count(*) n FROM academy_session WHERE id = $1`, [seeded.practice]),
      0,
    );
    assert.equal(
      await COUNT(pool, `SELECT count(*) n FROM academy_session WHERE id = $1`, [seeded.unfinished]),
      1,
    );
  },
);

// The mock exam stores a per-answer time and channel (`answered_at`, `answered_via`) in the shared item table. The
// privacy row for mock exams has to say so, as the practice row does; a column that is stored and not disclosed is
// the defect Claude found on the first review of PR1.
test("T10 privacy: the mock exam row discloses the stored per-answer time and channel", async () => {
  const { readFileSync } = await import("node:fs");
  const md = readFileSync(path.join(root, "PRIVACY.md"), "utf8");
  const row = md
    .split("\n")
    .find((l) => l.startsWith("| Mock exams, where the mock exam feature is enabled"));
  assert.ok(row, "the mock exam row is present in PRIVACY.md");
  assert.match(row, /when you last changed that selection/);
  assert.match(row, /that you made it on the website/);
});
