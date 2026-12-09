/**
 * The practice session view, `ui://academy/session/1.0.0` (issues #708 and #746): one self-contained HTML document
 * served as a resource on /mcp/me only, linked by academy_get_session when ACADEMY_MCP_PRACTICE_APP is on. A changed
 * byte is a new URI (a new file and a new constant), never an edit of this one: hosts cache a view by URI. The same
 * bytes are kept at tests/session-app/session-widget.html, which the local harness and the browser suites read;
 * tests/session-app-view-1-served.test.mjs fails when the two copies differ or the digest moves.
 */
import { readFileSync } from "node:fs";

export const SESSION_APP_URI = "ui://academy/session/1.0.0";
export const SESSION_APP_MIME = "text/html;profile=mcp-app";
export const SESSION_APP_SHA256 = "a3163b8356c4d13345a91a6e3818a0e56c8b0884fa39bf3a48c90133bf7f484c";

/** Empty allowlists: the host applies its default-src 'none' baseline, because the view reaches no origin. */
export const SESSION_UI_META = Object.freeze({
  ui: {
    prefersBorder: true,
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
  },
});

export const SESSION_APP_HTML = readFileSync(new URL("./session-widget.html", import.meta.url), "utf8");

/** @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server */
export function registerSessionWidget(server) {
  server.registerResource(
    "academy-session-view",
    SESSION_APP_URI,
    {
      title: "Practice session",
      description: "Inline practice card.",
      mimeType: SESSION_APP_MIME,
      _meta: SESSION_UI_META,
    },
    async () => ({
      contents: [
        { uri: SESSION_APP_URI, mimeType: SESSION_APP_MIME, text: SESSION_APP_HTML, _meta: SESSION_UI_META },
      ],
    }),
  );
}
