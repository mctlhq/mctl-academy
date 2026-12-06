// Prints what the application booted in this environment answers to the
// requests of the study-plan wire pin: the same capture, sent to
// server/app.mjs instead of the routers mounted over doubles, on one line
// prefixed "MCP_WIRE_JSON=". server/app.mjs reads its flags at import, so each
// flag state needs a process of its own, and here a flag reaches the routers
// only through the code that reads it.
//
// Needs the DATABASE_URL of a migrated database. With ACADEMY_MCP_AUTH on it
// writes to it: one synthetic learner, the capture's "alice", unless an earlier
// run on the same database already has. Without that flag /mcp/me is not mounted
// and there is no token to store.
import "./client-dist-fixture.mjs";
import { randomUUID } from "node:crypto";
import { FIXTURE_BUNDLE, writeGeneratedFixture } from "./academy-generated-fixture.mjs";
import { ATTEMPTS } from "./mcp-dashboard-wire.mjs";
import { insertGrant } from "./oauth-db.mjs";
import { FENCE_SQL } from "./oauth-fence-stamp.mjs";
import { captureBootedWire } from "./study-plan-pins.mjs";

/** The bearer the capture sends as its learner. */
const BEARER = "alice";

process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
const { app } = await import("../../server/app.mjs");
const { auth, authPool } = await import("../../server/auth.mjs");
const { hashBearer } = await import("../../server/academy/bearer.mjs");
const { authedUser } = await import("./auth-test-helper.mjs");
const { RESOURCE, SCOPE, makeFlow } = await import("./mcp-oauth-flow.mjs");

const seeded = async () => {
  const stored = await authPool.query(`select 1 from "oauthAccessToken" where token = $1`, [
    hashBearer(BEARER),
  ]);
  return stored.rows.length > 0;
};
if (process.env.ACADEMY_MCP_AUTH === "on" && !(await seeded())) {
  // A client refers to the provider's resource row, which the provider stores
  // while better-auth builds its context (on a migrated database).
  await auth.$context;
  const clientId = `wire-${randomUUID()}`;
  const { userId } = await authedUser({ githubLogin: clientId });
  await makeFlow({ app, authPool }).createClient(clientId);
  await authPool.query(
    `insert into "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
     values ($1, $2, $3, $4, now(), now(), ${FENCE_SQL})`,
    [randomUUID(), clientId, userId, JSON.stringify([SCOPE])],
  );
  const codeId = await insertGrant(authPool, userId, clientId);
  for (const { questionId, correct, attemptedAt } of ATTEMPTS) {
    await authPool.query(
      `insert into attempts (id, user_id, question_id, domain, correct, attempted_at)
       values ($1, $2, $3, $4, $5, $6)`,
      [
        randomUUID(),
        userId,
        questionId,
        FIXTURE_BUNDLE.find((q) => q.id === questionId).domain,
        correct,
        attemptedAt,
      ],
    );
  }
  // Last: the row the check above looks for exists only once the rest does.
  await authPool.query(
    `insert into "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", resources, "expiresAt",
       "createdAt", revoked, scopes)
     values ($1, $2, $3, $4, $5, $6, now() + interval '15 minutes', now(), null, $7)`,
    [
      randomUUID(),
      hashBearer(BEARER),
      clientId,
      userId,
      codeId,
      JSON.stringify([RESOURCE]),
      JSON.stringify([SCOPE]),
    ],
  );
}

const wire = await captureBootedWire(app);
// The line is longer than a pipe buffer: leave only once it is written.
process.stdout.write(`\nMCP_WIRE_JSON=${JSON.stringify(wire)}\n`, () => process.exit(0));
