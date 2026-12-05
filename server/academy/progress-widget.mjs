/**
 * The MCP Apps (SEP-1865) view of academy_get_progress: one self-contained
 * HTML document served as a "ui://" resource on /mcp/me only. It holds no
 * data of its own and calls nothing: the host hands it the tool result of the
 * signed-in learner. Hosts without MCP Apps ignore the metadata and keep the
 * text result.
 */
import { readFileSync } from "node:fs";

export const PROGRESS_WIDGET_URI = "ui://mctl-academy/progress";
export const PROGRESS_WIDGET_MIME = "text/html;profile=mcp-app";

// Empty allowlists: the host applies its default-src 'none' baseline, because
// the view reaches no origin.
const UI_META = Object.freeze({
  ui: { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } },
});

const html = readFileSync(new URL("./progress-widget.html", import.meta.url), "utf8");

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server */
export function registerProgressWidget(server) {
  server.registerResource(
    "academy-progress-view",
    PROGRESS_WIDGET_URI,
    {
      title: "Course progress",
      description: "Inline view of your progress in one course.",
      mimeType: PROGRESS_WIDGET_MIME,
      _meta: UI_META,
    },
    async () => ({
      contents: [{ uri: PROGRESS_WIDGET_URI, mimeType: PROGRESS_WIDGET_MIME, text: html, _meta: UI_META }],
    }),
  );
}
