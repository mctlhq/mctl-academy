/**
 * Dynamic Client Registration (RFC 7591) for the personal endpoint, behind
 * ACADEMY_MCP_DCR=on. For hosts that only register dynamically (the mcp.mctl.ai
 * portal, the Cursor desktop app, Google custom connectors). Unauthenticated
 * registration is allowed, so everything a registration may ask for is fixed
 * here: a public PKCE client, the one resource, the server's scopes, and redirect
 * URIs named in advance (`matchDcrRedirectUri`).
 *
 * A dynamic client is recognised by its id alone: `generateClientId` gives it
 * the `dcr_` prefix, which neither an operator id (`CLIENT_ID_RE`, no
 * underscore) nor a CIMD id (an https URL) can carry, and migration
 * 1756100000000 holds that class to a public client without discovery. With the
 * flag off the bearer check refuses its tokens and the guard below refuses it at
 * every path of `DCR_GUARDED_PATHS`, so turning the flag off cuts such clients off at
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
 * Redirect URIs a dynamic client may register, compared as exact strings. Added
 * only by a reviewed PR; the owner limited the hosts to these on 2026-12-10.
 */
export const DCR_REDIRECT_ALLOWLIST = Object.freeze([
  // The mcp.mctl.ai portal. Its admin sign-in also registers a Cloudflare
  // dashboard callback, which carries the account id: DCR_EXTRA_REDIRECTS_VAR.
  "https://mcp.mctl.ai/servers-callback",
  // The Cursor desktop app sends all three in one registration, and one refused
  // URI refuses the whole registration.
  "http://localhost:8787/callback",
  "https://www.cursor.com/agents/mcp/oauth/callback",
  // The consent page follows no other own-scheme URL (client/src/services/oauthConsent.ts).
  "cursor://anysphere.cursor-mcp/oauth/callback",
]);

/**
 * Google custom connectors: the last path segment is an id Google assigns per
 * user, so no exact string can be listed. Everything before it is fixed, and the
 * id is one segment of plain characters. Google registers the six variants together.
 */
const GOOGLE_REDIRECT_RE =
  /^https:\/\/oauth-redirect(?:-sandbox|-test)?\.googleusercontent\.com\/[ra]\/user_bound_custom-mcp-[A-Za-z0-9_-]{1,128}$/;

/**
 * More exact redirect URIs, comma-separated, for a callback that must not be in
 * this public repository. Read only with ACADEMY_MCP_DCR=on; unset by default.
 */
export const DCR_EXTRA_REDIRECTS_VAR = "ACADEMY_MCP_DCR_REDIRECT_URIS";

/**
 * A problem names the entry by position, never by value: the value may carry an account id.
 * @param {string | undefined} value
 * @param {string} [ownOrigin] Academy's own origin: the consent page never follows an answer to it
 * @returns {{ problem?: string, uris?: readonly string[] }}
 */
export function readExtraRedirectUris(value, ownOrigin) {
  if (value === undefined || value.trim() === "") return { uris: Object.freeze([]) };
  const uris = value.split(",").map((v) => v.trim());
  if (uris.length > MAX_REDIRECT_URIS) {
    return { problem: `${DCR_EXTRA_REDIRECTS_VAR} may list at most ${MAX_REDIRECT_URIS} redirect URIs` };
  }
  const bad = uris.findIndex((uri) => !isExactHttpsCallback(uri));
  if (bad !== -1) {
    return {
      problem: `${DCR_EXTRA_REDIRECTS_VAR} entry ${bad + 1} must be one exact https: URL in its normalised form, with a path and without userinfo, query, fragment or wildcard`,
    };
  }
  const own = uris.findIndex((uri) => new URL(uri).origin === ownOrigin);
  if (own !== -1) {
    return { problem: `${DCR_EXTRA_REDIRECTS_VAR} entry ${own + 1} must not be on Academy's own origin` };
  }
  return { uris: Object.freeze(uris) };
}

/** @param {string} value */
function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

