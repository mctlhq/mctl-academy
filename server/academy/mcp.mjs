/**
 * Local, anonymous, read-only MCP adapter (W1a of the MCP-first plan).
 *
 * Mounted by server/app.mjs only when ACADEMY_MCP=on; with the flag unset the
 * app behaves exactly as before. Stateless Streamable HTTP via the official
 * SDKs (no sessions, no SSE, JSON responses), one fresh server and transport
 * per request. Both protocol eras are served (server/academy/mcp-protocol.mjs):
 * 2025-11-25 and older by the v1 SDK, 2026-07-28 by the v2 SDK.
 *
 * Exactly two tools, academy_catalog and academy_course, both read-only and
 * both served from the in-memory projection of server/academy/catalog.mjs.
 * No prompts, no database access, no outbound calls, no personal data. With
 * ACADEMY_MCP_APPS=on the two tools also point at one static MCP Apps view
 * (server/academy/catalog-widget.mjs), the only resource; with the flag unset
 * there is no resource and no UI metadata. Annotations are hints, not authorization: the
 * request guards below are what bound the endpoint.
 *
 * Guards, in order: method (POST only), credentials (any Authorization or
 * Cookie header is refused, never consumed), Origin (must be absent or the
 * site's own), rate limit, declared and actual body size. A refusal is
 * logged path/status only via apiErrorLog; with ACADEMY_MCP_REQUEST_LOG=on, a
 * request that passed them writes
 * one `mcp_request` line per message (server/academy/mcp-request-log.mjs) with
 * the client `anonymous`, the method, tool or view name and the outcome.
 * JSON-RPC arguments are never logged.
 */
import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import * as z from "zod";
import { COURSE_ID_PATTERN } from "./catalog.mjs";
import { MOCK_ON_WEBSITE, ok, readOnlyTool, typedError } from "./mcp-result.mjs";
import { CATALOG_APP_URI, registerCatalogWidget } from "./catalog-widget.mjs";
import { registerCatalogBrandedWidget } from "./catalog-branded-widget.mjs";
import { originAllowed } from "../middleware/origin.mjs";
import { hostIsLoopback, readBounded, MAX_BODY_BYTES } from "./mcp-guards.mjs";
import { createModernMcp, isModernRequest } from "./mcp-protocol.mjs";
import { rateLimit } from "../middleware/rate-limit.mjs";
import { apiErrorLog } from "../middleware/request-log.mjs";
import { isRequestLogEnabled, withMcpRequestLog } from "./mcp-request-log.mjs";

export { originAllowed, MAX_BODY_BYTES };

export const MCP_PATH = "/mcp";
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 60;

const catalogInput = z.object({}).strict();
const courseInput = z.object({ courseId: z.string().min(1).max(64).regex(COURSE_ID_PATTERN) }).strict();

/**
 * The two public catalogue tools, shared by both transports: the anonymous /mcp
 * server below and the personal one (server/academy/mcp-me.mjs), which serves a
 * superset of it.
 *
 * @param {McpServer} server
 * @param {ReturnType<import("./catalog.mjs").loadAcademyCatalog>} catalog
 * @param {{ appUri?: string }} [options] a view to link both tools to; the
 *   personal transport passes none
 */
export function registerCatalogTools(server, catalog, { appUri } = {}) {
  const view = appUri ? { _meta: { ui: { resourceUri: appUri } } } : {};
  server.registerTool(
    "academy_catalog",
    {
      title: "List courses",
      description: "List the available practice courses with their published question counts.",
      inputSchema: catalogInput,
      annotations: readOnlyTool("List courses"),
      ...view,
    },
    async () => ok(catalog.listCourses()),
  );
  server.registerTool(
    "academy_course",
    {
      title: "Describe a course",
      description:
        "Describe one course: its domains, their weights and published question counts, and mock exam size. " +
        MOCK_ON_WEBSITE,
      inputSchema: courseInput,
      annotations: readOnlyTool("Describe a course"),
      ...view,
    },
    async ({ courseId }) => {
      const course = catalog.getCourse(courseId);
      return course ? ok(course) : typedError("not_found");
    },
  );
}

/**
 * @param {ReturnType<import("./catalog.mjs").loadAcademyCatalog>} catalog
 * @param {import("./mcp-protocol.mjs").AcademyMcpServerClass} [Server] the SDK class of the request's era
 * @param {{ apps?: boolean }} [options]
 */
