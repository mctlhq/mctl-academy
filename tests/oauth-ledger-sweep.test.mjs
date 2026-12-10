import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { createThrowawayDb, migrateMain } from "./helpers/oauth-db.mjs";
import { runLedgerSweep, SWEEP_LIMITS } from "../server/academy/oauth-ledger-sweep.mjs";

// #669: retention, bounds and the never-wait behaviour of the ledger sweep, on
// synthetic rows with backdated timestamps.
const db = await createThrowawayDb();
const opt = { skip: db.skip ?? false, timeout: 600_000 };
const DAY = 86_400;
const MIN_AGE = `${SWEEP_LIMITS.GRANT_MIN_AGE_S} seconds`;
const GRACE = `${SWEEP_LIMITS.TOKEN_GRACE_S} seconds`;
let pool, c;

before(async () => {
  if (db.skip) return;
  await migrateMain(db.url, "up");
  pool = new pg.Pool({ connectionString: db.url, max: 6, statement_timeout: 20_000 });
  c = await pool.connect();
});
after(async () => {
  c?.release();
  await pool?.end();
  await db.drop();
});

/** Runs fn in a transaction with the fence and token guards off (synthetic state). */
async function raw(fn) {
  await c.query("BEGIN");
  try {
    await c.query(`ALTER TABLE "verification" DISABLE TRIGGER academy_oauth_register_code`);
    for (const t of ["oauthAccessToken", "oauthRefreshToken"]) {
      await c.query(`ALTER TABLE "${t}" DISABLE TRIGGER academy_oauth_requires_grant`);
    }
    await fn();
    await c.query("COMMIT");
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  }
}

async function pairRow() {
  const s = { userId: randomUUID(), clientId: `c-${randomUUID()}` };
  await c.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [s.userId],
  );
  await c.query(
    `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "requirePKCE") values ($1, $1, '[]', 'none', true)`,
    [s.clientId],
  );
  return s;
}
/** offset seconds relative to now: negative is the past. */
const at = (sec) => `now() + interval '${sec} seconds'`;
const ledger = (s, code, ageSec) =>
  c.query(
    `insert into academy_oauth_grant (code_id, "userId", "clientId", "createdAt") values ($1, $2, $3, ${at(-ageSec)})`,
    [code, s.userId, s.clientId],
  );
const codeRow = (code, expSec) =>
  c.query(
    `insert into verification (id, identifier, value, "expiresAt") values ($1, $2, '{}', ${at(expSec)})`,
    [randomUUID(), code],
  );
const refresh = async (s, code, expSec, id = randomUUID()) => {
  await c.query(
    `insert into "oauthRefreshToken" (id, token, "clientId", "userId", "authorizationCodeId", scopes, "expiresAt", "createdAt")
     values ($1, $1, $2, $3, $4, '[]', ${at(expSec)}, now())`,
    [id, s.clientId, s.userId, code],
  );
  return id;
};
const access = async (s, code, expSec, refreshId = null) => {
  const id = randomUUID();
  await c.query(
    `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", "refreshId", scopes, "expiresAt", "createdAt")
     values ($1, $1, $2, $3, $4, $5, '[]', ${at(expSec)}, now())`,
    [id, s.clientId, s.userId, code, refreshId],
  );
  return id;
};
const sweepPair = async (s, client = c) =>
  (
    await client.query(`select * from academy_oauth_sweep_pair($1, $2, $3::interval, $4::interval, 500)`, [
      s.userId,
      s.clientId,
      MIN_AGE,
      GRACE,
    ])
  ).rows[0];
const count = async (table, s, col = "userId") =>
  Number((await c.query(`select count(*) n from ${table} where "${col}" = $1`, [s.userId])).rows[0].n);
const ledgerCount = async (s) => count("academy_oauth_grant", s);
const codeCount = async (code) =>
  Number((await c.query(`select count(*) n from verification where identifier = $1`, [code])).rows[0].n);

