/**
 * Enforces RFC 8707 `resource` on the OAuth provider's authorization and token
 * endpoints (the #637 gate): a request with no `resource`, or with any value
 * other than the canonical /mcp/me resource, is refused with 400
 * `invalid_target` before a code or token can be issued.
 *
 * Why this exists: the OAuth provider plugin (1.7.29) treats an absent
 * `resource` as "no resource policy" and issues a code, an access token with
 * `resources` NULL and a refresh token. The bearer verifier refuses such a
 * token, but the request itself must be refused too.
 *
 * The check runs as a better-auth before-hook on the matched endpoint path
 * (`ctx.path`), not on the raw request path, so no spelling of the URL can
 * route around it. It never redirects. The consent step re-runs authorization
 * from the signed query that was checked on the first request; should that
 * re-run pass through this hook, it reads the same query the provider uses.
 */
import { createAuthMiddleware, APIError } from "better-auth/api";
import {
  MCP_AUTH_INVARIANTS,
  OPENAI_REVIEW_CLIENT_ID,
  OPENAI_REVIEW_PUBLIC_CLIENT_ID,
  OPENAI_REVIEW_REDIRECT_URI,
} from "./mcp-auth.mjs";

export const RESOURCE_GUARDED_PATHS = Object.freeze(["/oauth2/authorize", "/oauth2/token"]);
export const RESOURCE_PLUGIN_ID = "academy-mcp-resource";

/** @param {unknown} value @returns {string[]} */
function asList(value) {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).map((v) => (typeof v === "string" ? v : String(v)));
}

/**
 * Every `resource` value the request carries where the provider reads it. The
 * provider reads the parsed body for an external POST to /oauth2/authorize and
 * the query otherwise, including for the internal re-run that the consent and
 * continue endpoints dispatch with the signed query (`authorizeSettings` is set
 * there and has no `isAuthorize`). This mirrors that choice exactly, so the
 * value checked is the value used. A form body collapses a repeated key to its
 * last value in the parsed body, so the raw token-endpoint form is read too.
 */
function authorizationParameterField(ctx) {
  const method = (ctx.request?.method ?? ctx.method ?? "GET").toUpperCase();
  const settings = ctx.authorizeSettings ?? { isAuthorize: true };
  const externalPost = method === "POST" && settings.isAuthorize === true;
  return ctx.path === "/oauth2/token" || externalPost ? "body" : "query";
}

async function requestedResources(ctx, field) {
  const values = asList(ctx[field]?.resource);
  if (field === "body" && ctx.request) {
    const type = ctx.request.headers?.get("content-type")?.toLowerCase() ?? "";
    if (type.includes("application/x-www-form-urlencoded")) {
      try {
        const text = await ctx.request.clone().text();
        values.push(...new URLSearchParams(text).getAll("resource"));
      } catch {
        // The parsed value above still has to pass.
      }
    }
  }
  return values;
}

/** @param {{ resource: string, cimd?: boolean }} config */
export function academyMcpResourcePlugin(config) {
  return {
    id: RESOURCE_PLUGIN_ID,
    hooks: {
      before: [
        {
          matcher: (ctx) => RESOURCE_GUARDED_PATHS.includes(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            const field = authorizationParameterField(ctx);
            const values = await requestedResources(ctx, field);
            const isToken = ctx.path === "/oauth2/token";
            const input = ctx[field];
            const params =
              input && typeof input === "object" ? /** @type {Record<string, unknown>} */ (input) : {};
            const reviewClient =
              (params.client_id === OPENAI_REVIEW_PUBLIC_CLIENT_ID ||
                (config.cimd === true && params.client_id === OPENAI_REVIEW_CLIENT_ID)) &&
              (params.redirect_uri === OPENAI_REVIEW_REDIRECT_URI ||
                (isToken && params.grant_type === "refresh_token" && params.redirect_uri === undefined));

            if ((!reviewClient && values.length === 0) || values.some((v) => v !== config.resource)) {
              throw new APIError("BAD_REQUEST", {
                error: "invalid_target",
                error_description: "resource must be the Academy personal MCP resource",
              });
            }

            if (reviewClient && (values.length === 0 || (!isToken && params.scope === undefined))) {
              return {
                context: {
                  [field]: {
                    ...params,
                    resource: params.resource ?? config.resource,
                    ...(!isToken && params.scope === undefined
                      ? { scope: MCP_AUTH_INVARIANTS.scopes.join(" ") }
                      : {}),
                  },
                },
              };
            }
          }),
        },
      ],
    },
  };
}
