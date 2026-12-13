/**
 * One `mcp_request` line per JSON-RPC message that reached an SDK on /mcp or
 * /mcp/me: which host (by its OAuth client), which method, tool or view, and
 * how it ended. Without it a successful MCP request left no trace, so how one
 * host uses the card could not be told from another's.
 *
 * Only requests that passed every guard of the router are logged: a refusal
 * before the SDK (the sign-in challenge the probe gets every minute among them)
 * is an `api_response` line only. Every line goes through emitLog and its fixed
 * key set, and carries no learner data:
 *
 * - `client` is the OAuth client_id only when it is the public metadata URL of
 *   a trusted vendor (CIMD); any other client is `registered`, the anonymous
 *   endpoint `anonymous`. Never a user id, never a token;
 * - `tool` is the tool name of a `tools/call`, never its arguments;
 * - `resource` is the URI of a `resources/read` only when it is a `ui://` view;
 * - `initialize` (and `server/discover`, the 2026-07-28 equivalent) adds what
 *   the host says about itself: protocol version, client name and version, the
 *   keys of its declared extensions and whether it declares MCP Apps views;
 * - no IP, user agent, question, answer, argument or result.
 *
 * Off unless ACADEMY_MCP_REQUEST_LOG is exactly "on" (owner decision of
 * 2026-12-06): a time-boxed diagnostic exception to A11-D4, which chose no log
 * line per request (docs/mcp-metrics.md). With the flag off the routers do not
 * call into this module at all.
 *
 * Every string taken from a request is client-controlled: code-shaped values
 * are kept, anything else is replaced by a marker, and free text (the client
 * name and version) is stripped of control characters and cut to 64.
 */
import { emitLog } from "./runtime-report.mjs";
import { MCP_AUTH_INVARIANTS } from "./mcp-auth.mjs";
import { CATALOG_APP_MIME } from "./catalog-widget.mjs";

export const REQUEST_LOG_FLAG = "ACADEMY_MCP_REQUEST_LOG";

/**
 * Only the exact value "on". Anything else, unset included, is off and boots:
 * switching it off is how the diagnosis window ends.
 *
 * @param {Record<string, string | undefined>} env
 */
export function isRequestLogEnabled(env) {
  return env[REQUEST_LOG_FLAG] === "on";
}

/** The MCP Apps extension id and the MIME type of the views this server serves (SEP-1865). */
export const UI_EXTENSION_ID = "io.modelcontextprotocol/ui";
const UI_MIME = CATALOG_APP_MIME;

const CLIENT_INFO_META_KEY = "io.modelcontextprotocol/clientInfo";
const CLIENT_CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const PROTOCOL_VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";

/** Lines written for one HTTP request; a longer batch writes one more line saying how many were not. */
export const MAX_LINES_PER_REQUEST = 16;
const MAX_EXTENSION_KEYS = 8;
const CODE_SHAPE = /^[A-Za-z0-9_.:/-]{1,64}$/;
const UI_URI_SHAPE = /^ui:\/\/[A-Za-z0-9._~/-]{1,200}$/;

/** @param {unknown} value */
const codeShaped = (value) => (typeof value === "string" && CODE_SHAPE.test(value) ? value : undefined);

/** Free text a host chose: control characters removed, cut to 64. */
function label(value) {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "").slice(0, 64);
  return clean === "" ? undefined : clean;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * What the log calls the OAuth client of a verified token: a client_id that is
 * an https URL on a trusted CIMD origin, as its origin and path cut to 200; any
 * other client `registered`. Only a client that passed isTrustedClientIdUrl
 * (cimd.mjs) can hold such an id; that module is not imported here, because it
 * is the one file allowed to fetch.
 *
 * @param {unknown} clientId
 */
