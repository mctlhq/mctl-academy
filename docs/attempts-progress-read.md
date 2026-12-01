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

- It is built with `CREATE INDEX CONCURRENTLY`, so `POST /api/attempts` keeps writing during the
  build. The migration opts out of its transaction with `pgm.noTransaction()`. node-pg-migrate 9
  accepts that under `singleTransaction: true` (`server/db.mjs` and `scripts/migrate.mjs`): it
  commits the batch before the migration and opens a new transaction after it, so migrations that
  were pending before this one are committed first.
- `lock_timeout = 5s` bounds every lock wait of the build, including the wait for transactions
  that started earlier. A build that cannot proceed fails fast, the migration is not recorded, and
  the process does not start (the same behaviour as any failed migration).
- A failed build leaves an INVALID index under the same name, which `IF NOT EXISTS` would skip.
  The next `up` drops an INVALID leftover and builds again.
- `down` drops only this index.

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
