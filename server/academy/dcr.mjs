/**
 * Dynamic Client Registration (RFC 7591) for the personal endpoint, behind
 * ACADEMY_MCP_DCR=on. For hosts that only register dynamically (Cursor, Gemini
 * custom connectors, Notion, Rayrun, the mcp.mctl.ai portal). Unauthenticated
 * registration is allowed, so everything a registration may ask for is fixed
 * here: a public PKCE client, the one resource, the server's scopes, and redirect
 * URIs on `DCR_REDIRECT_ALLOWLIST` or on loopback.
 *
 * A dynamic client is recognised by its id alone: `generateClientId` gives it
 * the `dcr_` prefix, which neither an operator id (`CLIENT_ID_RE`, no
 * underscore) nor a CIMD id (an https URL) can carry, and migration
 * 1756100000000 holds that class to a public client without discovery. With the
 * flag off the bearer check refuses its tokens and the guard below refuses it at
 * authorize, token and revoke, so turning the flag off cuts such clients off at
 * once, as for CIMD.
 */
import { randomBytes } from "node:crypto";
import { MCP_AUTH_INVARIANTS } from "./mcp-auth.mjs";
import { MAX_REDIRECT_URIS, MAX_URI_LENGTH } from "./oauth-client-policy.mjs";

export const DCR_CLIENT_ID_PREFIX = "dcr_";
const DCR_CLIENT_ID_RE = /^dcr_[A-Za-z0-9_-]{32}$/;

/** 24 random bytes, base64url: 32 characters after the prefix. */
export function generateDcrClientId() {
  return DCR_CLIENT_ID_PREFIX + randomBytes(24).toString("base64url");
}

/** Prefix test, deliberately loose: any id in the class is cut off when the flag is off. */
export function isDcrClientId(value) {
  return typeof value === "string" && value.startsWith(DCR_CLIENT_ID_PREFIX);
}

/** The exact shape this server issues; used where an operator names a client. */
export function isIssuedDcrClientId(value) {
  return typeof value === "string" && DCR_CLIENT_ID_RE.test(value);
}

/**
 * Redirect URIs a dynamic client may register. An entry is an exact URI, or a
 * prefix when it ends in `*` (the semantics of mctl-api's
 * OAUTH_ALLOWED_REDIRECT_URIS). Added only by a reviewed PR; the owner chose
 * these hosts on 2026-12-06.
 *
 * Left out: the Cloudflare dashboard portal callback, because it carries the
 * account id and this repository is public.
 */
export const DCR_REDIRECT_ALLOWLIST = Object.freeze([
  // Cursor: the hosted agent callback and the desktop app's private-use scheme.
  "https://www.cursor.com/agents/mcp/oauth/callback",
  "cursor://anysphere.cursor-mcp/oauth/callback",
  // Gemini and other Google custom connectors, scoped to the per-user path.
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-*",
  "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-*",
  "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-*",
  "https://oauth-redirect-sandbox.googleusercontent.com/a/user_bound_custom-mcp-*",
  "https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-*",
  "https://oauth-redirect-test.googleusercontent.com/a/user_bound_custom-mcp-*",
  // Notion and Rayrun: host-wide, as on tg.mctl.ai and alice, because their
  // exact callbacks were never recorded. Accepted registrations are logged so
  // these can be narrowed to the observed path.
  "https://app.notion.com/*",
  "https://ray.run/*",
  // The mcp.mctl.ai portal.
  "https://mcp.mctl.ai/servers-callback",
]);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f\s]/;
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** @param {unknown} uri @returns {boolean} */
export function isAllowedDcrRedirectUri(uri, allowlist = DCR_REDIRECT_ALLOWLIST) {
  if (typeof uri !== "string" || uri === "" || uri.length > MAX_URI_LENGTH) return false;
  if (CONTROL_RE.test(uri) || uri.includes("#")) return false;
  let url;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  // Loopback (RFC 8252 7.3): a native client on the user's own machine, with an
  // explicit port and a path. Claude Code and MCP Inspector register this way.
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
    return url.port !== "" && url.pathname !== "/" && !url.search && url.href === uri;
  }
  for (const entry of allowlist) {
    if (entry.endsWith("*")) {
      const prefix = entry.slice(0, -1);
      // The prefix must survive normalisation unchanged, so "../" cannot climb
      // out of it and a different spelling of the host cannot match.
      if (uri.startsWith(prefix) && url.href === uri && !url.pathname.includes("/..")) return true;
    } else if (uri === entry) {
      return true;
    }
  }
  return false;
}

const ALLOWED_GRANTS = new Set(["authorization_code", "refresh_token"]);
const FORBIDDEN_FIELDS = [
  "client_secret",
  "client_secret_expires_at",
  "jwks",
  "jwks_uri",
  "contacts",
  "software_statement",
  "backchannel_logout_uri",
  "post_logout_redirect_uris",
  "resources",
  "subject_type",
  "require_pkce",
  "skip_consent",
];

/**
 * Policy for one registration body. Returns null when it may be passed to the
 * provider, or `{ error, description }` for a 400.
 * @param {unknown} body
 * @returns {null | { error: "invalid_client_metadata" | "invalid_redirect_uri" | "invalid_scope", description: string }}
 */
