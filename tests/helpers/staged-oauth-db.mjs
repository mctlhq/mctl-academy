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
    if (process.env.CI) throw new Error(`staged OAuth tests need a database in CI: ${reason}`);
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
    ...(direction === "down" ? { count: Infinity } : {}),
    singleTransaction: true,
    advisoryLockMode: "wait",
    log: () => {},
  });
}

export const migrateMain = (url, direction = "up") =>
  run(url, `${root}/migrations`, "pgmigrations", direction);

export const migrateStaged = (url, direction = "up") =>
  run(url, `${root}/migrations-staged/oauth`, "pgmigrations_oauth_staged", direction);

export const OAUTH_TABLES = [
  "oauthClient",
  "oauthResource",
  "oauthClientResource",
  "oauthRefreshToken",
  "oauthAccessToken",
  "oauthConsent",
  "oauthClientAssertion",
];
