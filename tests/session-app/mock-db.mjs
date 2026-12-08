/**
 * A throwaway migrated database for the A8a harness tests that run outside node:test (the vitest suite of the
 * client). TEST ONLY. Same rules as tests/helpers/oauth-db.mjs: no DATABASE_URL means `skip` is a reason string (the
 * suite skips), and under CI it throws, so CI can never pass by skipping.
 */
import pg from "pg";
import { createThrowawayDb, migrateMain } from "../helpers/oauth-db.mjs";

export async function openMockDb() {
  const db = await createThrowawayDb();
  if (db.skip) return { skip: /** @type {string} */ (db.skip), pool: null, close: async () => {} };
  await migrateMain(db.url, "up");
  const pool = new pg.Pool({ connectionString: db.url, max: 8 });
  return {
    skip: null,
    pool,
    close: async () => {
      await pool.end();
      await db.drop();
    },
  };
}
