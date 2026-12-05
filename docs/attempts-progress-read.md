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

## `GET /api/attempts` (#675)

The web sync read returns one row per question the learner ever answered, from every course,
retired questions included. The plain `DISTINCT ON (question_id)` statement that defines that
result reads every attempt row of the learner. `getUserAttempts` now runs
`LATEST_PER_QUESTION_SQL`, which returns the same rows in the same order:

1. the first 2,000 rows of the learner in index order (`LATEST_PER_QUESTION_HEAD_ROWS`); the
   first row of each question in them is its latest;
2. only if those 2,000 rows are all there, a loose index scan (recursive CTE) over the questions
   that sort after the last one: one index descent each.

So it reads at most 2,000 rows plus one per further question, whatever the history. No migration:
it uses the same index. Unless the index is known to be `valid` (the guard below, its own cache),
the plain statement runs instead: without the index every skip is a table scan, and the response
must not depend on the index.

### Why not the loose index scan alone

A descent per question costs more than a row of an ordered pass. A learner with many questions and
a short history, which is what learners look like, would pay for it. Synthetic data, PostgreSQL
17.12 in a container on a loaded developer machine, median server execution time of 25 runs
(`rows` and `buffers` do not depend on the load; times only compare shapes):

| questions / attempts | plain: ms, rows, buffers | loose scan alone | head + loose scan |
| --- | --- | --- | --- |
| 50 / 60 | 0.05, 60, 5 | 0.24, 51, 156 | 0.14, 60, 5 |
| 360 / 360 | 0.18, 360, 9 | 1.55, 361, 1090 | 0.40, 360, 9 |
| 600 / 600 | 0.28, 600, 12 | 2.56, 601, 1813 | 0.62, 600, 12 |
| 360 / 1,800 | 0.36, 1800, 30 | 1.66, 361, 1111 | 1.19, 1800, 30 |
| 360 / 5,000 | 0.83, 5000, 76 | 1.72, 361, 1156 | 2.62, 2217, 728 |
| 360 / 10,000 | 1.50, 10000, 133 | 1.96, 361, 1175 | 3.24, 2289, 969 |
| 5 / 100,000 | 15.50, 100000, 1854 | 0.13, 6, 24 | 1.62, 2005, 61 |
| 360 / 100,000 | 15.93, 100000, 1755 | 2.84, 361, 1323 | 4.31, 2353, 1331 |

Up to 2,000 attempts the rows and buffers equal the plain statement's; the difference is the cost
of holding the head (under 1 ms in these rows, about 2 ms with 2,000 questions in 2,000 rows). Between 2,000 attempts and some tens of thousands, with
hundreds of questions, it is up to about 2 ms slower than the plain statement; beyond that it
stays flat while the plain statement keeps growing (about 2.3 s at 1,000,000 attempts in a first
run of the same shapes).

The bound is one descent per distinct question beyond the head, so it grows with the questions a
learner answered. Only graded ids of the answer key are stored, so that is limited by the content
bank, not by use. A history of 5,000 distinct questions, far beyond it, measured 16.6 ms against
2.2 ms for the plain statement.

Without the index the head and the loose scan are table scans, and PostgreSQL's JIT compiles the
expensive-looking plan: 360 questions over 227,000 synthetic rows took about 0.3-8 s against
26-75 ms for the plain statement, and 7-10 s for the loose scan alone. That is why the read is
tied to the index state.

Not measured: the production table (reported small, see above), CNPG hardware and settings,
concurrent load.
