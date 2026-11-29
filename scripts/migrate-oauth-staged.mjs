import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import { dbSslConfig } from "../server/db-ssl.mjs";

/**
 * Applies the STAGED OAuth provider migration (migrations-staged/oauth/) and
 * nothing else. It never touches migrations/ or the `pgmigrations` table, and
 * it refuses to run against production: the staged schema is activated only
 * by a separately approved slice that moves the file into migrations/.
 */
const arg = process.argv[2] ?? "up";
if (arg !== "up" && arg !== "down") {
  console.error(`[migrate-oauth-staged] Unknown direction "${arg}": use up or down.`);
  process.exit(1);
}
const direction = arg;

if (process.env.NODE_ENV === "production" || process.env.APP_ENV === "production") {
  console.error("[migrate-oauth-staged] Refusing to run: NODE_ENV or APP_ENV is production.");
  process.exit(1);
}

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("[migrate-oauth-staged] DATABASE_URL is not set.");
  process.exit(1);
}

try {
  await runner({
    databaseUrl: { connectionString: databaseUrl, ssl: dbSslConfig() },
    dir: `${dirname(fileURLToPath(import.meta.url))}/../migrations-staged/oauth`,
    migrationsTable: "pgmigrations_oauth_staged",
    direction,
    ...(direction === "down" ? { count: Infinity } : {}),
    singleTransaction: true,
    advisoryLockMode: "wait",
    verbose: true,
  });
  console.log(`[migrate-oauth-staged] ${direction} completed.`);
} catch (err) {
  console.error("[migrate-oauth-staged] Failed:", err.message);
  process.exit(1);
}
