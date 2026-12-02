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
 * Plain, transactional CREATE INDEX. This deliberately deviates from the
 * approved design, which built the index with CREATE INDEX CONCURRENTLY under
 * the existing boot runner lock (alternative 3 of the design is this one). The
 * concurrent build deadlocks with that lock: every waiting pod sits in
 * pg_advisory_lock() holding a snapshot, and the build's last phase waits for
 * older snapshots. With several pods booting together exactly one succeeded and
 * the others failed with "deadlock detected" in 6 of 6 rounds on PostgreSQL 16
 * and 17.
 *
 * Cost: the build holds a SHARE lock on attempts, so writes to attempts wait
 * for it and reads do not. That is acceptable only while the table is small:
 * the deployment this repo runs is reported to have hundreds of rows (438 rows,
 * one replica; reported read-only by another session, not measured here), so a
 * lock of milliseconds.
 * Synthetic measurements of the longest wait of a concurrent insert: about 0.1
 * s at 100,000 rows, 1-2 s at 1,000,000 and 5.4-5.6 s at 5,000,000.
 *
 * WARNING: for a large table, build the index out of band BEFORE deploying this
 * migration, with the same name and definition:
 *
 *   CREATE INDEX CONCURRENTLY attempts_user_question_latest_idx
 *     ON attempts (user_id, question_id, attempted_at DESC, id DESC)
 *     INCLUDE (correct, domain);
 *
 * and check that it is valid:
 *
 *   SELECT indisvalid FROM pg_index
 *    WHERE indexrelid = 'attempts_user_question_latest_idx'::regclass;
 *
 * The migration then finds the index by name and builds nothing: it looks the
 * name up in the catalog first and skips the CREATE, so it takes no lock on
 * attempts in that case (an open writer does not hold it up). It fails with a
 * clear error, and changes nothing, when an index of that name exists but
 * (a) is not valid, or (b) has another definition than the one above. An index
 * can be INVALID while a CREATE INDEX CONCURRENTLY is still running: wait for
 * that build, and drop the index only if it has failed.
 *
 * lock_timeout (5 s, up and down) bounds the wait for the SHARE lock (a transaction that has
 * written attempts and is still open holds it up): the migration fails instead
 * of queueing writers behind it, the transaction rolls back, nothing is left
 * and the migration is not recorded. SET LOCAL lasts until the end of the
 * transaction, which with singleTransaction spans every pending migration, so it
 * is reset at the end of this one.
 *
 * No row is read, changed or rewritten. down() drops only this index.
 */
export const shorthands = undefined;

const NAME = "attempts_user_question_latest_idx";

export function up(pgm) {
  pgm.sql(`SET LOCAL lock_timeout = '5s';`);
  pgm.sql(`
    DO $$
    DECLARE
      found_index record;
      expected text;
    BEGIN
      SELECT format(
               'CREATE INDEX ${NAME} ON %I.%I USING btree (user_id, question_id, attempted_at DESC, id DESC) INCLUDE (correct, domain)',
               n.nspname, c.relname)
        INTO expected
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.oid = 'attempts'::regclass;

      SELECT i.indisvalid, pg_get_indexdef(i.indexrelid) AS def
        INTO found_index
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = '${NAME}' AND i.indrelid = 'attempts'::regclass;

      IF FOUND THEN
        IF NOT found_index.indisvalid THEN
          RAISE EXCEPTION 'index ${NAME} exists but is not valid. It may be a CREATE INDEX CONCURRENTLY that is still running: wait for it to finish, and drop the index only if that build has failed, then run the migration again';
        END IF;
        IF found_index.def <> expected THEN
          RAISE EXCEPTION 'index ${NAME} exists with another definition (found: %, expected: %); drop or rename it and run the migration again', found_index.def, expected;
        END IF;
        RETURN;
      END IF;

      CREATE INDEX IF NOT EXISTS ${NAME}
        ON attempts (user_id, question_id, attempted_at DESC, id DESC)
        INCLUDE (correct, domain);
    END
    $$;
  `);
  pgm.sql(`RESET lock_timeout;`);
}

export function down(pgm) {
  pgm.sql(`SET LOCAL lock_timeout = '5s';`);
  pgm.sql(`DROP INDEX IF EXISTS ${NAME};`);
  pgm.sql(`RESET lock_timeout;`);
}
