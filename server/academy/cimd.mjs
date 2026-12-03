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

/** Exact origin from the list, under its /oauth/ path, nothing else. */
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
    !url.search &&
    !url.hash &&
    MCP_AUTH_INVARIANTS.cimdTrustedOrigins.includes(url.origin) &&
    url.pathname.startsWith("/oauth/")
  );
}

export function academyCimdOptions() {
  return {
    fetchClientMetadataResource: (input, init) => cimdTransport.fetch(input, init),
    metadataProfile: /** @type {const} */ ("mcp-2026-07-28"),
    isMetadataDocumentUrlAllowed: isTrustedClientIdUrl,
  };
}
