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
  "state",
  "attempts_index",
  // A refused CIMD client_id: a client's public document URL cut to origin and
  // path (describeRefusedClientId in cimd.mjs), never a user or a token.
  "client_url",
  // mcp_request (mcp-request-log.mjs): how a host uses /mcp and /mcp/me. The
  // client is a trusted CIMD URL or a fixed placeholder; method, tool and view
  // names, never arguments; what the host says about itself on initialize.
  "endpoint",
  "client",
  "method",
  "tool",
  "resource",
  "ms",
  "skipped",
  "protocol_version",
  "client_name",
  "client_version",
  "ui_extension",
  "extensions",
  // oauth_token_refused (token-refusal-log.mjs): why /oauth2/token refused a
  // client. The provider's fixed refusal text, the grant type from a fixed set,
  // how the client authenticated, and the names of the fields present. Never a
  // value of a code, verifier, secret, assertion or Authorization header.
  "error",
  "description",
  "grant_type",
  "client_auth",
  "fields",
  "request",
  // practice_scope_refused (practice-gate.mjs): the practice scopes a refused
  // grant or token asked for, only names of the fixed practice set.
  "scopes",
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
 * @param {{ env?: Record<string, string | undefined>, intervalMs?: number, write?: (line: string) => void, attemptsIndexState?: () => Promise<string> }} [options]
 */
export function startRuntimeReport({
  env = process.env,
  intervalMs = 60_000,
  write,
  attemptsIndexState,
} = {}) {
  const tick = async () => {
    try {
      await tickOnce();
    } catch {
      // a failed log write must not become an unhandled rejection
    }
  };
  const tickOnce = async () => {
    const entry = runtimeReport(env);
    // #674: the state is read here, not only when the tool is called, so a dropped
    // index shows up while nobody is using the tool. "off" = no query was issued.
    if (entry.mcp_auth_on === 1 && attemptsIndexState) {
      let state;
      try {
        state = await attemptsIndexState();
      } catch {
        state = "unknown";
      }
      emitLog({ ...entry, attempts_index: state }, write);
    } else {
      emitLog({ ...entry, attempts_index: "off" }, write);
    }
  };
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
