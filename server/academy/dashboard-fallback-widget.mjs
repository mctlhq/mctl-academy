/**
 * The version of the dashboard view (dashboard-widget.mjs) that stops waiting
 * for a host that declares serverTools and openLinks but answers neither
 * request: ui://academy/dashboard/1.0.1, served on /mcp/me only, with the
 * dashboard view in effect. A link request unanswered after a few seconds shows
 * the address as text, and a tool call the host never ran says to ask the
 * assistant instead. For a host that answers, it renders and sends what 1.0.0
 * does. As every view, its document has its own module next to it, with each
 * registration a statement of an exported register*Widget function: that is
 * where tests/no-model-call.test.mjs reads what a view serves.
 */
import { readFileSync } from "node:fs";
import { DASHBOARD_APP_MIME, DASHBOARD_FALLBACK_APP_URI, UI_META } from "./dashboard-widget.mjs";

/**
 * The document of the view. Read when the dashboard is mounted, not at import:
 * a server without the dashboard does not depend on the file, and one with it
 * stops at boot if the file is missing instead of failing each request.
 */
export function readDashboardFallbackView() {
  return readFileSync(new URL("./dashboard-fallback-widget.html", import.meta.url), "utf8");
}

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {string} [text] the document, from readDashboardFallbackView; read by the call without it
 */
export function registerDashboardFallbackWidget(server, text = readDashboardFallbackView()) {
  server.registerResource(
    "academy-dashboard-view-1-0-1",
    DASHBOARD_FALLBACK_APP_URI,
    {
      title: "Learning dashboard",
      description: "Inline view of your progress by course and domain.",
      mimeType: DASHBOARD_APP_MIME,
      _meta: UI_META,
    },
    async () => ({
      contents: [{ uri: DASHBOARD_FALLBACK_APP_URI, mimeType: DASHBOARD_APP_MIME, text, _meta: UI_META }],
    }),
  );
}
