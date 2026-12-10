// Runner of the OAuth grant ledger sweep (issue #669). The deletion logic lives
// in academy_oauth_sweep_pair (migrations/1755600000000_oauth-ledger-lifecycle.mjs),
// which never waits on a lock. This file only schedules it and maps errors.
// The run lease is a session-level advisory lock and is valid only on a direct
// connection to PostgreSQL (not through a transaction-mode pooler).

import { withPoolClient } from "./pool-client.mjs";

const SECOND = 1000;

export const SWEEP_LIMITS = Object.freeze({
  GRANT_MIN_AGE_S: 24 * 3600,
  TOKEN_GRACE_S: 3600,
  PAIRS_PER_RUN: 100,
  ROWS_PER_PAIR: 500,
  // Replay tombstones of private_key_jwt assertions; useless once expired.
  ASSERTIONS_PER_RUN: 5000,
  // Dynamically registered clients (ACADEMY_MCP_DCR) that never got a grant.
  // Some hosts register again on every reconnect, so unused ones pile up.
  DCR_IDLE_S: 24 * 3600,
  // Must exceed what registerTotalRateMax (mcp-auth.mjs) lets in between two runs.
  DCR_CLIENTS_PER_RUN: 2000,
  SWEEP_INTERVAL_MS: 15 * 60 * SECOND,
  JITTER: 0.2,
  STATEMENT_TIMEOUT_MS: 5 * SECOND,
  // The candidate scan covers every live family older than a day; it must not hold a pool connection without bound.
  CANDIDATES_TIMEOUT_MS: 10 * SECOND,
});

const LEASE_KEY = [1755500000, 0];
const BUSY = new Set(["55P03"]);
const ERRORS = new Set(["40P01", "40001", "57014"]);

/**
 * One bounded sweep. Returns the counts, or `{ skipped: "lease" }` when another
 * run holds the lease. Logs one count-only line; never an identifier.
 * @param {{ pool?: any, limits?: Partial<typeof SWEEP_LIMITS>, log?: (line: string) => void }} [opts]
 * @returns {Promise<any>} the counts, or `{ skipped: "lease" }`; untyped, as it was before the run moved into `withPoolClient`
 */
