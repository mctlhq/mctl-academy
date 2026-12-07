import pg from "pg";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { runner } from "node-pg-migrate";
import { dbSslConfig } from "./db-ssl.mjs";
import { DB_POOL } from "./db-pool.mjs";
import { createAttemptsIndexGuard, readAttemptsIndexState } from "./academy/attempts-index.mjs";
import { clearLearnerHistory } from "./academy/session/erasure.mjs";

const { Pool, Client } = pg;
const migrationsDir = `${dirname(fileURLToPath(import.meta.url))}/../migrations`;

let pool = null;

// In-memory fallbacks when DATABASE_URL is not configured. User/session
// storage has no equivalent here since PR4 — better-auth (server/auth.mjs)
// owns that data now and requires a real Postgres unconditionally.
const memAttempts = []; // array of attempt objects
const memQuestionReports = []; // array of question report objects
const memQuestionVotes = []; // array of { userId, questionId, value, createdAt, updatedAt }

/**
 * Initialize the database.
 *
 * DATABASE_URL is required unconditionally, in every environment — since
 * PR4, server/auth.mjs (better-auth) has no in-memory fallback the way this
 * module's own memAttempts/memQuestionReports arrays do, so there is no
 * environment left where the app can usefully run without a real Postgres.
 * A missing DATABASE_URL or a failed connection both throw here, and the
 * caller in app.mjs treats that as fatal — the process exits, and Kubernetes
 * restarts the pod according to its restart policy rather than serving from
 * a broken state.
 */
export async function initDb() {
  const dbUrl = process.env.DATABASE_URL;
  const isProduction = process.env.NODE_ENV === "production";

  if (!dbUrl) {
    throw new Error(
      "DATABASE_URL is not set" +
        (isProduction ? " in production" : "") +
        ". Refusing to start on an in-memory store, which silently loses all " +
        "sessions and attempts on restart, and which better-auth has no " +
        "equivalent of at all.",
    );
  }

  // Shared with scripts/migrate.mjs via db-ssl.mjs — see that file for why:
  // this pool and the migration connection below disagreeing about SSL is
  // exactly the bug that module exists to make impossible.
  const sslConfig = dbSslConfig(isProduction);

  pool = new Pool({
    connectionString: dbUrl,
    ssl: sslConfig,
    max: DB_POOL.app,
    connectionTimeoutMillis: DB_POOL.connectionTimeoutMillis,
  });

  // pg.Pool emits 'error' when an already-idle client's connection drops
  // (a DB restart, a network blip). With no listener, Node treats that as an
  // unhandled exception and crashes the whole process — which would silently
  // defeat the point of /readyz: a database blip should fail readiness and
  // let the pod recover, not kill an otherwise-healthy pod outright.
  pool.on("error", (err) => {
    console.error("[db] Idle client error:", err.message);
  });

  const migrationClient = new Client({
    connectionString: dbUrl,
    ssl: sslConfig,
    connectionTimeoutMillis: 5000,
  });

  try {
    await migrationClient.connect();

    // Versioned, transactional migrations replace the old
    // CREATE TABLE IF NOT EXISTS block. node-pg-migrate takes a Postgres
    // advisory lock for the duration of the run, so when a rollout starts
    // several pods at once, only one applies pending migrations while the
    // rest wait for the lock and then find nothing left to do — "wait"
    // rather than the library's default "fail" is what makes that safe
    // instead of a crash-loop on "another migration is already running".
    await runner({
      dbClient: migrationClient,
      dir: migrationsDir,
      migrationsTable: "pgmigrations",
      direction: "up",
      singleTransaction: true,
      advisoryLockMode: "wait",
    });

    console.log("[db] Migrations applied successfully.");
    return true;
  } catch (err) {
    // pool connects lazily, so nothing has necessarily opened a socket yet —
    // but ending it explicitly is cheap, and means a future change that
    // touches pool before the migration completes can't leak a connection.
    await pool.end().catch(() => {});
    pool = null;
    if (isProduction) {
      throw new Error(`[db] Migration failed in production: ${err.message}`);
    }
    console.error("[db] Migration failed, falling back to memory store:", err.message);
    return false;
  } finally {
    await migrationClient.end().catch(() => {});
  }
}

/**
 * Used by GET /readyz. In production, pool is guaranteed set (initDb() throws
 * otherwise), so this exercises a real round trip to the database rather than
 * trusting that a successful connection at boot is still true minutes later.
 * Outside production, the in-memory store is always considered ready.
 */
