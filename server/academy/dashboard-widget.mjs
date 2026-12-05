/**
 * The MCP Apps (SEP-1865) personal dashboard of academy_get_progress, served
 * as a "ui://" resource on /mcp/me only, and only with
 * ACADEMY_MCP_DASHBOARD=on. One self-contained HTML document: it holds no data
 * of its own, reaches no origin and renders the tool result the host hands it.
 * On a learner's click it may ask the host to call academy_catalog and
 * academy_get_progress; the bearer of that call decides whose progress it is.
 * The earlier single-course view (progress-widget.mjs) stays served unchanged
 * for hosts that cached its URI.
 */
import { readFileSync } from "node:fs";

export const DASHBOARD_FLAG = "ACADEMY_MCP_DASHBOARD";

/**
 * Immutable: hosts may prefetch and cache a UI resource by URI, so every byte
 * change of the view gets a new version here (tests pin the digest per URI).
 */
export const DASHBOARD_APP_URI = "ui://academy/dashboard/1.0.0";
export const DASHBOARD_APP_MIME = "text/html;profile=mcp-app";

/** View-facing result metadata of academy_get_progress: `{ domainId }`. */
export const RECOMMENDATION_META_KEY = "ai.mctl.academy/recommendation";

// Empty allowlists: the host applies its default-src 'none' baseline.
const UI_META = Object.freeze({
  ui: {
    prefersBorder: true,
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
  },
});

const html = readFileSync(new URL("./dashboard-widget.html", import.meta.url), "utf8");

/**
 * Only the exact value "on". Without a mounted /mcp/me the flag is inert, not
 * fatal: switching ACADEMY_MCP_AUTH off is the emergency rollback and has to
 * boot (docs/mcp-release-runbook.md).
 *
 * @param {Record<string, string | undefined>} env
 */
export function isDashboardEnabled(env) {
  return env[DASHBOARD_FLAG] === "on";
}

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server */
export function registerDashboardWidget(server) {
  server.registerResource(
    "academy-dashboard-view",
    DASHBOARD_APP_URI,
    {
      title: "Learning dashboard",
      description: "Inline view of your progress by course and domain.",
      mimeType: DASHBOARD_APP_MIME,
      _meta: UI_META,
    },
    async () => ({
      contents: [{ uri: DASHBOARD_APP_URI, mimeType: DASHBOARD_APP_MIME, text: html, _meta: UI_META }],
    }),
  );
}
