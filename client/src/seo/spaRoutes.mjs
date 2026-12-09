/**
 * The SPA's fixed page paths, shared by the client router and the server.
 *
 * server/spa.mjs answers 200 only for these, for /courses/<id> with an id in
 * the course catalog, and 404 for everything else. client/src/router/index.ts
 * keeps the route table (components, titles); router.test.ts asserts that its
 * static paths are exactly this list, so a page added to the router without
 * being added here fails CI instead of silently serving a 404 status.
 */

/** The privacy policy page: PRIVACY.md as written (client/src/seo/privacyPage.mjs). */
export const PRIVACY_PATH = "/privacy";

/** The support page: where to report a problem (client/src/seo/supportPage.mjs). */
export const SUPPORT_PATH = "/support";
export const TERMS_PATH = "/terms";

export const STATIC_SPA_PATHS = Object.freeze([
  "/",
  "/practice",
  "/mistakes",
  "/mock",
  "/dashboard",
  "/admin/stats",
  "/mcp-guide",
  PRIVACY_PATH,
  SUPPORT_PATH,
  TERMS_PATH,
]);

/** The OAuth consent page the provider redirects to (server/academy/mcp-auth.mjs). */
export const CONSENT_PATH = "/oauth/consent";

/** The OAuth login page the provider redirects a signed-out learner to. */
export const LOGIN_PATH = "/login";

/**
 * Pages served only while ACADEMY_MCP_AUTH=on. With the flag off they are
 * 404 exactly as before; server/app.mjs passes this list to the SPA handler
 * only when the flag is on. The router lists them in addition to
 * STATIC_SPA_PATHS (router.test.ts).
 */
export const FLAG_GATED_SPA_PATHS = Object.freeze([CONSENT_PATH, LOGIN_PATH]);

/** The router's `/courses/:courseId` route, as a prefix. */
export const COURSE_PATH_PREFIX = "/courses/";

/**
 * Pages kept out of search results: per-learner views and the admin page.
 * The single rule both the X-Robots-Tag header
 * (server/middleware/security-headers.mjs) and the page's own robots meta
 * and canonical (server/spa.mjs) follow. When they were decided separately,
 * these pages sent `noindex` in the header and `index` plus the home
 * canonical in the HTML.
 */
export const NOINDEX_PATH_PREFIXES = Object.freeze([
  "/mock",
  "/dashboard",
  "/mistakes",
  "/admin",
  "/oauth",
  "/login",
]);

/**
 * Whole-segment prefix match (`/mockery` is not `/mock`), case-insensitive
 * and with an optional trailing slash, the way vue-router and
 * classifySpaPath match pages: `/Mock` is the same page as `/mock`.
 */
export function isNoindexRoute(path = "") {
  const lower = String(path).toLowerCase();
  return NOINDEX_PATH_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(prefix + "/") || lower.startsWith(prefix + "?"),
  );
}
