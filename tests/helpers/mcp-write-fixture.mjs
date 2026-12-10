/**
 * The write phase of /mcp/me on a real database (issue #746, PR5): the real personal router, the real bearer verifier
 * and token rows, the real session service and adapter, and a synthetic question bank. Used by
 * tests/session-mcp-write.test.mjs, tests/session-mcp-write-app.test.mjs and the submit latency run. Every account,
 * token and question is made up here.
 */
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { createBearerVerifier, hashBearer } from "../../server/academy/bearer.mjs";
import { createPersonalMcpRouter } from "../../server/academy/mcp-me.mjs";
import { createPracticeFromEnv } from "../../server/academy/session/mcp-practice.mjs";
import { createSessionService } from "../../server/academy/session/service.mjs";
import { disclosureDigest } from "../../shared/mcp-pilot-allowlist.mjs";
import { seeded, syntheticBank } from "../session-app/synthetic-bank.mjs";
import { insertGrant, withGuardDisabled } from "./oauth-db.mjs";
import { FENCE_SQL } from "./oauth-fence-stamp.mjs";

export const BASE = "http://localhost:8080";
export const ENDPOINT = `${BASE}/mcp/me`;
export const CHATGPT = "https://chatgpt.com/oauth/client.json";
export const COURSE = "course-one";
export const READ = "academy:practice.read";
export const WRITE = "academy:practice.write";
export const BASELINE = ["academy:progress.read", "offline_access"];
export const ALL = [...BASELINE, READ, WRITE];
export const RECEIPT_SECRET = "pr5-literal-secret-not-for-production-0123456789abcdef";
/** An instant after W in the window of every world that names no other: D 2026-12-09, W 2026-12-15. */
export const OPEN = new Date("2026-12-20T10:00:00.000Z");
export const PILOT_ENV = (/** @type {string} */ user) => ({
  ACADEMY_MCP_SESSION_READ: "on",
  ACADEMY_MCP_SESSION_WRITE: "on",
  ACADEMY_MCP_PILOT_START: "2026-12-09",
  ACADEMY_MCP_PILOT_WRITE_FROM: "2026-12-15",
  ACADEMY_MCP_PILOT_USER: user,
  ACADEMY_MCP_PILOT_CLIENT: CHATGPT,
  BETTER_AUTH_SECRET: RECEIPT_SECRET,
});

let seq = 0;
/** @param {import("pg").Pool} pool */
export async function account(pool, id = randomUUID()) {
  await pool.query(
    `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, 'n', $1 || '@x.test', true, now(), now())`,
    [id],
  );
  return id;
}

/**
 * One consent row of the pair. The client is stored as a CIMD-discovered one, the only kind the pilot has, unless
 * its id is in the dcr_ class.
 * @param {import("pg").Pool} pool
 * @param {string} userId
 * @param {readonly string[]} [scopes]
 */
export async function consent(pool, userId, scopes = ALL, clientId = CHATGPT) {
  await pool.query(
    `INSERT INTO "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent", "requirePKCE",
       scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt", "clientDiscoveryId")
     VALUES ($1, $1, '["http://127.0.0.1:9/cb"]', 'none', false, true, '[]', '[]', '[]', now(), now(), $2)
     ON CONFLICT DO NOTHING`,
    [clientId, clientId.startsWith("dcr_") ? null : "cimd"],
  );
  await pool.query(
    `INSERT INTO "oauthConsent" (id, "clientId", "userId", scopes, "createdAt", "updatedAt", "academyFence")
     VALUES ($1, $2, $3, $4, now(), now(), ${FENCE_SQL})`,
    [`w-${process.pid}-${seq++}`, clientId, userId, JSON.stringify(scopes)],
  );
}

/**
 * One access token row of the pair. `forced` stores a token no issuance can make (a scope its consent lacks).
 * @param {import("pg").Pool} pool
 * @param {string} userId
 * @param {{ scopes?: readonly string[], clientId?: string, forced?: boolean }} [o]
 */
export async function issue(pool, userId, { scopes = ALL, clientId = CHATGPT, forced = false } = {}) {
  const bearer = `syn${randomUUID().replace(/-/g, "")}`;
  const insert = async (/** @type {any} */ c) => {
    const codeId = await insertGrant(c, userId, clientId);
    await c.query(
      `INSERT INTO "oauthAccessToken" (id, token, "clientId", "userId", "authorizationCodeId", resources,
         "expiresAt", "createdAt", scopes)
       VALUES ($1, $2, $3, $4, $5, $6, now() + interval '15 minutes', now(), $7)`,
      [
        randomUUID(),
        hashBearer(bearer),
        clientId,
        userId,
        codeId,
        JSON.stringify([ENDPOINT]),
        JSON.stringify(scopes),
      ],
    );
  };
  if (forced) await withGuardDisabled(pool, insert);
  else await insert(pool);
  return bearer;
}

