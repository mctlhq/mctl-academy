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
import { MCP_AUTH_INVARIANTS } from "./mcp-auth.mjs";

/** Test seam: production never reassigns it. */
export const cimdTransport = { fetch: fetchClientMetadataResource };

/** The vendors' metadata documents; keeps a request from probing other paths. */
const METADATA_PATH_RE = /^\/oauth\/[a-z0-9-]+-client-metadata$/;

/** Exact origin from the list and a metadata document path, nothing else. */
export function isTrustedClientIdUrl(clientIdUrl) {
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
    METADATA_PATH_RE.test(url.pathname)
  );
}

export function academyCimdOptions() {
  return {
    fetchClientMetadataResource: (input, init) => cimdTransport.fetch(input, init),
    metadataProfile: /** @type {const} */ ("mcp-2026-07-28"),
    isMetadataDocumentUrlAllowed: isTrustedClientIdUrl,
  };
}
