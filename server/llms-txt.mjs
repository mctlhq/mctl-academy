/**
 * /llms.txt: a short plain-text description of the site addressed to AI
 * agents, in the layout proposed at llmstxt.org: a title, a one-line summary,
 * free text, then "## Section" lists of `- [name](url): notes` links.
 *
 * It is rendered per request from the course catalog server/app.mjs loads at
 * boot. It is deliberately not a file in client/public and not an output of
 * scripts/build-content-bundle.mjs: that script also runs in the Source drift
 * and Content replenish workflows, which commit only content/, the bundle and
 * the catalog, so one more generated file would be left modified in every run.
 *
 * Public facts only. Course titles, summaries and counts come from the
 * catalog, which carries no certification naming by construction (LEGAL.md).
 * The prose is wording the site already publishes: sentences imported from
 * client/src/seo/, the footer's independence sentence, and short labels in
 * the words of the pages' no-JavaScript text. The file carries no question,
 * option, explanation or evidence text and no certification name, and it says
 * nothing about which assistant works with the endpoints: host compatibility
 * is the guide's subject, with its own evidence rule. tests/llms-txt.test.mjs
 * holds the file to all of that.
 *
 * An MCP endpoint is advertised only when this server mounted it.
 * server/app.mjs passes the mount state it reports through GET
 * /api/mcp-status, and only the exact value `true` advertises an endpoint: a
 * state that is missing or is anything else was not determined, and is not
 * rendered as mounted.
 *
 * The file also lists the Markdown copies of the pages it links to
 * (server/markdown-pages.mjs) and says how to strip their agent block.
 *
 * The route sends X-Robots-Tag: noindex. The file is meant to be fetched by
 * assistants, not to be a search result, and LEGAL.md rules out targeting
 * certification keywords in search.
 */
import { courseCanonicalUrl, practiceHeadMeta, SITE_ORIGIN } from "../client/src/seo/courseMeta.mjs";
import {
  MCP_ME_URL,
  MCP_PERSONAL_FACTS,
  MCP_PERSONAL_TOOL,
  MCP_TOOLS,
  MCP_GUIDE_PATH,
  MCP_URL,
  mcpGuideHeadMeta,
} from "../client/src/seo/mcpGuide.mjs";
import { HOME_HEADING, HOME_LEAD } from "../client/src/seo/noscriptContent.mjs";
import { markdownUrlOf } from "./markdown-pages.mjs";

export const LLMS_TXT_PATH = "/llms.txt";
export const LLMS_TXT_CONTENT_TYPE = "text/plain; charset=utf-8";

/**
 * Free text about the Markdown copies (server/markdown-pages.mjs). The second
 * sentence is the one the shared spec asks every MCTL site to carry, word for
 * word: readers that compare page versions strip that block first.
 */
export const MARKDOWN_COPIES_NOTE =
  "Every page listed here has a Markdown copy, listed under Markdown copies, and its own URL answers `Accept: text/markdown` with that copy. " +
  "Each copy starts with the same short front-matter block whose only key is `agent`; strip it before comparing page versions.";

/**
 * The independence sentence of LEGAL.md, as the footer shows it on every page
 * (client/src/components/AppFooter.vue). It is the one place this file names a
 * vendor; a test keeps the three copies equal.
 */
export const INDEPENDENCE_DISCLAIMER =
  "mctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other certification vendor.";

/** Catalog text on one line: a title or summary must not start a list item of its own. */
function oneLine(value) {
  return String(value).replace(/\s+/g, " ").trim();
}

/**
 * Link text: a square bracket in a title must not end the link early, and a
 * backslash must not turn the character after it into an escape.
 */
function linkText(value) {
  return oneLine(value).replace(/[\\[\]]/g, "\\$&");
}

/**
 * What a course line says about its questions. "Could not read" is never
 * "nothing published": the home page's static summary (homeRootSummary in
 * client/src/seo/noscriptContent.mjs) announces any course it cannot count as
 * coming soon, and this file must not. Only a course the catalog marks
 * unavailable is announced; an availability that is not a boolean, or an
 * available course without a finite count, throws, and the route answers with
 * an error instead of a statement nobody read from the catalog.
 */