/** @param {string} uri */
function isExactHttpsCallback(uri) {
  if (uri.length > MAX_URI_LENGTH || /[*?#]/.test(uri)) return false;
  try {
    const url = new URL(uri);
    return (
      url.protocol === "https:" && url.href === uri && !url.username && !url.password && url.pathname !== "/"
    );
  } catch {
    return false;
  }
}

/**
 * Which allowlist entry admits a redirect URI, or null. The answer is safe to
 * log: it never carries a per-user Google id or a configured URI.
 * @param {unknown} uri
 * @param {readonly string[]} [extra] the URIs of DCR_EXTRA_REDIRECTS_VAR
 * @returns {string | null}
 */
export function matchDcrRedirectUri(uri, extra = []) {
  if (typeof uri !== "string") return null;
  if (DCR_REDIRECT_ALLOWLIST.includes(uri)) return uri;
  if (GOOGLE_REDIRECT_RE.test(uri)) return "google-custom-connector";
  return extra.includes(uri) ? DCR_EXTRA_REDIRECTS_VAR : null;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ALLOWED_GRANTS = new Set(["authorization_code", "refresh_token"]);
/** Links: https only, so that a page that shows one later cannot be handed a script. */
const LINK_FIELDS = ["client_uri", "logo_uri", "tos_uri", "policy_uri"];
const TEXT_FIELDS = ["client_name", "software_id", "software_version", ...LINK_FIELDS];
/** The only fields the provider ever sees. Any other is dropped, as RFC 7591 section 2 asks. */
const PASSED_FIELDS = new Set([
  "redirect_uris",
  "token_endpoint_auth_method",
  "grant_types",
  "response_types",
  "scope",
  "application_type",
  ...TEXT_FIELDS,
]);
/** Refused rather than dropped: a client that asks for one of these would not get what it expects. */
const FORBIDDEN_FIELDS = [
  "client_secret",
  "client_secret_expires_at",
  "jwks",
  "jwks_uri",
  "contacts",
  "software_statement",
  "backchannel_logout_uri",
  "backchannel_logout_session_required",
  "post_logout_redirect_uris",
  "resources",
  "subject_type",
  "dpop_bound_access_tokens",
  "require_pkce",
  "skip_consent",
];

/**
 * Policy for one registration body. Returns null when it may be passed to the
 * provider, or `{ error, description }` for a 400.
 * @param {unknown} body
 * @param {readonly string[]} [extraRedirectUris] the URIs of DCR_EXTRA_REDIRECTS_VAR
 * @returns {null | { error: "invalid_client_metadata" | "invalid_redirect_uri" | "invalid_scope", description: string }}
 */
export function checkDcrRegistration(body, extraRedirectUris = []) {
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
    if (matchDcrRedirectUri(u, extraRedirectUris) === null) {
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
  if (b.application_type !== undefined && b.application_type !== "web" && b.application_type !== "native") {
    return bad("application_type must be web or native");
  }
  for (const f of TEXT_FIELDS) {
    const v = b[f];
    if (v !== undefined && (typeof v !== "string" || v.length > MAX_URI_LENGTH || CONTROL_CHAR_RE.test(v))) {
      return bad(`${f} must be a string of at most ${MAX_URI_LENGTH} characters`);
    }
  }
  for (const f of LINK_FIELDS) {
    if (b[f] !== undefined && !isHttpsUrl(/** @type {string} */ (b[f]))) {
      return bad(`${f} must be an https: URL`);
    }
  }
  return null;
}

/**
 * Where a request names its client: the parsed body for POST token and revoke,
 * the signed query in `oauth_query` for consent and continue, the query otherwise.
 */
function requestClientIds(ctx) {
  const ids = [];
  for (const src of [ctx.query, ctx.body]) {
    const v = src && typeof src === "object" ? src.client_id : undefined;
    if (Array.isArray(v)) ids.push(...v);
    else if (v !== undefined) ids.push(v);
  }
  const signed = ctx.body && typeof ctx.body === "object" ? ctx.body.oauth_query : undefined;
  if (typeof signed === "string") ids.push(...new URLSearchParams(signed).getAll("client_id"));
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
 * @param {{ dcr?: boolean, dcrRedirectUris?: readonly string[] }} config
 * @param {{ createAuthMiddleware: any, APIError: any, log?: (line: string) => void }} lib
 */
export function academyDcrPlugin(config, { createAuthMiddleware, APIError, log = console.log }) {
  const before = [];
  if (config.dcr === true) {
    before.push({
      matcher: (ctx) => ctx.path === "/oauth2/register",
      handler: createAuthMiddleware(async (ctx) => {
        const problem = checkDcrRegistration(ctx.body, config.dcrRedirectUris);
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
        // In place: what a hook returns is merged into the body, so a field cannot be taken out that way.
        for (const key of Object.keys(ctx.body)) if (!PASSED_FIELDS.has(key)) delete ctx.body[key];
        log(
          JSON.stringify({
            level: "info",
            msg: "dcr_register_accepted",
            redirects: ctx.body.redirect_uris.map((u) => matchDcrRedirectUri(u, config.dcrRedirectUris)),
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
