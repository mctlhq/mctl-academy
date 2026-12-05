/**
 * The MCP Apps (SEP-1865) view of the two public catalogue tools, served as a
 * "ui://" resource on the anonymous /mcp only, and only with
 * ACADEMY_MCP_APPS=on. One self-contained HTML document: it holds no data of
 * its own, reaches no origin and renders the tool result the host hands it.
 * Inside the card it may ask the host to call the same two tools again.
 * Hosts without MCP Apps ignore the metadata and keep the text result.
 */
import { readFileSync } from "node:fs";

/** "v1" is the contract between the tools and the view, not a release. */
export const CATALOG_APP_URI = "ui://academy/v1/app.html";
export const CATALOG_APP_MIME = "text/html;profile=mcp-app";

// Empty allowlists: the host applies its default-src 'none' baseline.
const UI_META = Object.freeze({
  ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
});

const html = readFileSync(new URL("./catalog-widget.html", import.meta.url), "utf8");

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server */
export function registerCatalogWidget(server) {
  server.registerResource(
    "academy-catalog-view",
    CATALOG_APP_URI,
    {
      title: "Practice courses",
      description: "Inline view of the course catalogue and one course.",
      mimeType: CATALOG_APP_MIME,
      _meta: UI_META,
    },
    async () => ({
      contents: [{ uri: CATALOG_APP_URI, mimeType: CATALOG_APP_MIME, text: html, _meta: UI_META }],
    }),
  );
}
