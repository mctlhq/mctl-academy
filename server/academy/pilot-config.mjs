/**
 * The practice pilot's deploy-time values (issue #746, design.md "Deploy-time values"), parsed once at boot and
 * evaluated against the clock on every request. Pure: no I/O, no database, no logging of its own.
 *
 *   ACADEMY_MCP_PILOT_START      (D)  env    YYYY-MM-DD, a real date, not before 2026-12-09   missing/bad: pilot off
 *   ACADEMY_MCP_PILOT_WRITE_FROM (W)  env    YYYY-MM-DD, D <= W <= D+29                       missing: writes off; bad: pilot off
 *   ACADEMY_MCP_PILOT_CLAUDE_FROM (C) env    YYYY-MM-DD, D < C <= D+29                        missing: ChatGPT only; bad: pilot off
 *   ACADEMY_MCP_PILOT_USER            Vault  one Academy user id                              missing/bad: pilot off
 *   ACADEMY_MCP_PILOT_CLIENT          Vault  one exact client id URL (chatgpt.com or claude.ai) missing/bad: pilot off
 *   ACADEMY_MCP_PILOT_CLAUDE_CLIENT   Vault  one exact client id URL on claude.ai, needs C     missing: none; bad: pilot off
 *   ACADEMY_WEB_PRACTICE_SESSIONS_USERS Vault  ids joined by `,`                               missing/bad: no one
 *
 * Fail-closed, per value and never per element: nothing is trimmed, defaulted or partly accepted. A malformed value is
 * `invalid`, and any invalid pilot value turns the whole pilot off. There is no wildcard and no login matching: the
 * pilot is the token's user id compared exactly with one id, and the token's client id compared exactly with one of
 * at most two configured URLs.
 *
 * The window is one 30-day span for both hosts, `start(D) <= now < start(D) + 30 * DAY`, computed from the clock passed
 * to each check, never at boot. chatgpt.com is open for the whole window; claude.ai joins it from `start(C)`, and never
 * without C (amendment of 2026-12-12: Claude is added alongside ChatGPT, not swapped in for it). A configured client id
 * is the pilot's at an instant when its origin is open then: ACADEMY_MCP_PILOT_CLIENT, and the optional second id
 * ACADEMY_MCP_PILOT_CLAUDE_CLIENT, which lets one deployment carry the ChatGPT and the Claude client together.
 *
 *   ACADEMY_MCP_PRACTICE_OPEN         env    exactly `on`: practice from chat for every account  missing: the pilot rules
 *
 * Practice for everyone (owner decision of 2026-12-19, issue #746 follow-up): with ACADEMY_MCP_PRACTICE_OPEN on, the
 * values above are not read for eligibility. Every signed-in account is eligible from a ChatGPT or Claude client whose
 * id CIMD trusts (pilotClientOrigin), from the Cursor or Grok client id (OPEN_PRACTICE_CLIENT_IDS), or from the
 * hand-issued OpenAI review client, at every instant, and writes are open. The scope, consent and per-call checks of the pilot stay as they are. Any other value of the flag is `invalid`
 * and leaves the pilot rules in place.
 */
import { MCP_AUTH_INVARIANTS, OPENAI_REVIEW_PUBLIC_CLIENT_ID } from "./mcp-auth.mjs";
import { isTrustedClientIdUrl } from "./cimd.mjs";

export const DAY = 86_400_000;
export const WINDOW_DAYS = 30;
/** The earliest D the owner's GO allows. */
export const EARLIEST_START = Date.UTC(2026, 11, 9);

export const PILOT_VARS = Object.freeze({
  start: "ACADEMY_MCP_PILOT_START",
  writeFrom: "ACADEMY_MCP_PILOT_WRITE_FROM",
  claudeFrom: "ACADEMY_MCP_PILOT_CLAUDE_FROM",
  user: "ACADEMY_MCP_PILOT_USER",
  client: "ACADEMY_MCP_PILOT_CLIENT",
  claudeClient: "ACADEMY_MCP_PILOT_CLAUDE_CLIENT",
});
export const WEB_USERS_VAR = "ACADEMY_WEB_PRACTICE_SESSIONS_USERS";
/** Practice from chat for every account; see the header. Exactly `on`, nothing else. */
export const OPEN_FLAG = "ACADEMY_MCP_PRACTICE_OPEN";

/** Whether the environment opens practice from chat to every account. @param {Record<string, string | undefined>} env */
export const practiceOpenFromEnv = (env) => env[OPEN_FLAG] === "on";

/**
 * The clients beyond ChatGPT and Claude that open practice accepts (owner decision of 2026-12-23), by exact id. They
 * are not pilot clients: pilotClientOrigin refuses them, so they get nothing unless the open flag is on.
 */
const OPEN_PRACTICE_CLIENT_IDS = Object.freeze([
  "https://cursor.com/oauth/mcp-client.json",
  "https://grok.com/oauth/mcp-client.json",
]);

/**
 * Whether a client id may use practice when it is open to everyone: a ChatGPT or Claude client CIMD trusts, the
 * Cursor or Grok client, or the hand-issued OpenAI review client. Every other client, including a self-registered one,
 * stays without it.
 * @param {unknown} clientId
 */
