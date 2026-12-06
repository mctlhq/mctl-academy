/**
 * The MCP Apps (SEP-1865) personal dashboard of academy_get_progress, served
 * as a "ui://" resource on /mcp/me only, and only with
 * ACADEMY_MCP_DASHBOARD=on. One self-contained HTML document: it holds no data
 * of its own, reaches no origin and renders the tool result the host hands it.
 * On a learner's click it may ask the host to call academy_catalog and
 * academy_get_progress; the bearer of that call decides whose progress it is.
 * The earlier single-course view (progress-widget.mjs) stays served unchanged
 * for hosts that cached its URI.
 *
 * Version 1.0.0 of the view, the document next to this module, stays served
 * unchanged for the same reason, and so does 1.0.1 (dashboard-fallback-widget.mjs),
 * which stops waiting for a host that declares a capability and never answers
 * the request. The tool links 1.0.2 (dashboard-compact-widget.mjs): 1.0.1 with
 * the actions right under the headline, for a host that shows the card at a
 * fixed height and cuts off its end.
 *
 * With ACADEMY_MCP_STUDY_PLAN=on as well, a second version of the view, the one
 * that also renders the study plan (#712), is served and linked next to it. Its
 * document is registered by the module next to it (dashboard-plan-widget.mjs);
 * the flag, the URI and the result metadata key of the plan are declared here.
 */
import { readFileSync } from "node:fs";

export const DASHBOARD_FLAG = "ACADEMY_MCP_DASHBOARD";
/** The study plan on the dashboard card. It acts only where the dashboard view does. */
export const STUDY_PLAN_FLAG = "ACADEMY_MCP_STUDY_PLAN";

/**
 * Immutable: hosts may prefetch and cache a UI resource by URI, so every byte
 * change of the view gets a new version here (tests pin the digest per URI).
 */
export const DASHBOARD_APP_URI = "ui://academy/dashboard/1.0.0";
/** The view the tool linked without the study plan before 1.0.2: a new version, so the one above keeps its bytes. */
export const DASHBOARD_FALLBACK_APP_URI = "ui://academy/dashboard/1.0.1";
/** The view the tool links without the study plan, in place of 1.0.1: actions first, for hosts that cut the card off. */
export const DASHBOARD_COMPACT_APP_URI = "ui://academy/dashboard/1.0.2";
export const DASHBOARD_APP_MIME = "text/html;profile=mcp-app";
/** The view with the study plan: a new version, so the one above keeps its bytes. */
export const STUDY_PLAN_APP_URI = "ui://academy/dashboard/1.1.0";
/** The view the tool links with the study plan, in place of 1.1.0: the 1.0.1 timeouts and the 1.0.2 order. */
export const STUDY_PLAN_COMPACT_APP_URI = "ui://academy/dashboard/1.1.1";

/** View-facing result metadata of academy_get_progress: `{ domainId }`. */
export const RECOMMENDATION_META_KEY = "ai.mctl.academy/recommendation";
/** View-facing result metadata with the study plan on: `{ steps }`, as studyPlan (shared/progress.mjs). */
export const PLAN_META_KEY = "ai.mctl.academy/plan";

// Empty allowlists: the host applies its default-src 'none' baseline.
export const UI_META = Object.freeze({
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

/**
 * Only the exact value "on". Without the dashboard flag or a mounted /mcp/me it
 * is inert like the flag above: switching either off is a rollback and has to
 * boot.
 *
 * @param {Record<string, string | undefined>} env
 */
export function isStudyPlanEnabled(env) {
  return env[STUDY_PLAN_FLAG] === "on";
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
