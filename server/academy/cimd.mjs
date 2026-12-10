/**
 * Client ID Metadata Documents (CIMD) for the personal endpoint: a client of a
 * trusted vendor identifies itself by the https URL of its metadata document, so
 * a user connects with the endpoint URL alone. Users are not restricted; the
 * *clients* that may register themselves are.
 *
 * The fetch goes through the library's Node transport, which resolves once,
 * refuses non-public addresses, pins the approved address and follows no
 * redirect (verified under Bun: the pin is honoured and TLS is checked against
 * the host name).
 */
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { MCP_AUTH_INVARIANTS, OPENAI_REVIEW_CLIENT_ID } from "./mcp-auth.mjs";
import { MAX_URI_LENGTH } from "./oauth-client-policy.mjs";
import { emitLog } from "./runtime-report.mjs";

/** Test seam: production never reassigns it. */
export const cimdTransport = { fetch: fetchClientMetadataResource };

/**
 * Where each vendor publishes its documents; keeps a request from probing other
 * paths. ChatGPT sends the stable URL to a server that returns `iss`
 * (RFC 9207), as this one does. The Platform review connection is the only
 * allowed callback-specific document. Grok
 * publishes one document for grok.com and console.x.ai; Cursor one for its
 * agents and bot on www.cursor.com, on the bare origin. Hermes Agent publishes
 * one document per pod and server on AgentsPodium, which owns the callbacks.
 * Glama publishes one document for its directory's connector test profiles.
 */
const METADATA_PATHS = Object.freeze({
  "https://claude.ai": /^\/oauth\/[a-z0-9-]+-client-metadata$/,
  "https://chatgpt.com": /^\/oauth\/client\.json$/,
  "https://grok.com": /^\/oauth\/mcp-client\.json$/,
  "https://cursor.com": /^\/oauth\/mcp-client\.json$/,
  "https://vscode.dev": /^\/oauth\/client-metadata\.json$/,
  "https://antigravity.google": /^\/oauth\/client-metadata\.json$/,
  "https://www.town.com": /^\/\.well-known\/oauth-client-id$/,
  "https://agentspodium.com": /^\/oauth\/mcp\/clients\/[a-z0-9-]{1,64}\/[a-z0-9-]{1,64}\.json$/,
  "https://glama.ai": /^\/api\/app\/mcp\/oauth\/client-metadata\.json$/,
});

/** Exact origin from the list and that vendor's document path, nothing else. */
export function isTrustedClientIdUrl(clientIdUrl) {
  // The same cap as isUrlClientId, so every client that can register can also
  // be revoked and disabled.
  if (typeof clientIdUrl !== "string" || clientIdUrl.length > MAX_URI_LENGTH) return false;
  let url;
  try {
    url = new URL(clientIdUrl);
  } catch {
    return false;
  }
  return (
    url.href === clientIdUrl &&
    !url.username &&
    !url.password &&
    // The raw string: a bare "?" or "#" leaves url.search and url.hash empty.
    !/[?#]/.test(clientIdUrl) &&
    MCP_AUTH_INVARIANTS.cimdTrustedOrigins.includes(url.origin) &&
    (clientIdUrl === OPENAI_REVIEW_CLIENT_ID || METADATA_PATHS[url.origin]?.test(url.pathname) === true)
  );
}

/**
 * What a refused client_id looks like in the log: the origin and path only (no
 * query, fragment or userinfo) and cut to 200 characters. A client_id is a
 * public URL the client chose, but it is still attacker-controlled text.
 */
export function describeRefusedClientId(value) {
  if (typeof value !== "string") return "not-a-string";
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`.slice(0, 200);
  } catch {
    return "not-a-url";
  }
}

/** Without the URL, a refusal reads "invalid_client" and nothing says which client was turned away. */
function isTrustedAndLogged(clientIdUrl) {
  const ok = isTrustedClientIdUrl(clientIdUrl);
  if (!ok) {
    emitLog({ level: "warn", msg: "oauth_cimd_refused", client_url: describeRefusedClientId(clientIdUrl) });
  }
  return ok;
}

export function academyCimdOptions() {
  return {
    fetchClientMetadataResource: (input, init) => cimdTransport.fetch(input, init),
    metadataProfile: /** @type {const} */ ("mcp-2026-07-28"),
    isMetadataDocumentUrlAllowed: isTrustedAndLogged,
  };
}