export async function checkDbReady() {
  if (!pool) {
    return { ready: true, mode: "memory" };
  }
  await pool.query("SELECT 1");
  return { ready: true, mode: "postgres" };
}

export async function recordUserAttempt({ userId, questionId, domain, correct }) {
  if (pool) {
    const res = await pool.query(
      `INSERT INTO attempts (user_id, question_id, domain, correct)
       VALUES ($1, $2, $3, $4)
       RETURNING id, question_id, domain, correct, attempted_at;`,
      [userId || null, questionId, domain, correct],
    );
    const row = res.rows[0];
    return {
      id: row.id,
      questionId: row.question_id,
      domain: row.domain,
      correct: row.correct,
      attemptedAt: row.attempted_at,
    };
  }

  const attempt = {
    id: randomUUID(),
    userId: userId || null,
    questionId,
    domain,
    correct,
    attemptedAt: new Date().toISOString(),
  };
  memAttempts.push(attempt);
  return attempt;
}

/**
 * Canonical attempt order: instant of `attemptedAt` ascending, then `id` by
 * string order. For lowercase canonical uuids (gen_random_uuid(),
 * crypto.randomUUID()) string order equals Postgres uuid byte order, so the
 * memory store follows the same rule as the SQL `ORDER BY attempted_at, id`.
 */
function compareAttemptLogOrder(a, b) {
  const ta = new Date(a.attemptedAt).getTime();
  const tb = new Date(b.attemptedAt).getTime();
  if (ta !== tb) return ta - tb;
  if (a.id < b.id) return -1;
  if (a.id > b.id) return 1;
  return 0;
}

/**
 * How many of a learner's rows GET /api/attempts reads in one ordered pass
 * before it starts skipping from question to question (#675). A history up to
 * this size costs what the plain DISTINCT ON read costs; see
 * docs/attempts-progress-read.md for the measurements behind the number.
 */
export const LATEST_PER_QUESTION_HEAD_ROWS = 2000;

/**
 * The plain statement of the "latest attempt per question" read ($1 learner id):
 * it reads every row of the learner. It defines the result, and it is what runs
 * when attempts_user_question_latest_idx is not known to be valid.
 */
export const LATEST_PER_QUESTION_FULL_SQL = `SELECT DISTINCT ON (question_id) question_id, domain, correct, attempted_at
       FROM attempts
       WHERE user_id = $1
       ORDER BY question_id, attempted_at DESC, id DESC;`;

/**
 * The same rows in the same order as LATEST_PER_QUESTION_FULL_SQL, reading at
 * most LATEST_PER_QUESTION_HEAD_ROWS rows plus one row per further question.
 *
 * `head` is the first rows of the learner in index order, so the first row it
 * holds of any question is that question's latest, including the question cut by
 * the LIMIT. Only when `head` is full can questions be left: `rest` then walks
 * them with a loose index scan, one descent of attempts_user_question_latest_idx
 * to the latest row of the next greater question_id.
 */
export const LATEST_PER_QUESTION_SQL = `WITH RECURSIVE head AS MATERIALIZED (
       SELECT question_id, domain, correct, attempted_at, id
         FROM attempts
        WHERE user_id = $1
        ORDER BY question_id, attempted_at DESC, id DESC
        LIMIT ${LATEST_PER_QUESTION_HEAD_ROWS}
     ), rest AS (
       (SELECT question_id, domain, correct, attempted_at
          FROM attempts
         WHERE user_id = $1
           AND (SELECT count(*) FROM head) = ${LATEST_PER_QUESTION_HEAD_ROWS}
           AND question_id > (SELECT max(question_id) FROM head)
         ORDER BY question_id, attempted_at DESC, id DESC
         LIMIT 1)
       UNION ALL
       SELECT n.question_id, n.domain, n.correct, n.attempted_at
         FROM rest r
        CROSS JOIN LATERAL (
              SELECT question_id, domain, correct, attempted_at
                FROM attempts
               WHERE user_id = $1 AND question_id > r.question_id
               ORDER BY question_id, attempted_at DESC, id DESC
               LIMIT 1) n
     )
     SELECT question_id, domain, correct, attempted_at
       FROM (
             (SELECT DISTINCT ON (question_id) question_id, domain, correct, attempted_at
                FROM head
               ORDER BY question_id, attempted_at DESC, id DESC)
             UNION ALL
             SELECT question_id, domain, correct, attempted_at FROM rest
            ) latest
      ORDER BY question_id;`;

const latestPerQuestionIndexState = createAttemptsIndexGuard({ read: getAttemptsIndexState });