export function createAcademyMcpServer(catalog, Server = McpServer, { apps = false } = {}) {
  const server = new Server({ name: "mctl-academy", version: "0.1.0" });
  if (apps) registerCatalogWidget(server);
  if (apps) registerCatalogBrandedWidget(server);
  registerCatalogTools(server, catalog, { appUri: apps ? CATALOG_APP_URI : undefined });
  return server;
}

function reject(c, status, code, headers = {}) {
  for (const [k, v] of Object.entries(headers)) c.header(k, v);
  return c.json({ error: code }, status);
}

/**
 * @param {ReturnType<import("./catalog.mjs").loadAcademyCatalog>} catalog
 * @param {{ apps?: boolean, requestLog?: boolean, rateMax?: number, rateWindowMs?: number,
 *   expectedOrigin?: () => string | undefined }} [options]
 */
export function createMcpRouter(catalog, options = {}) {
  const apps = options.apps === true;
  const requestLog = options.requestLog === true;
  const modern = createModernMcp((Server) => createAcademyMcpServer(catalog, Server, { apps }));
  const router = new Hono();
  const limiter = rateLimit({
    windowMs: options.rateWindowMs ?? RATE_WINDOW_MS,
    max: options.rateMax ?? RATE_MAX,
    store: new Map(),
  });

  router.use("*", apiErrorLog());

  router.all("*", async (c) => {
    const started = performance.now();
    // Only the exact endpoint. The router is mounted at /mcp, so without this
    // /mcp/me (the personal transport, off until its own GO) and any other
    // sub-path would be answered by the anonymous catalog. With the personal
    // router mounted first it never reaches here; with it off this is a 404.
    if (c.req.path !== MCP_PATH && c.req.path !== `${MCP_PATH}/`) return reject(c, 404, "not_found");
    if (c.req.method !== "POST") return reject(c, 405, "method_not_allowed", { Allow: "POST" });

    // A bearer token or cookie is a claim to an identity this endpoint does
    // not have. It is refused, not ignored, so nothing can come to depend on it.
    if (c.req.header("authorization") !== undefined || c.req.header("cookie") !== undefined) {
      return reject(c, 400, "credentials_not_accepted");
    }

    // DNS-rebinding defence: browsers send Origin on every non-GET/HEAD
    // request, same-origin ones included, so a rebound page cannot omit it.
    // An absent Origin therefore means a non-browser client, which the
    // transport allows. Without a configured base URL the Host header is
    // attacker-controlled too, so it must also be loopback.
    const origin = c.req.header("origin");
    const configured = options.expectedOrigin?.() || process.env.PUBLIC_BASE_URL;
    if (
      (origin !== undefined && !originAllowed(origin, configured)) ||
      (!configured && !hostIsLoopback(c.req.header("host")))
    ) {
      return reject(c, 403, "origin_not_allowed");
    }

    let limited = false;
    const verdict = await limiter(c, async () => {
      limited = true;
    });
    if (!limited) return verdict;

    const text = await readBounded(c.req.raw, MAX_BODY_BYTES);
    if (text === null) return reject(c, 413, "request_too_large");
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return reject(c, 400, "invalid_json");
    }

    const handle = async () => {
      if (await isModernRequest(c.req.raw, body)) return modern(c.req.raw, { parsedBody: body });

      const server = createAcademyMcpServer(catalog, McpServer, { apps });
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
        maxRequestBodySize: MAX_BODY_BYTES,
      });
      await server.connect(transport);
      try {
        return await transport.handleRequest(c.req.raw, { parsedBody: body });
      } finally {
        await transport.close();
      }
    };
    if (!requestLog) return handle();
    return withMcpRequestLog({ endpoint: MCP_PATH, client: "anonymous", body, started }, handle);
  });

  return router;
}

/**
 * Mounts the adapter on `app` when ACADEMY_MCP is exactly "on". Returns
 * whether it mounted. Call before the static/SPA fallback.
 *
 * @param {Hono} app
 * @param {() => ReturnType<import("./catalog.mjs").loadAcademyCatalog>} loadCatalog
 * @param {Record<string, string | undefined>} [env]
 */
export function mountAcademyMcp(app, loadCatalog, env = process.env) {
  const apps = env.ACADEMY_MCP_APPS === "on";
  if (env.ACADEMY_MCP !== "on") {
    // A view without its endpoint is a configuration mistake, not a no-op.
    if (apps) throw new Error("ACADEMY_MCP_APPS=on requires ACADEMY_MCP=on");
    return false;
  }
  app.route(MCP_PATH, createMcpRouter(loadCatalog(), { apps, requestLog: isRequestLogEnabled(env) }));
  return true;
}
