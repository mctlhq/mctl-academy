import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { runner } from "node-pg-migrate";

const root = `${dirname(fileURLToPath(import.meta.url))}/../..`;

/** Connection string for database `name` on the same server as DATABASE_URL. */
function withDatabase(baseUrl, name) {
  const u = new URL(baseUrl);
  u.pathname = `/${name}`;
  return u.toString();
}

/**
 * Creates a throwaway database next to DATABASE_URL's. Returns
 * `{ skip, url, drop }`: when no database is available `skip` is a reason
 * string (suites skip with it) -- except under CI, where it throws instead so
 * CI can never pass by skipping.
 */
export async function createThrowawayDb() {
  const baseUrl = process.env.DATABASE_URL;
  const unavailable = (reason) => {
    if (process.env.CI) throw new Error(`OAuth tests need a database in CI: ${reason}`);
    return { skip: reason, url: null, drop: async () => {} };
  };
  if (!baseUrl) return unavailable("DATABASE_URL is not set");

  const name = `academy_oauth_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: baseUrl });
  try {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
  } catch (err) {
    await admin.end().catch(() => {});
    return unavailable(`cannot CREATE DATABASE (${err.message})`);
  }
  await admin.end();

  return {
    skip: null,
    url: withDatabase(baseUrl, name),
    drop: async () => {
      const c = new pg.Client({ connectionString: baseUrl });
      await c.connect();
      try {
        await c.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await c.end();
      }
    },
  };
}

function run(url, dir, migrationsTable, direction) {
  return runner({
    databaseUrl: url,
    dir,
    migrationsTable,
    direction,
    ...(direction === "down" ? { count: 1 } : {}),
    singleTransaction: true,
    advisoryLockMode: "wait",
    log: () => {},
  });
}

export const migrateMain = (url, direction = "up") =>
  run(url, `${root}/migrations`, "pgmigrations", direction);

export const OAUTH_TABLES = [
  "oauthClient",
  "oauthResource",
  "oauthClientResource",
  "oauthRefreshToken",
  "oauthAccessToken",
  "oauthConsent",
  "oauthClientAssertion",
];

/**
 * Runs `fn(client)` in one transaction with the token-issue guard of migration
 * 1755300000000 disabled, for tests that must store a verifier state no real
 * issuance can produce (a token with no consent, a scope the consent lacks).
 * The guard is re-enabled before the commit, so it is off for this test's
 * statements only.
 */
export async function withGuardDisabled(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const t of ["oauthAccessToken", "oauthRefreshToken"]) {
      await client.query(`ALTER TABLE "${t}" DISABLE TRIGGER academy_oauth_requires_grant`);
    }
    const out = await fn(client);
    for (const t of ["oauthAccessToken", "oauthRefreshToken"]) {
      await client.query(`ALTER TABLE "${t}" ENABLE TRIGGER academy_oauth_requires_grant`);
    }
    await client.query("COMMIT");
    client.release();
    return out;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    client.release(err);
    throw err;
  }
}

/** Inserts a grant row for (userId, clientId) and returns its code id. */
export async function insertGrant(
  client,
  userId,
  clientId,
  codeId = `syn-code-${randomBytes(8).toString("hex")}`,
) {
  await client.query(`insert into academy_oauth_grant (code_id, "userId", "clientId") values ($1, $2, $3)`, [
    codeId,
    userId,
    clientId,
  ]);
  return codeId;
}
