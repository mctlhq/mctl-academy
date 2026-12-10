import { randomUUID } from "node:crypto";
import { makeSignature } from "better-auth/crypto";
import { auth, authPool } from "../../server/auth.mjs";

/**
 * Resolves once the provider has seeded its "oauthResource" row. Importing
 * server/auth.mjs only starts that: the plugin seeds in its async init, which
 * nothing awaits. A test that needs the row before its first request through
 * the app (a raw "oauthClientResource" insert, or a child process that reads
 * the table) must await this, or it races the seed.
 */
export async function oauthResourceSeeded() {
  await auth.$context;
  // init logs a failed seed instead of throwing, so say it here rather than
  // leave the caller with a foreign key error.
  const { rows } = await authPool.query(`SELECT count(*)::int AS n FROM "oauthResource"`);
  if (rows[0].n === 0) throw new Error("the OAuth provider started without seeding oauthResource");
}

/**
 * Builds a valid `Cookie` header for an authenticated request without going
 * through a real GitHub/Google OAuth round trip — E2E covers that path with
 * a mocked provider (see the plan's Track D). This inserts a user + session
 * row directly into better-auth's own tables and signs the session token the
 * same way better-auth's cookie-builder test-utils does (see
 * node_modules/better-auth/dist/plugins/test-utils/cookie-builder.mjs — not
 * used directly because it depends on vitest's `afterAll`, incompatible with
 * this project's `node --test` runner), so it verifies through the exact
 * same auth.api.getSession() signature check every real request goes
 * through.
 *
 * @param {object} identity
 * @param {string} identity.githubLogin
 * @param {string} [identity.email] Optional, and no caller passes it today:
 *   the default below mirrors GitHub's own noreply address, which is what a
 *   real sign-in yields for a user with a private email. Supply it only when
 *   a test is specifically about the address.
 */
export async function authedCookie({ githubLogin, email }) {
  return (await authedUser({ githubLogin, email })).cookie;
}

/**
 * Same as authedCookie, but also returns the new user's id.
 *
 * @param {object} identity
 * @param {string} identity.githubLogin
 * @param {string} [identity.email]
 * @param {string} [identity.userId] a fixed id, for a test that configures that id before boot
 * @returns {Promise<{ cookie: string, userId: string }>}
 */
export async function authedUser({ githubLogin, email, userId: fixedId }) {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) {
    throw new Error("BETTER_AUTH_SECRET must be set for tests that authenticate.");
  }

  const userId = fixedId ?? randomUUID();
  const now = new Date();

  await authPool.query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "githubLogin", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, true, $4, $5, $5);`,
    [userId, githubLogin, email || `${githubLogin}@users.noreply.github.com`, githubLogin, now],
  );

  const token = randomUUID().replace(/-/g, "");
  const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

  await authPool.query(
    `INSERT INTO "session" (id, "userId", token, "expiresAt", "createdAt", "updatedAt")
     VALUES ($1, $2, $3, $4, $5, $5);`,
    [randomUUID(), userId, token, expiresAt, now],
  );

  const signature = await makeSignature(token, secret);
  return { cookie: `better-auth.session_token=${token}.${signature}`, userId };
}
