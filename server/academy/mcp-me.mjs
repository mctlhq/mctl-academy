/**
 * Personal (OAuth-protected) MCP transport, /mcp/me (W1b task 8).
 *
 * Mounted only when ACADEMY_MCP_AUTH is on and its config validated; otherwise
 * nothing here is registered and every route behaves as before. It shares the
 * method, Origin and body-size guards of the anonymous /mcp adapter and adds a
 * bearer check (server/academy/bearer.mjs). Identity is taken only from the
 * token row and reaches the transport only as `authInfo.extra.userId`; the
 * Authorization header is stripped from the request handed to the SDK and
 * `authInfo.token` is a placeholder, so no tool can read the bearer.
 *
 * Production code registers the two public catalogue tools of /mcp
 * (server/academy/mcp.mjs) and `academy_get_progress`
 * (server/academy/progress-tool.mjs), plus the static view resource of the
 * latter (server/academy/progress-widget.mjs) and, with
 * ACADEMY_MCP_DASHBOARD=on, the dashboard views: 1.0.0
 * (server/academy/dashboard-widget.mjs), kept for hosts that cached it, and
 * 1.0.1 (server/academy/dashboard-fallback-widget.mjs), kept likewise, and
 * 1.0.2, the one it then links (server/academy/dashboard-compact-widget.mjs);
 * with ACADEMY_MCP_STUDY_PLAN=on as
 * well the versions of that view with the study plan: 1.1.0
 * (server/academy/dashboard-plan-widget.mjs), kept for hosts that cached it,
 * and 1.1.1, the one it then links (server/academy/dashboard-plan-compact-widget.mjs); `registerTools` is a test
 * override that replaces all of it. Everything here needs the bearer, the
 * catalogue tools too.
 *
 * Both protocol eras are served (server/academy/mcp-protocol.mjs). Every check
 * above runs before the era is looked at, and both SDKs receive the same
 * stripped request and the same `authInfo`.
 *
 * Logging is apiErrorLog (method, path, status, error code) for every refusal,
 * and, only with ACADEMY_MCP_REQUEST_LOG=on, one `mcp_request` line per
 * JSON-RPC message that passed every check
 * (server/academy/mcp-request-log.mjs): the client as a trusted CIMD URL or
 * `registered`, method, tool or view name and outcome, never a user id, token
 * or argument.
 */
import { Hono } from "hono";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { originAllowed } from "../middleware/origin.mjs";
import { rateLimit } from "../middleware/rate-limit.mjs";
import { apiErrorLog } from "../middleware/request-log.mjs";
import { hostIsLoopback, readBounded, MAX_BODY_BYTES } from "./mcp-guards.mjs";
import { createModernMcp, isModernRequest } from "./mcp-protocol.mjs";
import { extractBearer, bodyCarriesToken } from "./bearer.mjs";
import { MCP_AUTH_INVARIANTS, MCP_ME_PATH } from "./mcp-auth.mjs";
import { registerCatalogTools } from "./mcp.mjs";
import { clientLabel, withMcpRequestLog } from "./mcp-request-log.mjs";
import { registerProgressTool, createIndexWarnThrottle } from "./progress-tool.mjs";
import { registerProgressWidget } from "./progress-widget.mjs";
import { registerDashboardWidget } from "./dashboard-widget.mjs";
import { readDashboardFallbackView, registerDashboardFallbackWidget } from "./dashboard-fallback-widget.mjs";
import { readDashboardCompactView, registerDashboardCompactWidget } from "./dashboard-compact-widget.mjs";
import { readStudyPlanView, registerStudyPlanWidget } from "./dashboard-plan-widget.mjs";
import {
  readStudyPlanCompactView,
  registerStudyPlanCompactWidget,
} from "./dashboard-plan-compact-widget.mjs";

/** RFC 6749 section 3.3: scope-token = 1*( %x21 / %x23-5B / %x5D-7E ). */
const SCOPE_TOKEN = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

/**
 * The WWW-Authenticate value. RFC 6750 section 3: no error code when the
 * request carried no credentials. `scope` names offline_access too, because
 * clients treat the challenge scope as authoritative and 1.7.29 issues a
 * refresh token only for offline_access (owner decision, #650).
 *
 * @param {{ publicBaseUrl: string }} config
 * @param {"invalid_token" | "insufficient_scope"} [error]
 * @param {readonly string[]} [scopes] the scope list of an `insufficient_scope` challenge; the baseline when absent.
 *   Only the practice pilot's step-up passes one (server/academy/session/mcp-tools.mjs, `challengeFor`), and part of
 *   it is read from the stored consent, so only RFC 6749 scope-tokens are kept: a quote, a backslash, a space or a
 *   control character would break the quoted header parameter.
 */
