/**
 * One warn line when the token endpoint refuses a client (`invalid_client`).
 *
 * The request log records only the error code, which fits at least six causes
 * in the provider: unknown client, disabled client, auth method mismatch, an
 * incomplete or failed client assertion. This is a better-auth after-hook on
 * /oauth2/token: it reads the request as the provider already parsed it
 * (`ctx.body`) and the APIError the provider threw, so nothing is read from a
 * stream or parsed a second time.
 *
 * Only values that are public by construction are printed. A request chooses
 * its client_id and grant_type, and may put a credential there by mistake, so
 * anything outside a fixed list is logged by kind and length. Field values,
 * the code, verifier, secret, assertion and Authorization value never are.
 */
import { createAuthMiddleware, isAPIError } from "better-auth/api";
import { isDcrClientId } from "./dcr.mjs";
import { OPENAI_REVIEW_CLIENT_ID, OPENAI_REVIEW_PUBLIC_CLIENT_ID } from "./mcp-auth.mjs";
import { emitLog } from "./runtime-report.mjs";

export const TOKEN_REFUSAL_PLUGIN_ID = "academy-token-refusal-log";

/** Client ids printed as is: the hand-issued review client and ChatGPT's CIMD documents. */
const KNOWN_CLIENT_IDS = new Set([
  OPENAI_REVIEW_PUBLIC_CLIENT_ID,
  OPENAI_REVIEW_CLIENT_ID,
  "https://chatgpt.com/oauth/client.json",
]);

const GRANT_TYPES = new Set(["authorization_code", "refresh_token", "client_credentials"]);

const AUTH_METHOD = "(none|client_secret_basic|client_secret_post|private_key_jwt)";
/** The provider's fixed refusal texts; anything else is logged as "other". */
const KNOWN_DESCRIPTIONS = [
  /^client not found$/,
  /^client is disabled$/,
  new RegExp(`^client registered for ${AUTH_METHOD} cannot use ${AUTH_METHOD}$`),
  /^client registered for private_key_jwt must use client_assertion$/,
  /^client secret must be provided$/,
  /^public client, client secret should not be received$/,
  /^invalid client_secret$/,
  /^invalid authorization header format$/,
  /^unsupported authorization scheme$/,
  /^client_assertion and client_assertion_type must both be provided$/,
  /^Missing required client credentials$/,
  /^client is not registered for private_key_jwt authentication$/,
  /^client assertion (signature verification failed|has expired|must include exp claim|must include jti claim|jti has already been used|aud does not match the endpoint|must contain sub or iss claim identifying the client)$/,
  /^client_id in body does not match assertion sub\/iss$/,
  /^unsupported client_assertion_type$/,
  /^malformed client assertion: invalid JWT (header|payload)$/,
  /^failed to fetch client JWKS$/,
  /^client has no JWKS configured$/,
  /^client jwks_uri is not trusted$/,
];

const KNOWN_SCHEMES = new Set(["bearer", "dpop", "digest", "negotiate"]);

/** Fields whose presence, never value, tells the causes apart. */
const PRESENCE_FIELDS = Object.freeze([
  "client_id",
  "client_secret",
  "client_assertion",
  "client_assertion_type",
  "code",
  "code_verifier",
  "redirect_uri",
  "resource",
  "refresh_token",
]);

/** @param {unknown} value */
export function describeClientId(value) {
  if (value === undefined || value === null || value === "") return "absent";
  if (typeof value !== "string") return Array.isArray(value) ? "repeated" : "not-a-string";
  if (KNOWN_CLIENT_IDS.has(value)) return value;
  if (isDcrClientId(value)) return "dcr";
  const kind = /^https?:\/\//i.test(value) ? "unknown-url" : "unknown";
  return `${kind}:len${Math.min(value.length, 9999)}`;
}

/**
 * How the client authenticated, as the provider sees it.
 * @param {Record<string, unknown>} body
 * @param {string | null} authorization
 */