test("T1 abandoned authorize: old ledger row and its expired code go, a younger one stays", opt, async () => {
  const s = await pairRow();
  await raw(async () => {
    await ledger(s, "old", 2 * DAY);
    await codeRow("old", -2 * 3600);
    await ledger(s, "young", DAY - 60);
    await codeRow("young", -2 * 3600);
  });
  const r = await sweepPair(s);
  assert.equal(r.outcome, "swept");
  assert.equal(r.grants_deleted, 1);
  assert.equal(await codeCount("old"), 0);
  assert.equal(await ledgerCount(s), 1);
  assert.equal(await codeCount("young"), 1);
});

test("T1b an unexpired or recently expired code keeps its ledger row", opt, async () => {
  const s = await pairRow();
  await raw(async () => {
    await ledger(s, "live-code", 2 * DAY);
    await codeRow("live-code", 600);
    await ledger(s, "fresh-expired", 2 * DAY);
    await codeRow("fresh-expired", -60);
  });
  await sweepPair(s);
  assert.equal(await ledgerCount(s), 2);
});

test("T2 access rows: only those expired past the grace go", opt, async () => {
  const s = await pairRow();
  await raw(async () => {
    await access(s, "x", -2 * 3600);
    await access(s, "x", -60);
    await access(s, "x", 600);
  });
  const r = await sweepPair(s);
  assert.equal(r.access_deleted, 1);
  assert.equal(await count('"oauthAccessToken"', s), 2);
});

test("T3 chain: rotated rows go once expired, the head and ledger row stay", opt, async () => {
  const s = await pairRow();
  const rotated = [];
  let head;
  await raw(async () => {
    await ledger(s, "chain", 40 * DAY);
    for (let i = 0; i < 50; i++) rotated.push(await refresh(s, "chain", -2 * 3600 - i));
    head = await refresh(s, "chain", 20 * DAY);
    await access(s, "chain", 600, head);
  });
  const r = await sweepPair(s);
  assert.equal(r.refresh_deleted, 50);
  assert.equal(await count('"oauthRefreshToken"', s), 1);
  assert.equal(await count('"oauthAccessToken"', s), 1);
  assert.equal(await ledgerCount(s), 1);
  // The head expires as well: everything goes in one sweep.
  await c.query(`update "oauthRefreshToken" set "expiresAt" = ${at(-2 * 3600)} where id = $1`, [head]);
  await c.query(`update "oauthAccessToken" set "expiresAt" = ${at(-2 * 3600)} where "refreshId" = $1`, [
    head,
  ]);
  const r2 = await sweepPair(s);
  assert.equal(r2.refresh_deleted, 1);
  assert.equal(await count('"oauthRefreshToken"', s), 0);
  assert.equal(await count('"oauthAccessToken"', s), 0);
  assert.equal(await ledgerCount(s), 0);
});

test("T4 replay-invalidated family: orphan ledger rows go past the min age", opt, async () => {
  const s = await pairRow();
  await raw(async () => {
    await ledger(s, "orphan-1", 2 * DAY);
    await ledger(s, "orphan-2", 2 * DAY);
  });
  const r = await sweepPair(s);
  assert.equal(r.grants_deleted, 2);
});

test(
  "T5 bounds: one run touches at most ROWS_PER_PAIR rows per table per pair, runs converge",
  opt,
  async () => {
    const s = await pairRow();
    await raw(async () => {
      await c.query(
        `insert into "oauthAccessToken" (id, token, "clientId", "userId", scopes, "expiresAt", "createdAt")
       select 'bulk-' || $1::text || g, 'bulk-' || $1::text || g, $2::text, $1::text, '[]'::jsonb, now() - interval '3 hours', now() from generate_series(1, 1200) g`,
        [s.userId, s.clientId],
      );
    });
    const r = await sweepPair(s);
    assert.equal(r.access_deleted, 500);
    await sweepPair(s);
    await sweepPair(s);
    assert.equal(await count('"oauthAccessToken"', s), 0);
  },
);