export function challenge(config, error, scopes = MCP_AUTH_INVARIANTS.scopes) {
  const scope = scopes.filter((s) => typeof s === "string" && SCOPE_TOKEN.test(s)).join(" ");
  const resourceMetadata = `${config.publicBaseUrl}${MCP_AUTH_INVARIANTS.prmPath}`;
  if (error === "insufficient_scope") {
    return `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadata}"`;
  }
  return `Bearer resource_metadata="${resourceMetadata}", scope="${scope}"${error ? `, error="${error}"` : ""}`;
}

/**
 * RFC 9728 document for /mcp/me. Built locally: the plugin's own helper adds
 * dpop_signing_alg_values_supported, which /mcp/me does not honour.
 *
 * @param {{ config: { resource: string }, issuer: string }} input
 */
export function protectedResourceMetadata({ config, issuer }) {
  return {
    resource: config.resource,
    authorization_servers: [issuer],
    scopes_supported: [...MCP_AUTH_INVARIANTS.scopes],
    bearer_methods_supported: ["header"],
  };
}

function reject(c, status, code, headers = {}) {
  for (const [k, v] of Object.entries(headers)) c.header(k, v);
  return c.json({ error: code }, status);
}

/** The request handed to the SDK: same method, URL and headers minus Authorization, no body. */
function stripped(request) {
  const headers = new Headers(request.headers);
  headers.delete("authorization");
  return new Request(request.url, { method: request.method, headers });
}

/**
 * @param {object} deps
 * @param {{ verify: (token: string) => Promise<any> }} deps.verifier
 * @param {{ publicBaseUrl: string, resource: string }} deps.config
 * @param {(server: McpServer) => void} [deps.registerTools] test seam; unset in production
 * @param {{ ipMax?: number, tokenMax?: number, windowMs?: number }} [deps.limits]
 * @param {() => string | undefined} [deps.expectedOrigin]
 * @param {boolean} [deps.requestLog] one mcp_request line per message (ACADEMY_MCP_REQUEST_LOG)
 * @param {{ resolve: (authInfo: any) => Promise<boolean>, writes: (authInfo: any) => boolean,
 *   voice?: (authInfo: any) => boolean,
 *   register: (server: McpServer, options: { writes: boolean, voice?: boolean }) => void,
 *   challengeFor: (authInfo: any, body: any, started: number) => Promise<string[] | null> }} [deps.practice]
 *   the practice session tools (issue #746). Only a request for which `resolve` answers true gets them; every other
 *   request is served by a server built exactly as it was without this dependency. For a request that does get them,
 *   `writes` says whether the write tools are among them (the write phase is in effect), `voice` whether
 *   academy_submit_answer is the model's too (a learner listed for voice answers, #971), and `challengeFor` decides
 *   the step-up: a scope list is answered with HTTP 403 `insufficient_scope` before any SDK sees the request.
 */
