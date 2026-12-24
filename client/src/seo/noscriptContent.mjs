/**
 * Static fallback body for the SPA document, rendered by server/spa.mjs.
 *
 * The page is a client-rendered Vue app: its initial HTML used to be an empty
 * `<div id="root">`, so a no-JavaScript visitor or a crawler that does not
 * run scripts saw about eight words. server/spa.mjs now appends a
 * `<noscript>` block after the mount point carrying the page's real heading,
 * text and links. It is inert when JavaScript runs (browsers do not render
 * `<noscript>` content then), so SPA mounting and the visible UI are
 * unchanged. Plain .mjs and pure (no DOM, no Node APIs), like courseMeta.mjs.
 *
 * Every value comes from the course catalog, the constants below, the shared
 * page modules, the MCP guide's data and capability record or the generated
 * privacy policy, and is HTML-escaped here.
 */

import { PRACTICE_DESCRIPTION } from "./courseMeta.mjs";
import {
  MCP_GLAMA_URL,
  MCP_GUIDE_DESCRIPTION,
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
} from "./mcpGuide.mjs";
import { PRIVACY_POLICY } from "./privacyPage.mjs";
import { PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "./spaRoutes.mjs";
import { SUPPORT_INDEPENDENCE, SUPPORT_LEAD, SUPPORT_SECTIONS, SUPPORT_TITLE } from "./supportPage.mjs";

import { TERMS_LEAD, TERMS_SECTIONS, TERMS_TITLE } from "./termsPage.mjs";

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (value) => String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);

export const HOME_HEADING =
  "Practice questions for AI cloud certifications, each one checked against its source.";
export const HOME_LEAD =
  "Every question is written from public product documentation, reviewed independently, and cites the page that supports its answer. Pick a course, practice, review your mistakes, then try a timed mock exam.";
export const PRACTICE_HEADING = "Practice questions";
export const PRACTICE_LEAD = PRACTICE_DESCRIPTION;
export const NOSCRIPT_NOTICE =
  "This site's practice sessions need JavaScript. The course overview on this page is plain HTML.";

function courseLinks(catalog, exceptId) {
  const items = catalog
    .filter((c) => c.id !== exceptId)
    .map((c) => `<li><a href="/courses/${esc(c.id)}">${esc(c.title)}</a></li>`)
    .join("");
  return `<ul>${items}</ul>`;
}

function courseBody(course, catalog) {
  const domains = (course.mock?.domains ?? [])
    .map((d) => {
      const objectives = (d.objectives ?? []).map((o) => `<li>${esc(o.title)}</li>`).join("");
      const weight = typeof d.weight === "number" ? ` (${esc(d.weight)}%)` : "";
      return `<li>${esc(d.title)}${weight}${objectives ? `<ul>${objectives}</ul>` : ""}</li>`;
    })
    .join("");
  const stats = course.available
    ? `<p>${esc(course.publishedQuestionCount)} practice questions. Free, no sign-up needed to start.</p>`
    : "<p>Coming soon. The syllabus below is a preview of the planned practice track.</p>";
  return (
    `<h1>${esc(course.title)}</h1>` +
    (course.summary ? `<p>${esc(course.summary)}</p>` : "") +
    stats +
    (domains ? `<h2>Practice domains &amp; syllabus</h2><ul>${domains}</ul>` : "") +
    `<h2>Explore other courses</h2>${courseLinks(catalog, course.id)}` +
    '<p><a href="/">mctl academy home</a></p>'
  );
}

function policyText(spans) {
  return spans
    .map((span) => {
      if (span.kind === "text") return esc(span.text);
      if (span.kind === "strong" || span.kind === "code") {
        return `<${span.kind}>${esc(span.text)}</${span.kind}>`;
      }
      throw new Error(`privacy policy: unknown inline kind "${span.kind}"`);
    })
    .join("");
}

/**
 * The privacy policy as HTML, block for block in the order PRIVACY.md has
 * them (client/src/seo/privacyPolicy.mjs). Throws on a block or inline kind
 * it does not know: skipping one would shorten the policy with nothing to
 * show for it.
 */
