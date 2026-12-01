export const shorthands = undefined;

const NAME = "attempts_user_question_latest_idx";

/**
 * Serves every learner-scoped statement on `attempts` (latest attempt per
 * question, clear history, the account-deletion cascade). Built CONCURRENTLY so
 * POST /api/attempts is not blocked; that needs the migration outside a
 * transaction block. Additive: no row is touched.
 */
export async function up(pgm) {
  pgm.noTransaction();
  // Fail fast behind a long transaction instead of queueing traffic behind us.
  pgm.sql(`SET lock_timeout = '5s';`);
  // A failed CONCURRENTLY build leaves an INVALID index under this name, which
  // IF NOT EXISTS would then skip. Drop such a leftover first.
  const { rows } = await pgm.db.query(
    `SELECT i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = $1`,
    [NAME],
  );
  if (rows.length === 1 && !rows[0].indisvalid) {
    pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${NAME};`);
  }
  pgm.sql(`CREATE INDEX CONCURRENTLY IF NOT EXISTS ${NAME}
           ON attempts (user_id, question_id, attempted_at DESC, id DESC)
           INCLUDE (correct, domain);`);
  pgm.sql(`RESET lock_timeout;`);
}

export function down(pgm) {
  pgm.noTransaction();
  pgm.sql(`DROP INDEX CONCURRENTLY IF EXISTS ${NAME};`);
}