/**
 * Every attempt this learner has, latest per question.
 *
 * Not scoped by course, because an attempt has no course: which course a
 * question belongs to is content metadata the client already has, so it scopes
 * progress by intersecting these attempts with the active course's question
 * ids. Keeping the server out of that avoids storing content facts as personal
 * data and re-deriving them on every content change.
 *
 * LATEST_PER_QUESTION_SQL is only viable with the index: without it every skip
 * is a table scan. So unless the index is known to be valid, the plain statement
 * runs instead. The rows are the same either way; only the cost differs.
 */
export async function getUserAttempts(userId) {
  if (pool) {
    const indexed = (await latestPerQuestionIndexState()) === "valid";
    const res = await pool.query(indexed ? LATEST_PER_QUESTION_SQL : LATEST_PER_QUESTION_FULL_SQL, [userId]);
    return res.rows.map((r) => ({
      questionId: r.question_id,
      domain: r.domain,
      correct: r.correct,
      attemptedAt: r.attempted_at,
    }));
  }

  const latest = new Map();
  for (const a of memAttempts) {
    if (a.userId !== userId) continue;
    const existing = latest.get(a.questionId);
    if (!existing || compareAttemptLogOrder(a, existing) > 0) {
      latest.set(a.questionId, a);
    }
  }
  return [...latest.values()]
    .sort((a, b) => (a.questionId < b.questionId ? -1 : a.questionId > b.questionId ? 1 : 0))
    .map((a) => ({
      questionId: a.questionId,
      domain: a.domain,
      correct: a.correct,
      attemptedAt: a.attemptedAt,
    }));
}

/**
 * Every attempt row this learner has, in canonical order
 * `attempted_at ASC, id ASC`. Read-only, and the canonical input for
 * `shared/progress.mjs` (`calculateProgressStats` / `latestPerQuestion`): with
 * this order the last row per question is the one `getUserAttempts` picks.
 *
 * @param {string} userId
 * @returns {Promise<Array<{ id: string, questionId: string, domain: string, correct: boolean, attemptedAt: Date | string }>>}
 */
export async function getUserAttemptLog(userId) {
  if (pool) {
    const res = await pool.query(
      `SELECT id, question_id, domain, correct, attempted_at
       FROM attempts
       WHERE user_id = $1
       ORDER BY attempted_at ASC, id ASC;`,
      [userId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      questionId: r.question_id,
      domain: r.domain,
      correct: r.correct,
      attemptedAt: r.attempted_at,
    }));
  }

  return memAttempts
    .filter((a) => a.userId === userId)
    .map((a) => ({
      id: a.id,
      questionId: a.questionId,
      domain: a.domain,
      correct: a.correct,
      attemptedAt: a.attemptedAt,
    }))
    .sort(compareAttemptLogOrder);
}

/**
 * The statement behind getUserLatestAttemptsIn ($1 learner id, $2 text[] of
 * question ids). Exported so that the plan tests and the measurement script run
 * exactly what the application runs.
 */
export const LATEST_ATTEMPTS_IN_SQL = `SELECT q.question_id, a.domain, a.correct, a.attempted_at
     FROM (SELECT DISTINCT unnest($2::text[]) AS question_id) q
    CROSS JOIN LATERAL (
          SELECT domain, correct, attempted_at
            FROM attempts
           WHERE user_id = $1 AND question_id = q.question_id
           ORDER BY attempted_at DESC, id DESC
           LIMIT 1) a
    ORDER BY q.question_id COLLATE "C";`;

/**
 * The latest attempt of this learner for each of `questionIds` that the learner
 * has answered: the row with the greatest `attempted_at`, then the greatest
 * `id`, the same rule as `getUserAttempts` and `latestPerQuestion` in
 * shared/progress.mjs. At most one row per distinct id, so at most
 * `questionIds.length` rows, whatever the learner's history; each one is a single
 * descent of attempts_user_question_latest_idx (migration 1755500000000). Ids the
 * learner never answered, or that no longer exist, yield no row; another
 * learner's rows are never read. Rows are ordered by `questionId` in code point
 * order and carry no `id`.
 *
 * Without the index the result is the same but the statement degrades to one
 * table scan per scope question: about 1-2 s for 150 questions over 200,000
 * synthetic rows (scripts/bench/attempts-progress-plans.mjs). The migration is
 * what makes this read viable, and it runs before the process serves.
 *
 * @param {string} userId
 * @param {string[]} questionIds
 * @returns {Promise<Array<{ questionId: string, domain: string, correct: boolean, attemptedAt: Date | string }>>}
 */