export async function runLedgerSweep({ pool, limits = {}, log = console.log } = {}) {
  const l = { ...SWEEP_LIMITS, ...limits };
  const counts = {
    pairs: 0,
    access: 0,
    refresh: 0,
    grants: 0,
    busy: 0,
    gone: 0,
    errors: 0,
    assertions: 0,
    dcrClients: 0,
  };
  let skippedLease = false;
  // False while no connection was lent: a pool that cannot lend one logs nothing, as before.
  let lent = false;
  try {
    // The lent client has an 'error' listener for the whole run (server/academy/pool-client.mjs) and goes back
    // to the pool with the first error it raised, or with the error that ended the run: a client that broke
    // mid-run is destroyed, not reused.
    return await withPoolClient(pool, async (client) => {
      lent = true;
      let leased = false;
      try {
        const lease = await client.query("SELECT pg_try_advisory_lock($1, $2) AS ok", LEASE_KEY);
        if (!lease.rows[0].ok) {
          skippedLease = true;
          return { skipped: "lease" };
        }
        leased = true;
        let pairs;
        try {
          await client.query("BEGIN");
          await client.query(`SET LOCAL statement_timeout = '${Math.trunc(l.CANDIDATES_TIMEOUT_MS)}ms'`);
          pairs = (
            await client.query(
              `SELECT user_id, client_id FROM academy_oauth_sweep_candidates($1::interval, $2::interval, $3)`,
              [`${l.GRANT_MIN_AGE_S} seconds`, `${l.TOKEN_GRACE_S} seconds`, l.PAIRS_PER_RUN],
            )
          ).rows;
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          // A timed-out or conflicting scan is a skipped run, counted once; the next run retries.
          if (BUSY.has(err.code) || ERRORS.has(err.code)) {
            counts.errors++;
            return counts;
          }
          throw err;
        }
        try {
          await client.query("BEGIN");
          await client.query(`SET LOCAL statement_timeout = '${Math.trunc(l.STATEMENT_TIMEOUT_MS)}ms'`);
          const gone = await client.query(
            `DELETE FROM "oauthClientAssertion" WHERE "id" IN (
               SELECT "id" FROM "oauthClientAssertion" WHERE "expiresAt" < now() - interval '1 hour'
               LIMIT $1 FOR UPDATE SKIP LOCKED)`,
            [l.ASSERTIONS_PER_RUN],
          );
          await client.query("COMMIT");
          counts.assertions = gone.rowCount ?? 0;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          if (BUSY.has(err.code)) counts.busy++;
          else if (ERRORS.has(err.code)) counts.errors++;
          else throw err;
        }
        try {
          await client.query("BEGIN");
          await client.query(`SET LOCAL statement_timeout = '${Math.trunc(l.STATEMENT_TIMEOUT_MS)}ms'`);
          const unused = `NOT EXISTS (SELECT 1 FROM "oauthConsent" k WHERE k."clientId" = c."clientId")
                  AND NOT EXISTS (SELECT 1 FROM "oauthAccessToken" a WHERE a."clientId" = c."clientId")
                  AND NOT EXISTS (SELECT 1 FROM "oauthRefreshToken" r WHERE r."clientId" = c."clientId")
                  AND NOT EXISTS (SELECT 1 FROM academy_oauth_grant g WHERE g."clientId" = c."clientId")`;
          // A row whose age cannot be read (createdAt NULL) is kept. A client an
          // open transaction writes a grant, consent or token for holds a
          // key-share lock, so SKIP LOCKED passes it by.
          const locked = await client.query(
            `SELECT c."id" FROM "oauthClient" c
                WHERE left(c."clientId", 4) = 'dcr_'
                  AND c."createdAt" < now() - $1::interval
                  AND ${unused}
                LIMIT $2 FOR UPDATE OF c SKIP LOCKED`,
            [`${l.DCR_IDLE_S} seconds`, l.DCR_CLIENTS_PER_RUN],
          );
          // Checked again in a statement of its own: one that committed after the
          // snapshot above but before the lock shows only in a new snapshot, and
          // the lock lets no further one in.
          const idle = await client.query(
            `DELETE FROM "oauthClient" c WHERE c."id" = ANY($1) AND ${unused}`,
            [locked.rows.map((r) => r.id)],
          );
          await client.query("COMMIT");
          counts.dcrClients = idle.rowCount ?? 0;
        } catch (err) {
          await client.query("ROLLBACK").catch(() => {});
          if (BUSY.has(err.code)) counts.busy++;
          else if (ERRORS.has(err.code)) counts.errors++;
          else throw err;
        }
        for (const p of pairs) {
          counts.pairs++;
          try {
            await client.query("BEGIN");
            await client.query(`SET LOCAL statement_timeout = '${Math.trunc(l.STATEMENT_TIMEOUT_MS)}ms'`);
            const r = (
              await client.query(
                `SELECT * FROM academy_oauth_sweep_pair($1, $2, $3::interval, $4::interval, $5)`,
                [
                  p.user_id,
                  p.client_id,
                  `${l.GRANT_MIN_AGE_S} seconds`,
                  `${l.TOKEN_GRACE_S} seconds`,
                  l.ROWS_PER_PAIR,
                ],
              )
            ).rows[0];
            await client.query("COMMIT");
            if (r.outcome === "busy") counts.busy++;
            else if (r.outcome === "gone") counts.gone++;
            else {
              counts.access += r.access_deleted;
              counts.refresh += r.refresh_deleted;
              counts.grants += r.grants_deleted;
            }
          } catch (err) {
            await client.query("ROLLBACK").catch(() => {});
            if (BUSY.has(err.code)) counts.busy++;
            else if (ERRORS.has(err.code)) counts.errors++;
            else throw err;
          }
        }
        return counts;
      } finally {
        // On a connection that has died this fails too, and the failure is ignored: the session end drops the lease.
        if (leased) await client.query("SELECT pg_advisory_unlock($1, $2)", LEASE_KEY).catch(() => {});
      }
    });
  } finally {
    // A run that lost the lease did nothing: say so, not an all-zero counts line.
    if (lent) {
      log(
        skippedLease
          ? "[oauth-sweep] skipped=lease"
          : `[oauth-sweep] ${Object.entries(counts)
              .map(([k, v]) => `${k}=${v}`)
              .join(" ")}`,
      );
    }
  }
}

/**
 * Starts the timer chain. Creates nothing when `config` is undefined (the
 * ACADEMY_MCP_AUTH flag is off). Runs never overlap and the timer is unref'd.
 * @param {{ pool?: any, config?: unknown, run?: (opts: { pool: any }) => Promise<unknown>, random?: () => number, intervalMs?: number, log?: (line: string) => void }} [opts]
 */
export function startLedgerSweep({
  pool,
  config,
  run = runLedgerSweep,
  random = Math.random,
  intervalMs = SWEEP_LIMITS.SWEEP_INTERVAL_MS,
  log = console.error,
} = {}) {
  if (!config) return undefined;
  let timer;
  let stopped = false;
  const delay = () => intervalMs * (1 + SWEEP_LIMITS.JITTER * random());
  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(async () => {
      try {
        await run({ pool });
      } catch (err) {
        log(`[oauth-sweep] run failed: ${err.code ?? err.name}`);
      }
      schedule();
    }, delay());
    timer.unref?.();
  };
  schedule();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