test(
  "candidates: a pair with a deep backlog does not hide the others (the limit counts pairs)",
  opt,
  async () => {
    const big = await pairRow();
    const smallA = await pairRow();
    const smallB = await pairRow();
    // The oldest rows in the database, so these three are the first three pairs.
    await raw(async () => {
      for (let i = 0; i < 8; i++) await access(big, `deep-${i}`, -(400 * DAY + i));
      await access(smallA, "a", -(399 * DAY));
      await access(smallB, "b", -(398 * DAY));
    });
    const { rows } = await c.query(
      `select user_id from academy_oauth_sweep_candidates($1::interval, $2::interval, 3)`,
      [MIN_AGE, GRACE],
    );
    const got = rows.map((r) => r.user_id);
    assert.equal(got.length, new Set(got).size, "one row per pair");
    assert.deepEqual(
      got.slice(0, 3),
      [big.userId, smallA.userId, smallB.userId],
      "oldest pair first, all three present",
    );
    const arm = await c.query(
      `select user_id from academy_oauth_sweep_candidates($1::interval, $2::interval, 2)`,
      [MIN_AGE, GRACE],
    );
    assert.equal(arm.rows.length, 2, "never more pairs than the limit");

    // One bounded run: the small pairs are swept even though the big pair keeps a backlog.
    const lines = [];
    await runLedgerSweep({
      pool,
      limits: /** @type {any} */ ({ PAIRS_PER_RUN: 3, ROWS_PER_PAIR: 2 }),
      log: (l) => lines.push(l),
    });
    assert.equal(await count('"oauthAccessToken"', smallA), 0);
    assert.equal(await count('"oauthAccessToken"', smallB), 0);
    assert.equal(await count('"oauthAccessToken"', big), 6, "the deep backlog drains 2 rows per run");
  },
);

test("consent and pair fence rows survive a sweep that removes the pair's dead rows", opt, async () => {
  const s = await pairRow();
  await raw(async () => {
    // Synthetic state: the consent triggers would stamp and fence this insert.
    await c.query(`ALTER TABLE "oauthConsent" DISABLE TRIGGER USER`);
    await c.query(
      `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt") values ($1, $2, $3, '[]', now(), now())`,
      [randomUUID(), s.clientId, s.userId],
    );
    await c.query(`ALTER TABLE "oauthConsent" ENABLE TRIGGER USER`);
    await c.query(`insert into academy_oauth_pair_fence ("userId", "clientId") values ($1, $2)`, [
      s.userId,
      s.clientId,
    ]);
    await ledger(s, "dead-pair", 40 * DAY);
    await codeRow("dead-pair", -2 * 3600);
    await refresh(s, "dead-pair", -2 * 3600);
    await access(s, "dead-pair", -2 * 3600);
  });
  const consents = async () => count('"oauthConsent"', s);
  const fences = async () => count("academy_oauth_pair_fence", s);
  assert.equal(await consents(), 1);
  assert.equal(await fences(), 1);
  await runLedgerSweep({ pool, log: () => {} });
  // The dead rows went (the sweep did reach this pair) and nothing else did.
  assert.equal(await ledgerCount(s), 0);
  assert.equal(await count('"oauthRefreshToken"', s), 0);
  assert.equal(await count('"oauthAccessToken"', s), 0);
  assert.equal(await consents(), 1);
  assert.equal(await fences(), 1);
});

test("runner: a full run deletes dead rows, logs counts only and releases the lease", opt, async () => {
  const s = await pairRow();
  await raw(async () => {
    await ledger(s, "run-old", 2 * DAY);
    await access(s, "run-old", -3 * 3600);
  });
  const lines = [];
  const r = await runLedgerSweep({ pool, log: (l) => lines.push(l) });
  assert.ok(r.grants >= 1 && r.access >= 1);
  assert.equal(r.errors, 0);
  assert.match(lines[0], /^\[oauth-sweep\] \w+=\d+( \w+=\d+)*$/);
  assert.ok(!lines[0].includes(s.userId));
  const again = await runLedgerSweep({ pool, log: () => {} });
  assert.equal(again.skipped, undefined);
});