export async function getUserLatestAttemptsIn(userId, questionIds) {
  if (!Array.isArray(questionIds) || !questionIds.every((id) => typeof id === "string")) {
    throw new TypeError("questionIds must be an array of strings");
  }
  if (pool) {
    if (questionIds.length === 0) return [];
    const res = await pool.query(LATEST_ATTEMPTS_IN_SQL, [userId, questionIds]);
    return res.rows.map((r) => ({
      questionId: r.question_id,
      domain: r.domain,
      correct: r.correct,
      attemptedAt: r.attempted_at,
    }));
  }

  const scope = new Set(questionIds);
  return (await getUserAttempts(userId)).filter((a) => scope.has(a.questionId));
}

/**
 * State of attempts_user_question_latest_idx (#674). Without a pool the attempts
 * live in memory and there is no index to be missing, so that mode is "valid".
 * @returns {Promise<import("./academy/attempts-index.mjs").AttemptsIndexState>}
 */
export async function getAttemptsIndexState() {
  if (!pool) return "valid";
  return readAttemptsIndexState((sql) => pool.query(sql));
}

/**
 * "Clear history": deletes the learner's practice sessions (items and receipts
 * cascade) and then every attempt row the learner has, in one transaction that
 * first takes the learner advisory lock and the user row lock (see
 * server/academy/session/erasure.mjs for the order and why it is binding).
 *
 * Resolves with the number of attempts deleted; 0 when the learner has none and
 * also when the account is gone (nothing is deleted then). Rejects with
 * ClearHistoryUnavailableError when a lock wait exceeds the clear's
 * lock_timeout, with nothing deleted, and with the database's own error for any
 * other failure: a failed clear is never reported as "deleted nothing".
 *
 * @param {string} userId
 * @returns {Promise<number>}
 */
export async function deleteUserAttempts(userId) {
  if (pool) {
    const client = await pool.connect();
    /** @type {unknown} */
    let failure;
    try {
      return await clearLearnerHistory(client, userId);
    } catch (err) {
      failure = err;
      throw err;
    } finally {
      // After a failure the connection is discarded, not reused.
      client.release(/** @type {any} */ (failure));
    }
  }

  let deleted = 0;
  for (let i = memAttempts.length - 1; i >= 0; i--) {
    if (memAttempts[i].userId === userId) {
      memAttempts.splice(i, 1);
      deleted++;
    }
  }
  return deleted;
}

/**
 * @param {object} report
 * @param {string} report.questionId
 * @param {string} report.reason
 * @param {string} [report.comment]
 * @param {string} [report.reporterUserId] Optional, and in practice never
 *   passed: POST /api/reports accepts anonymous callers and deliberately does
 *   not persist a reporter identifier, even for a signed-in user (PLAN.md
 *   section 7; tests/server.test.mjs asserts it). The column and this
 *   parameter exist so that attributing a report stays possible if the policy
 *   ever changes, not because anything supplies them today.
 */
export async function insertQuestionReport({ questionId, reason, comment, reporterUserId }) {
  if (pool) {
    const res = await pool.query(
      `INSERT INTO question_reports (question_id, reason, comment, reporter_user_id)
       VALUES ($1, $2, $3, $4)
       RETURNING id, question_id, reason, comment, reporter_user_id, created_at;`,
      [questionId, reason, comment || null, reporterUserId || null],
    );
    const row = res.rows[0];
    return {
      id: row.id,
      questionId: row.question_id,
      reason: row.reason,
      comment: row.comment,
      reporterUserId: row.reporter_user_id,
      createdAt: row.created_at,
    };
  }

  const report = {
    id: randomUUID(),
    questionId,
    reason,
    comment: comment || null,
    reporterUserId: reporterUserId || null,
    createdAt: new Date().toISOString(),
  };
  memQuestionReports.push(report);
  return report;
}

export async function listRecentQuestionReports(limit = 50) {
  if (pool) {
    const res = await pool.query(
      `SELECT id, question_id, reason, comment, reporter_user_id, created_at
       FROM question_reports
       ORDER BY created_at DESC
       LIMIT $1;`,
      [limit],
    );
    return res.rows.map((row) => ({
      id: row.id,
      questionId: row.question_id,
      reason: row.reason,
      comment: row.comment,
      reporterUserId: row.reporter_user_id,
      createdAt: row.created_at,
    }));
  }

  return memQuestionReports.slice(-limit).reverse();
}

