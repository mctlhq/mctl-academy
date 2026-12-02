// Operator tool for the OAuth grant ledger sweep (issue #669). Dry run by
// default: prints candidate counts only. --apply runs one bounded sweep.
// Running it against production needs separate approval. Prints no ids.
import pg from "pg";
import { dbSslConfig } from "../server/db-ssl.mjs";
import { SWEEP_LIMITS, runLedgerSweep } from "../server/academy/oauth-ledger-sweep.mjs";

const apply = process.argv.includes("--apply");
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "usage: DATABASE_URL=... node scripts/oauth-ledger-sweep.mjs [--apply]\n" +
      "Dry run unless --apply. Production use needs separate approval.",
  );
  process.exit(0);
}
if (!process.env.DATABASE_URL) {
  console.error("[oauth-sweep] DATABASE_URL is not set.");
  process.exit(1);
}
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2, ssl: dbSslConfig() });
try {
  if (apply) {
    await runLedgerSweep({ pool, log: console.log });
  } else {
    const grace = `${SWEEP_LIMITS.TOKEN_GRACE_S} seconds`;
    /** @param {string} sql @param {any[]} [params] */
    const count = async (sql, params = []) => Number((await pool.query(sql, params)).rows[0].n);
    console.log(
      `[oauth-sweep] dry-run pairs=${await count(
        `SELECT count(*) n FROM academy_oauth_sweep_candidates($1::interval, $2::interval, $3)`,
        [`${SWEEP_LIMITS.GRANT_MIN_AGE_S} seconds`, grace, SWEEP_LIMITS.PAIRS_PER_RUN],
      )} access=${await count(`SELECT count(*) n FROM "oauthAccessToken" WHERE "expiresAt" < now() - $1::interval`, [grace])} refresh=${await count(
        `SELECT count(*) n FROM "oauthRefreshToken" WHERE "expiresAt" < now() - $1::interval`,
        [grace],
      )} grants=${await count(
        `SELECT count(*) n FROM academy_oauth_grant WHERE "createdAt" < now() - $1::interval`,
        [`${SWEEP_LIMITS.GRANT_MIN_AGE_S} seconds`],
      )}`,
    );
  }
} finally {
  await pool.end();
}
