/**
 * The /privacy page: PRIVACY.md as written, for the client view
 * (PrivacyView.vue) and for the server's head tags and no-JavaScript text.
 * Plain .mjs and pure, like mcpGuide.mjs.
 *
 * The policy is PRIVACY_POLICY, generated from PRIVACY.md by
 * scripts/build-privacy-page.mjs and committed, because the runtime image has
 * no PRIVACY.md to read. Nothing here adds wording of its own: the page title
 * is the policy's heading and the meta description is its first paragraph.
 */
import { SITE_ORIGIN, pageTitle } from "./courseMeta.mjs";
import { PRIVACY_POLICY } from "./privacyPolicy.mjs";
import { PRIVACY_PATH } from "./spaRoutes.mjs";

export { PRIVACY_POLICY };

const plainText = (spans) => spans.map((span) => span.text).join("");

/**
 * The policy's heading and first paragraph as plain text: the page title and
 * description. Throws when the policy does not start with them. The generator
 * refuses such a policy, so this only fires on a hand-edited or truncated
 * module, and then at import: a page titled "undefined", or titled with a
 * paragraph, would look served and be wrong.
 */
export function policyLead(blocks) {
  const [heading, lead] = blocks;
  if (heading?.type !== "heading" || heading.level !== 1 || lead?.type !== "paragraph") {
    throw new Error(
      "client/src/seo/privacyPolicy.mjs must start with the policy's heading and first paragraph; regenerate it with `node scripts/build-privacy-page.mjs`",
    );
  }
  return { title: plainText(heading.content), description: plainText(lead.content) };
}

const policy = policyLead(PRIVACY_POLICY);

/** The policy's own heading; the router shows it as the page title. */
export const PRIVACY_TITLE = policy.title;
/** The policy's first paragraph, used as the page description. */
export const PRIVACY_DESCRIPTION = policy.description;

/** Head metadata in the shape practiceHeadMeta() returns, for COURSE_HEAD_TAGS. */
export function privacyHeadMeta() {
  return {
    title: pageTitle(PRIVACY_TITLE),
    description: PRIVACY_DESCRIPTION,
    canonicalUrl: `${SITE_ORIGIN}${PRIVACY_PATH}`,
  };
}