export function isOpenPracticeClient(clientId) {
  return (
    clientId === OPENAI_REVIEW_PUBLIC_CLIENT_ID ||
    pilotClientOrigin(clientId) !== null ||
    // Both halves: an id dropped from CIMD trust stops being accepted here too.
    (OPEN_PRACTICE_CLIENT_IDS.includes(/** @type {string} */ (clientId)) && isTrustedClientIdUrl(clientId))
  );
}
/** Values that come from Vault through an ExternalSecret: their missing state names the sync as a cause. */
const VAULT_VARS = new Set([PILOT_VARS.user, PILOT_VARS.client, PILOT_VARS.claudeClient, WEB_USERS_VAR]);

export const CHATGPT_ORIGIN = "https://chatgpt.com";
export const CLAUDE_ORIGIN = "https://claude.ai";
const PILOT_ORIGINS = [CHATGPT_ORIGIN, CLAUDE_ORIGIN];

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * `YYYY-MM-DD` to its UTC midnight in ms, or null. The raw value is matched as given: no trim, and a date that does
 * not round-trip (2026-02-30) is not a date.
 *
 * @param {unknown} raw
 */
export function parseDay(raw) {
  if (typeof raw !== "string" || !DATE_RE.test(raw)) return null;
  const [y, m, d] = raw.split("-").map(Number);
  const ms = Date.UTC(y, m - 1, d);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== raw) return null;
  return ms;
}

/**
 * One Academy user id: non-empty, at most 128 characters, no whitespace, no comma, no `*`.
 *
 * @param {unknown} raw
 */
export function isUserId(raw) {
  return (
    typeof raw === "string" &&
    raw.length > 0 &&
    raw.length <= 128 &&
    !/\s/.test(raw) &&
    !raw.includes(",") &&
    !raw.includes("*")
  );
}

/**
 * The pilot client id: one https URL with no userinfo, query or fragment, in its canonical spelling, on chatgpt.com or
 * claude.ai, which must be in cimdTrustedOrigins, and at that vendor's metadata document path. Null when it is not.
 *
 * @param {unknown} raw
 * @returns {string | null} the origin
 */
export function pilotClientOrigin(raw) {
  // isTrustedClientIdUrl is stricter than the design.md table on purpose: it also wants the vendor's metadata document
  // path (chatgpt.com: /oauth/client.json; claude.ai: /oauth/<slug>-client-metadata) and the canonical spelling. A
  // client id that CIMD registration would refuse can never be the pilot pair, so reading it `invalid` fails closed.
  if (typeof raw !== "string" || raw.includes(",") || !isTrustedClientIdUrl(raw)) return null;
  const { origin } = new URL(raw);
  // Defence in depth: isTrustedClientIdUrl already requires an origin in cimdTrustedOrigins, so the second half is
  // unreachable while it does. It stays so that loosening that check cannot widen the pilot's hosts.
  if (!PILOT_ORIGINS.includes(origin) || !MCP_AUTH_INVARIANTS.cimdTrustedOrigins.includes(origin))
    return null;
  return origin;
}

/**
 * ACADEMY_WEB_PRACTICE_SESSIONS_USERS: one or more ids joined by `,`, each by the ACADEMY_MCP_PILOT_USER rule. Split on
 * `,` with no trim; one empty, over-long, whitespace or `*` element makes the whole list `invalid`, which is no one.
 *
 * @param {unknown} raw
 * @returns {{ state: "missing" | "invalid" | "ok", users: ReadonlySet<string> }}
 */
export function parseWebPracticeUsers(raw) {
  if (raw === undefined) return { state: "missing", users: new Set() };
  if (typeof raw !== "string") return { state: "invalid", users: new Set() };
  const ids = raw.split(",");
  if (!ids.every(isUserId)) return { state: "invalid", users: new Set() };
  return { state: "ok", users: new Set(ids) };
}

/** @typedef {"missing" | "invalid" | "ok"} ValueState */

/**
 * @param {Record<string, string | undefined>} env
 */
