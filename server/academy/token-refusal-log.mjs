/**
 * One warn line for every refused client at /api/auth/oauth2/token.
 *
 * The request log writes only `invalid_client`, which fits at least six causes
 * (unknown client, disabled client, auth method mismatch, incomplete or failed
 * client assertion). A directory connection that fails at the code exchange
 * shows nothing else, so the operator cannot tell which one it was.
 *
 * The line carries the shape of the request, never its secrets: which client
 * authentication the request used, which fields were present, and a client id
 * reduced to what is safe to print. The code, verifier, secret, assertion and
 * any Authorization value are never written.
 */
import { describeRefusedClientId } from "./cimd.mjs";
import { isDcrClientId } from "./dcr.mjs";
import { MAX_BODY_BYTES, readBounded } from "./mcp-guards.mjs";
import { emitLog } from "./runtime-report.mjs";

const SLUG = /^[A-Za-z0-9._-]{1,64}$/;
/**
 * Schemes named in the log; any other header, and one without a space after its
 * first word, is logged by kind only, so a bare credential never reaches the log.
 */
const KNOWN_SCHEMES = new Set([
  "bearer",
  "dpop",
  "digest",
  "negotiate",
  "hoba",
  "mutual",
  "vapid",
  "aws4-hmac-sha256",
]);
/** A run long enough to be a credential, an assertion or a code. */
const TOKEN_RUN = /[A-Za-z0-9_\-.~+/=]{24,}/g;
/** Fields whose presence (never value) helps to tell the causes apart. */
const PRESENCE_FIELDS = Object.freeze([
  "client_secret",
  "client_assertion",
  "client_assertion_type",
  "code",
  "code_verifier",
  "redirect_uri",
  "resource",
  "refresh_token",
]);

/**
 * A client id as it may appear in a log: a URL as origin and path, an issued
 * dynamic id by its kind only, a short slug as is, anything else by its kind.
 * @param {unknown} value
 */
export function describeClientId(value) {
  if (value === undefined || value === null || value === "") return "absent";
  if (typeof value !== "string") return "not-a-string";
  if (/^https?:\/\//i.test(value)) return `url:${describeRefusedClientId(value)}`;
  if (isDcrClientId(value)) return "dcr";
  if (SLUG.test(value)) return value;
  return "other";
}

/**
 * Which client authentication a token request used, as the provider would see it.
 * @param {URLSearchParams} form
 * @param {string | null} authorization
 */
export function describeClientAuth(form, authorization) {
  if (form.has("client_assertion") || form.has("client_assertion_type")) return "client_assertion";
  if (authorization) {
    const parts = authorization.trim().split(/\s+/);
    if (parts.length < 2) return "header:no-scheme";
    const scheme = parts[0].toLowerCase();
    if (scheme === "basic") return "client_secret_basic";
    return KNOWN_SCHEMES.has(scheme) ? `header:${scheme}` : "header:other";
  }
  if (form.has("client_secret"))
    return form.get("client_secret") ? "client_secret_post" : "client_secret_post_empty";
  return "none";
}

/**
 * Server text from the provider, made safe to print: printable ASCII, any run
 * long enough to be a reflected credential replaced, 200 characters.
 */
export function safeDescription(value) {
  if (typeof value !== "string") return undefined;
  return value
    .replace(/[^\x20-\x7e]/g, "?")
    .replace(TOKEN_RUN, "[redacted]")
    .slice(0, 200);
}

/**
 * @param {{ form: URLSearchParams | null, authorization: string | null, status: number, body: any }} input
 */
export function tokenRefusalEntry({ form, authorization, status, body }) {
  /** @type {Record<string, unknown>} */
  const entry = {
    level: "warn",
    msg: "oauth_token_refused",
    status,
    // body null: a 400/401 JSON answer that could not be read; it may or may not
    // be invalid_client, and the line says so rather than staying silent.
    error: body ? "invalid_client" : "unreadable",
    description: body ? safeDescription(body.error_description) : undefined,
  };
  if (!form) {
    entry.request = "unreadable";
    return entry;
  }
  const grant = form.get("grant_type");
  entry.grant_type = grant && SLUG.test(grant) ? grant : grant ? "other" : "absent";
  entry.client_auth = describeClientAuth(form, authorization);
  entry.client = describeClientId(form.get("client_id"));
  entry.client_ids = form.getAll("client_id").length;
  entry.fields = PRESENCE_FIELDS.filter((f) => form.has(f));
  return entry;
}

/**
 * Hono middleware for POST /api/auth/oauth2/token. It reads a copy of the body,
 * lets the provider answer, and logs only when the answer is invalid_client.
 * @param {(entry: Record<string, unknown>) => void} [log]
 */
export function tokenRefusalLog(log = emitLog) {
  return async (c, next) => {
    let form = null;
    const authorization = c.req.raw.headers.get("authorization");
    try {
      const type = c.req.raw.headers.get("content-type") ?? "";
      if (/^application\/x-www-form-urlencoded\b/i.test(type)) {
        const text = await readBounded(c.req.raw.clone(), MAX_BODY_BYTES);
        if (text !== null) form = new URLSearchParams(text);
      }
    } catch {
      form = null;
    }
    await next();
    try {
      const res = c.res;
      if (res.status !== 400 && res.status !== 401) return;
      if (!res.headers.get("content-type")?.includes("application/json")) return;
      let body = null;
      try {
        body = await res.clone().json();
      } catch {
        body = null;
      }
      if (body !== null && body?.error !== "invalid_client") return;
      log(tokenRefusalEntry({ form, authorization, status: res.status, body }));
    } catch {
      // Observability only.
    }
  };
}
