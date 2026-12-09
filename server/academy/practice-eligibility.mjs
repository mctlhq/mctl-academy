/**
 * Who may hold a practice scope, and until when (issue #746). Pure: no I/O.
 *
 * Three independent facts, all fail-shut:
 *  - the account: `ACADEMY_MCP_PRACTICE_PILOT_LOGIN`, GitHub logins (server/academy/pilot-accounts.mjs), `*` for everyone;
 *  - the client: `ACADEMY_MCP_PRACTICE_PILOT_CLIENTS`, keywords `chatgpt` and `claude`, or `*` for any client. A keyword
 *    names the origin of the client's metadata document, which MCP_AUTH_INVARIANTS.cimdTrustedOrigins already limits
 *    to fixed document paths. A client id that is not an https URL (an operator-created client) matches only `*`;
 *  - the term: `ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL` (reading) and `ACADEMY_MCP_PRACTICE_WRITE_UNTIL` (writing), dates
 *    `YYYY-MM-DD`, the end of that day UTC. Missing, unreadable or past means no. They mirror the owner's written D3 and D2
 *    decisions, so a flag left on cannot outlive a permission. A date with a `:` would not survive a plain env value,
 *    hence no time of day.
 *
 * `*` for accounts or clients widens the pilot to everyone: that is the owner's decision to make in writing, not a
 * default, and the term still applies.
 */
import { isPilotAccount, parsePilotAccounts, pilotConfigured } from "./pilot-accounts.mjs";

export const PRACTICE_CLIENT_ORIGINS = Object.freeze({
  chatgpt: "https://chatgpt.com",
  claude: "https://claude.ai",
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The instant a term ends: the start of the day after `YYYY-MM-DD`, UTC; null when the text is not such a date. */
export function termEnd(raw) {
  if (typeof raw !== "string" || !DATE_RE.test(raw.trim())) return null;
  const day = new Date(`${raw.trim()}T00:00:00.000Z`);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== raw.trim()) return null;
  return new Date(day.getTime() + 24 * 60 * 60 * 1000);
}

/** @param {Record<string, string | undefined>} env */
export function readPracticeEligibility(env) {
  const accounts = parsePilotAccounts(env.ACADEMY_MCP_PRACTICE_PILOT_LOGIN);
  let anyClient = false;
  const origins = new Set();
  for (const entry of (env.ACADEMY_MCP_PRACTICE_PILOT_CLIENTS || "")
    .split(",")
    .map((v) => v.trim().toLowerCase())
    .filter(Boolean)) {
    if (entry === "*") anyClient = true;
    else if (Object.hasOwn(PRACTICE_CLIENT_ORIGINS, entry)) origins.add(PRACTICE_CLIENT_ORIGINS[entry]);
  }
  const discloseEnd = termEnd(env.ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL);
  const writeEnd = termEnd(env.ACADEMY_MCP_PRACTICE_WRITE_UNTIL);

  /** @param {string | undefined} clientId */
  const clientOk = (clientId) => {
    if (anyClient) return true;
    if (typeof clientId !== "string") return false;
    try {
      const url = new URL(clientId);
      return url.protocol === "https:" && origins.has(url.origin);
    } catch {
      return false;
    }
  };
  return Object.freeze({
    configured: pilotConfigured(accounts) && (anyClient || origins.size > 0),
    /** The account and the client are the pilot's. */
    pairEligible: (/** @type {any} */ user, /** @type {string | undefined} */ clientId) =>
      isPilotAccount(accounts, user) && clientOk(clientId),
    /** Reading practice payloads (and holding the read scope) is inside its term. */
    mayRead: (/** @type {Date} */ now) => discloseEnd !== null && now < discloseEnd,
    /** Writing is inside its term, and so is reading. */
    mayWrite: (/** @type {Date} */ now) =>
      writeEnd !== null && now < writeEnd && discloseEnd !== null && now < discloseEnd,
  });
}
