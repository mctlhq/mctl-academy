/**
 * Local, anonymous, read-only MCP adapter (W1a of the MCP-first plan).
 *
 * Mounted by server/app.mjs only when ACADEMY_MCP=on; with the flag unset the
 * app behaves exactly as before. Stateless Streamable HTTP via the official
 * SDK (no sessions, no SSE, enableJsonResponse), one fresh server and
 * transport per request.
 *
 * Exactly two tools, academy_catalog and academy_course, both read-only and
 * both served from the in-memory projection of server/academy/catalog.mjs.
 * No resources, no prompts, no UI metadata, no database access, no outbound
 * calls, no personal data. Annotations are hints, not authorization: the
 * request guards below are what bound the endpoint.
 *
 * Guards, in order: method (POST only), credentials (any Authorization or
 * Cookie header is refused, never consumed), Origin (must be absent or the
 * site's own), rate limit, declared and actual body size. Logging is
 * path/status only via apiErrorLog; JSON-RPC params are never logged.
 */
import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import * as z from "zod";
import { COURSE_ID_PATTERN } from "./catalog.mjs";
import { rateLimit } from "../middleware/rate-limit.mjs";
import { apiErrorLog } from "../middleware/request-log.mjs";

export const MCP_PATH = "/mcp";
export const MAX_BODY_BYTES = 8 * 1024;
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 60;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const catalogInput = z.object({}).strict();
const courseInput = z.object({ courseId: z.string().min(1).max(64).regex(COURSE_ID_PATTERN) }).strict();

function ok(payload) {
  return {
    content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function typedError(code) {
  const payload = { error: { code } };
  return {
    isError: true,
    content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a browser Origin may call the adapter. With a configured base URL
 * only its origin is accepted (normalised, so a trailing slash or path in
 * PUBLIC_BASE_URL does not reject same-origin POSTs). Without one the request
 * URL is NOT a usable reference: it is built from the Host header, which a
 * DNS-rebinding page controls together with Origin. Local use therefore
 * accepts loopback origins only.
 *
 * @param {string} origin
 * @param {string | undefined} configured
 */
export function originAllowed(origin, configured) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  if (configured) {
    try {
      return origin === new URL(configured).origin;
    } catch {
      return false;
    }
  }
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && LOOPBACK_HOSTS.has(parsed.hostname);
}

/**
 * @param {ReturnType<import("./catalog.mjs").loadAcademyCatalog>} catalog
 */
export function createAcademyMcpServer(catalog) {
  const server = new McpServer({ name: "mctl-academy", version: "0.1.0" });
  server.registerTool(
    "academy_catalog",
    {
      title: "List courses",
      description: "List the available practice courses with their published question counts.",
      inputSchema: catalogInput,
      annotations: READ_ONLY,
    },
    async () => ok(catalog.listCourses()),
  );
  server.registerTool(
    "academy_course",
    {
      title: "Describe a course",
      description:
        "Describe one course: its domains, their weights and published question counts, and mock exam size.",
      inputSchema: courseInput,
      annotations: READ_ONLY,
    },
    async ({ courseId }) => {
      const course = catalog.getCourse(courseId);
      return course ? ok(course) : typedError("not_found");
    },
  );
  return server;
}

function reject(c, status, code, headers = {}) {
  for (const [k, v] of Object.entries(headers)) c.header(k, v);
  return c.json({ error: code }, status);
}

/** Reads at most `max` bytes; returns null when the body is larger. */
async function readBounded(req, max) {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * @param {ReturnType<import("./catalog.mjs").loadAcademyCatalog>} catalog
 * @param {{ rateMax?: number, rateWindowMs?: number, expectedOrigin?: () => string | undefined }} [options]
 */
export function createMcpRouter(catalog, options = {}) {
  const router = new Hono();
  const limiter = rateLimit({
    windowMs: options.rateWindowMs ?? RATE_WINDOW_MS,
    max: options.rateMax ?? RATE_MAX,
    store: new Map(),
  });

  router.use("*", apiErrorLog());

  router.all("*", async (c) => {
    if (c.req.method !== "POST") return reject(c, 405, "method_not_allowed", { Allow: "POST" });

    // A bearer token or cookie is a claim to an identity this endpoint does
    // not have. It is refused, not ignored, so nothing can come to depend on it.
    if (c.req.header("authorization") !== undefined || c.req.header("cookie") !== undefined) {
      return reject(c, 400, "credentials_not_accepted");
    }

    // DNS-rebinding defence: a browser always sends Origin on a cross-origin
    // POST. Absent means a non-browser client, which the transport allows.
    const origin = c.req.header("origin");
    if (
      origin !== undefined &&
      !originAllowed(origin, options.expectedOrigin?.() || process.env.PUBLIC_BASE_URL)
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

    const server = createAcademyMcpServer(catalog);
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
  if (env.ACADEMY_MCP !== "on") return false;
  app.route(MCP_PATH, createMcpRouter(loadCatalog()));
  return true;
}
