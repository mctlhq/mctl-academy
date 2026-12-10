/**
 * The boot of the practice tools of /mcp/me (issue #746): the flag, the question list, and the database reads the tools
 * need. With the flag off nothing here is built or read and /mcp/me is what it was.
 *
 *   ACADEMY_MCP_SESSION_READ   exactly `on`: the read phase (the two read tools and the session view, R8). Needs
 *                              ACADEMY_PRACTICE_SCOPES, ACADEMY_SESSIONS and ACADEMY_MCP_AUTH; without one of them it
 *                              is ignored, with a boot warning.
 *
 * The session view belongs to the read phase: it is served and linked whenever the read tools are, and never without
 * them. There is no separate flag for it.
 *
 * Who gets the tools, and when, is the pilot pair of ../pilot-config.mjs, evaluated on every request from the clock,
 * and only while content/mcp-pilot-allowlist.yaml is `loaded` (content-gate.mjs). The state of each pilot value is
 * logged at boot by server/auth.mjs, with the latch; the state of the list is logged here, once.
 */
import { allowlistBootLine, createContentGate, loadPilotAllowlist } from "./content-gate.mjs";
import { createPracticeMcp } from "./mcp-tools.mjs";
import { readPilotConfig } from "../pilot-config.mjs";

export const SESSION_READ_FLAG = "ACADEMY_MCP_SESSION_READ";

/**
 * @param {object} deps
 * @param {Record<string, string | undefined>} deps.env
 * @param {{ query: (text: string, values: unknown[]) => Promise<{ rows: any[] }> }} deps.authPool
 * @param {{ publicBaseUrl: string, practice?: boolean } | undefined} deps.mcpAuthConfig
 * @param {boolean} deps.sessionsOn ACADEMY_SESSIONS is on, so the runtime will exist
 * @param {() => { service: any, bank: any } | undefined} deps.runtime
 * @param {import("./content-gate.mjs").Allowlist} [deps.allowlist] a test seam: the list as loaded
 * @param {URL | string} [deps.allowlistFile] a test seam: where the list is read from
 * @param {() => Date} [deps.now]
 * @param {(line: string) => void} [deps.warn]
 * @param {(line: string) => void} [deps.log] boot lines and the pilot timing line
 */
export function createPracticeFromEnv({
  env,
  authPool,
  mcpAuthConfig,
  sessionsOn,
  runtime,
  allowlist,
  allowlistFile,
  now,
  warn = (line) => console.warn(line),
  log = (line) => console.log(line),
}) {
  if (env[SESSION_READ_FLAG] !== "on") return undefined;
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
  const pilot = readPilotConfig(env);
  if (!pilot.valid) {
    warn(`[boot] ${SESSION_READ_FLAG} is on but a pilot value is missing or invalid: no one gets the tools`);
  }
  const list = allowlist ?? loadPilotAllowlist(allowlistFile);
  log(allowlistBootLine(list));
  if (list.state !== "loaded") {
    warn(`[boot] ${SESSION_READ_FLAG} is on but the question list is ${list.state}: no one gets the tools`);
  }

  /** @type {ReturnType<typeof createContentGate> | undefined} */
  let contentGate;

  return createPracticeMcp({
    runtime,
    pilot,
    allowlist: list,
    log,
    ...(now ? { now } : {}),
    consentedScopes: async (userId, clientId) => {
      const { rows } = await authPool.query(
        `SELECT scopes FROM "oauthConsent" WHERE "userId" = $1 AND "clientId" = $2`,
        [userId, clientId],
      );
      /** @type {Set<string>} */
      const out = new Set();
      for (const row of rows) {
        // jsonb: pg hands back the parsed array. A row this code cannot read is a failed read, never "no consent".
        const scopes = row.scopes;
        if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === "string")) {
          throw new Error("practice tools: an unreadable consent row");
        }
        for (const s of scopes) out.add(s);
      }
      return [...out];
    },
    gate: (tx, ctx) => {
      const rt = runtime();
      if (rt === undefined) throw new Error("practice tools: no session runtime");
      contentGate ??= createContentGate({ bank: rt.bank, allowlist: () => list });
      contentGate(tx, ctx);
    },
  });
}
