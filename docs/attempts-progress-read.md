# Attempts index and the bounded progress read

Refs mctlhq/mctl-academy#667 (G1b-B1 and B2 of epic #634).

## The index

Migration `1755500000000_attempts-user-question-latest-index` creates

```
attempts_user_question_latest_idx
  ON attempts (user_id, question_id, attempted_at DESC, id DESC) INCLUDE (correct, domain)
```

Before it, `attempts` had only its primary key, so every statement that filters on `user_id`
scanned the whole table. The column order is the order of the "latest attempt of a question" rule
(`attempted_at` then `id`, newest first), which is the rule of `getUserAttempts` and of
`latestPerQuestion` in `shared/progress.mjs`.

- It is built with a plain, transactional `CREATE INDEX` (no `CONCURRENTLY`), with
  `SET LOCAL lock_timeout = '5s'` that is reset at the end of the migration so it does not
  reach later migrations. The build holds a SHARE lock on `attempts`: writes wait for it,
  reads do not. That is acceptable while the table is small (the deployment this repo runs
  is reported to have hundreds of rows (438 rows, one replica; reported read-only by another
  session, not measured by this PR), so milliseconds). Synthetic worst waits of a concurrent insert: about
  0.1 s at 100,000 rows, 1-2 s at 1,000,000, 5.4-5.6 s at 5,000,000.
- Why not `CONCURRENTLY`: it deadlocks with the boot advisory lock. Every waiting pod sits in
  `pg_advisory_lock()` holding a snapshot and the concurrent build waits for older snapshots.
  With three runners started together, one succeeded and two failed with `deadlock detected`
  in 6 of 6 rounds on PostgreSQL 16 and 17. `tests/concurrent-boot.test.mjs` pins this: it is
  red if the concurrent build is put back.
- **Large table:** build the index out of band first, with the same name and definition
  (`CREATE INDEX CONCURRENTLY attempts_user_question_latest_idx ON attempts (user_id,
  question_id, attempted_at DESC, id DESC) INCLUDE (correct, domain)`), and check it with
  `SELECT indisvalid FROM pg_index WHERE indexrelid =
  'attempts_user_question_latest_idx'::regclass`. The migration looks the name up in the
  catalog first and builds nothing, so it takes no lock on `attempts` in that case. It fails with
  a clear error, and changes nothing, if an index of that name exists but is INVALID (it may be
  a concurrent build that is still running: wait for it, and drop the index only if that build
  failed) or has another definition than the expected one.
- A writer that holds `attempts` open makes the build fail within the 5 s `lock_timeout`; the
  transaction rolls back, nothing is left and the migration is not recorded, so the process
  does not start (as for any failed migration) and the next boot retries.
- `down` drops only this index, under the same 5 s `lock_timeout` (an open reader of `attempts`
  makes it fail fast instead of queueing everyone behind its ACCESS EXCLUSIVE lock request).

Rollback of the application image needs no database step: the index is additive.

## The read

`getUserLatestAttemptsIn(userId, questionIds)` returns at most one row per distinct id in
`questionIds`: the learner's latest attempt of that question. `academy_get_progress` passes the
question ids of the course scope, so the rows it reads are bounded by the course, not by the
learner's history. Rows carry no `id`, which `shared/progress.mjs` does not need.

Without the index the same statement does one table scan per scope question, which is far slower
than the old read (see `scripts/bench/attempts-progress-plans.mjs`). It is only meant to run with
the index present.

`GET /api/attempts` is unchanged. It still reads one row per question the learner ever answered, so
its row count grows with the learner's attempts, now served by the index without a sort.

## Runtime guard (#674)

After boot the index can still disappear (DROP INDEX, a migration down, a restore
that lost it). `server/academy/attempts-index.mjs` reads the catalog in one
statement and answers `valid`, `invalid`, `absent`, `mismatch` or `unknown`. Only a
successful read that returns no row is `absent`; a failed, timed-out or malformed
read is `unknown`. `academy_get_progress` answers `progress_unavailable` without
running the heavy statement unless the state is `valid` (only `valid` is cached, for
30 s), and writes one `attempts_index_not_valid` warn line per minute per pod. The
60 s heartbeat carries `attempts_index` (`off` while `ACADEMY_MCP_AUTH` is off, when
no query is issued). Readiness, the public `/mcp` and the web paths are unaffected.
