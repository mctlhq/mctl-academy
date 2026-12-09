/**
 * The site as a first-party MCP Apps host for its own catalogue view
 * (issue #817): the home page frames the very document that /mcp serves as
 * ui://academy/app/1.0.0, so a visitor uses the card an assistant would show,
 * with no model, account or API key.
 *
 * Off unless ACADEMY_WEB_APP_SHOWCASE is exactly "on", which requires
 * ACADEMY_MCP_APPS=on (and so ACADEMY_MCP=on): the page only frames a view
 * that the endpoint itself serves.
 *
 * Isolation. The frame is loaded with sandbox="allow-scripts" and no
 * allow-same-origin, so the document runs in an opaque origin: it cannot read
 * the site's cookies or storage, and its own CSP below gives it no network at
 * all (connect-src falls back to 'none'). It only talks to its parent over
 * postMessage, and the parent (client/src/components/McpAppFrame.vue) answers
 * only the two read-only catalogue tools. The CSP repeats the sandbox, so the
 * document is sandboxed even when it is opened on its own, and frame-ancestors
 * lets only this site frame it.
 */
import { createHash } from "node:crypto";
import { CATALOG_APP_URI } from "./catalog-widget.mjs";
import { CATALOG_APP_HTML } from "./catalog-branded-widget.mjs";

export const APP_SHOWCASE_FLAG = "ACADEMY_WEB_APP_SHOWCASE";

/** Versioned like the resource URI: a changed view is a new path, never a changed one. */
export const APP_FRAME_PATH = `/app-frame/catalog/${CATALOG_APP_URI.split("/").pop()}`;

/** The inline script of the view, hashed, so it is the only script the frame may run. */
function inlineScriptHashes(html) {
  const hashes = [];
  // Case-insensitive and with any attributes: every script element of the
  // document is hashed, so none can run unlisted or slip past this list.
  for (const match of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    hashes.push(`'sha256-${createHash("sha256").update(match[1], "utf8").digest("base64")}'`);
  }
  if (hashes.length === 0) throw new Error("app frame: the catalogue view has no inline script");
  return hashes;
}

export const APP_FRAME_CSP = [
  "default-src 'none'",
  `script-src ${inlineScriptHashes(CATALOG_APP_HTML).join(" ")}`,
  "style-src 'unsafe-inline'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
  "sandbox allow-scripts",
].join("; ");

// Set by mountAppFrame: with the flag off the path is an ordinary page of the
// site and keeps the site's headers, framing refused.
let frameMounted = false;

/** Exact path only, and only while mounted: anything below or beside it is the SPA's or a 404. */
export const isAppFramePath = (path = "") => frameMounted && path === APP_FRAME_PATH;

/** @param {Record<string, string | undefined>} env */
export function isShowcaseEnabled(env = process.env) {
  if (env[APP_SHOWCASE_FLAG] !== "on") return false;
  if (env.ACADEMY_MCP_APPS !== "on") {
    // Framing a view the endpoint does not serve would show something no assistant can.
    throw new Error(`${APP_SHOWCASE_FLAG}=on requires ACADEMY_MCP_APPS=on`);
  }
  return true;
}

/**
 * Mounts GET APP_FRAME_PATH when the showcase flag is on. Returns whether it
 * mounted. Its headers (CSP, framing, noindex) are set by
 * server/middleware/security-headers.mjs, which runs after every handler.
 *
 * @param {import("hono").Hono} app
 * @param {Record<string, string | undefined>} [env]
 */
export function mountAppFrame(app, env = process.env) {
  if (!isShowcaseEnabled(env)) return false;
  frameMounted = true;
  app.get(APP_FRAME_PATH, (c) => {
    // Immutable per path, like the resource URI it mirrors.
    c.header("Cache-Control", "public, max-age=3600");
    return c.html(CATALOG_APP_HTML);
  });
  return true;
}