/**
 * Aggregate counts for the maintainer-only /api/admin/stats route. Reads
 * "user" and "session" (better-auth's own tables) alongside attempts —
 * unlike the Grafana dashboard's academy_readonly role, this runs as
 * trusted server code through the app's own already-privileged pool, so no
 * new DB role or column-level grant is needed here.
 */
export async function getAdminStats() {
  if (pool) {
    const res = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM "user") AS total_signups,
         (SELECT COUNT(*) FROM "session") AS total_sessions,
         (SELECT COUNT(*) FROM attempts) AS total_attempts,
         (SELECT COALESCE(AVG(correct::int), 0) FROM attempts) AS accuracy,
         (SELECT COUNT(*) FROM attempts WHERE user_id IS NULL) AS anonymous_attempts;`,
    );
    const row = res.rows[0];
    return {
      totalSignups: Number(row.total_signups),
      totalSessions: Number(row.total_sessions),
      totalAttempts: Number(row.total_attempts),
      accuracy: Number(row.accuracy),
      anonymousAttempts: Number(row.anonymous_attempts),
    };
  }

  const totalAttempts = memAttempts.length;
  const correctAttempts = memAttempts.filter((a) => a.correct).length;
  return {
    totalSignups: 0,
    totalSessions: 0,
    totalAttempts,
    accuracy: totalAttempts ? correctAttempts / totalAttempts : 0,
    anonymousAttempts: memAttempts.filter((a) => !a.userId).length,
  };
}

function assertValidVoteValue(value) {
  if (value !== 1 && value !== -1) {
    throw new Error(`Invalid vote value: ${value} (must be 1 or -1)`);
  }
}

/**
 * Casts or changes a learner's vote on a question. "No vote" is the absence
 * of a row (see deleteQuestionVote), so this is the only write path that
 * creates or updates one — there is no third state to represent here.
 *
 * The ON CONFLICT upsert is what makes a second vote from the same learner on
 * the same question an update instead of a duplicate row; the UNIQUE
 * (user_id, question_id) constraint from the migration is what makes that
 * upsert target well-defined.
 */
export async function upsertQuestionVote({ userId, questionId, value }) {
  assertValidVoteValue(value);

  if (pool) {
    const res = await pool.query(
      `INSERT INTO question_votes (user_id, question_id, value)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, question_id)
       DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       RETURNING user_id, question_id, value, updated_at;`,
      [userId, questionId, value],
    );
    const row = res.rows[0];
    return { userId: row.user_id, questionId: row.question_id, value: row.value, updatedAt: row.updated_at };
  }

  const existing = memQuestionVotes.find((v) => v.userId === userId && v.questionId === questionId);
  const now = new Date().toISOString();
  if (existing) {
    existing.value = value;
    existing.updatedAt = now;
    return { ...existing };
  }
  const vote = { userId, questionId, value, createdAt: now, updatedAt: now };
  memQuestionVotes.push(vote);
  return { ...vote };
}

/** Removes a learner's vote on a question. Idempotent — a no-op if none exists. */
export async function deleteQuestionVote({ userId, questionId }) {
  if (pool) {
    await pool.query(`DELETE FROM question_votes WHERE user_id = $1 AND question_id = $2;`, [
      userId,
      questionId,
    ]);
    return;
  }

  for (let i = memQuestionVotes.length - 1; i >= 0; i--) {
    const v = memQuestionVotes[i];
    if (v.userId === userId && v.questionId === questionId) {
      memQuestionVotes.splice(i, 1);
    }
  }
}

/**
 * The net score across every voter on a question, plus this caller's own
 * vote (0 meaning "hasn't voted", never a stored value — see the migration's
 * CHECK constraint). One query rather than two so the score and the caller's
 * own vote are read from the same snapshot.
 */
export async function getQuestionVoteSummary({ questionId, userId }) {
  if (pool) {
    const res = await pool.query(
      `SELECT
         COALESCE(SUM(value), 0)::int AS score,
         COALESCE(MAX(CASE WHEN user_id = $2 THEN value END), 0)::int AS user_value
       FROM question_votes
       WHERE question_id = $1;`,
      [questionId, userId],
    );
    const row = res.rows[0];
    return { score: row.score, userValue: row.user_value };
  }

  let score = 0;
  let userValue = 0;
  for (const v of memQuestionVotes) {
    if (v.questionId !== questionId) continue;
    score += v.value;
    if (v.userId === userId) userValue = v.value;
  }
  return { score, userValue };
}
