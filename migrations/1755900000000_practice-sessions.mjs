/**
 * Server-side practice sessions: the four tables and the trigger on attempts
 * (issue #707, proposal A4, slice 1a). The DDL is the "Data model" section of
 * the approved A4 design, with its amendments AM-1 (receipt order), AM-2
 * (index by learner), AM-12 (finish checks) and AM-14 (receipts belong to the
 * owner of their session, index of the quota rows by day).
 *
 * Nothing reads or writes these tables yet: no route, no module and no flag
 * refers to them, so the production effect of this migration is four empty
 * tables and one trigger.
 *
 *   academy_session        one row per session, `UNIQUE (id, user_id)` so that a
 *                          receipt can name its owner
 *   academy_session_item   the questions of a session; `attempt_id` ties an
 *                          answered item to the attempt that recorded it
 *   academy_session_start  one receipt per accepted start, resumed ones too
 *   academy_session_quota  the per-day counters of a learner and channel
 *
 * The trigger is a statement-level AFTER DELETE on attempts that deletes the
 * sessions of every learner whose attempts that statement deleted (items and
 * receipts go with them by cascade). It is a backstop for the images that
 * predate the new clear-history transaction: their clear is one
 * `DELETE FROM attempts WHERE user_id = $1`. It fires only for learners that
 * statement removed at least one attempt of, so a session that holds no answer
 * survives an old clear that deleted nothing of that learner, and the quota
 * rows survive in every case (they hang off "user" only).
 *
 * No column of attempts or "user" changes. There is no grant to
 * academy_readonly, and the migration says so in the catalogue instead of
 * relying on the absence of a statement: like its OAuth siblings it ends with
 * REVOKE ALL on the four tables and on the function from PUBLIC and
 * academy_readonly, so that a cluster with default privileges for that role
 * (ALTER DEFAULT PRIVILEGES ... GRANT SELECT ON TABLES) cannot make the session
 * tables readable by the dashboard. The foreign keys and the trigger take a SHARE ROW
 * EXCLUSIVE lock on attempts and "user" (writes to them wait, reads do not)
 * until the migration commits and lock no other existing table;
 * lock_timeout (5 s) makes the migration give up instead of queueing writers
 * behind a long transaction, and nothing is left behind or recorded. SET LOCAL
 * lasts to the end of the transaction, which with singleTransaction spans every
 * pending migration, so it is reset at the end.
 *
 * down() drops the trigger, its function and the four tables, nothing else, and
 * deletes whatever sessions exist: the tables stay on a rollback of the image
 * and down runs only by decision of the owner (design, "Rollout and GO/NO-GO").
 * attempts and "user" keep every row. Its drops take an ACCESS EXCLUSIVE lock
 * on attempts and "user" (they remove a trigger and foreign keys), bounded by
 * the same lock_timeout.
 *
 * Rollout note, a transaction that deadlocks with up. While up waits for a
 * writer of attempts it already holds SHARE ROW EXCLUSIVE on "user" (the first
 * foreign key it creates). An application transaction that has written attempts
 * and then writes "user" closes a cycle: PostgreSQL's deadlock detector (after
 * deadlock_timeout, 1 s) may abort that transaction (40P01), not the migration.
 * No order of the statements removes this (the opposite order closes the cycle
 * for a transaction that writes "user" first), the application retries on
 * deadlock, and no route is known to write both tables in one transaction; run
 * the migration at a quiet moment all the same.
 *
 * Rollout precondition, the role. The trigger function has invoker rights
 * (SECURITY INVOKER), and the tables are readable by their owner alone. The app
 * runs the migrations at boot with its own DATABASE_URL, so the role that deletes
 * attempts (clear-history, account deletion) is the owner, and nothing changes
 * for it. Any other role that deletes from attempts (a maintenance or a changed
 * application role) gets "permission denied for table academy_session" on every
 * such DELETE, one that matches no row included, until it holds SELECT and
 * DELETE on academy_session; tests/session-migration.test.mjs pins this. Check
 * the roles of the target database before the release that carries this
 * migration.
 */
export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';

