/**
 * Markdown copies of the public pages, for AI agents: /index.md for the home
 * page, /practice.md, /mcp-guide.md, /privacy.md, /support.md, /terms.md and
 * /courses/<id>.md for every course of the catalog -- the pages of the
 * sitemap. server/app.mjs serves each at its .md address and in place of the
 * HTML when a request for the page itself asks for `Accept: text/markdown`.
 *
 * Every copy is the fixed AGENT_BLOCK, one blank line, then the page. The page
 * is built per request from the sources the HTML is rendered from: the course
 * catalog server/app.mjs loads at boot and the shared modules of
 * client/src/seo/ that the views and the <noscript> text of server/spa.mjs
 * use. No text is copied by hand; tests/markdown-pages.test.mjs checks that
 * every piece of the page's <noscript> text is in its copy.
 *
 * Public facts only, the same rule as /llms.txt (server/llms-txt.mjs): course
 * titles, summaries, counts, domains with their weights and the mock exam's
 * size and time limit come from the catalog. No question, option, explanation
 * or evidence text is ever read here.
 *
 * Keep AGENT_BLOCK STABLE. Some readers hash whole pages, so a block that
 * changes (a date, a version, a count, the page's own URL) makes every page
 * look changed although its text did not: that is what happened when docs
 * hosts started to prepend one (mctlhq/mctl-academy#975). The block is the
 * same on every page, holds only fixed URLs, and its only top-level key is
 * `agent`, a mapping: readers that hash pages strip front matter of exactly
 * that shape. It changes only when one of its endpoints changes. Counts
 * belong in the page body, never in the block.
 */
