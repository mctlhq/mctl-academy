/**
 * Registration policy of the operator script scripts/oauth-client.mjs. Pure: no
 * I/O and no better-auth import. Scopes, the token endpoint auth method and PKCE
 * come from MCP_AUTH_INVARIANTS, never from an argument or a new literal.
 */
import { createHash } from "node:crypto";
import {
  MCP_AUTH_INVARIANTS,
  OPENAI_REVIEW_PUBLIC_CLIENT_ID,
  OPENAI_REVIEW_REDIRECT_URI,
} from "./mcp-auth.mjs";

export const CLIENT_ID_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;
/**
 * The client id of a CIMD client is the https URL of its metadata document. Used
 * where a stored client is named (revoke, disable), never to register one: which
 * URLs may register is `isTrustedClientIdUrl` in cimd.mjs. Deliberately not
 * limited to the trusted origins, so a client of an origin removed from that list
 * can still be revoked and disabled.
 */
export function isUrlClientId(value) {
  if (typeof value !== "string" || value.length > MAX_URI_LENGTH) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.href === value && !url.username && !url.password;
  } catch {
    return false;
  }
}

export const ACTOR_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** An entry is added only by a reviewed PR. */
export const HTTPS_REDIRECT_ALLOWLIST = Object.freeze(["https://claude.ai/api/mcp/auth_callback"]);
export const MAX_REDIRECT_URIS = 8;
export const MAX_URI_LENGTH = 512;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** @returns {"loopback" | "https" | { problem: string }} */
export function classifyRedirectUri(u) {
  if (typeof u !== "string" || u === "") return { problem: "redirect URI must be a non-empty string" };
  if (u.length > MAX_URI_LENGTH) return { problem: `redirect URI exceeds ${MAX_URI_LENGTH} characters` };
  if (u.includes("*")) return { problem: "redirect URI must not contain a wildcard" };
  let url;
  try {
    url = new URL(u);
  } catch {
    return { problem: `redirect URI is not an absolute URI: ${JSON.stringify(u)}` };
  }
  if (url.href !== u) return { problem: `redirect URI is not normalised: ${JSON.stringify(u)}` };
  if (url.username || url.password) return { problem: "redirect URI must not carry userinfo" };
  if (url.search || u.includes("?")) return { problem: "redirect URI must not carry a query" };
  if (url.hash || u.includes("#")) return { problem: "redirect URI must not carry a fragment" };
  if (HTTPS_REDIRECT_ALLOWLIST.includes(u)) return "https";
  if (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
    if (url.port === "") return { problem: "loopback redirect URI needs an explicit port" };
    const port = Number(url.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { problem: "loopback redirect URI port must be 1-65535" };
    }
    if (url.pathname === "" || url.pathname === "/") {
      return { problem: "loopback redirect URI needs a non-empty path" };
    }
    return "loopback";
  }
  return {
    problem: `redirect URI is neither an http loopback URI nor on the https allow-list: ${JSON.stringify(u)}`,
  };
}

function normalisedHttpsUri(uri) {
  if (typeof uri !== "string" || uri.length > MAX_URI_LENGTH) return null;
  try {
    const url = new URL(uri);
    if (url.protocol !== "https:" || url.username || url.password || url.hash || url.href !== uri)
      return null;
    return uri;
  } catch {
    return null;
  }
}

/**
 * @param {{ clientId?: string, name?: string, uri?: string, redirectUris?: string[], actor?: string }} spec
 * @returns {{ problem: string } | { row: object, link: { id: string, clientId: string, resourceId: string }, specDigest: string, actor: string }}
 */
export function validateCreateSpec(spec, { resource }) {
  const { clientId, name, uri, redirectUris, actor } = spec ?? {};
  if (typeof clientId !== "string" || !CLIENT_ID_RE.test(clientId)) {
    return { problem: "client id must match ^[a-z0-9][a-z0-9-]{2,62}$" };
  }
  if (typeof name !== "string" || name.length < 1 || name.length > 80 || CONTROL_RE.test(name)) {
    return { problem: "name must be 1-80 characters without control characters" };
  }
  if (uri !== undefined && normalisedHttpsUri(uri) === null) {
    return { problem: "uri must be a normalised https: URL without userinfo or fragment" };
  }
  if (typeof actor !== "string" || !ACTOR_RE.test(actor)) {
    return { problem: "actor must match ^[a-z0-9][a-z0-9._-]{0,63}$" };
  }
  if (!Array.isArray(redirectUris) || redirectUris.length < 1) {
    return { problem: "at least one redirect URI is required" };
  }
  if (redirectUris.length > MAX_REDIRECT_URIS) {
    return { problem: `at most ${MAX_REDIRECT_URIS} redirect URIs are allowed` };
  }
  if (new Set(redirectUris).size !== redirectUris.length) return { problem: "duplicate redirect URI" };
  const isReviewClient = clientId === OPENAI_REVIEW_PUBLIC_CLIENT_ID;
  if (isReviewClient && (redirectUris.length !== 1 || redirectUris[0] !== OPENAI_REVIEW_REDIRECT_URI)) {
    return { problem: "the OpenAI Platform review client must use its exact callback URI" };
  }
  const classes = new Set();
  for (const u of redirectUris) {
    const c = isReviewClient ? "https" : classifyRedirectUri(u);
    if (typeof c === "object") return { problem: c.problem };
    classes.add(c);
  }
  if (classes.size !== 1) return { problem: "redirect URIs must all be of one class (loopback or https)" };
  const [cls] = classes;

  const inv = MCP_AUTH_INVARIANTS;
  const sorted = [...redirectUris].sort();
  const row = {
    clientId,
    name,
    uri: uri ?? null,
    redirectUris: sorted,
    scopes: [...inv.scopes],
    tokenEndpointAuthMethod: inv.tokenEndpointAuthMethods[0],
    requirePKCE: inv.codeChallengeMethods.includes("S256"),
    skipConsent: false,
    grantTypes: ["authorization_code", "refresh_token"],
    responseTypes: ["code"],
    applicationType: cls === "loopback" ? "native" : "web",
    clientSecret: null,
    contacts: null,
    icon: null,
    tos: null,
    policy: null,
    jwks: null,
    jwksUri: null,
    softwareStatement: null,
    userId: null,
    enableEndSession: null,
  };
  const link = { id: `cr-${clientId}`, clientId, resourceId: resource };
  return { row, link, specDigest: specDigest(row, resource), actor };
}

/** SHA-256 over the canonical JSON of the policy-relevant fields. */
export function specDigest(row, resource) {
  const canonical = JSON.stringify([
    row.clientId,
    row.name,
    row.uri ?? null,
    [...row.redirectUris].sort(),
    row.scopes,
    row.tokenEndpointAuthMethod,
    row.requirePKCE,
    row.skipConsent,
    row.grantTypes,
    row.responseTypes,
    row.applicationType,
    resource,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** The only parts of a database error that may be printed. */
export function dbErrorSummary(err) {
  return { code: err?.code ?? "unknown", constraint: err?.constraint ?? null };
}