/**
 * @param {object} o
 * @param {import("pg").Pool} o.pool the pool of the bearer check and the consent read
 * @param {any} [o.servicePool] the pool of the session service
 * @param {string} o.user the pilot's user id
 * @param {Date} [o.at] the first instant; `clock.date` moves it
 * @param {Record<string, string | undefined>} [o.env] overrides of the pilot values; undefined unsets one
 * @param {"all" | string[]} [o.permit] the listed question ids
 * @param {any} [o.bank]
 * @param {boolean} [o.mock] the mock policy on
 * @param {boolean} [o.cimd] ACADEMY_MCP_CIMD as the practice tools are built with it. The bearer verifier always accepts
 *   a discovered client, so that `false` shows what the write transaction itself decides
 * @param {boolean} [o.dcr] ACADEMY_MCP_DCR, the same way
 * @param {(real: any) => any} [o.wrapVerifier]
 * @param {(real: any) => any} [o.wrapPractice] what the router gets in place of the practice tools
 */
export function createWorld({
  pool,
  servicePool = pool,
  user,
  at = OPEN,
  env = {},
  permit = "all",
  bank = syntheticBank(),
  mock = false,
  cimd = true,
  dcr = false,
  wrapVerifier = (real) => real,
  wrapPractice = (real) => real,
}) {
  const clock = { date: at };
  const now = () => new Date(clock.date.getTime());
  const service = createSessionService({
    pool: servicePool,
    bank,
    random: seeded(5),
    now,
    mockEnabled: mock,
  });
  /** @type {Map<string, string>} */
  const entries = new Map();
  for (const entry of bank.listQuestions(COURSE)) {
    if (permit === "all" || permit.includes(entry.id))
      entries.set(entry.id, disclosureDigest(entry.question));
  }
  const allowlist = { state: /** @type {const} */ ("loaded"), course: COURSE, entries };
  const config = {
    publicBaseUrl: BASE,
    resource: ENDPOINT,
    practice: true,
    ...(cimd ? { cimd } : {}),
    ...(dcr ? { dcr } : {}),
  };
  /** @type {string[]} */
  const logs = [];
  const practice = createPracticeFromEnv({
    env: { ...PILOT_ENV(user), ...env },
    authPool: pool,
    mcpAuthConfig: config,
    sessionsOn: true,
    runtime: () => ({ service, bank }),
    allowlist: /** @type {any} */ (allowlist),
    now,
    warn: (l) => logs.push(l),
    log: (l) => logs.push(l),
  });
  const app = new Hono();
  app.route(
    "/mcp/me",
    createPersonalMcpRouter({
      verifier: wrapVerifier(createBearerVerifier({ pool, resource: ENDPOINT, allowDiscovered: true })),
      config: /** @type {any} */ (config),
      limits: { ipMax: Number.MAX_SAFE_INTEGER, tokenMax: Number.MAX_SAFE_INTEGER },
      ...(practice ? { practice: wrapPractice(practice) } : {}),
    }),
  );
  return { app, practice, service, bank, allowlist, clock, logs };
}

/** A pool for the session service that runs `before` once, right before it lends its next client. */
export function interposedPool(/** @type {import("pg").Pool} */ pool) {
  const p = {
    /** @type {(() => Promise<unknown>) | null} */
    before: null,
    connect: async () => {
      const run = p.before;
      p.before = null;
      if (run) await run();
      return pool.connect();
    },
  };
  return p;
}

/**
 * `client` as the session service borrows it, running `before` once, right before the first statement that contains
 * `text`. The service's transaction is open then and waits for no lock, so `before` may take its time: no lock_timeout
 * runs. It must not touch a row that the transaction holds.
 * @param {any} client a lent pg client
 * @param {string} text
 * @param {() => Promise<unknown>} before
 */
export function pausedAt(client, text, before) {
  let ran = false;
  return {
    query: async (/** @type {any} */ t, /** @type {any} */ v) => {
      if (!ran && String(t?.text ?? t).includes(text)) {
        ran = true;
        await before();
      }
      return client.query(t, v);
    },
    release: (/** @type {any} */ e) => client.release(e),
  };
}