export function clientLabel(clientId) {
  if (typeof clientId !== "string") return "registered";
  let url;
  try {
    url = new URL(clientId);
  } catch {
    return "registered";
  }
  const plain = url.href === clientId && !url.username && !url.password && !/[?#]/.test(clientId);
  if (!plain || !MCP_AUTH_INVARIANTS.cimdTrustedOrigins.includes(url.origin)) return "registered";
  return `${url.origin}${url.pathname}`.slice(0, 200);
}

/**
 * Whether declared client capabilities include MCP Apps views of the type this
 * server serves, and the keys of every extension declared.
 * @param {unknown} capabilities
 */
export function uiSupportOf(capabilities) {
  const extensions = isObject(capabilities) ? capabilities.extensions : undefined;
  if (!isObject(extensions)) return { uiExtension: false, extensions: [] };
  const ui = extensions[UI_EXTENSION_ID];
  const mimeTypes = isObject(ui) ? ui.mimeTypes : undefined;
  return {
    uiExtension: Array.isArray(mimeTypes) && mimeTypes.includes(UI_MIME),
    extensions: Object.keys(extensions)
      .slice(0, MAX_EXTENSION_KEYS)
      .map((key) => codeShaped(key) ?? "unprintable"),
  };
}

/**
 * The handshake fields, from `initialize` params or a 2026-07-28 `_meta` envelope.
 * @param {string} method
 * @param {Record<string, any>} params
 */
function handshakeOf(method, params) {
  let protocolVersion;
  let clientInfo;
  let capabilities;
  if (method === "initialize") {
    ({ protocolVersion, clientInfo, capabilities } = params);
  } else if (method === "server/discover" && isObject(params._meta)) {
    protocolVersion = params._meta[PROTOCOL_VERSION_META_KEY];
    clientInfo = params._meta[CLIENT_INFO_META_KEY];
    capabilities = params._meta[CLIENT_CAPABILITIES_META_KEY];
  } else {
    return {};
  }
  const ui = uiSupportOf(capabilities);
  return {
    protocol_version: codeShaped(protocolVersion) ?? "unprintable",
    client_name: label(isObject(clientInfo) ? clientInfo.name : undefined) ?? "none",
    client_version: label(isObject(clientInfo) ? clientInfo.version : undefined) ?? "none",
    ui_extension: ui.uiExtension,
    extensions: ui.extensions,
  };
}

/**
 * The logged fields of one request message, before its outcome is known.
 * @param {unknown} message
 * @returns {Record<string, any>}
 */
export function describeMessage(message) {
  if (!isObject(message)) return { method: "(invalid)" };
  if (typeof message.method !== "string") {
    return { method: "result" in message || "error" in message ? "(response)" : "(invalid)" };
  }
  const method = codeShaped(message.method) ?? "unprintable";
  const params = isObject(message.params) ? message.params : {};
  /** @type {Record<string, unknown>} */
  const fields = { method };
  if (method === "tools/call") fields.tool = codeShaped(params.name) ?? "unprintable";
  if (method === "resources/read" && typeof params.uri === "string" && params.uri.startsWith("ui://")) {
    fields.resource = UI_URI_SHAPE.test(params.uri) ? params.uri : "ui:unprintable";
  }
  return { ...fields, ...handshakeOf(method, params) };
}

/** The JSON-RPC messages of a response body, JSON or an SSE stream; undefined if it cannot be read. */
async function responseMessages(response) {
  const type = response.headers.get("content-type") ?? "";
  let text;
  try {
    text = await response.clone().text();
    if (type.includes("application/json")) {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [parsed];
    }
    if (type.includes("text/event-stream")) {
      return text
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => JSON.parse(line.slice(5)));
    }
  } catch {
    return undefined;
  }
  return text === "" ? [] : undefined;
}

/**
 * How one message ended. An answer that could not be read is `unknown`, never `ok`.
 * @param {any} message
 * @param {Response} response
 * @param {Map<string, any> | undefined} answers
 */
function outcomeOf(message, response, answers) {
  if (!response.ok) return { status: `http_${response.status}` };
  if (!isObject(message) || !("id" in message) || typeof message.method !== "string") {
    return { status: response.status === 202 ? "accepted" : "unknown" };
  }
  const answer = answers?.get(JSON.stringify(message.id));
  if (!isObject(answer)) return { status: "unknown" };
  if (isObject(answer.error)) {
    return {
      status: "rpc_error",
      ...(Number.isInteger(answer.error.code) ? { code: answer.error.code } : {}),
    };
  }
  if (isObject(answer.result) && answer.result.isError === true) return { status: "tool_error" };
  // A practice session refusal is a result without isError (issue #746, design amendment of 2026-12-13) that carries
  // `structuredContent.error`: still a refused call, so still `tool_error`, never `ok`.
  if (isObject(answer.result) && isObject(answer.result.structuredContent?.error))
    return { status: "tool_error" };
  return { status: "ok" };
}

/**
 * Runs `handle` and writes one line per message of `body`. A throwing handler
 * is logged as `exception` and rethrown; logging never changes the response.
 *
 * @param {{ endpoint: string, client: string, body: unknown,
 *   started?: number, write?: (line: string) => void }} context
 * @param {() => Promise<Response>} handle
 */
export async function withMcpRequestLog(context, handle) {
  const started = context.started ?? performance.now();
  const messages = Array.isArray(context.body) ? context.body : [context.body];
  const emit = (fields) =>
    emitLog(
      {
        level: "info",
        msg: "mcp_request",
        endpoint: context.endpoint,
        client: context.client,
        ...fields,
        ms: Math.round(performance.now() - started),
      },
      context.write,
    );
  const logged = messages.slice(0, MAX_LINES_PER_REQUEST);
  const overflow = () => {
    if (messages.length > MAX_LINES_PER_REQUEST) {
      emit({ status: "not_logged", skipped: messages.length - MAX_LINES_PER_REQUEST });
    }
  };
  let response;
  try {
    response = await handle();
  } catch (error) {
    for (const message of logged) emit({ ...describeMessage(message), status: "exception" });
    overflow();
    throw error;
  }
  try {
    const read = response.ok ? await responseMessages(response) : [];
    const answers = read
      ? new Map(read.filter((m) => isObject(m) && "id" in m).map((m) => [JSON.stringify(m.id), m]))
      : undefined;
    for (const message of logged)
      emit({ ...describeMessage(message), ...outcomeOf(message, response, answers) });
    overflow();
  } catch {
    // Observability only.
  }
  return response;
}
