/**
 * The /support page: one source for the client view (SupportView.vue) and for
 * the server's head tags and no-JavaScript text, so the two cannot differ.
 * Plain .mjs and pure, like mcpGuide.mjs.
 *
 * Every sentence below is public wording, fixed as a whole: changing it is the
 * owner's decision. It restates what the repository already records
 * (SECURITY.md, PRIVACY.md, LEGAL.md, docs/mcp-personal-pilot.md,
 * ReportModal.vue) and promises nothing beyond that.
 * tests/support-page.test.mjs holds the same text, so a changed or added
 * sentence is a red build rather than a quiet edit.
 */
import { SITE_ORIGIN, pageTitle } from "./courseMeta.mjs";
import { MCP_GUIDE_PATH } from "./mcpGuide.mjs";
import { PRIVACY_PATH, SUPPORT_PATH } from "./spaRoutes.mjs";

export const SUPPORT_ISSUES_URL = "https://github.com/mctlhq/mctl-academy/issues";
export const SUPPORT_ADVISORY_URL = "https://github.com/mctlhq/mctl-academy/security/advisories/new";

/** The page's heading; the router and the document title use it too. */
export const SUPPORT_TITLE = "Support";

/** The paragraph under the heading, also the page description. */
export const SUPPORT_LEAD =
  "mctl Academy is a small project with one main maintainer. There is no guaranteed response time. Reports are read and triaged as they come in.";

const link = (text, href) => Object.freeze({ text, href });
const section = (heading, ...body) => Object.freeze({ heading, body: Object.freeze(body) });

/** One heading and one paragraph each. A paragraph is text and links, in order. */
export const SUPPORT_SECTIONS = Object.freeze([
  section(
    "Questions and problems",
    "Open an issue in the project repository: ",
    link(SUPPORT_ISSUES_URL, SUPPORT_ISSUES_URL),
    ". Issues are public, so do not put personal data, passwords or tokens in one.",
  ),
  section(
    "A problem with a practice question",
    "Choose 'Report' on the question. It opens a pre-filled GitHub issue for that question, which you can review before you submit it.",
  ),
  section(
    "Connecting an AI assistant",
    "Setup steps are on the ",
    link("Connect via MCP", MCP_GUIDE_PATH),
    " page. If the connection to your progress stops working: 'invalid token' after some time means the app's access expired and it did not renew it, so connect the app again; 'insufficient scope' means the app was allowed less than it asks for, so connect it again and approve the request; in ChatGPT, for the public server, set Authentication to 'No authentication'. You can disconnect an app at any time under Connected apps in your account menu.",
  ),
  section(
    "Your data",
    "The ",
    link("Privacy", PRIVACY_PATH),
    " page lists what is stored. You can delete your account from the account menu; deletion takes effect immediately.",
  ),
  section(
    "Security problems",
    "Do not open a public issue for a vulnerability. Report it privately through GitHub Security Advisories: ",
    link(SUPPORT_ADVISORY_URL, SUPPORT_ADVISORY_URL),
    ".",
  ),
]);

/** The independence disclaimer of LEGAL.md, word for word. */
export const SUPPORT_INDEPENDENCE =
  "mctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other certification vendor.";

/** Head metadata in the shape practiceHeadMeta() returns, for COURSE_HEAD_TAGS. */
export function supportHeadMeta() {
  return {
    title: pageTitle(SUPPORT_TITLE),
    description: SUPPORT_LEAD,
    canonicalUrl: `${SITE_ORIGIN}${SUPPORT_PATH}`,
  };
}
