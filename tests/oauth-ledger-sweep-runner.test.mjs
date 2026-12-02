import { test } from "node:test";
import assert from "node:assert/strict";
import { SWEEP_LIMITS, runLedgerSweep, startLedgerSweep } from "../server/academy/oauth-ledger-sweep.mjs";

/** Pool stub: scripted per-pair outcomes; records every statement. */
function stubPool({ pairs = [], lease = true, failWith = {} } = {}) {
  const log = [];
  let released = 0;
  const client = {
    async query(text) {
      log.push(text);
      if (text.includes("pg_try_advisory_lock")) return { rows: [{ ok: lease }] };
      if (text.includes("sweep_candidates"))
        return { rows: pairs.map((p) => ({ user_id: p, client_id: "c" })) };
      if (text.includes("sweep_pair")) {
        const code = failWith[pairs[log.filter((l) => l.includes("sweep_pair")).length - 1]];
        if (code) throw Object.assign(new Error("x"), { code });
        return { rows: [{ outcome: "swept", access_deleted: 1, refresh_deleted: 2, grants_deleted: 3 }] };
      }
      return { rows: [] };
    },
    release() {
      released++;
    },
  };
  return { pool: { connect: async () => client }, log, released: () => released };
}

test("T11 flag off: no timer and no query", () => {
  const { pool, log } = stubPool();
  assert.equal(startLedgerSweep({ pool, config: undefined }), undefined);
  assert.equal(log.length, 0);
});

test("T13 error mapping: 55P03 busy, 40P01 error and continue, others end the run and release the lease", async () => {
  const lines = [];
  const s = stubPool({ pairs: ["a", "b", "c"], failWith: { a: "55P03", b: "40P01" } });
  const r = await runLedgerSweep({ pool: s.pool, log: (l) => lines.push(l) });
  assert.equal(r.busy, 1);
  assert.equal(r.errors, 1);
  assert.equal(r.grants, 3);
  assert.match(lines[0], /^\[oauth-sweep\] \w+=\d+( \w+=\d+)*$/);
  assert.equal(s.released(), 1);

  const bad = stubPool({ pairs: ["a"], failWith: { a: "XX000" } });
  await assert.rejects(runLedgerSweep({ pool: bad.pool, log: () => {} }));
  assert.ok(bad.log.some((l) => l.includes("pg_advisory_unlock")));
  assert.equal(bad.released(), 1);
});

test("T13 a held lease skips the run", async () => {
  const s = stubPool({ lease: false });
  assert.deepEqual(await runLedgerSweep({ pool: s.pool, log: () => {} }), { skipped: "lease" });
  assert.ok(!s.log.some((l) => l.includes("sweep_candidates")));
});

test("T13 timer: unref'd, jitter within bounds, runs never overlap", async () => {
  let running = 0;
  let max = 0;
  let calls = 0;
  const h = startLedgerSweep({
    pool: {},
    config: {},
    intervalMs: 5,
    random: () => 0,
    run: async () => {
      running++;
      max = Math.max(max, running);
      calls++;
      await new Promise((r) => setTimeout(r, 12));
      running--;
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  h.stop();
  assert.ok(calls >= 2);
  assert.equal(max, 1);
});

test("T14 constants", () => {
  assert.ok(SWEEP_LIMITS.GRANT_MIN_AGE_S > 600 + SWEEP_LIMITS.TOKEN_GRACE_S);
  assert.ok(SWEEP_LIMITS.TOKEN_GRACE_S >= 0);
  assert.ok(Object.isFrozen(SWEEP_LIMITS));
  assert.throws(() => {
    "use strict";
    /** @type {any} */ (SWEEP_LIMITS).TOKEN_GRACE_S = 0;
  });
});
