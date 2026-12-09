/**
 * The MCP Apps (SEP-1865) view of the two public catalogue tools, served as a
 * "ui://" resource on the anonymous /mcp only, and only with
 * ACADEMY_MCP_APPS=on. One self-contained HTML document: it holds no data of
 * its own, reaches no origin and renders the tool result the host hands it.
 * Inside the card it may ask the host to call the same two tools again.
 * Hosts without MCP Apps ignore the metadata and keep the text result.
 */
import { readFileSync } from "node:fs";

/**
 * Immutable: hosts may prefetch and cache a UI resource by URI, so every byte
 * change of the view gets a new version here (tests pin the digest per URI).
 */
export const CATALOG_APP_V1_URI = "ui://academy/app/1.0.0";
/**
 * The version the two tools link: 1.1.0 (catalog-branded-widget.mjs), the same
 * card in the MCTL palette that also takes the host's standard style variables.
 * 1.0.0 stays served unchanged for hosts that cached the earlier tool list.
 */
export const CATALOG_APP_URI = "ui://academy/app/1.1.0";
export const CATALOG_APP_MIME = "text/html;profile=mcp-app";

// Empty allowlists: the host applies its default-src 'none' baseline.
export const UI_META = Object.freeze({
  ui: {
    prefersBorder: true,
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
  },
});

const html = readFileSync(new URL("./catalog-widget.html", import.meta.url), "utf8");

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server */
export function registerCatalogWidget(server) {
  server.registerResource(
    "academy-catalog-view",
    CATALOG_APP_V1_URI,
    {
      title: "Practice courses",
      description: "Inline view of the course catalogue and one course.",
      mimeType: CATALOG_APP_MIME,
      _meta: UI_META,
    },
    async () => ({
      contents: [{ uri: CATALOG_APP_V1_URI, mimeType: CATALOG_APP_MIME, text: html, _meta: UI_META }],
    }),
  );
}
