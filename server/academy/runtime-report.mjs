import { readFileSync } from "node:fs";
import { FENCE_REVISION } from "./oauth-fence.mjs";
import { isMcpAuthEnabled } from "./mcp-auth.mjs";

/**
 * Release-readiness log lines (#672). Every line goes through one writer that
 * accepts a fixed key set, so a later edit cannot add an id or a token by
 * accident. The Promtail rules in mctl-gitops match these exact shapes.
 */
const ALLOWED_KEYS = new Set([
  "level",
  "msg",
  "version",
  "mcp_on",
  "mcp_auth_on",
  "fence",
  "op",
  "code",
  "outcome",
  "path",
  "status",
]);

/** @param {Record<string, unknown>} entry */
export function formatLogLine(entry) {
  for (const key of Object.keys(entry)) {
    if (!ALLOWED_KEYS.has(key)) throw new Error(`log key not allowed: ${key}`);
  }
  return JSON.stringify(entry);
}

/**
 * Logging must never change a request or stop the process: a throwing writer
 * or a rejected key is swallowed here.
 * @param {Record<string, unknown>} entry
 * @param {(line: string) => void} [write]
 */
export function emitLog(entry, write = (line) => console.log(line)) {
  try {
    write(formatLogLine(entry));
  } catch {
    // Observability only.
  }
}

function readVersion() {
  try {
    const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
    const v = JSON.parse(raw).version;
    return typeof v === "string" ? v : "unknown";
  } catch {
    return "unknown";
  }
}

/** @param {Record<string, string | undefined>} env */
export function runtimeReport(env) {
  return {
    level: "info",
    msg: "academy_runtime",
    version: readVersion(),
    mcp_on: env.ACADEMY_MCP === "on" ? 1 : 0,
    mcp_auth_on: isMcpAuthEnabled(env) ? 1 : 0,
    // Presence marker: 1 means this image's code contains the request fence. It is 1
    // whatever ACADEMY_MCP_AUTH says; whether the fence is active is mcp_auth_on.
    fence: FENCE_REVISION ? 1 : 0,
  };
}

/**
 * One line now, then one every intervalMs on an unref()'d timer.
 * @param {{ env?: Record<string, string | undefined>, intervalMs?: number, write?: (line: string) => void }} [options]
 */
export function startRuntimeReport({ env = process.env, intervalMs = 60_000, write } = {}) {
  const tick = () => emitLog(runtimeReport(env), write);
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return timer;
}

/**
 * One line when a fenced path answered 5xx, or redirected with
 * error=server_error. This is an upper bound on fence refusals: a database outage
 * or an unrelated provider error on a fenced path is logged the same way. Reads status and the Location header only: the response
 * is not consumed, and neither the Location nor any query is logged.
 * @param {string} rel path without /api/auth (no query string)
 * @param {Response} res
 * @param {(line: string) => void} [write]
 */
export function logFenceOutcome(rel, res, write) {
  try {
    let refused = res.status >= 500;
    if (!refused && res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      refused =
        location != null &&
        new URL(location, "http://x.invalid").searchParams.get("error") === "server_error";
    }
    if (refused) {
      emitLog(
        { level: "warn", msg: "oauth_fence_outcome", path: rel, outcome: "refused", status: res.status },
        write,
      );
    }
  } catch {
    // Observability only.
  }
}