test("runner: a held lease skips the run", opt, async () => {
  const other = await pool.connect();
  try {
    await other.query("select pg_advisory_lock(1755500000, 0)");
    const r = await runLedgerSweep({ pool, log: () => {} });
    assert.deepEqual(r, { skipped: "lease" });
  } finally {
    await other.query("select pg_advisory_unlock(1755500000, 0)");
    other.release();
  }
});

test(
  "pair key: a pair lock taken through academy_oauth_lock_pair makes the sweep report busy",
  opt,
  async () => {
    const s = await pairRow();
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("select academy_oauth_lock_pair($1, $2, false)", [s.userId, s.clientId]);
      const r = await sweepPair(s);
      assert.equal(r.outcome, "busy");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
  },
);

test("never waits: rows locked by another transaction are skipped, not awaited", opt, async () => {
  const s = await pairRow();
  await raw(async () => {
    await ledger(s, "held", 2 * DAY);
    await access(s, "held", -3 * 3600);
  });
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query(`select 1 from "oauthAccessToken" where "userId" = $1 for update`, [s.userId]);
    await holder.query(`select 1 from academy_oauth_grant where "userId" = $1 for update`, [s.userId]);
    const t0 = Date.now();
    const r = await sweepPair(s);
    assert.ok(Date.now() - t0 < 3000);
    assert.deepEqual([r.access_deleted, r.refresh_deleted, r.grants_deleted], [0, 0, 0]);
    // A user row deletion in flight is skipped with 55P03 (NOWAIT), not awaited.
    await holder.query(`select 1 from "user" where id = $1 for update`, [s.userId]);
    await assert.rejects(sweepPair(s), { code: "55P03" });
  } finally {
    await holder.query("ROLLBACK");
    holder.release();
  }
});

test("argument guard raises and deletes nothing", opt, async () => {
  const s = await pairRow();
  const call = (age, grace, lim) =>
    c.query(`select * from academy_oauth_sweep_pair($1, $2, $3::interval, $4::interval, $5)`, [
      s.userId,
      s.clientId,
      age,
      grace,
      lim,
    ]);
  await assert.rejects(call("59 minutes", "1 hour", 10), { code: "22023" });
  await assert.rejects(call("1 day", "-1 second", 10), { code: "22023" });
  await assert.rejects(call("1 day", "1 hour", 0), { code: "22023" });
});

test("migration: up, down, up; functions are not executable by public", opt, async () => {
  const fnAcl = `select count(*) n from pg_proc where proname like 'academy_oauth_sweep_%'`;
  assert.equal(Number((await c.query(fnAcl)).rows[0].n), 2);
  const acl = (await c.query(`select proacl::text a from pg_proc where proname like 'academy_oauth_sweep_%'`))
    .rows;
  for (const r of acl) assert.ok(!/(^|[{,])=X/.test(r.a ?? ""));
  c.release();
  c = null;
  // The CIMD constraint migrations (1755700000000, 1755800000000), the practice-session tables
  // (1755900000000), the mock-exam migration (1756000000000) and the DCR class one (1756100000000)
  // sit on top of the ledger one.
  await migrateMain(db.url, "down");
  await migrateMain(db.url, "down");
  await migrateMain(db.url, "down");
  await migrateMain(db.url, "down");
  await migrateMain(db.url, "down");
  await migrateMain(db.url, "down");
  c = await pool.connect();
  assert.equal(Number((await c.query(fnAcl)).rows[0].n), 0);
  await migrateMain(db.url, "up");
  assert.equal(Number((await c.query(fnAcl)).rows[0].n), 2);
});

test("migration files have unique, strictly sorted timestamp prefixes", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");
  const names = readdirSync(dir).filter((f) => f.endsWith(".mjs"));
  const prefixes = names.map((f) => f.split("_")[0]);
  assert.equal(new Set(prefixes).size, prefixes.length);
  assert.deepEqual([...names].sort(), names);
  assert.ok(prefixes.every((p, i) => i === 0 || Number(p) > Number(prefixes[i - 1])));
});