export function checkDcrRegistration(body) {
  const bad = (description) => ({ error: /** @type {const} */ ("invalid_client_metadata"), description });
  if (!body || typeof body !== "object" || Array.isArray(body)) return bad("body must be a JSON object");
  const b = /** @type {Record<string, unknown>} */ (body);
  // RFC 7591 defaults an absent method to client_secret_basic; this server issues no secrets.
  if (b.token_endpoint_auth_method !== "none") {
    return bad("token_endpoint_auth_method must be none: only public PKCE clients may register");
  }
  for (const f of FORBIDDEN_FIELDS) {
    // contacts too, even []: oauthClient_contacts_absent allows [] only on a discovered client.
    if (b[f] !== undefined) {
      return bad(`${f} is not accepted`);
    }
  }
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1) {
    return { error: "invalid_redirect_uri", description: "at least one redirect URI is required" };
  }
  if (uris.length > MAX_REDIRECT_URIS) {
    return {
      error: "invalid_redirect_uri",
      description: `at most ${MAX_REDIRECT_URIS} redirect URIs are allowed`,
    };
  }
  for (const u of uris) {
    if (!isAllowedDcrRedirectUri(u)) {
      return {
        error: "invalid_redirect_uri",
        description: "redirect URI is not allowed for dynamic registration",
      };
    }
  }
  if (b.grant_types !== undefined) {
    if (!Array.isArray(b.grant_types) || b.grant_types.some((g) => !ALLOWED_GRANTS.has(g))) {
      return bad("grant_types may only be authorization_code and refresh_token");
    }
  }
  if (b.response_types !== undefined) {
    if (!Array.isArray(b.response_types) || b.response_types.some((r) => r !== "code")) {
      return bad("response_types may only be code");
    }
  }
  if (b.scope !== undefined) {
    if (typeof b.scope !== "string") return bad("scope must be a string");
    const allowed = new Set(MCP_AUTH_INVARIANTS.scopes);
    if (b.scope.split(" ").some((s) => s !== "" && !allowed.has(s))) {
      return { error: "invalid_scope", description: "scope is not offered by this server" };
    }
  }
  for (const f of [
    "client_name",
    "client_uri",
    "logo_uri",
    "tos_uri",
    "policy_uri",
    "software_id",
    "software_version",
  ]) {
    const v = b[f];
    if (v !== undefined && (typeof v !== "string" || v.length > MAX_URI_LENGTH || CONTROL_CHAR_RE.test(v))) {
      return bad(`${f} must be a string of at most ${MAX_URI_LENGTH} characters`);
    }
  }
  return null;
}

/** Where a request names its client: the parsed body for POST token and revoke, the query otherwise. */
function requestClientIds(ctx) {
  const ids = [];
  for (const src of [ctx.query, ctx.body]) {
    const v = src && typeof src === "object" ? src.client_id : undefined;
    if (Array.isArray(v)) ids.push(...v);
    else if (v !== undefined) ids.push(v);
  }
  return ids.map((v) => (typeof v === "string" ? v : String(v)));
}

export const DCR_GUARDED_PATHS = Object.freeze([
  "/oauth2/authorize",
  "/oauth2/token",
  "/oauth2/revoke",
  "/oauth2/consent",
  "/oauth2/continue",
]);
export const DCR_PLUGIN_ID = "academy-mcp-dcr";

/**
 * Registered whenever the provider is. With DCR on it holds every registration
 * to `checkDcrRegistration`; with DCR off it refuses any request that names a
 * dynamic client. The library is passed in, so this file keeps no better-auth
 * import of its own beyond the shared helpers.
 *
 * @param {{ dcr?: boolean }} config
 * @param {{ createAuthMiddleware: any, APIError: any, log?: (line: string) => void }} lib
 */
export function academyDcrPlugin(config, { createAuthMiddleware, APIError, log = console.log }) {
  const before = [];
  if (config.dcr === true) {
    before.push({
      matcher: (ctx) => ctx.path === "/oauth2/register",
      handler: createAuthMiddleware(async (ctx) => {
        const problem = checkDcrRegistration(ctx.body);
        if (problem) {
          log(
            JSON.stringify({
              level: "warn",
              msg: "dcr_register_refused",
              error: problem.error,
              reason: problem.description,
            }),
          );
          throw new APIError("BAD_REQUEST", { error: problem.error, error_description: problem.description });
        }
        // Redirect URIs are allowlisted, so this line names hosts and paths of
        // vendors, never of a learner. It is how the host-wide entries are narrowed.
        log(
          JSON.stringify({
            level: "info",
            msg: "dcr_register_accepted",
            redirect_uris: ctx.body.redirect_uris,
          }),
        );
      }),
    });
  } else {
    before.push({
      matcher: (ctx) => DCR_GUARDED_PATHS.includes(ctx.path),
      handler: createAuthMiddleware(async (ctx) => {
        if (requestClientIds(ctx).some(isDcrClientId)) {
          throw new APIError("BAD_REQUEST", {
            error: "invalid_client",
            error_description: "client not found",
          });
        }
      }),
    });
  }
  return { id: DCR_PLUGIN_ID, hooks: { before } };
}
