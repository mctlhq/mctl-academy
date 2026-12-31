/**
 * The boot of the practice tools of /mcp/me (issue #746): the flag, the question list, and the database reads the tools
 * need. With the flag off nothing here is built or read and /mcp/me is what it was.
 *
 *   ACADEMY_MCP_SESSION_READ   exactly `on`: the read phase (the two read tools and the session view, R8). Needs
 *                              ACADEMY_PRACTICE_SCOPES, ACADEMY_SESSIONS and ACADEMY_MCP_AUTH; without one of them it
 *                              is ignored, with a boot warning.
 *   ACADEMY_MCP_SESSION_WRITE  exactly `on`: the write phase (the three app-only tools of mcp-write-tools.mjs, R9),
 *                              from the write date ACADEMY_MCP_PILOT_WRITE_FROM and only inside the read phase.
 *   ACADEMY_MCP_VOICE_SUBMIT_USERS  Vault, Academy user ids joined by `,` (the rule of
 *                              ACADEMY_WEB_PRACTICE_SESSIONS_USERS): for these learners only, the submit tool is
 *                              visible to the model too, for an answer the learner chose aloud or in the chat (issue
 *                              #971, owner decision D2-V of 2026-12-20). Only inside the write phase. Missing or
 *                              invalid: no one, and every tool list is exactly what it was.
 *
 * The session view belongs to the read phase: it is served and linked whenever the read tools are, and never without
 * them. There is no separate flag for it.
 *
 * Who gets the tools, and when, is the pilot pair of ../pilot-config.mjs, evaluated on every request from the clock,
 * and only while content/mcp-pilot-allowlist.yaml is `loaded` (content-gate.mjs). The state of each pilot value is
 * logged at boot by server/auth.mjs, with the latch; the list is read once per boot, whatever the flags say, by
 * content-gate.mjs bootPilotAllowlist (server/auth.mjs is its first caller), its state is logged by server/app.mjs, and
 * that one load is what the tools use.
 *
 * With ACADEMY_MCP_PRACTICE_OPEN on (practice for everyone, ../pilot-config.mjs), every signed-in account on a ChatGPT,
 * Claude, Cursor or Grok client gets the tools, at every instant, with the writes when ACADEMY_MCP_SESSION_WRITE is on, and the list
 * is the open list (content-gate.mjs openPracticeList): every question the website offers, of every course. The pilot
 * values are then not needed.
 */
import {
  allowlistBootLine,
  bootPilotAllowlist,
  createCandidateFilter,
  createContentGate,
  outdatedReason,
  loadPilotAllowlist,
  openPracticeList,
} from "./content-gate.mjs";

import { createPracticeMcp } from "./mcp-tools.mjs";
import {
  PILOT_VARS,
  bootLine,
  parseWebPracticeUsers,
  practiceOpenFromEnv,
  readPilotConfig,
} from "../pilot-config.mjs";
import { createWriteAuthorizer } from "./mcp-write-tools.mjs";
import { createViewReceipts } from "./view-receipt.mjs";

/** @param {URL | string} file @param {(line: string) => void} log */
function readTestList(file, log) {
  const list = loadPilotAllowlist(file);
  log(allowlistBootLine(list));
  return list;
}

export const SESSION_READ_FLAG = "ACADEMY_MCP_SESSION_READ";
export const SESSION_WRITE_FLAG = "ACADEMY_MCP_SESSION_WRITE";
export const VOICE_USERS_VAR = "ACADEMY_MCP_VOICE_SUBMIT_USERS";

