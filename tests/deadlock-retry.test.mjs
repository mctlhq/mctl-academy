// #666: account deletion survives one deadlock (40P01) or serialization
// failure (40001), and no more than one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { createAccountRouter } from "../server/routes/account.mjs";
import { withConflictRetry } from "../server/academy/conflict-retry.mjs";

const BASE = "http://localhost";
/** @param {any} pool @param {any} [getSession] */
const mk = (pool, getSession = async () => ({ user: { id: "u" } })) =>
  new Hono().route("/", createAccountRouter({ pool, getSession }));
const flaky = (failures, code = "40P01") => {
  const pool = {
    calls: 0,
    query: async () => {
      pool.calls += 1;
      if (pool.calls <= failures) throw Object.assign(new Error("deadlock"), { code });
      return { rows: [] };
    },
  };
  return pool;
};
const del = (app) => app.request("/", { method: "DELETE", headers: { Origin: BASE } });

test("account deletion: one deadlock or serialization failure is retried", async () => {
  for (const code of ["40P01", "40001"]) {
    const pool = flaky(1, code);
    assert.equal((await del(mk(pool))).status, 200, code);
    assert.equal(pool.calls, 2);
  }
});

test("account deletion: a second failure is a 500 with a fixed body; other codes are not retried", async () => {
  const twice = flaky(2);
  const res = await del(mk(twice));
  assert.equal(res.status, 500);
  assert.deepEqual(await res.json(), { error: "account_deletion_failed" });
  assert.equal(twice.calls, 2);
  const other = flaky(1, "XX000");
  assert.equal((await del(mk(other))).status, 500);
  assert.equal(other.calls, 1, "no retry for other errors");
});

test("account deletion: an unauthenticated request touches nothing", async () => {
  const pool = flaky(0);
  assert.equal((await del(mk(pool, async () => null))).status, 401);
  assert.equal(pool.calls, 0);
});

test("withConflictRetry honours the retry bound", async () => {
  let n = 0;
  await assert.rejects(
    withConflictRetry(
      "t",
      async () => {
        n += 1;
        throw Object.assign(new Error("x"), { code: "40P01" });
      },
      3,
    ),
  );
  assert.equal(n, 4);
});
