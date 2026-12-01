/**
 * One covering index on attempts for the learner-scoped reads and erasures
 * (issue #667, G1b-B1 of epic #634). Before it, attempts had only its primary
 * key (migration 1754800000000 dropped the earlier index), so every statement
 * that filters on user_id scanned the whole table.
 *
 *   (user_id, question_id, attempted_at DESC, id DESC) INCLUDE (correct, domain)
 *
 * is the exact order of the "latest attempt of a question" rule used by
 * getUserAttempts, getUserLatestAttemptsIn and shared/progress.mjs, so those
 * reads become index scans with no sort, the progress read is one index descent
 * per question, and DELETE ... WHERE user_id and the "user" cascade use the
 * leading column.
 *
 * Built with CREATE INDEX CONCURRENTLY, so POST /api/attempts keeps writing
 * during the build. That statement cannot run in a transaction block: the
 * migration opts out with noTransaction(). node-pg-migrate 9 handles that under
 * singleTransaction: true (both server/db.mjs initDb() and scripts/migrate.mjs)
 * by committing the batch before this migration and opening a new transaction
 * after it ("Need to break single transaction!"); migrations pending before this
 * one are therefore committed first. Verified on PostgreSQL 16 and 17.
 *
 * lock_timeout bounds every lock wait of the build, including the waits for
 * transactions that were open when it started: it fails fast instead of queueing
 * behind a long transaction. A failed or cancelled build leaves an INVALID index
 * under this name, which IF NOT EXISTS would skip; up() drops it first. The
 * DDL steps are queued with pgm.sql so they run after the library's COMMIT; the
 * catalog read in up() runs before it, which is harmless.
 *
 * No row is read, changed or rewritten. down() drops only this index.
 */
export const shorthands = undefined;

const NAME = "attempts_user_question_latest_idx";

export async function up(pgm) {
  pgm.noTransaction();
  const { rows } = await pgm.db.query(
    `SELECT i.indisvalid
       FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = $1 AND i.indrelid = 'attempts'::regclass`,
    [NAME],
  );
  pgm.sql(`SET lock_timeout = '5s';`);
  if (rows.length === 1 && !rows[0].indisvalid) {
    pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${NAME};`);
  }
  pgm.sql(
    `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${NAME}
       ON attempts (user_id, question_id, attempted_at DESC, id DESC)
       INCLUDE (correct, domain);`,
  );
  pgm.sql(`RESET lock_timeout;`);
}

export function down(pgm) {
  pgm.noTransaction();
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${NAME};`);
}
