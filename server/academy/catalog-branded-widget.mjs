/**
 * Version 1.1.0 of the catalogue view, ui://academy/app/1.1.0: the card of
 * 1.0.0 (catalog-widget.mjs) with the same messages and requests, drawn in the
 * MCTL palette, with a bar for each domain's weight and the host's standard
 * MCP Apps style variables taking precedence. The two catalogue tools link this
 * version; 1.0.0 stays served. As every view, its document has its own module
 * next to it, with each registration a statement of an exported
 * register*Widget function.
 */
import { readFileSync } from "node:fs";
import { CATALOG_APP_MIME, CATALOG_APP_URI, UI_META } from "./catalog-widget.mjs";

const html = readFileSync(new URL("./catalog-branded-widget.html", import.meta.url), "utf8");

/**
 * The exact bytes of the linked view, for the site's own first-party frame
 * (server/academy/app-frame.mjs): the home page shows the same document an
 * assistant shows, not a copy of it.
 */
export const CATALOG_APP_HTML = html;

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server */
export function registerCatalogBrandedWidget(server) {
  server.registerResource(
    "academy-catalog-view-1-1-0",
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
