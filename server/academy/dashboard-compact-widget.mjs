/**
 * The version of the dashboard view the tool links without the study plan:
 * ui://academy/dashboard/1.0.2, served on /mcp/me only, with the dashboard view
 * in effect. It is 1.0.1 (dashboard-fallback-widget.mjs) with the actions of a
 * course right under its headline instead of at the end: a host may show the
 * card at a fixed height, cut off its end and not let it scroll (Grok on
 * Android, 2026-12-06), and the learner then never sees the buttons. It sends
 * what 1.0.1 sends. As every view, its document has its own module next to it,
 * with each registration a statement of an exported register*Widget function:
 * that is where tests/no-model-call.test.mjs reads what a view serves.
 */
import { readFileSync } from "node:fs";
import { DASHBOARD_APP_MIME, DASHBOARD_COMPACT_APP_URI, UI_META } from "./dashboard-widget.mjs";

/**
 * The document of the view. Read when the dashboard is mounted, not at import:
 * a server without the dashboard does not depend on the file, and one with it
 * stops at boot if the file is missing instead of failing each request.
 */
export function readDashboardCompactView() {
  return readFileSync(new URL("./dashboard-compact-widget.html", import.meta.url), "utf8");
}

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {string} [text] the document, from readDashboardCompactView; read by the call without it
 */
export function registerDashboardCompactWidget(server, text = readDashboardCompactView()) {
  server.registerResource(
    "academy-dashboard-view-1-0-2",
    DASHBOARD_COMPACT_APP_URI,
    {
      title: "Learning dashboard",
      description: "Inline view of your progress by course and domain.",
      mimeType: DASHBOARD_APP_MIME,
      _meta: UI_META,
    },
    async () => ({
      contents: [{ uri: DASHBOARD_COMPACT_APP_URI, mimeType: DASHBOARD_APP_MIME, text, _meta: UI_META }],
    }),
  );
}
