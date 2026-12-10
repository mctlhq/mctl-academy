/**
 * Held-lock tools of the practice-session tests (issue #707, slice 1e): real concurrent connections, a
 * probe that reads what a backend is waiting for, a trigger that holds a statement at a chosen table until
 * the test lets it go, the order of the cascades from "user", and a pool that ends the backend of a lent
 * connection. Synthetic data only.
 */
import { tryLearnerLock } from "../../server/academy/session/store.mjs";

export const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
/** @param {Promise<any>} p @returns {Promise<{ value?: any, error?: any }>} */
export const settle = (p) =>
  p.then(
    (value) => ({ value }),
    (error) => ({ error }),
  );

/**
 * @param {import("pg").Pool} probe a pool of the test's own, never the service's
 */
export function lockTools(probe) {
  /** Waits until a backend whose application_name is `appName` waits for a lock; returns its statement. */
  async function waitForLockWait(/** @type {string} */ appName, timeoutMs = 5000) {
    for (let waited = 0; waited < timeoutMs; waited += 10) {
      const { rows } = await probe.query(
        `SELECT query FROM pg_stat_activity
          WHERE datname = current_database() AND application_name = $1 AND wait_event_type = 'Lock'`,
        [appName],
      );
      if (rows.length > 0) return /** @type {string} */ (rows[0].query);
      await sleep(10);
    }
    throw new Error(`no backend of ${appName} is waiting for a lock`);
  }
  /** Holds `sql` in a transaction of its own until released (rolled back). */
  async function hold(/** @type {string} */ sql, /** @type {any[]} */ params = []) {
    const c = await probe.connect();
    await c.query("BEGIN");
    await c.query(sql, params);
    return {
      /** @param {"ROLLBACK" | "COMMIT"} [how] */
      release: async (how = "ROLLBACK") => {
        await c.query(how);
        c.release();
      },
    };
  }
  async function inTransaction(/** @type {(c: any) => Promise<any>} */ fn) {
    const c = await probe.connect();
    try {
      await c.query("BEGIN");
      return await fn(c);
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      c.release();
    }
  }
  /** True if `sql` (a NOWAIT row lock) is granted, false if it fails with 55P03. */
  const lockable = (/** @type {string} */ sql, /** @type {any[]} */ params) =>
    inTransaction(async (c) => {
      try {
        await c.query(sql, params);
        return true;
      } catch (err) {
        if (/** @type {any} */ (err).code === "55P03") return false;
        throw err;
      }
    });
  const advisoryHeld = (/** @type {string} */ userId) =>
    inTransaction(async (c) => !(await tryLearnerLock(c, userId)));
  return { waitForLockWait, hold, inTransaction, lockable, advisoryHeld };
}

/**
 * A pool whose lent client has its backend ended just before its `killBefore`th statement (0: never). The lent
 * client is the real one, so that its own 'error' events are the real ones; `query` and `release` are put back
 * when it goes back to the pool.
 *
 * @param {import("pg").Pool} real
 * @param {import("pg").Pool} probe
 * @param {number} killBefore
 */
export function killingPool(real, probe, killBefore) {
  const seen = { statements: /** @type {string[]} */ ([]), connections: 0 };
  return {
    seen,
    connect: async () => {
      const client = /** @type {any} */ (await real.connect());
      seen.connections += 1;
      const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const original = client.query;
      const release = client.release;
      let n = 0;
      client.query = async (/** @type {any[]} */ ...args) => {
        n += 1;
        seen.statements.push(typeof args[0] === "string" ? args[0] : args[0].text);
        if (n === killBefore) {
          const ended = new Promise((resolve) => client.once("end", resolve));
          await probe.query("SELECT pg_terminate_backend($1)", [pid]);
          await Promise.race([ended, sleep(3000)]);
        }
        return original.apply(client, args);
      };
      client.release = (/** @type {any} */ err) => {
        client.query = original;
        client.release = release;
        return release.call(client, err);
      };
      return client;
    },
  };
}

/**
 * Triggers that hold a deleting statement at a table: a BEFORE DELETE row trigger on each of the session
 * tables takes `pg_advisory_xact_lock_shared(hashtext(<table>:<application_name>))`, which waits only while the
 * test holds `pg_advisory_lock` of that key on a connection of its own. Nothing held, nothing waits, and a
 * gate closed for one application_name holds only the statements of the connections that carry it. The row is
 * already locked by the deleting statement when the trigger runs, so a statement held here holds that row.
 *
 * @param {import("pg").Pool} pool
 */
