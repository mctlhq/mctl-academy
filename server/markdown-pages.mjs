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
 *
 * The block deliberately ignores the mount state that /llms.txt follows: it
 * names the production endpoints, and a block that changed with a flag would
 * break the rule above. On a deploy with the public MCP endpoint off, its
 * `mcp` line points at a 404 by design; do not make it conditional.
 */
import Negotiator from "negotiator";
import { SITE_ORIGIN, courseCanonicalUrl, PRACTICE_DESCRIPTION } from "../client/src/seo/courseMeta.mjs";
import {
  MCP_GLAMA_URL,
  MCP_GUIDE_DESCRIPTION,
  MCP_GUIDE_PATH,
  MCP_GUIDE_SCOPE,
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
 * The two representations of a page that has a copy, each exactly as it is
 * served, HTML first. Negotiation is RFC 9110 proactive negotiation as the
 * `negotiator` package (Express's) implements it: the most specific matching
 * range gives an offer its q, the client's order breaks ties between ranges it
 * named, and the offer order (HTML first) breaks ties the header leaves open
 * (`*\/*`, `text/*`, no Accept at all). A range with parameters the copy lacks
 * (`variant=GFM`, another charset) does not match it.
 */
export const PAGE_OFFERS = Object.freeze(["text/html; charset=utf-8", MARKDOWN_CONTENT_TYPE]);

/**
 * Whether the request's Accept header makes the Markdown copy the preferred
 * representation. Anything negotiator cannot settle, or throws on, is HTML.
 *
 * @param {string | undefined} accept
 */
export function prefersMarkdown(accept) {
  try {
    return new Negotiator({ headers: { accept } }).mediaType([...PAGE_OFFERS]) === MARKDOWN_CONTENT_TYPE;
  } catch {
    return false;
  }
}

/**
 * Text as Markdown shows it, inline: whitespace collapsed to single spaces
 * (kept at the ends, so fragments joined around a link or a code span keep
 * their spaces), and punctuation that would start markup escaped -- `<`
 * included, so no text can become raw HTML.
 */
function inline(value) {
  return String(value)
    .replace(/\s+/g, " ")
    .replace(/[\\`*_[\]<>|]/g, "\\$&");
}

/** One whole piece of text: inline, then trimmed. */
const text = (value) => inline(value).trim();

/**
 * A link target the copy may carry: http(s), mailto, or a site path (made
 * absolute). Anything else (`//host`, `javascript:`, `data:`) is refused, and
 * spaces and parentheses are encoded so the target cannot end the link early.
 */
export function linkTarget(href) {
  const value = String(href);
  let url;
  if (value.startsWith("/") && !value.startsWith("//")) url = `${SITE_ORIGIN}${value}`;
  else if (/^(?:https?:\/\/|mailto:)/i.test(value)) url = value;
  else throw new Error(`markdown copy: a link to ${value} is not http(s), mailto or a site path`);
  return url.replace(/[\s()<>]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);
}

const link = (label, href) => `[${text(label)}](${linkTarget(href)})`;

/** A code span fenced with one backtick more than the longest run inside it. */
export function code(value) {
  const body = String(value).replace(/\s+/g, " ");
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = body.startsWith("`") || body.endsWith("`") ? " " : "";
  return `${fence}${pad}${body}${pad}${fence}`;
}
const list = (items) => items.map((item) => `- ${item}`).join("\n");
const HOME_LINK = link("mctl academy home", "/");

function unreadableMock(course, field, value) {
  return new Error(
    `markdown copy: the mock ${field} of course ${course.id} could not be read: ${String(value)} (${typeof value})`,
  );
}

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
  blocks.push(
    `${link("Practice", "/practice")} · ${link("Connect via MCP", MCP_GUIDE_PATH)} · ${link("Support", SUPPORT_PATH)}`,
  );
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
  // The course page reads the mock block whole (CourseView.vue): a block that
  // cannot be read fails the copy, never turns into "no domains".
  const mock = course.mock;
  if (!mock || typeof mock !== "object") throw unreadable(course, "mock");
  if (!Array.isArray(mock.domains)) throw unreadableMock(course, "domains", mock.domains);
  const domains = mock.domains;
  for (const d of domains) {
    if (typeof d?.title !== "string" || !d.title.trim())
      throw unreadableMock(course, "domain title", d?.title);
    if (typeof d.weight !== "number" || !Number.isFinite(d.weight)) {
      throw unreadableMock(course, `weight of ${d.title}`, d.weight);
    }
    if (!Number.isInteger(d.mockQuestions) || d.mockQuestions < 0) {
      throw unreadableMock(course, `quota of ${d.title}`, d.mockQuestions);
    }
    if (!Array.isArray(d.objectives)) throw unreadableMock(course, `objectives of ${d.title}`, d.objectives);
    for (const o of d.objectives) {
      if (typeof o?.title !== "string" || !o.title.trim()) {
        throw unreadableMock(course, `objective title in ${d.title}`, o?.title);
      }
    }
  }
  if (count !== null) {
    for (const field of ["questionCount", "timeLimitMinutes"]) {
      if (!Number.isInteger(mock[field]) || mock[field] <= 0)
        throw unreadableMock(course, field, mock[field]);
    }
  }
  if (count !== null) {
    blocks.push(
      "## Mock exam",
      `A timed ${mock.timeLimitMinutes}-minute run with ${mock.questionCount} questions, ` +
        `drawn from ${domains.length} domains by their weights.`,
    );
  }
  if (domains.length > 0) {
    const items = domains.map((d) => {
      const weight = ` (${d.weight}%)`;
      const quota = `. Mock exam: ${d.mockQuestions} questions.`;
      const objectives = d.objectives.map((o) => `  - ${text(o.title)}`);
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
    text(MCP_GUIDE_SCOPE),
    `${HOME_LINK} · ${link("Glama directory", MCP_GLAMA_URL)}`,
  ];
}

function policySpans(spans) {
  return spans
    .map((span) => {
      if (span.kind === "text") return inline(span.text);
      if (span.kind === "strong") return `**${text(span.text)}**`;
      if (span.kind === "code") return code(span.text);
      throw new Error(`privacy policy: unknown inline kind "${span.kind}"`);
    })
    .join("")
    .trim();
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
    parts
      .map((part) => (typeof part === "string" ? inline(part) : link(part.text, part.href)))
      .join("")
      .trim();
  return [
    `# ${text(SUPPORT_TITLE)}`,
    text(SUPPORT_LEAD),
    ...SUPPORT_SECTIONS.flatMap((s) => [`## ${text(s.heading)}`, paragraph(s.body)]),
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
 * LEGAL.md ends every copy, as the footer ends every page; the support page,
 * whose own text carries it, gets it here once, at the end, like the others.
 */
export function markdownBody(page, catalog, now) {
  const blocks = [...pageBlocks(page, catalog, now), text(SUPPORT_INDEPENDENCE)];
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