/**
 * @param {object} deps
 * @param {Record<string, string | undefined>} deps.env
 * @param {{ query: (text: string, values: unknown[]) => Promise<{ rows: any[] }> }} deps.authPool
 * @param {{ publicBaseUrl: string, resource?: string, practice?: boolean, cimd?: boolean, dcr?: boolean } | undefined} deps.mcpAuthConfig
 * @param {boolean} deps.sessionsOn ACADEMY_SESSIONS is on, so the runtime will exist
 * @param {() => { service: any, bank: any } | undefined} deps.runtime
 * @param {import("./content-gate.mjs").Allowlist} [deps.allowlist] a test seam: the list as loaded
 * @param {URL | string} [deps.allowlistFile] a test seam: read the list from here instead of using the boot list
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
  const writeFlag = env[SESSION_WRITE_FLAG] === "on";
  // The same parse and fail-closed rule as the web list: one bad element makes the whole list `invalid`, which is no one.
  const voiceUsers = parseWebPracticeUsers(env[VOICE_USERS_VAR]);
  const voiceListed = voiceUsers.users.size > 0;
  if (env[SESSION_READ_FLAG] !== "on") {
    if (writeFlag) warn(`[boot] ${SESSION_WRITE_FLAG}=on ignored: ${SESSION_READ_FLAG} is not on`);
    if (voiceListed) warn(`[boot] ${VOICE_USERS_VAR} ignored: ${SESSION_READ_FLAG} is not on`);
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
  const pilot = readPilotConfig(env);
  if (!pilot.valid) {
    warn(`[boot] ${SESSION_READ_FLAG} is on but a pilot value is missing or invalid: no one gets the tools`);
  }
  // The boot list (logged by server/app.mjs) unless a test hands in a list or a file of its own; a test file is logged
  // here as the boot would log it.
  const list =
    allowlist ??
    (allowlistFile !== undefined
      ? readTestList(allowlistFile, log)
      : practiceOpenFromEnv(env)
        ? openPracticeList()
        : bootPilotAllowlist());
  if (list.state !== "loaded") {
    warn(`[boot] ${SESSION_READ_FLAG} is on but the question list is ${list.state}: no one gets the tools`);
  }

  /** @type {import("./mcp-write-tools.mjs").WriteDeps | undefined} */
  let write;
  if (writeFlag) {
    const secret = env.BETTER_AUTH_SECRET;
    if (!secret || !mcpAuthConfig.resource) {
      // Nothing to derive the receipt key from, or no resource to judge a token by: no writes, never unchecked ones.
      warn(`[boot] ${SESSION_WRITE_FLAG}=on ignored: no BETTER_AUTH_SECRET or no MCP resource`);
    } else {
      if (!pilot.open && pilot.states[PILOT_VARS.writeFrom] !== "ok") {
        warn(
          `[boot] ${SESSION_WRITE_FLAG} is on but ${PILOT_VARS.writeFrom} is ${pilot.states[PILOT_VARS.writeFrom]}: no one gets the write tools`,
        );
      }
      write = {
        authorize: createWriteAuthorizer({
          resource: mcpAuthConfig.resource,
          allowDiscovered: mcpAuthConfig.cimd === true,
          allowDynamic: mcpAuthConfig.dcr === true,
        }),
        receipts: createViewReceipts({ secret, ...(now ? { now } : {}) }),
        ...(voiceListed
          ? {
              voiceReceipts: createViewReceipts({ secret, purpose: "voice", ...(now ? { now } : {}) }),
              voiceUsers: voiceUsers.users,
            }
          : {}),
        bankFor: (courseId) => {
          const rt = runtime();
          if (rt === undefined) throw new Error("practice tools: no session runtime");
          candidates ??= createCandidateFilter({ bank: rt.bank, allowlist: () => list });
          return candidates(courseId);
        },
      };
    }
  }

  if (env[VOICE_USERS_VAR] !== undefined) {
    if (voiceListed && write === undefined)
      warn(`[boot] ${VOICE_USERS_VAR} ignored: there is no write phase`);
    else log(bootLine(VOICE_USERS_VAR, voiceUsers.state));
  }

  /** @type {ReturnType<typeof createCandidateFilter> | undefined} */
  let candidates;
  /** @type {ReturnType<typeof createContentGate> | undefined} */
  let contentGate;

  return createPracticeMcp({
    runtime,
    pilot,
    allowlist: list,
    ...(write ? { write } : {}),
    log,
    ...(now ? { now } : {}),
    consentRows: async (userId, clientId) => {
      const { rows } = await authPool.query(
        `SELECT scopes FROM "oauthConsent" WHERE "userId" = $1 AND "clientId" = $2`,
        [userId, clientId],
      );
      // One array per row: coverage is decided per row (mcp-tools.mjs scopesOf), not over their union.
      return rows.map((row) => {
        // jsonb: pg hands back the parsed array. A row this code cannot read is a failed read, never "no consent".
        const scopes = row.scopes;
        if (!Array.isArray(scopes) || !scopes.every((s) => typeof s === "string")) {
          throw new Error("practice tools: an unreadable consent row");
        }
        return /** @type {string[]} */ (scopes);
      });
    },
    outdated: (items) => {
      const rt = runtime();
      if (rt === undefined) throw new Error("practice tools: no session runtime");
      return outdatedReason(rt.bank, items) !== null;
    },
    gate: (tx, ctx) => {
      const rt = runtime();
      if (rt === undefined) throw new Error("practice tools: no session runtime");
      contentGate ??= createContentGate({ bank: rt.bank, allowlist: () => list });
      contentGate(tx, ctx);
    },
  });
}