export async function installBlockers(pool) {
  await pool.query(`
    CREATE FUNCTION test_block_fn() RETURNS trigger LANGUAGE plpgsql AS $f$
    BEGIN
      PERFORM pg_advisory_xact_lock_shared(hashtext(TG_TABLE_NAME || ':' || current_setting('application_name')));
      RETURN OLD;
    END $f$;
    CREATE TRIGGER test_block_s BEFORE DELETE ON academy_session FOR EACH ROW EXECUTE FUNCTION test_block_fn();
    CREATE TRIGGER test_block_i BEFORE DELETE ON academy_session_item FOR EACH ROW EXECUTE FUNCTION test_block_fn();
    CREATE TRIGGER test_block_r BEFORE DELETE ON academy_session_start FOR EACH ROW EXECUTE FUNCTION test_block_fn();
    CREATE TRIGGER test_block_q BEFORE DELETE ON academy_session_quota FOR EACH ROW EXECUTE FUNCTION test_block_fn();
  `);
}
/**
 * Closes the gate of `table` for the connections whose application_name is `app`: until the returned
 * `open()`, a statement of theirs deleting a row of it waits (in its trigger, holding the row).
 *
 * @param {import("pg").Pool} probe
 * @param {string} table
 * @param {string} app
 */
export async function closeGate(probe, table, app) {
  const c = await probe.connect();
  const gateKey = `${table}:${app}`;
  await c.query(`SELECT pg_advisory_lock(hashtext($1))`, [gateKey]);
  return {
    open: async () => {
      await c.query(`SELECT pg_advisory_unlock(hashtext($1))`, [gateKey]);
      c.release();
    },
  };
}

/**
 * The order in which the cascades from "user" fire: the delete triggers of the foreign keys that reference it
 * with ON DELETE CASCADE, by trigger name, which is the order PostgreSQL runs them in. Returns the referencing
 * tables, first to last.
 *
 * @param {import("pg").Pool} pool
 */
export async function cascadeOrder(pool) {
  const { rows } = await pool.query(`
    SELECT c.conrelid::regclass::text AS tbl, t.tgname
      FROM pg_constraint c
      JOIN pg_trigger t ON t.tgconstraint = c.oid AND t.tgrelid = c.confrelid
     WHERE c.confrelid = '"user"'::regclass AND c.contype = 'f' AND c.confdeltype = 'c'
       AND t.tgfoid = '"RI_FKey_cascade_del"'::regproc
     ORDER BY t.tgname COLLATE "C"`);
  return rows.map((/** @type {any} */ r) => r.tbl);
}
/**
 * Recreates the foreign keys from "user" until their cascades fire in `wanted` order (the tables named, in
 * that order, ahead of the others). The order of the trigger names follows the object ids, which a migration
 * or a restore leaves as they happen to be; the test reads it back instead of assuming one.
 *
 * @param {import("pg").Pool} pool
 * @param {string[]} wanted
 */
export async function forceCascadeOrder(pool, wanted) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const now = await cascadeOrder(pool);
    if (wanted.every((t, i) => now[i] === t)) return now;
    const { rows } = await pool.query(`
      SELECT c.conrelid::regclass::text AS tbl, c.conname, pg_get_constraintdef(c.oid) AS def
        FROM pg_constraint c
       WHERE c.confrelid = '"user"'::regclass AND c.contype = 'f' AND c.confdeltype = 'c'`);
    const byTable = new Map(rows.map((/** @type {any} */ r) => [r.tbl, r]));
    const sequence = [
      ...wanted,
      ...rows.map((/** @type {any} */ r) => r.tbl).filter((/** @type {string} */ t) => !wanted.includes(t)),
    ];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      for (const t of sequence) {
        const r = /** @type {any} */ (byTable.get(t));
        await client.query(`ALTER TABLE ${r.tbl} DROP CONSTRAINT "${r.conname}"`);
      }
      for (const t of sequence) {
        const r = /** @type {any} */ (byTable.get(t));
        await client.query(`ALTER TABLE ${r.tbl} ADD CONSTRAINT "${r.conname}" ${r.def}`);
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  throw new Error("could not force the order of the cascades from user");
}