export function describeClientAuth(body, authorization) {
  if (body.client_assertion !== undefined || body.client_assertion_type !== undefined) {
    return "client_assertion";
  }
  if (authorization !== null) {
    const parts = authorization.trim().split(/\s+/);
    if (parts[0] === "") return "header:empty";
    if (parts.length < 2) return "header:no-scheme";
    const scheme = parts[0].toLowerCase();
    if (scheme === "basic") return "client_secret_basic";
    return KNOWN_SCHEMES.has(scheme) ? `header:${scheme}` : "header:other";
  }
  if (body.client_secret !== undefined) {
    return body.client_secret === "" ? "client_secret_post_empty" : "client_secret_post";
  }
  return "none";
}

/** A Basic header that names no client id the log can read. */
export const BASIC_UNREADABLE = "basic:unreadable";

/**
 * The client id of an HTTP Basic header (RFC 6749 2.3.1: form-encoded, then
 * base64): undefined without a Basic header, BASIC_UNREADABLE when the header
 * cannot be decoded. The secret part is never returned.
 * @param {string | null} authorization
 */
export function basicClientId(authorization) {
  if (authorization === null || !/^\s*basic(\s|$)/i.test(authorization)) return undefined;
  const m = /^\s*basic\s+([A-Za-z0-9+/]+={0,2})\s*$/i.exec(authorization);
  if (!m) return BASIC_UNREADABLE;
  try {
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(m[1], "base64"));
    const colon = decoded.indexOf(":");
    if (colon < 0) return BASIC_UNREADABLE;
    return decodeURIComponent(decoded.slice(0, colon).replace(/\+/g, " "));
  } catch {
    return BASIC_UNREADABLE;
  }
}

/** @param {unknown} value */
export function describeDescription(value) {
  if (typeof value !== "string") return "absent";
  return KNOWN_DESCRIPTIONS.some((re) => re.test(value)) ? value : "other";
}

/**
 * The log entry for a refusal, or null when the result is not invalid_client.
 * @param {{ returned: unknown, body: unknown, authorization: string | null }} input
 */
export function tokenRefusalEntry({ returned, body, authorization }) {
  if (!isAPIError(returned)) return null;
  const err = /** @type {{ body?: Record<string, unknown>, statusCode?: number }} */ (returned);
  if (err.body?.error !== "invalid_client") return null;
  const basic = basicClientId(authorization);
  /** @type {Record<string, unknown>} */
  const entry = {
    level: "warn",
    msg: "oauth_token_refused",
    status: err.statusCode,
    error: "invalid_client",
    description: describeDescription(err.body?.error_description),
  };
  const readable = body !== null && typeof body === "object" && !Array.isArray(body);
  if (!readable) {
    // No parsed body: nothing is said about its fields, rather than defaults.
    entry.request = "unreadable";
    if (basic !== undefined) entry.client = basic === BASIC_UNREADABLE ? basic : describeClientId(basic);
    return entry;
  }
  const params = /** @type {Record<string, unknown>} */ (body);
  const grant = params.grant_type;
  entry.grant_type =
    grant === undefined ? "absent" : typeof grant === "string" && GRANT_TYPES.has(grant) ? grant : "other";
  entry.client_auth = describeClientAuth(params, authorization);
  entry.client =
    params.client_id !== undefined || basic === undefined
      ? describeClientId(params.client_id)
      : basic === BASIC_UNREADABLE
        ? basic
        : describeClientId(basic);
  entry.fields = PRESENCE_FIELDS.filter((f) => params[f] !== undefined);
  return entry;
}

/**
 * The plugin. After the provider: `ctx.context.returned` holds its result.
 * @param {(entry: Record<string, unknown>) => void} [log]
 */
export function tokenRefusalLogPlugin(log = emitLog) {
  return {
    id: TOKEN_REFUSAL_PLUGIN_ID,
    hooks: {
      after: [
        {
          matcher: (ctx) => ctx.path === "/oauth2/token",
          handler: createAuthMiddleware(async (ctx) => {
            try {
              const entry = tokenRefusalEntry({
                returned: ctx.context.returned,
                body: ctx.body,
                authorization: ctx.headers?.get("authorization") ?? null,
              });
              if (entry) log(entry);
            } catch {
              // Observability only: never change the provider's answer.
            }
          }),
        },
      ],
    },
  };
}
