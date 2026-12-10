#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import pg from "pg";
import { dbSslConfig } from "../server/db-ssl.mjs";
import { REVIEWER_EMAIL, REVIEWER_ID } from "../server/academy/reviewer.mjs";

const password = process.env.ACADEMY_REVIEWER_PASSWORD;
const connectionString = process.env.DATABASE_URL;
if (!password || password.length < 24 || password.length > 128 || !connectionString) {
  throw new Error("Set DATABASE_URL and supply a generated 24–128 character ACADEMY_REVIEWER_PASSWORD.");
}

/** @type {Array<{id: string, course_id: string, domain: string}>} */
const questions = JSON.parse(
  readFileSync(
    process.env.ACADEMY_MCP_GENERATED_DIR
      ? join(process.env.ACADEMY_MCP_GENERATED_DIR, "eligible-bundle.json")
      : new URL("../server/generated/eligible-bundle.json", import.meta.url),
    "utf8",
  ),
);
const courses = ["agentic-ai-builder", "ai-cloudops-engineer"];
const samples = courses.flatMap((course) => {
  const domains = new Map();
  for (const question of questions.filter((question) => question.course_id === course)) {
    const group = domains.get(question.domain) ?? [];
    group.push(question);
    domains.set(question.domain, group);
  }
  const pairs = [...domains.values()].filter((group) => group.length >= 2).slice(0, 2);
  if (pairs.length !== 2) throw new Error(`Insufficient eligible questions to seed ${course}.`);
  return pairs.flatMap(([solved, mistake]) => [
    { ...solved, correct: true },
    { ...mistake, correct: false },
  ]);
});

const db = new pg.Client({ connectionString, ssl: dbSslConfig() });
await db.connect();
try {
  await db.query("BEGIN");
  await db.query("SELECT pg_advisory_xact_lock(hashtext($1))", [REVIEWER_ID]);
  await db.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified")
     VALUES ($1, 'Academy Directory Reviewer', $2, true)
     ON CONFLICT ("id") DO NOTHING`,
    [REVIEWER_ID, REVIEWER_EMAIL],
  );
  const {
    rows: [user],
  } = await db.query(`SELECT "email", "emailVerified", "githubLogin" FROM "user" WHERE "id" = $1`, [
    REVIEWER_ID,
  ]);
  if (user.email !== REVIEWER_EMAIL || !user.emailVerified || user.githubLogin !== null) {
    throw new Error("Reserved reviewer identity does not match its expected account.");
  }

  const { rows: accounts } = await db.query(
    `SELECT "accountId", "providerId", "password" FROM "account" WHERE "userId" = $1`,
    [REVIEWER_ID],
  );
  if (accounts.length === 0) {
    await db.query(
      `INSERT INTO "account" ("id", "accountId", "providerId", "userId", "password", "updatedAt")
       VALUES ($1, $1, 'credential', $1, $2, now())`,
      [REVIEWER_ID, await hashPassword(password)],
    );
  } else if (
    accounts.length !== 1 ||
    accounts[0].accountId !== REVIEWER_ID ||
    accounts[0].providerId !== "credential" ||
    !accounts[0].password ||
    !(await verifyPassword({ hash: accounts[0].password, password }))
  ) {
    throw new Error("Existing reviewer credentials do not match. Provisioning stopped.");
  }

  for (const { id, domain, correct } of samples) {
    await db.query(
      `INSERT INTO attempts (user_id, question_id, domain, correct)
       SELECT $1, $2::varchar, $3::varchar, $4::boolean
       WHERE NOT EXISTS (SELECT 1 FROM attempts WHERE user_id = $1 AND question_id = $2)`,
      [REVIEWER_ID, id, domain, correct],
    );
  }
  await db.query("COMMIT");
  console.log("Directory reviewer is provisioned with synthetic attempts in two courses.");
} catch (error) {
  await db.query("ROLLBACK");
  throw error;
} finally {
  await db.end();
}
