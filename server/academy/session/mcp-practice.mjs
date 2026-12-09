/**
 * The boot of the practice tools of /mcp/me (issue #746): the flags, and the database reads the tools need. With the
 * flags off nothing here is built and /mcp/me is what it was.
 *
 *   ACADEMY_MCP_SESSION_READ   exactly `on`: the read tools. Needs ACADEMY_PRACTICE_SCOPES, ACADEMY_SESSIONS and
 *                              ACADEMY_MCP_AUTH; without one of them it is ignored, with a boot warning.
 *   ACADEMY_MCP_PRACTICE_APP   exactly `on`, with the read tools: link and serve the session view.
 */
import { loadPilotAllowlist, createContentGate } from "./content-gate.mjs";
import { createPracticeMcp } from "./mcp-tools.mjs";
import { readPracticeEligibility } from "../practice-eligibility.mjs";

export const SESSION_READ_FLAG = "ACADEMY_MCP_SESSION_READ";
export const PRACTICE_APP_FLAG = "ACADEMY_MCP_PRACTICE_APP";

const USER_TTL_MS = 30 * 1000;

/**
 * @param {object} deps
 * @param {Record<string, string | undefined>} deps.env
 * @param {{ query: (text: string, values: unknown[]) => Promise<{ rows: any[] }> }} deps.authPool
 * @param {{ publicBaseUrl: string, practice?: boolean } | undefined} deps.mcpAuthConfig
 * @param {boolean} deps.sessionsOn ACADEMY_SESSIONS is on, so the runtime will exist
 * @param {() => { service: any, bank: any } | undefined} deps.runtime
 * @param {Map<string, string>} [deps.allowlist] a test seam; read from content/ when absent
 * @param {() => Date} [deps.now]
 * @param {(line: string) => void} [deps.warn]
 */
export function createPracticeFromEnv({
  env,
  authPool,
  mcpAuthConfig,
  sessionsOn,
  runtime,
  allowlist,
  now,
  warn = (line) => console.warn(line),
}) {
  if (env[SESSION_READ_FLAG] !== "on") {
    if (env[PRACTICE_APP_FLAG] === "on")
      warn(`[boot] ${PRACTICE_APP_FLAG}=on ignored: ${SESSION_READ_FLAG} is not on`);
    return undefined;
  }
  const missing = [
    [mcpAuthConfig !== undefined, "ACADEMY_MCP_AUTH"],
    [mcpAuthConfig?.practice === true, "ACADEMY_PRACTICE_SCOPES"],
    [sessionsOn, "ACADEMY_SESSIONS"],
  ]
    .filter(([ok]) => !ok)
    .map(([, name]) => name);
  if (missing.length > 0 || mcpAuthConfig === undefined) {
    warn(`[boot] ${SESSION_READ_FLAG}=on ignored: ${missing.join(", ")} is not on`);
    return undefined;
  }
  const eligibility = readPracticeEligibility(env);
  if (!eligibility.configured) {
    warn(
      `[boot] ${SESSION_READ_FLAG} is on but no pilot account or client is configured: no one gets the tools`,
    );
  }
  const permitted = allowlist ?? loadPilotAllowlist();
  if (permitted.size === 0)
    warn("[boot] practice tools: the permitted question list is empty, no question text is sent");

  /** @type {Map<string, { at: number, user: { id: string, githubLogin: string | null } | null }>} */
  const users = new Map();
  /** @type {ReturnType<typeof createContentGate> | undefined} */
  let contentGate;

  return createPracticeMcp({
    runtime,
    eligibility,
    config: mcpAuthConfig,
    app: env[PRACTICE_APP_FLAG] === "on",
    ...(now ? { now } : {}),
    readUser: async (userId) => {
      const t = (now ?? (() => new Date()))().getTime();
      const hit = users.get(userId);
      if (hit && t - hit.at < USER_TTL_MS) return hit.user;
      const { rows } = await authPool.query(`SELECT id, "githubLogin" FROM "user" WHERE id = $1`, [userId]);
      const user = rows[0] ? { id: String(rows[0].id), githubLogin: rows[0].githubLogin ?? null } : null;
      if (users.size > 1000) users.clear();
      users.set(userId, { at: t, user });
      return user;
    },
    hasConsent: async (userId, clientId, scope) => {
      const { rows } = await authPool.query(
        `SELECT 1 FROM "oauthConsent" WHERE "userId" = $1 AND "clientId" = $2 AND scopes ? $3::text LIMIT 1`,
        [userId, clientId, scope],
      );
      return rows.length > 0;
    },
    gate: (tx, ctx) => {
      const rt = runtime();
      if (rt === undefined) throw new Error("practice tools: no session runtime");
      contentGate ??= createContentGate({ bank: rt.bank, allowlist: () => permitted });
      contentGate(tx, ctx);
    },
  });
}
