/**
 * Protocol era routing, shared by /mcp and /mcp/me so the two cannot drift.
 *
 * Two eras are served on the same endpoint:
 *
 * - legacy (`initialize` handshake, 2025-11-25 and older): the v1 SDK wiring
 *   the routers have always had, unchanged;
 * - modern (2026-07-28, per-request `_meta` envelope, `server/discover`): the
 *   v2 SDK entry, strict (`legacy: "reject"`), so it never answers a legacy
 *   request.
 *
 * A request goes to v2 only when it claims the modern era (the envelope key in
 * its body, or 2026-07-28 in MCP-Protocol-Version) and the SDK's own predicate,
 * `isLegacyRequest`, which is the classification step of that entry, agrees it
 * is not legacy. A malformed modern claim is therefore answered by v2, and
 * everything that claims nothing, junk included, is answered by v1 exactly as
 * before.
 *
 * Neither SDK entry validates Origin, Host, credentials or tokens: every guard
 * of the router runs before this module is reached.
 */
import {
  createMcpHandler,
  isLegacyRequest,
  McpServer as ModernMcpServer,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { MAX_BODY_BYTES } from "./mcp-guards.mjs";

export { ModernMcpServer };

/**
 * A server of either SDK. Their `registerTool` and `registerResource` take the
 * same arguments for everything registered here; the TypeScript signatures
 * differ, so registration code is typed against the v1 class.
 *
 * @typedef {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} AcademyMcpServer
 * @typedef {new (...args: ConstructorParameters<typeof import("@modelcontextprotocol/sdk/server/mcp.js").McpServer>) => AcademyMcpServer} AcademyMcpServerClass
 */

/**
 * The verified identity of a tool call. The v1 SDK puts it on `extra.authInfo`,
 * the v2 SDK on `ctx.http.authInfo`; both come only from what the router passed
 * to the transport.
 *
 * @param {any} context the second argument of a tool handler
 */
export function authInfoOf(context) {
  return context?.http?.authInfo ?? context?.authInfo;
}

export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/** @param {Request} request @param {any} parsedBody */
function claimsModernEra(request, parsedBody) {
  if (request.headers.get("mcp-protocol-version")?.trim() === MODERN_PROTOCOL_VERSION) return true;
  const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  return messages.some((message) => {
    const meta = message?.params?._meta;
    return typeof meta === "object" && meta !== null && Object.hasOwn(meta, PROTOCOL_VERSION_META_KEY);
  });
}

/**
 * @param {Request} request its body is not read
 * @param {unknown} parsedBody
 */
export async function isModernRequest(request, parsedBody) {
  return claimsModernEra(request, parsedBody) && !(await isLegacyRequest(request, parsedBody));
}

/**
 * Nothing here ever changes at runtime, and `subscriptions/listen` is refused,
 * so no list-change notification is advertised.
 *
 * @param {any} server a v2 McpServer, not yet connected
 */
function withoutListChanged(server) {
  const declared = server.server.getCapabilities();
  const quiet = {};
  for (const name of ["tools", "resources", "prompts"]) {
    if (declared[name]) quiet[name] = { listChanged: false };
  }
  server.server.registerCapabilities(quiet);
  return server;
}

/**
 * The 2026-07-28 handler of one endpoint. One per router; it builds a fresh
 * server for every request and keeps nothing between them.
 *
 * `maxSubscriptions: 0` refuses `subscriptions/listen`: it would be the only
 * long-lived SSE stream on these endpoints, and on /mcp/me it would outlive the
 * revocation of the token that opened it.
 *
 * @param {(Server: AcademyMcpServerClass) => AcademyMcpServer} buildServer
 * @returns {(request: Request, options: { parsedBody: unknown, authInfo?: any }) => Promise<Response>}
 */
export function createModernMcp(buildServer) {
  const handler = createMcpHandler(
    () => withoutListChanged(buildServer(/** @type {any} */ (ModernMcpServer))),
    { legacy: "reject", maxSubscriptions: 0, maxRequestBodySize: MAX_BODY_BYTES },
  );
  return (request, options) => handler.fetch(request, options);
}