CREATE TABLE academy_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('practice','mock_exam')),
  course_id varchar(64) NOT NULL,
  domain_id varchar(32),
  filter text NOT NULL CHECK (filter IN ('remaining','mistakes','all')),
  status text NOT NULL CHECK (status IN ('active','finished')),
  finished_reason text CHECK (finished_reason IN
    ('completed','ended_by_learner','content_unavailable','replaced','expired')),
  version integer NOT NULL DEFAULT 1,
  bank_version char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, finished_at timestamptz,
  score_correct smallint, score_denominator smallint, withdrawn_count smallint,
  CHECK ((status='finished') = (finished_reason IS NOT NULL)),
  CHECK ((status='finished') = (score_denominator IS NOT NULL)),
  CHECK ((status='finished') = (finished_at IS NOT NULL)),
  CHECK ((status='finished') = (score_correct IS NOT NULL)),
  CHECK ((status='finished') = (withdrawn_count IS NOT NULL)),
  UNIQUE (id, user_id));
CREATE UNIQUE INDEX academy_session_one_active
  ON academy_session (user_id, course_id, mode) WHERE status='active';
CREATE INDEX academy_session_expiry ON academy_session (expires_at);
CREATE INDEX academy_session_user ON academy_session (user_id);

CREATE TABLE academy_session_item (
  session_id uuid NOT NULL REFERENCES academy_session(id) ON DELETE CASCADE,
  position smallint NOT NULL, question_id varchar(255) NOT NULL,
  question_revision char(64) NOT NULL, content_mac char(64) NOT NULL,
  option_order text[] NOT NULL,
  selected_option_id varchar(8), correct boolean,
  attempt_id uuid UNIQUE REFERENCES attempts(id) ON DELETE CASCADE,
  skipped_at timestamptz, answered_at timestamptz,
  answered_via text CHECK (answered_via IN ('web','mcp')), client_id text,
  action_key uuid, action_hash char(64),
  PRIMARY KEY (session_id, position),
  UNIQUE (session_id, question_id), UNIQUE (session_id, action_key),
  CHECK (attempt_id IS NULL OR selected_option_id IS NOT NULL),
  CHECK (skipped_at IS NULL OR selected_option_id IS NULL));

CREATE TABLE academy_session_start (
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  start_key uuid NOT NULL, start_hash char(64) NOT NULL,
  session_id uuid NOT NULL REFERENCES academy_session(id) ON DELETE CASCADE,
  resumed boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, start_key),
  FOREIGN KEY (session_id, user_id)
    REFERENCES academy_session (id, user_id) ON DELETE CASCADE);
CREATE INDEX academy_session_start_session
  ON academy_session_start (session_id, created_at, start_key);

CREATE TABLE academy_session_quota (
  user_id text NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  day date NOT NULL, channel text NOT NULL CHECK (channel IN ('web','mcp')),
  sessions integer NOT NULL, items integer NOT NULL,
  PRIMARY KEY (user_id, day, channel));
CREATE INDEX academy_session_quota_day ON academy_session_quota (day);

-- The backstop for old images: one statement, one pass over the deleted rows.
CREATE FUNCTION academy_session_attempts_deleted()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  -- An anonymous attempt (user_id NULL) matches no session.
  DELETE FROM academy_session
   WHERE user_id IN (SELECT DISTINCT user_id FROM old_attempts);
  RETURN NULL;
END $f$;

CREATE TRIGGER academy_session_attempts_deleted
  AFTER DELETE ON attempts
  REFERENCING OLD TABLE AS old_attempts
  FOR EACH STATEMENT EXECUTE FUNCTION academy_session_attempts_deleted();

REVOKE ALL ON academy_session, academy_session_item, academy_session_start,
  academy_session_quota FROM public, academy_readonly;
REVOKE ALL ON FUNCTION academy_session_attempts_deleted() FROM public, academy_readonly;

RESET lock_timeout;
  `);
}

export function down(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';

DROP TRIGGER academy_session_attempts_deleted ON attempts;
DROP FUNCTION academy_session_attempts_deleted();
DROP TABLE academy_session_start;
DROP TABLE academy_session_quota;
DROP TABLE academy_session_item;
DROP TABLE academy_session;

RESET lock_timeout;
  `);
}
