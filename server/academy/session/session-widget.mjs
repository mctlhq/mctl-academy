/**
 * The practice session view, `ui://academy/session/1.10.0` (issues #708 and #746): one self-contained HTML document
 * served as a resource on /mcp/me only, with the read tools of the practice pilot, and linked by academy_get_session. A changed
 * byte is a new URI (a new constant, and a new pinned copy under tests/), never new bytes at an old URI: hosts cache a
 * view by URI. The same bytes are kept at tests/session-app/session-widget-1.10.0.html, which the local harness and
 * the browser suites read;
 * tests/session-app-view-1-served.test.mjs fails when the two copies differ or the digest moves.
 *
 * 1.1.0 differs from 1.0.0 (still pinned at tests/session-app/session-widget.html) in one thing: it also reads a
 * successful result whose `snapshot` is null as "no practice session is open". academy_get_session by course answers
 * that way instead of with an error, because ChatGPT renders no view for a result with `isError` (issue #746).
 *
 * 1.2.0 (pinned at tests/session-app/session-widget-1.2.0.html; 1.1.0 stays pinned there too) is 1.1.0 restyled in
 * the MCTL palette of the catalogue card (accent primary actions, the picked and the right or wrong option marked),
 * and the height it reports to the host only grows, up to 560 px (700 px since 1.10.0), past which the card scrolls: in ChatGPT the card
 * jumped up and down between a question and its feedback. It sends the same messages and draws the same nodes.
 *
 * 1.3.0 (pinned at tests/session-app/session-widget-1.3.0.html; 1.2.0 stays pinned there too) reads a delivered
 * `not_found` error by its course key. Since 1.1.0 no open session of the pilot course is a null snapshot, so an
 * error that keeps the key comes from an unknown session id: "That practice session no longer exists.", not "No
 * practice session is open.". Without the key it came from another course, as before.
 *
 * 1.4.0 (pinned at tests/session-app/session-widget-1.4.0.html; 1.3.0 stays pinned there too) adds Back to the
 * results list of a finished session: it hides the list and returns to the summary, with no tool call. A feedback source
 * with an https address is a link the host opens (`ui/open-link`, only with `openLinks`), else its address is shown.
 *
 * 1.5.0 (pinned at tests/session-app/session-widget-1.5.0.html; 1.4.0 stays pinned there too) reads the session once
 * after a submit, skip or finish of unknown outcome. ChatGPT does not hand the view a refusal of a write, so a refused
 * one looked unknown. The card and Retry stay (Retry may replay a recorded answer): a changed session is said, an
 * unchanged one gives Retry the fresh receipt.
 *
 * 1.6.0 (pinned at tests/session-app/session-widget-1.6.0.html; 1.5.0 stays pinned there too) reads a result without
 * `isError` whose `structuredContent` carries `error` as the typed refusal it already handled as an error. The server
 * answers every refusal but authorization that way (design.md, amendment of 2026-12-13), because ChatGPT hands the
 * view no `structuredContent` of an error result. The error shape is still read.
 *
 * 1.7.0 (pinned at tests/session-app/session-widget-1.7.0.html; 1.6.0 stays pinned there too) treats a `ui/open-link`
 * the host does not answer within 10 s as a refused one, and puts the address of either in a line of its own,
 * written by the latest click only and cleared when its screen is left or a new result is delivered. No link is
 * replaced or relabelled: a redraw dropped such a fallback, and a late one removed a link that had since worked.
 *
 * 1.8.0 (pinned at tests/session-app/session-widget-1.8.0.html; 1.7.0 stays pinned there too) no longer says
 * "Nothing was recorded" when a Retry of an unknown write is refused: the content gate refuses an exact replay too,
 * once its item is withdrawn, so the earlier try may have been recorded. A link answered after teardown writes
 * nothing, and a null snapshot means "no session" only on a result with neither `isError` nor an `error` field, and
 * a link clicked after teardown sends nothing.
 *
 * 1.9.0 (pinned at tests/session-app/session-widget-1.9.0.html; 1.8.0 stays pinned there too) reads a refused start
 * with `no_eligible_questions` as "no new or missed questions are available", not as a generic refusal, and offers
 * Practice all again, a start of the same course with `filter: "all"`. A start from the card picks only the
 * remaining questions (unseen or last answered wrong) of the permitted list, so a learner who has answered every one
 * of them correctly could not start at all. A refusal of that second start is the generic one.
 *
 * 1.10.0 (pinned at tests/session-app/session-widget-1.10.0.html; 1.9.0 stays pinned there too) keeps the count and
 * Next of an answered question in a footer stuck to the bottom of the card, and raises the reported height from 560 to
 * 700 px: under the explanations of four options, Sources and Next were out of sight.
 */
import { readFileSync } from "node:fs";

export const SESSION_APP_URI = "ui://academy/session/1.10.0";
export const SESSION_APP_MIME = "text/html;profile=mcp-app";
export const SESSION_APP_SHA256 = "e9876133bec6a82916c6bd90ab39fa683f17accef6cfb4e8bcfaf7f9a4c2b71c";

/** Empty allowlists: the host applies its default-src 'none' baseline, because the view reaches no origin. */
export const SESSION_UI_META = Object.freeze({
  ui: {
    prefersBorder: true,
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
  },
});

export const SESSION_APP_HTML = readFileSync(new URL("./session-widget.html", import.meta.url), "utf8");

/**
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {(extra: any) => Promise<string | null>} refusal the per-read check of the practice tools (eligibility,
 *   window and effective scopes, R18): null lets the read through, a code refuses it. A refused read is an error that
 *   carries that code (`not_available`, `unavailable`, `insufficient_scope`, `unauthorized`), never the document, so a
 *   consent that could not be read is never reported as a missing scope. It is required: registering the view without
 *   it throws, so a future caller cannot serve the document unchecked. mcp-tools.mjs passes the real check; the
 *   document check of tests/no-model-call.test.mjs passes one that lets every read through (REGISTRAR_ARGS).
 */
export function registerSessionWidget(server, refusal) {
  if (typeof refusal !== "function")
    throw new TypeError("registerSessionWidget: the per-read check is required");
  server.registerResource(
    "academy-session-view",
    SESSION_APP_URI,
    {
      title: "Practice session",
      description: "Inline practice card.",
      mimeType: SESSION_APP_MIME,
      _meta: SESSION_UI_META,
    },
    async (/** @type {any} */ _uri, /** @type {any} */ extra) => {
      const code = await refusal(extra);
      if (code !== null) throw new Error(code);
      return {
        contents: [
          {
            uri: SESSION_APP_URI,
            mimeType: SESSION_APP_MIME,
            text: SESSION_APP_HTML,
            _meta: SESSION_UI_META,
          },
        ],
      };
    },
  );
}