export function createPersonalMcpRouter({
  verifier,
  config,
  registerTools,
  limits = {},
  expectedOrigin,
  requestLog = false,
  practice,
}) {
  /**
   * @param {import("./mcp-protocol.mjs").AcademyMcpServerClass} Server
   * @param {"none" | "read" | "write" | "voice"} tools the practice tools it has: none, the read tools, read and write,
   *   or read and write with academy_submit_answer visible to the model too (a learner listed for voice answers, #971)
   */
  const buildServer = (Server, tools) => {
    const server = new Server(
      { name: "mctl-academy-personal", version: "0.1.0" },
      { capabilities: { tools: {} } },
    );
    registerTools?.(server);
    if (tools !== "none") {
      practice?.register(server, {
        writes: tools === "write" || tools === "voice",
        voice: tools === "voice",
      });
    }
    return server;
  };
  // Four builders, made once here and picked per request after the bearer check.
  const modern = {
    none: createModernMcp((Server) => buildServer(Server, "none")),
    read: createModernMcp((Server) => buildServer(Server, "read")),
    write: createModernMcp((Server) => buildServer(Server, "write")),
    voice: createModernMcp((Server) => buildServer(Server, "voice")),
  };

  const inv = MCP_AUTH_INVARIANTS;
  /** @type {Hono<{ Variables: { mcpTokenRowId: string } }>} */
  const router = new Hono();
  const windowMs = limits.windowMs ?? inv.rateWindowMs;
  const ipLimiter = rateLimit({ windowMs, max: limits.ipMax ?? inv.meRateMax, store: new Map() });
  const tokenLimiter = rateLimit({
    windowMs,
    max: limits.tokenMax ?? inv.meTokenRateMax,
    store: new Map(),
    keyOf: (c) => c.get("mcpTokenRowId"),
    bucketLabel: "a per-token bucket",
  });

  router.use("*", apiErrorLog());

  router.all("*", async (c) => {
    const started = performance.now();
    if (c.req.method !== "POST") return reject(c, 405, "method_not_allowed", { Allow: "POST" });

    // The resource authenticates with a bearer only; a cookie is refused.
    if (c.req.header("cookie") !== undefined) return reject(c, 400, "credentials_not_accepted");

    const origin = c.req.header("origin");
    const configured = expectedOrigin?.() || config.publicBaseUrl;
    if (
      (origin !== undefined && !originAllowed(origin, configured)) ||
      (!configured && !hostIsLoopback(c.req.header("host")))
    ) {
      return reject(c, 403, "origin_not_allowed");
    }

    // Before any database read.
    let passed = false;
    const verdict = await ipLimiter(c, async () => {
      passed = true;
    });
    if (!passed) return verdict;

    const bearer = extractBearer(c.req.raw);
    if ("missing" in bearer) return reject(c, 401, "unauthorized", { "WWW-Authenticate": challenge(config) });
    if ("invalid" in bearer) {
      return reject(c, 401, "invalid_token", { "WWW-Authenticate": challenge(config, "invalid_token") });
    }

    const text = await readBounded(c.req.raw, MAX_BODY_BYTES);
    if (text === null) return reject(c, 413, "request_too_large");
    // A form-encoded body is a second place for a token (RFC 6750 section 2.2):
    // refused as such before it is parsed, and a JSON `access_token` member
    // after.
    const contentType = c.req.header("content-type") ?? null;
    const tokenInBody = () =>
      reject(c, 401, "invalid_token", { "WWW-Authenticate": challenge(config, "invalid_token") });
    if (bodyCarriesToken(contentType, null)) return tokenInBody();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      return reject(c, 400, "invalid_json");
    }
    if (bodyCarriesToken(contentType, body)) return tokenInBody();

    const result = await verifier.verify(bearer.token);
    if (!result.ok) {
      return reject(c, result.status, result.error, {
        "WWW-Authenticate": challenge(config, result.error),
      });
    }

    // Keyed by the access-token row id, never by the token value.
    c.set("mcpTokenRowId", result.rowId);
    passed = false;
    const tokenVerdict = await tokenLimiter(c, async () => {
      passed = true;
    });
    if (!passed) return tokenVerdict;

    // Decided once per request, after the token is known and before any server is built.
    const withPractice =
      practice !== undefined && (await practice.resolve(result.authInfo).catch(() => false));
    if (withPractice) {
      /** @type {string[] | null} */
      let stepUp;
      try {
        stepUp = await practice.challengeFor(result.authInfo, body, started);
      } catch {
        // The consent could not be read: a failure, never a challenge and never a pass.
        return reject(c, 503, "temporarily_unavailable");
      }
      if (stepUp !== null) {
        return reject(c, 403, "insufficient_scope", {
          "WWW-Authenticate": challenge(config, "insufficient_scope", stepUp),
        });
      }
    }

    /** @type {"none" | "read" | "write" | "voice"} */
    const tools = !withPractice
      ? "none"
      : !practice.writes(result.authInfo)
        ? "read"
        : practice.voice?.(result.authInfo) === true
          ? "voice"
          : "write";
    // A write reads the token row again in its own transaction (R19): the row's id, never the token, goes with the
    // identity of a request that gets the practice tools, and of no other.
    const authInfo = withPractice
      ? { ...result.authInfo, extra: { ...result.authInfo.extra, tokenRowId: result.rowId } }
      : result.authInfo;

    // The classification reads the headers of the stripped request and the
    // parsed body, so the bearer reaches neither SDK.
    const forwarded = stripped(c.req.raw);
    const handle = async () => {
      if (await isModernRequest(forwarded, body)) {
        return modern[tools](forwarded, { parsedBody: body, authInfo });
      }

      const server = buildServer(McpServer, tools);
      const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
        maxRequestBodySize: MAX_BODY_BYTES,
      });
      await server.connect(transport);
      try {
        return await transport.handleRequest(forwarded, {
          parsedBody: body,
          authInfo,
        });
      } finally {
        await transport.close();
      }
    };
    if (!requestLog) return handle();
    const client = clientLabel(result.authInfo.clientId);
    return withMcpRequestLog({ endpoint: MCP_ME_PATH, client, body, started }, handle);
  });

  return router;
}

