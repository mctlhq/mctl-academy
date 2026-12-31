/**
 * Baseline security response headers (PLAN.md Track A, PR2b).
 *
 * style-src keeps 'unsafe-inline' because the Vue client uses runtime style
 * bindings, which the browser treats as inline style attributes for CSP
 * purposes regardless of being JS-set rather than authored in markup. The
 * bindings compute a value that cannot be a static class (a percentage
 * width), so this is a property of how the UI renders rather than a
 * shortcut waiting to be tidied away.
 *
 * Theme tokens and Google Fonts load from ui.mctl.ai / fonts.googleapis.com;
 * those hosts are allow-listed on style-src, font-src, and img-src (CSS
 * url() assets on the CDN).
 *
 * script-src ships no inline scripts, only the hashed Vite bundle and the
 * single documented exception for self-hosted cookieless analytics at
 * stats.mctl.ai. connect-src similarly permits beacon events to stats.mctl.ai.
 *
 * Traffic reaches the site through Cloudflare. Cloudflare Web Analytics can
 * inject https://static.cloudflareinsights.com/beacon.min.js at the proxy,
 * after this origin has already sent the HTML. That host is intentionally
 * absent from script-src: PRIVACY.md allows only the self-hosted counter,
 * and no third-party trackers. The browser then reports a CSP violation,
 * which is the policy working. Allowing the beacon would silently contradict
 * PRIVACY.md; turning Web Analytics off is a Cloudflare zone setting, not a
 * change in this repository. The MCP App frame uses its own stricter policy
 * (server/academy/app-frame.mjs) and likewise does not allow that host.
 */

import { isNoindexRoute } from "../../client/src/seo/spaRoutes.mjs";
import { APP_FRAME_CSP, isAppFramePath } from "../academy/app-frame.mjs";
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://stats.mctl.ai",
  "style-src 'self' 'unsafe-inline' https://ui.mctl.ai https://fonts.googleapis.com",
  "img-src 'self' data: https://ui.mctl.ai https://avatars.githubusercontent.com https://*.googleusercontent.com",
  "font-src 'self' https://fonts.gstatic.com",
  "connect-src 'self' https://stats.mctl.ai",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/**
 * The first-party MCP App frame (server/academy/app-frame.mjs) is the one
 * document this site lets itself frame. It gets its own policy, never the
 * page's: no network, only the view's hashed script, sandboxed, framable by
 * this origin only, and never indexed.
 */
function frameHeaderEntries() {
  return [
    ["Content-Security-Policy", APP_FRAME_CSP],
    ["X-Frame-Options", "SAMEORIGIN"],
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "no-referrer"],
    ["Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()"],
    ["X-Robots-Tag", "noindex, nofollow"],
  ];
}

function securityHeaderEntries(path = "") {
  if (isAppFramePath(path)) return frameHeaderEntries();
  const entries = [
    ["Content-Security-Policy", CSP],
    // Redundant with the CSP's frame-ancestors 'none' for any browser that
    // implements CSP Level 2, and deliberately kept anyway: X-Frame-Options
    // is the only clickjacking control some embedded webviews and older
    // corporate browsers honour, and the two cannot disagree here because
    // both are emitted from this one list. DENY rather than SAMEORIGIN —
    // nothing in this app frames itself.
    ["X-Frame-Options", "DENY"],
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "strict-origin-when-cross-origin"],
    ["Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()"],
  ];
  // HTTPS is terminated at the ingress; NODE_ENV=production is this app's
  // existing signal for "we are behind that ingress" (see db-ssl.mjs), so
  // HSTS is scoped to it rather than sent from a plain-HTTP local dev server.
  if (process.env.NODE_ENV === "production") {
    entries.push(["Strict-Transport-Security", "max-age=63072000; includeSubDomains"]);
  }
  return entries;
}

// Which routes are noindex is shared with server/spa.mjs, which must render
// the same decision into the page's robots meta and canonical.
export { isNoindexRoute };

/**
 * Applies the baseline headers to whatever response `c` currently holds.
 * Shared between the middleware's success path and app.mjs's error handler
 * so a downstream handler throwing (unhandled, not one of the try/catch'd
 * routes) doesn't skip past the middleware's own `c.header()` calls and
 * ship a 500 with no security headers at all.
 */
export function applySecurityHeaders(c) {
  for (const [name, value] of securityHeaderEntries(c.req?.path)) {
    c.header(name, value);
  }
  if (isNoindexRoute(c.req?.path)) {
    c.header("X-Robots-Tag", "noindex, follow");
  }
}

/**
 * Same headers, applied directly to a Response object rather than through a
 * Hono context — for HTTPException's getResponse(), which builds its own
 * Response that app.mjs's errorHandler returns without ever assigning it to
 * c.res, so c.header() would have nothing to attach to. Safe to mutate:
 * getResponse() always builds via `new Response(...)` (see
 * hono/http-exception.js), never the immutable-header Response.redirect().
 */
export function applySecurityHeadersToResponse(res, path = "") {
  for (const [name, value] of securityHeaderEntries(path)) {
    res.headers.set(name, value);
  }
  if (isNoindexRoute(path)) {
    res.headers.set("X-Robots-Tag", "noindex, follow");
  }
  return res;
}

export async function securityHeaders(c, next) {
  await next();
  applySecurityHeaders(c);
}