import { SITE_ORIGIN, courseCanonicalUrl, PRACTICE_DESCRIPTION } from "../client/src/seo/courseMeta.mjs";
import {
  MCP_GLAMA_URL,
  MCP_GUIDE_DESCRIPTION,
  MCP_GUIDE_PATH,
  MCP_HOSTS,
  MCP_ME_URL,
  MCP_NEVER,
  MCP_PERSONAL_FACTS,
  MCP_PERSONAL_HOSTS,
  MCP_PERSONAL_TOOL,
  MCP_TOOLS,
  MCP_URL,
  MCP_VERIFIED_RULE,
  mcpHostReport,
} from "../client/src/seo/mcpGuide.mjs";
import { HOME_HEADING, HOME_LEAD, PRACTICE_HEADING } from "../client/src/seo/noscriptContent.mjs";
import { PRIVACY_POLICY } from "../client/src/seo/privacyPage.mjs";
import { COURSE_PATH_PREFIX, PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../client/src/seo/spaRoutes.mjs";
import {
  SUPPORT_INDEPENDENCE,
  SUPPORT_LEAD,
  SUPPORT_SECTIONS,
  SUPPORT_TITLE,
} from "../client/src/seo/supportPage.mjs";
import { TERMS_LEAD, TERMS_SECTIONS, TERMS_TITLE } from "../client/src/seo/termsPage.mjs";

export const MARKDOWN_CONTENT_TYPE = "text/markdown; charset=utf-8";

/** Sent with every copy: the site's index for agents. */
export const MARKDOWN_DESCRIBEDBY_LINK = '</llms.txt>; rel="describedby"; type="text/plain"';

/**
 * The front matter every copy starts with, byte for byte the same on every
 * page. See the file comment before changing anything in it.
 */
export const AGENT_BLOCK = [
  "---",
  "agent:",
  "  instructions: Markdown copy of an MCTL Academy page. Connect the MCP server to read the course catalog; sign in for your own progress.",
  "  index: https://academy.mctl.ai/llms.txt",
  "  mcp: https://academy.mctl.ai/mcp",
  "  apps: https://mctl.ai/agents.json",
  "---",
  "",
].join("\n");

/** The fixed pages with a copy: the sitemap's (scripts/build-content-bundle.mjs) besides the courses. */
export const MARKDOWN_STATIC_PATHS = Object.freeze([
  "/",
  "/practice",
  MCP_GUIDE_PATH,
  PRIVACY_PATH,
  SUPPORT_PATH,
  TERMS_PATH,
]);

/** The address of a page's copy: /index.md for the home page, the page's own path plus .md otherwise. */
export function markdownPathOf(pagePath) {
  return pagePath === "/" ? "/index.md" : `${pagePath}.md`;
}

/** The copy's full URL, for /llms.txt. */
export function markdownUrlOf(pagePath) {
  return `${SITE_ORIGIN}${markdownPathOf(pagePath)}`;
}

/**
 * The page a classified SPA path (server/spa.mjs classifySpaPath) has a copy
 * of, as its canonical path, or null: a course of the catalog or one of the
 * fixed pages above. Per-learner views, the admin page and 404s have none.
 */
export function markdownPagePath(page) {
  if (page?.kind === "course") return `${COURSE_PATH_PREFIX}${page.course.id}`;
  if (page?.kind === "page" && MARKDOWN_STATIC_PATHS.includes(page.path)) return page.path;
  return null;
}

/**
 * Which page a .md request path is the copy of, in the shape classifySpaPath
 * returns, or null. Matched exactly: a copy has one address, so another case,
 * a trailing slash or an id outside the catalog is not found.
 */
export function classifyMarkdownPath(path, catalog) {
  if (path === "/index.md") return { kind: "page", path: "/" };
  if (!path.endsWith(".md")) return null;
  const pagePath = path.slice(0, -".md".length);
  if (pagePath !== "/" && MARKDOWN_STATIC_PATHS.includes(pagePath)) return { kind: "page", path: pagePath };
  if (pagePath.startsWith(COURSE_PATH_PREFIX)) {
    const id = pagePath.slice(COURSE_PATH_PREFIX.length);
    const course = catalog.find((c) => c.id === id);
    if (course) return { kind: "course", course };
  }
  return null;
}

/**
 * Whether an Accept header asks for Markdown: a `text/markdown` entry whose
 * q is not zero. Wildcards do not count; a browser's Accept never names it.
 */
export function acceptsMarkdown(accept) {
  if (typeof accept !== "string") return false;
  return accept.split(",").some((entry) => {
    const [type, ...params] = entry.split(";").map((part) => part.trim().toLowerCase());
    if (type !== "text/markdown") return false;
    const q = params.find((p) => p.startsWith("q="));
    return q === undefined || Number(q.slice(2)) > 0;
  });
}

/** Text as Markdown shows it: punctuation that would start markup is escaped, and the text is one line. */
function text(value) {
  return String(value)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[\\`*_[\]<>|]/g, "\\$&");
}

function absolute(href) {
  return href.startsWith("/") ? `${SITE_ORIGIN}${href}` : href;
}

const link = (label, href) => `[${text(label)}](${absolute(href)})`;
const code = (value) => `\`${String(value)}\``;
const list = (items) => items.map((item) => `- ${item}`).join("\n");
const HOME_LINK = link("mctl academy home", "/");

function unreadable(course, field) {
  return new Error(
    `markdown copy: the ${field} of course ${course.id} could not be read: ` +
      `${String(course[field])} (${typeof course[field]})`,
  );
}

/**
 * What a course says about its questions, by the rule of /llms.txt: an
 * availability that is not a boolean, or an available course without a
 * finite count, throws. "Could not read" is never "nothing published".
 */
function courseCount(course) {
  if (course.available === false) return null;
  if (course.available !== true) throw unreadable(course, "available");
  const count = course.publishedQuestionCount;
  if (typeof count !== "number" || !Number.isFinite(count))
    throw unreadable(course, "publishedQuestionCount");
  return count;
}

function courseTitle(course) {
  if (typeof course.title !== "string" || !course.title.trim()) throw unreadable(course, "title");
  if (course.summary !== undefined && typeof course.summary !== "string") throw unreadable(course, "summary");
  return course.title;
}

/** One course as a list item: its link, summary and question count. */
function courseLine(course) {
  const title = courseTitle(course);
  const count = courseCount(course);
  const state = count === null ? "Coming soon." : `${count} practice questions.`;
  const notes = course.summary ? `${text(course.summary)} ${state}` : state;
  return `${link(title, courseCanonicalUrl(course.id))}: ${notes}`;
}

const courseLinks = (catalog, exceptId) =>
  list(catalog.filter((c) => c.id !== exceptId).map((c) => link(courseTitle(c), `/courses/${c.id}`)));

function homePage(catalog) {
  const blocks = [`# ${text(HOME_HEADING)}`, text(HOME_LEAD)];
  if (catalog.length > 0) blocks.push("## Courses", list(catalog.map(courseLine)));
  blocks.push(`${link("Practice", "/practice")} · ${link("Connect via MCP", MCP_GUIDE_PATH)}`);
  return blocks;
}

function practicePage(catalog) {
  const blocks = [`# ${text(PRACTICE_HEADING)}`, text(PRACTICE_DESCRIPTION)];
  if (catalog.length > 0) blocks.push("## Choose a course", list(catalog.map(courseLine)));
  blocks.push(HOME_LINK);
  return blocks;
}

function coursePage(course, catalog) {
  const title = courseTitle(course);
  const count = courseCount(course);
  const blocks = [`# ${text(title)}`];
  if (course.summary) blocks.push(text(course.summary));
  if (count === null) {
    blocks.push("Coming soon. The syllabus below is a preview of the planned practice track.");
  } else {
    blocks.push(
      `${count} practice questions. Free, no sign-up needed to start.`,
      `${link("Start practice", "/practice")}`,
    );
  }
  const mock = course.mock;
  const domains = Array.isArray(mock?.domains) ? mock.domains : [];
  if (
    count !== null &&
    Number.isInteger(mock?.questionCount) &&
    Number.isInteger(mock?.timeLimitMinutes) &&
    mock.questionCount > 0
  ) {
    blocks.push(
      "## Mock exam",
      `A timed ${mock.timeLimitMinutes}-minute run with ${mock.questionCount} questions, ` +
        `drawn from ${domains.length} domains by their weights.`,
    );
  }
  if (domains.length > 0) {
    const items = domains.map((d) => {
      const weight = typeof d.weight === "number" ? ` (${d.weight}%)` : "";
      const quota = Number.isInteger(d.mockQuestions) ? `. Mock exam: ${d.mockQuestions} questions.` : "";
      const objectives = (d.objectives ?? []).map((o) => `  - ${text(o.title)}`);
      return [`- ${text(d.title)}${weight}${quota}`, ...objectives].join("\n");
    });
    blocks.push("## Practice domains & syllabus", items.join("\n"));
  }
  blocks.push("## Explore other courses", courseLinks(catalog, course.id), HOME_LINK);
  return blocks;
}

/** The host entries of one endpoint, as the guide and its <noscript> text word them (mcpHostReport). */
function hostEntries(hosts, endpoint, level, now) {
  return hosts.flatMap((host) => {
    const report = mcpHostReport(host.id, endpoint, now);
    return [
      `${"#".repeat(level)} ${text(host.name)}: ${text(report.label)}`,
      list(report.lines.map((line) => text(line.text))),
    ];
  });
}

function mcpGuidePage(now) {
  return [
    "# Connect MCTL Academy over MCP",
    text(MCP_GUIDE_DESCRIPTION),
    `Server URL: ${code(MCP_URL)}`,
    "## Tools",
    list(MCP_TOOLS.map((t) => `${code(t.name)}: ${text(t.returns)}`)),
    "## Never returned by the public endpoint",
    list(MCP_NEVER.map(text)),
    "## Hosts on the public server",
    text(MCP_VERIFIED_RULE),
    ...hostEntries(MCP_HOSTS, "/mcp", 3, now),
    "## Your progress",
    `Personal server URL: ${code(MCP_ME_URL)}. It adds ${code(MCP_PERSONAL_TOOL.name)} after you sign in.`,
    list(MCP_PERSONAL_FACTS.map(text)),
    "### Hosts on the personal server",
    text(MCP_VERIFIED_RULE),
    ...hostEntries(MCP_PERSONAL_HOSTS, "/mcp/me", 4, now),
    `${HOME_LINK} · ${link("Glama directory", MCP_GLAMA_URL)}`,
  ];
}

function policySpans(spans) {
  return spans
    .map((span) => {
      if (span.kind === "text") return text(span.text);
      if (span.kind === "strong") return `**${text(span.text)}**`;
      if (span.kind === "code") return code(span.text);
      throw new Error(`privacy policy: unknown inline kind "${span.kind}"`);
    })
    .join("");
}

/** PRIVACY.md as the page shows it, block for block (client/src/seo/privacyPolicy.mjs). */
function privacyPage() {
  const blocks = PRIVACY_POLICY.map((/** @type {any} */ block) => {
    switch (block.type) {
      case "heading":
        if (!Number.isInteger(block.level) || block.level < 1 || block.level > 6) {
          throw new Error(`privacy policy: heading level ${block.level}`);
        }
        return `${"#".repeat(block.level)} ${policySpans(block.content)}`;
      case "paragraph":
        return policySpans(block.content);
      case "list":
        return list(block.items.map(policySpans));
      case "table": {
        const row = (cells) => `| ${cells.map(policySpans).join(" | ")} |`;
        return [
          row(block.header),
          `|${block.header.map(() => " --- |").join("")}`,
          ...block.rows.map(row),
        ].join("\n");
      }
      default:
        throw new Error(`privacy policy: unknown block type "${block.type}"`);
    }
  });
  return [...blocks, HOME_LINK];
}

function supportPage() {
  const paragraph = (parts) =>
    parts.map((part) => (typeof part === "string" ? text(part) : link(part.text, part.href))).join("");
  return [
    `# ${text(SUPPORT_TITLE)}`,
    text(SUPPORT_LEAD),
    ...SUPPORT_SECTIONS.flatMap((s) => [`## ${text(s.heading)}`, paragraph(s.body)]),
    text(SUPPORT_INDEPENDENCE),
    HOME_LINK,
  ];
}

function termsPage() {
  return [
    `# ${text(TERMS_TITLE)}`,
    text(TERMS_LEAD),
    ...TERMS_SECTIONS.flatMap(({ heading, body }) => [`## ${text(heading)}`, text(body)]),
    [
      link("Privacy", PRIVACY_PATH),
      link("Support", SUPPORT_PATH),
      link("Legal", "https://github.com/mctlhq/mctl-academy/blob/main/LEGAL.md"),
    ].join(" · "),
  ];
}

function pageBlocks(page, catalog, now) {
  if (page.kind === "course") return coursePage(page.course, catalog);
  switch (page.path) {
    case "/":
      return homePage(catalog);
    case "/practice":
      return practicePage(catalog);
    case MCP_GUIDE_PATH:
      return mcpGuidePage(now);
    case PRIVACY_PATH:
      return privacyPage();
    case SUPPORT_PATH:
      return supportPage();
    case TERMS_PATH:
      return termsPage();
    default:
      throw new Error(`markdown copy: no copy of ${page.path}`);
  }
}

/**
 * The page's text without the agent block. The independence sentence of
 * LEGAL.md ends every copy, as the footer ends every page; the support page
 * already carries it in its own text.
 */
export function markdownBody(page, catalog, now) {
  const blocks = pageBlocks(page, catalog, now);
  const independence = text(SUPPORT_INDEPENDENCE);
  if (!blocks.includes(independence)) blocks.push(independence);
  return `${blocks.join("\n\n")}\n`;
}

/**
 * The whole copy of one page: the agent block, one blank line, the page.
 * Pure: `now` dates the MCP guide's host entries, as it dates the HTML's.
 *
 * @param {{ kind: string, path?: string, course?: any }} page as classifySpaPath or classifyMarkdownPath return it
 * @param {ReadonlyArray<any>} catalog
 * @param {Date | number} [now]
 */
export function buildMarkdownPage(page, catalog, now = new Date()) {
  return `${AGENT_BLOCK}\n${markdownBody(page, catalog, now)}`;
}
