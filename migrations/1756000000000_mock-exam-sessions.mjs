/**
 * The mock-exam policy on the session runtime: three additive columns on
 * academy_session_item and one new table (issue #710, proposal A7, PR1). The DDL
 * is the "Data" section of the approved A7 design, plus one column that the
 * design's finalization rules need (below).
 *
 *   academy_session_item.domain_id   the domain of the question at selection time. A result is attributed to
 *                                    a domain after the question has been withdrawn from the bank, when
 *                                    nothing but the row can say which domain it was. NULL for practice items.
 *   academy_session_item.flagged     the learner's own "review later" mark (a mock only; practice items keep
 *                                    the default).
 *   academy_session_item.finalized_withdrawn
 *                                    NULL while a mock is active and for every practice item. Written once,
 *                                    when a mock is finalized: true for an unanswered item that was not
 *                                    eligible in the serving bundle at that moment (withdrawn: no attempt, out
 *                                    of the denominator), false for one that was. A4 keeps the withdrawn
 *                                    COUNT only; a per-domain result and a stable list of items need to know
 *                                    WHICH items, and the bundle can change after the finalization.
 *   academy_session_action           one receipt per accepted mock action. A4 keeps one action key per item,
 *                                    which a revision (answer, change, clear, flag) would overwrite; a receipt
 *                                    keeps "same key, same payload, recorded result" for every action.
 *
 * Nothing reads or writes the new columns and the table unless the mock policy is enabled in the service
 * (`mockEnabled`, off by default and wired to no route in this slice), so with no mock row the production
 * effect is three empty columns and an empty table. No existing column, constraint, index or trigger changes:
 * the A4 constraints stay as they are (an answered item still needs its `selected_option_id` to be linked to an
 * attempt; the attempts of unanswered items that a finalization records are inserted unlinked).
 *
 * Old images. The A4 image names its columns in every statement on academy_session_item (the SELECT of
 * readItems and the INSERT of insertItems), so extra columns are invisible to it. It refuses a mock row on
 * every route (`mode_not_available`) and its purge skips an unfinished one; tests/session-mock-migration.test.mjs
 * runs that code against a migrated schema that holds mock rows.
 *
 * Locks. ADD COLUMN with a constant default is a catalogue-only change in PostgreSQL 11 and later (no rewrite),
 * but it takes ACCESS EXCLUSIVE on academy_session_item for the moment it needs; the new table's foreign key
 * takes SHARE ROW EXCLUSIVE on academy_session. lock_timeout (5 s) makes the migration give up instead of
 * queueing readers and writers behind a long transaction, and nothing is left behind. SET LOCAL lasts to the end
 * of the transaction, which with singleTransaction spans every pending migration, so it is reset at the end.
 *
 * Like its siblings the migration ends with REVOKE ALL on the new table from PUBLIC and academy_readonly, so
 * that a cluster with default privileges for that role cannot make the receipts readable by the dashboard.
 *
 * down() deletes every mock session first (its items and receipts go by cascade) and then drops the columns and
 * the table. attempts are untouched: an answer that a finalized mock recorded stays in the learner's progress,
 * and it is the session row (its results screen, its score) that goes. The sessions are deleted because a mock
 * row that survived the drop would come back from the next `up` with no domain and no receipts, which no code
 * could read; practice sessions keep every row. down runs only by decision of the owner (A7 design, "Web
 * switch, rollout, rollback"): the tables stay on a rollback of the image.
 */
export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';

ALTER TABLE academy_session_item
  ADD COLUMN domain_id varchar(32),
  ADD COLUMN flagged boolean NOT NULL DEFAULT false,
  ADD COLUMN finalized_withdrawn boolean;

CREATE TABLE academy_session_action (
  session_id uuid NOT NULL REFERENCES academy_session(id) ON DELETE CASCADE,
  action_key uuid NOT NULL,
  action_hash char(64) NOT NULL,
  position smallint NOT NULL CHECK (position >= 0),
  resulting_version integer NOT NULL CHECK (resulting_version >= 2),
  PRIMARY KEY (session_id, action_key));

REVOKE ALL ON academy_session_action FROM public, academy_readonly;

RESET lock_timeout;
  `);
}

export function down(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';

DELETE FROM academy_session WHERE mode = 'mock_exam';
DROP TABLE academy_session_action;
ALTER TABLE academy_session_item
  DROP COLUMN finalized_withdrawn,
  DROP COLUMN flagged,
  DROP COLUMN domain_id;

RESET lock_timeout;
  `);
}
