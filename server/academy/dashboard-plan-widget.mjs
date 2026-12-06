/**
 * The version of the dashboard view (dashboard-widget.mjs) that also renders the
 * study plan (#712): ui://academy/dashboard/1.1.0, served on /mcp/me only, with
 * ACADEMY_MCP_STUDY_PLAN=on and the dashboard view in effect. As every view, its
 * document has its own module next to it, with each registration a statement of
 * an exported register*Widget function: that is where
 * tests/no-model-call.test.mjs reads what a view serves.
 */
import { readFileSync } from "node:fs";
import { DASHBOARD_APP_MIME, STUDY_PLAN_APP_URI, UI_META } from "./dashboard-widget.mjs";

/**
 * The document of the view. Read when the plan is mounted, not at import: a
 * server without the plan does not depend on the file, and one with it stops at
 * boot if the file is missing instead of failing each request.
 */
export function readStudyPlanView() {
  return readFileSync(new URL("./dashboard-plan-widget.html", import.meta.url), "utf8");
}

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {string} [text] the document, from readStudyPlanView; read by the call without it
 */
export function registerStudyPlanWidget(server, text = readStudyPlanView()) {
  server.registerResource(
    "academy-dashboard-plan-view",
    STUDY_PLAN_APP_URI,
    {
      title: "Learning dashboard with study plan",
      description: "Inline view of your progress by course and domain, with a study plan.",
      mimeType: DASHBOARD_APP_MIME,
      _meta: UI_META,
    },
    async () => ({
      contents: [{ uri: STUDY_PLAN_APP_URI, mimeType: DASHBOARD_APP_MIME, text, _meta: UI_META }],
    }),
  );
}
