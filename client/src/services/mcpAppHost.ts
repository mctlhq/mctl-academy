/**
 * The host side of the MCP Apps bridge (SEP-1865) for the site's own frame of
 * the catalogue view (issue #817). Pure: it holds no DOM and no timers, so the
 * component (components/McpAppFrame.vue) owns the iframe and this module owns
 * what may cross it.
 *
 * What the view may ask for is an allowlist, not a proxy:
 * - `ui/initialize`: answered with the host's capabilities and theme.
 * - `tools/call`: only the two anonymous, read-only catalogue tools, with
 *   their documented arguments, sent to this site's public /mcp. No other
 *   tool, no personal endpoint, no credentials.
 * - `ui/open-link`: only a link into this site, handed to the router.
 * - `ping`: answered.
 * Anything else with an id is refused as "Method not found"; a notification
 * the host does not use is ignored.
 */

export const APP_FRAME_PROTOCOL = "2026-01-26";

/** The tools the frame may call, and nothing else (server/academy/mcp.mjs registers both). */
export const FRAME_TOOLS = Object.freeze(["academy_catalog", "academy_course"] as const);
export type FrameTool = (typeof FRAME_TOOLS)[number];

/** The bound server/academy/catalog.mjs puts on a course id. */
const COURSE_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type JsonRpcId = string | number;
export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

export interface HostContext {
  theme: "light" | "dark";
  styles: { variables: Record<string, string> };
  displayMode: "inline";
}

export interface HostDeps {
  /** Calls one public catalogue tool and resolves to its CallToolResult. */
  callTool(name: FrameTool, args: Record<string, unknown>): Promise<unknown>;
  /** Opens a path of this site; returns false if it will not. */
  openPath(path: string): boolean;
  context(): HostContext;
  /** The site's public origin, e.g. https://academy.mctl.ai, and the origin the page runs on. */
  siteOrigins: readonly string[];
}

const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** True for a JSON-RPC 2.0 message of any kind; anything else is not ours to read. */
export function isJsonRpc(data: unknown): data is JsonRpcMessage {
  return isRecord(data) && data.jsonrpc === "2.0";
}

/**
 * The arguments a frame tool accepts, rebuilt field by field so nothing the
 * frame added rides along. Null when they are not exactly valid.
 */
export function frameToolArgs(
  name: unknown,
  args: unknown,
): { name: FrameTool; args: Record<string, unknown> } | null {
  if (name === "academy_catalog") {
    if (args !== undefined && !(isRecord(args) && Object.keys(args).length === 0)) return null;
    return { name, args: {} };
  }
  if (name === "academy_course") {
    if (!isRecord(args) || Object.keys(args).length !== 1) return null;
    const courseId = args.courseId;
    if (typeof courseId !== "string" || !COURSE_ID.test(courseId)) return null;
    return { name, args: { courseId } };
  }
  return null;
}

/** The site path of a link the view asks to open, or null for anything off this site. */
export function sitePath(url: unknown, siteOrigins: readonly string[]): string | null {
  if (typeof url !== "string") return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (!siteOrigins.includes(parsed.origin)) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}` || "/";
}

export function initializeResult(context: HostContext) {
  return {
    protocolVersion: APP_FRAME_PROTOCOL,
    hostInfo: { name: "mctl-academy-web", version: "1.0.0" },
    hostCapabilities: { serverTools: {}, openLinks: {} },
    hostContext: context,
  };
}

/**
 * Answers one request from the frame. Resolves to the response to post back,
 * or null for a message that needs none (a notification, or a response).
 */
export async function answerFrameRequest(
  message: JsonRpcMessage,
  deps: HostDeps,
): Promise<JsonRpcMessage | null> {
  const { id, method } = message;
  if (typeof method !== "string" || id === undefined || id === null) return null;
  const reply = (result: unknown): JsonRpcMessage => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string): JsonRpcMessage => ({
    jsonrpc: "2.0",
    id,
    error: { code, message: text },
  });
  const params = isRecord(message.params) ? message.params : {};

  switch (method) {
    case "ui/initialize":
      return reply(initializeResult(deps.context()));
    case "ping":
      return reply({});
    case "tools/call": {
      const call = frameToolArgs(params.name, params.arguments);
      if (!call) return fail(INVALID_PARAMS, "Only the public catalogue tools may be called here.");
      try {
        return reply(await deps.callTool(call.name, call.args));
      } catch {
        return fail(INTERNAL_ERROR, "The tool call did not go through.");
      }
    }
    case "ui/open-link": {
      const path = sitePath(params.url, deps.siteOrigins);
      if (path === null || !deps.openPath(path))
        return fail(INVALID_PARAMS, "Only links into the Academy open here.");
      return reply({});
    }
    default:
      return fail(METHOD_NOT_FOUND, "Method not found");
  }
}

/**
 * One call of a public catalogue tool over this site's own /mcp, as any MCP
 * client makes it: no cookie, no token (the endpoint refuses both). Resolves
 * to the CallToolResult; a refused, malformed or failed call rejects, and the
 * view shows it as a call that did not go through, never as an empty catalogue.
 */
export async function callPublicTool(
  name: FrameTool,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<unknown> {
  const res = await fetchImpl("/mcp", {
    method: "POST",
    credentials: "omit",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  if (!res.ok) throw new Error(`mcp: ${res.status}`);
  const body: unknown = await res.json();
  if (!isJsonRpc(body) || body.error || !isRecord(body.result)) throw new Error("mcp: malformed response");
  return body.result;
}