export function readPilotConfig(env) {
  /** @type {Record<string, ValueState>} */
  const states = {};
  const state = (/** @type {string} */ name, /** @type {boolean} */ ok) => {
    states[name] = env[name] === undefined ? "missing" : ok ? "ok" : "invalid";
    return states[name];
  };

  const d = parseDay(env[PILOT_VARS.start]);
  const dOk = d !== null && d >= EARLIEST_START;
  state(PILOT_VARS.start, dOk);
  const first = dOk ? d : null;
  const last = first === null ? null : first + (WINDOW_DAYS - 1) * DAY;

  // W and C are bounded relative to D. With no valid D the pilot is off through D's own state, and their bounds cannot
  // be checked: each is then judged on its form alone, so the boot line blames D and not a well-formed W or C.
  const w = parseDay(env[PILOT_VARS.writeFrom]);
  state(PILOT_VARS.writeFrom, w !== null && (first === null || last === null || (first <= w && w <= last)));

  const c = parseDay(env[PILOT_VARS.claudeFrom]);
  state(PILOT_VARS.claudeFrom, c !== null && (first === null || last === null || (first < c && c <= last)));

  const user = env[PILOT_VARS.user];
  state(PILOT_VARS.user, isUserId(user));

  const client = env[PILOT_VARS.client];
  const origin = pilotClientOrigin(client);
  // A claude.ai client with C unset could never be allowed: invalid, not a quiet ChatGPT-only pilot.
  const cOk = states[PILOT_VARS.claudeFrom] === "ok";
  state(PILOT_VARS.client, origin !== null && (origin !== CLAUDE_ORIGIN || cOk));

  // The second client id is optional, but when set it must be a claude.ai client and C must be set, by the same rule.
  const claudeClient = env[PILOT_VARS.claudeClient];
  state(PILOT_VARS.claudeClient, pilotClientOrigin(claudeClient) === CLAUDE_ORIGIN && cOk);

  // Required values must be `ok`; optional ones (W, C) may be missing but never invalid.
  const valid =
    states[PILOT_VARS.start] === "ok" &&
    states[PILOT_VARS.user] === "ok" &&
    states[PILOT_VARS.client] === "ok" &&
    states[PILOT_VARS.writeFrom] !== "invalid" &&
    states[PILOT_VARS.claudeFrom] !== "invalid" &&
    states[PILOT_VARS.claudeClient] !== "invalid";

  const startMs = valid ? /** @type {number} */ (d) : null;
  const endMs = startMs === null ? null : startMs + WINDOW_DAYS * DAY;
  const writeMs = valid && states[PILOT_VARS.writeFrom] === "ok" ? w : null;
  const claudeMs = valid && states[PILOT_VARS.claudeFrom] === "ok" ? c : null;
  const pilotUser = valid ? /** @type {string} */ (user) : null;
  /** Every configured client id with its origin: one, or two with the Claude client. */
  const clients = !valid
    ? []
    : [
        [client, origin],
        ...(states[PILOT_VARS.claudeClient] === "ok" ? [[claudeClient, CLAUDE_ORIGIN]] : []),
      ];

  /** @param {Date} now */
  const inWindow = (now) => {
    const t = now.getTime();
    return startMs !== null && endMs !== null && startMs <= t && t < endMs;
  };
  /** The hosts whose clients may be the pilot's at this instant: ChatGPT always, Claude from start(C). @param {Date} now */
  const allowedOrigins = (now) =>
    claudeMs !== null && now.getTime() >= claudeMs ? [CHATGPT_ORIGIN, CLAUDE_ORIGIN] : [CHATGPT_ORIGIN];

  if (env[OPEN_FLAG] !== undefined) states[OPEN_FLAG] = practiceOpenFromEnv(env) ? "ok" : "invalid";
  if (practiceOpenFromEnv(env)) {
    return Object.freeze({
      states: Object.freeze({ ...states }),
      open: true,
      valid: true,
      inWindow: /** @type {(now: Date) => boolean} */ (() => true),
      allowedOrigins: /** @type {(now: Date) => string[]} */ (() => [CHATGPT_ORIGIN, CLAUDE_ORIGIN]),
      /** Any signed-in account on a client isOpenPracticeClient accepts, at every instant. */
      isPilotPair: /** @type {(who: { userId?: unknown, clientId?: unknown }, now: Date) => boolean} */ (
        ({ userId, clientId }) =>
          typeof userId === "string" && userId !== "" && isOpenPracticeClient(clientId)
      ),
      writeOpen: /** @type {(now: Date) => boolean} */ (() => true),
    });
  }

  return Object.freeze({
    states: Object.freeze({ ...states }),
    open: false,
    /** Every value parsed, and the required ones are present: the pilot can be on at some instant. */
    valid,
    inWindow,
    allowedOrigins,
    /**
     * The pilot pair at this instant: the token's user id is exactly the configured one, its client id exactly one of
     * the configured ones, that client's origin is open, and the instant is inside the window. No lookup, no login, no
     * wildcard.
     *
     * @param {{ userId?: unknown, clientId?: unknown }} who
     * @param {Date} now
     */
    isPilotPair: ({ userId, clientId }, now) =>
      valid &&
      typeof userId === "string" &&
      typeof clientId === "string" &&
      userId === pilotUser &&
      clients.some(([id, o]) => clientId === id && allowedOrigins(now).includes(/** @type {string} */ (o))) &&
      inWindow(now),
    /** Writes are allowed by the dates: W is set and reached, inside the window. @param {Date} now */
    writeOpen: (now) => writeMs !== null && now.getTime() >= writeMs && inWindow(now),
  });
}

/**
 * One boot line per pilot value: its name and state, never its value.
 *
 * @param {ReturnType<typeof readPilotConfig>} config
 * @returns {string[]}
 */
export function pilotBootLines(config) {
  return Object.entries(config.states).map(([name, s]) => bootLine(name, s));
}

/** @param {string} name @param {ValueState} state */
export function bootLine(name, state) {
  const shown = state === "missing" && VAULT_VARS.has(name) ? "missing (unset or not synced)" : state;
  return `[boot] ${name}: ${shown}`;
}