export function privacyPolicyHtml(blocks = PRIVACY_POLICY) {
  return blocks
    .map((block) => {
      switch (block.type) {
        case "heading":
          if (!Number.isInteger(block.level) || block.level < 1 || block.level > 6) {
            throw new Error(`privacy policy: heading level ${block.level}`);
          }
          return `<h${block.level}>${policyText(block.content)}</h${block.level}>`;
        case "paragraph":
          return `<p>${policyText(block.content)}</p>`;
        case "list":
          return `<ul>${block.items.map((item) => `<li>${policyText(item)}</li>`).join("")}</ul>`;
        case "table": {
          const head = block.header.map((cell) => `<th>${policyText(cell)}</th>`).join("");
          const rows = block.rows
            .map((row) => `<tr>${row.map((cell) => `<td>${policyText(cell)}</td>`).join("")}</tr>`)
            .join("");
          return `<table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
        }
        default:
          throw new Error(`privacy policy: unknown block type "${block.type}"`);
      }
    })
    .join("");
}

function supportParagraph(parts) {
  return parts
    .map((part) =>
      typeof part === "string" ? esc(part) : `<a href="${esc(part.href)}">${esc(part.text)}</a>`,
    )
    .join("");
}

/** The support page as HTML, from the same text SupportView.vue shows (supportPage.mjs). */
function supportHtml() {
  const sections = SUPPORT_SECTIONS.map(
    (s) => `<h2>${esc(s.heading)}</h2><p>${supportParagraph(s.body)}</p>`,
  ).join("");
  return `<h1>${esc(SUPPORT_TITLE)}</h1><p>${esc(SUPPORT_LEAD)}</p>${sections}<p>${esc(SUPPORT_INDEPENDENCE)}</p>`;
}

/** The hosts of each endpoint's section of the guide, and the level of their headings there. */
const GUIDE_SECTIONS = Object.freeze({
  "/mcp": { hosts: MCP_HOSTS, heading: "h3" },
  "/mcp/me": { hosts: MCP_PERSONAL_HOSTS, heading: "h4" },
});

/**
 * The host entries of one endpoint as plain HTML: each host's label and one
 * line per capability, worded by mcpHostReport() for the clock of this
 * rendering. McpGuideView.vue shows the same labels and lines. `record` is the
 * shipped capability record unless a caller hands in another.
 */
export function mcpGuideHostsHtml(endpoint, now, record) {
  const section = GUIDE_SECTIONS[endpoint];
  if (!section) throw new Error(`MCP guide: no host section for the endpoint ${endpoint}`);
  return section.hosts
    .map((host) => {
      const report = mcpHostReport(host.id, endpoint, now, record);
      const lines = report.lines
        .map(
          (line) =>
            `<li data-capability="${esc(line.capability)}" data-state="${esc(line.state)}">${esc(line.text)}</li>`,
        )
        .join("");
      return (
        `<section data-endpoint="${esc(endpoint)}" data-host="${esc(host.id)}">` +
        `<${section.heading}>${esc(host.name)}: <span data-state="${esc(report.state)}">${esc(report.label)}</span></${section.heading}>` +
        `<ul>${lines}</ul></section>`
      );
    })
    .join("");
}

function mcpGuideBody(now) {
  const tools = MCP_TOOLS.map((t) => `<li><code>${esc(t.name)}</code>: ${esc(t.returns)}</li>`).join("");
  const never = MCP_NEVER.map((n) => `<li>${esc(n)}</li>`).join("");
  const facts = MCP_PERSONAL_FACTS.map((f) => `<li>${esc(f)}</li>`).join("");
  const rule = `<p>${esc(MCP_VERIFIED_RULE)}</p>`;
  return (
    `<h1>Connect MCTL Academy over MCP</h1><p>${esc(MCP_GUIDE_DESCRIPTION)}</p>` +
    `<p>Server URL: <code>${esc(MCP_URL)}</code></p><h2>Tools</h2><ul>${tools}</ul>` +
    `<h2>Never returned by the public endpoint</h2><ul>${never}</ul>` +
    `<h2>Hosts on the public server</h2>${rule}${mcpGuideHostsHtml("/mcp", now)}` +
    `<h2>Your progress</h2><p>Personal server URL: <code>${esc(MCP_ME_URL)}</code>. ` +
    `It adds <code>${esc(MCP_PERSONAL_TOOL.name)}</code> after you sign in.</p><ul>${facts}</ul>` +
    `<h3>Hosts on the personal server</h3>${rule}${mcpGuideHostsHtml("/mcp/me", now)}` +
    `<p>${esc(MCP_GUIDE_SCOPE)}</p>` +
    `<p><a href="/">mctl academy home</a> · <a href="${esc(MCP_GLAMA_URL)}">Glama directory</a></p>`
  );
}

/**
 * Inner HTML of the `<noscript>` block for a page classified by
 * server/spa.mjs, or "" for pages that carry no public content (the
 * user-specific views and 404s). Only sitemap routes get content.
 *
 * `now` is the clock of this rendering, a Date or epoch milliseconds. This
 * module never reads the time itself. The MCP guide dates its host entries by
 * it, so that page cannot be rendered without one.
 */
export function noscriptBody(page, catalog, now) {
  switch (page.kind) {
    case "course":
      return courseBody(page.course, catalog);
    case "page":
      if (page.path === "/") {
        return `<h1>${esc(HOME_HEADING)}</h1><p>${esc(HOME_LEAD)}</p><h2>Courses</h2>${courseLinks(catalog, null)}<p><a href="/practice">Practice</a> · <a href="/mcp-guide">Connect via MCP</a> · <a href="${SUPPORT_PATH}">Support</a></p>`;
      }
      if (page.path === "/practice") {
        return `<h1>${esc(PRACTICE_HEADING)}</h1><p>${esc(PRACTICE_LEAD)}</p><h2>Choose a course</h2>${courseLinks(catalog, null)}<p><a href="/">mctl academy home</a></p>`;
      }
      if (page.path === "/mcp-guide") return mcpGuideBody(now);
      if (page.path === PRIVACY_PATH) {
        // The policy and a way back, nothing more: this page adds no wording
        // to PRIVACY.md (tests/privacy-page.test.mjs).
        return `<article>${privacyPolicyHtml()}</article><p><a href="/">mctl academy home</a></p>`;
      }
      if (page.path === TERMS_PATH) {
        const sections = TERMS_SECTIONS.map(
          ({ heading, body }) => `<h2>${esc(heading)}</h2><p>${esc(body)}</p>`,
        ).join("");
        return `<article><h1>${esc(TERMS_TITLE)}</h1><p>${esc(TERMS_LEAD)}</p>${sections}<p><a href="/privacy">Privacy</a> · <a href="/support">Support</a> · <a href="https://github.com/mctlhq/mctl-academy/blob/main/LEGAL.md">Legal</a></p></article>`;
      }
      if (page.path === SUPPORT_PATH) {
        // The fixed text and a way back, nothing more (tests/support-page.test.mjs).
        return `<article>${supportHtml()}</article><p><a href="/">mctl academy home</a></p>`;
      }
      return "";
    default:
      return "";
  }
}

/** Pages whose text is fixed as a whole, so nothing is appended to it. */
const FIXED_TEXT_PATHS = Object.freeze([PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH]);

/**
 * The full `<noscript>` element, or "" when the page has no content block.
 * Course and practice pages include a notice about JavaScript requirements.
 */
export function noscriptBlock(page, catalog, now) {
  const body = noscriptBody(page, catalog, now);
  if (!body) return "";
  const fixed = page.kind === "page" && FIXED_TEXT_PATHS.includes(page.path);
  const notice = fixed ? "" : `<p>${esc(NOSCRIPT_NOTICE)}</p>`;
  return `<noscript><main>${body}${notice}</main></noscript>`;
}

/**
 * Server-rendered summary placed INSIDE the mount point for the home page.
 *
 * The `<noscript>` block above is invisible to fetchers that strip noscript
 * when they judge whether a page has content (agent and AI crawlers fetching
 * raw HTML). This block is plain text in the document body. It is `hidden`, so
 * it never paints, and Vue's `app.mount("#root")` empties the container
 * before rendering, so it is discarded on mount: no duplicate content, no
 * hydration (the client does not hydrate), no flash, no inline style or script
 * (CSP unchanged). A browser with JavaScript off shows the `<noscript>` block
 * instead. Course titles, summaries and counts come from the course catalog.
 */
export function homeRootSummary(catalog) {
  const items = catalog
    .map((c) => {
      const count =
        c.available && Number.isFinite(c.publishedQuestionCount)
          ? ` ${esc(c.publishedQuestionCount)} practice questions.`
          : " Coming soon.";
      const summary = c.summary ? ` ${esc(c.summary)}` : "";
      return `<li><a href="/courses/${esc(c.id)}">${esc(c.title)}</a>.${summary}${count}</li>`;
    })
    .join("");
  return (
    `<div hidden data-static-summary><h1>${esc(HOME_HEADING)}</h1><p>${esc(HOME_LEAD)}</p>` +
    `<h2>Courses</h2><ul>${items}</ul>` +
    `<p><a href="/practice">Practice</a> across every course, free and with no sign-up needed to start. <a href="${SUPPORT_PATH}">Get support</a></p></div>`
  );
}
