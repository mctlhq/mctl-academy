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
 * (RFC 9207), as this one does; Codex (desktop app and CLI) publishes its own
 * native-client document with loopback callbacks. The Platform review
 * connection is the only allowed callback-specific document. Grok
 * publishes one document for grok.com and console.x.ai; Cursor one for its
 * agents and bot on www.cursor.com, on the bare origin. Hermes Agent publishes
 * one document per pod and server on AgentsPodium, which owns the callbacks.
 * Glama publishes one document for its directory's connector test profiles.
 */
const METADATA_PATHS = Object.freeze({
  "https://claude.ai": /^\/oauth\/[a-z0-9-]+-client-metadata$/,
  "https://chatgpt.com": /^\/oauth\/(codex\/)?client\.json$/,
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

/** The library's own cap on a metadata document; past it, it refuses the document. */
const MAX_DOCUMENT_BYTES = 5120;

/**
 * The OpenAI Platform review document declares `token_endpoint_auth_method:
 * private_key_jwt` but also lists "none" as supported, and the Platform
 * exchanges its code with no client assertion. Registered as declared, every
 * exchange fails with "client registered for private_key_jwt cannot use none".
 * For that one document, when the document itself lists "none", it is
 * registered as a public client: PKCE S256 and its exact callback still bind
 * the code, as for the hand-issued review client. Any other document, and a
 * response that is not a complete JSON object, passes through unchanged.
 * @param {Response} response
 * @returns {Promise<Response>}
 */
export async function preferPublicReviewClient(response) {
  if (response.status !== 200 || !response.body) return response;
  // Content-Length is not a size test here: an encoded body states its wire
  // length. The read below caps the decoded bytes instead.
  const declared = Number(response.headers.get("content-length"));
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    // Over the cap: hand back what was read, which the library then refuses.
    if (size > MAX_DOCUMENT_BYTES) {
      reader.cancel().catch(() => {});
      break;
    }
  }
  const bytes = Buffer.concat(chunks);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const same = () => new Response(bytes, { status: response.status, headers });
  if (size > MAX_DOCUMENT_BYTES) return same();
  // Shorter than it declared: cut off, so a failed fetch, not a document. An
  // encoded body is decoded on read, so its length is the encoded one: skipped.
  const encoding = (response.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  if (
    encoding === "identity" &&
    Number.isFinite(declared) &&
    response.headers.has("content-length") &&
    declared !== size
  ) {
    throw new Error("metadata document ended before its declared length");
  }
  let doc;
  try {
    doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return same();
  }
  if (
    !doc ||
    typeof doc !== "object" ||
    Array.isArray(doc) ||
    doc.token_endpoint_auth_method !== "private_key_jwt" ||
    !Array.isArray(doc.token_endpoint_auth_methods_supported) ||
    !doc.token_endpoint_auth_methods_supported.includes("none")
  ) {
    return same();
  }
  const rest = { ...doc };
  delete rest.jwks;
  delete rest.jwks_uri;
  delete rest.token_endpoint_auth_signing_alg;
  return new Response(JSON.stringify({ ...rest, token_endpoint_auth_method: "none" }), {
    status: response.status,
    headers,
  });
}

/** @param {string | URL | Request} input */
function requestUrl(input) {
  return String(input instanceof Request ? input.url : input);
}

export function academyCimdOptions() {
  return {
    fetchClientMetadataResource: async (
      /** @type {string | URL | Request} */ input,
      /** @type {RequestInit} */ init,
    ) => {
      const response = await cimdTransport.fetch(input, init);
      return requestUrl(input) === OPENAI_REVIEW_CLIENT_ID ? preferPublicReviewClient(response) : response;
    },
    metadataProfile: /** @type {const} */ ("mcp-2026-07-28"),
    isMetadataDocumentUrlAllowed: isTrustedAndLogged,
  };
}