function courseState(course) {
  if (course.available === false) return "Coming soon.";
  if (course.available !== true) {
    throw new Error(
      `llms.txt: the availability of course ${course.id} could not be read: ` +
        `${String(course.available)} (${typeof course.available})`,
    );
  }
  const count = course.publishedQuestionCount;
  if (typeof count !== "number" || !Number.isFinite(count)) {
    throw new Error(
      `llms.txt: course ${course.id} is available but its published question count could not be read: ` +
        `${String(count)} (${typeof count})`,
    );
  }
  return `${count} practice questions.`;
}

function unreadableText(course, field) {
  return new Error(
    `llms.txt: the ${field} of course ${course.id} could not be read: ` +
      `${String(course[field])} (${typeof course[field]})`,
  );
}

function courseEntry(course) {
  // A field that is not text was not read; printing it would publish
  // "undefined" or "[object Object]" as a course's name or description. The
  // catalog may omit a summary, but not hold something else in its place.
  const { title, summary } = course;
  if (typeof title !== "string" || !title.trim()) throw unreadableText(course, "title");
  if (summary !== undefined && typeof summary !== "string") throw unreadableText(course, "summary");
  const state = courseState(course);
  const notes = summary ? `${oneLine(summary)} ${state}` : state;
  return `[${linkText(title)}](${courseCanonicalUrl(course.id)}): ${notes}`;
}

/**
 * The whole file for one catalog and one mount state. Pure: no clock, no
 * environment, no file read, so the same arguments always give the same bytes.
 *
 * @param {ReadonlyArray<{ id: string, title: string, summary?: string, available: boolean, publishedQuestionCount: number }>} catalog
 * @param {{ catalog?: unknown, personal?: unknown }} [mounted] which MCP
 *   endpoints this server mounted, in the shape of GET /api/mcp-status:
 *   `catalog` is the public one, `personal` the signed-in one. Only `true`
 *   counts as mounted.
 */
export function buildLlmsTxt(catalog, mounted = {}) {
  const practice = practiceHeadMeta();
  const guide = mcpGuideHeadMeta();
  const list = (items) => items.map((item) => `- ${item}`).join("\n");
  const publicMounted = mounted?.catalog === true;
  const personalMounted = mounted?.personal === true;
  const blocks = ["# mctl Academy", `> ${HOME_HEADING}`, HOME_LEAD, INDEPENDENCE_DISCLAIMER];
  // The endpoints are not pages to fetch, so they are free text above the
  // link sections, each URL alone at the end of its line. An endpoint that is
  // not mounted gets no line at all: neither its URL nor what it offers.
  if (publicMounted) {
    blocks.push(
      `Public MCP server URL: ${MCP_URL}`,
      list(MCP_TOOLS.map((tool) => `${tool.name}: ${tool.returns}`)),
    );
  }
  if (personalMounted) {
    blocks.push(
      `Personal MCP server URL: ${MCP_ME_URL}`,
      list([`It adds ${MCP_PERSONAL_TOOL.name} after you sign in.`, ...MCP_PERSONAL_FACTS]),
    );
  }
  blocks.push(MARKDOWN_COPIES_NOTE);
  // The guide page is always there, but its description offers both
  // connections, so it goes with the link only while both are mounted.
  const guideLink = `[Connect via MCP](${guide.canonicalUrl})`;
  blocks.push(
    "## Pages",
    list([
      `[Home](${SITE_ORIGIN}/)`,
      `[Practice](${practice.canonicalUrl}): ${practice.description}`,
      publicMounted && personalMounted ? `${guideLink}: ${guide.description}` : guideLink,
    ]),
  );
  // A link section with no link says nothing; an empty catalog gets no heading.
  if (catalog.length > 0) blocks.push("## Courses", list(catalog.map(courseEntry)));
  // The copies of the pages above, in the same order. The course lines were
  // checked by courseEntry already, so a title here is text.
  blocks.push(
    "## Markdown copies",
    list([
      `[Home](${markdownUrlOf("/")})`,
      `[Practice](${markdownUrlOf("/practice")})`,
      `[Connect via MCP](${markdownUrlOf(MCP_GUIDE_PATH)})`,
      ...catalog.map((c) => `[${linkText(c.title)}](${markdownUrlOf(`/courses/${c.id}`)})`),
    ]),
  );
  return `${blocks.join("\n\n")}\n`;
}