/**
 * Mounts the PRM, the RFC 8414 AS metadata and the /mcp/me router, in that
 * order of concern, when `deps.config` is set; does nothing otherwise. Call
 * before mountAcademyMcp so /mcp/me is matched before the anonymous router.
 *
 * @param {Hono} app
 * @param {object} deps
 * @param {ReturnType<import("./mcp-auth.mjs").readMcpAuthConfig>["config"]} deps.config
 * @param {{ verify: (token: string) => Promise<any> }} deps.verifier
 * @param {() => Promise<Record<string, any>>} deps.asServerMetadata
 * @param {ReturnType<import("./catalog.mjs").loadAcademyCatalog>} [deps.catalog]
 * @param {(userId: string, questionIds: string[]) => Promise<any>} [deps.getUserLatestAttemptsIn]
 * @param {() => Promise<string>} [deps.attemptsIndexState] guard for the attempts index (#674); omitted means no guard
 * @param {() => number} [deps.now] clock for the warning throttle; test seam
 * @param {(server: McpServer) => void} [deps.registerTools] test override
 * @param {boolean} [deps.dashboard] serve and link the dashboard view (ACADEMY_MCP_DASHBOARD)
 * @param {boolean} [deps.plan] with `dashboard`, serve and link the view with the study plan and send
 *   the plan (ACADEMY_MCP_STUDY_PLAN); nothing without it
 * @param {{ ipMax?: number, tokenMax?: number, windowMs?: number }} [deps.limits]
 * @param {boolean} [deps.requestLog] one mcp_request line per message (ACADEMY_MCP_REQUEST_LOG)
 * @param {Parameters<typeof createPersonalMcpRouter>[0]["practice"]} [deps.practice] the practice session tools
 * @returns {boolean} whether anything was mounted
 */
export function mountPersonalMcp(app, deps) {
  if (!deps.config) return false;
  const { config, verifier, asServerMetadata } = deps;
  const { catalog, getUserLatestAttemptsIn } = deps;
  if (!deps.registerTools && (!catalog || typeof getUserLatestAttemptsIn !== "function")) {
    throw new Error("mountPersonalMcp: a catalogue and an attempt reader are required");
  }
  // One throttle for the life of the mount: registerTools runs once per request.
  const indexWarnThrottle = createIndexWarnThrottle(deps.now);
  const fallbackView = deps.dashboard ? readDashboardFallbackView() : undefined;
  const compactView = deps.dashboard ? readDashboardCompactView() : undefined;
  const planView = deps.dashboard && deps.plan ? readStudyPlanView() : undefined;
  const planCompactView = deps.dashboard && deps.plan ? readStudyPlanCompactView() : undefined;
  const registerTools =
    deps.registerTools ??
    ((server) => {
      registerCatalogTools(server, catalog);
      registerProgressWidget(server);
      if (deps.dashboard) registerDashboardWidget(server);
      if (fallbackView !== undefined) registerDashboardFallbackWidget(server, fallbackView);
      if (compactView !== undefined) registerDashboardCompactWidget(server, compactView);
      if (planView !== undefined) registerStudyPlanWidget(server, planView);
      if (planCompactView !== undefined) registerStudyPlanCompactWidget(server, planCompactView);
      registerProgressTool(server, {
        catalog,
        getUserLatestAttemptsIn,
        attemptsIndexState: deps.attemptsIndexState,
        indexWarnThrottle,
        dashboard: deps.dashboard,
        plan: deps.plan,
      });
    });
  const json = (c, doc) => {
    c.header("Cache-Control", "public, max-age=300");
    return c.json(doc);
  };
  app.get(MCP_AUTH_INVARIANTS.prmPath, async (c) => {
    const { issuer } = await asServerMetadata();
    return json(c, protectedResourceMetadata({ config, issuer }));
  });
  app.get(MCP_AUTH_INVARIANTS.asMetadataPath, async (c) => json(c, await asServerMetadata()));
  app.route(
    MCP_ME_PATH,
    createPersonalMcpRouter({
      verifier,
      config,
      registerTools,
      limits: deps.limits,
      requestLog: deps.requestLog === true,
      ...(deps.practice ? { practice: deps.practice } : {}),
    }),
  );
  return true;
}
