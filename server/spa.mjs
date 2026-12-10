import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  COURSE_HEAD_TAGS,
  COURSE_JSONLD_ID,
  COURSE_NOT_FOUND_TITLE,
  PAGE_NOT_FOUND_TITLE,
  SITE_ORIGIN,
  courseHeadMeta,
  practiceHeadMeta,
} from "../client/src/seo/courseMeta.mjs";
import { MCP_GUIDE_PATH, mcpGuideHeadMeta } from "../client/src/seo/mcpGuide.mjs";
import { homeRootSummary, noscriptBlock } from "../client/src/seo/noscriptContent.mjs";
import { privacyHeadMeta } from "../client/src/seo/privacyPage.mjs";
import {
  COURSE_PATH_PREFIX,
  PRIVACY_PATH,
  STATIC_SPA_PATHS,
  SUPPORT_PATH,
  TERMS_PATH,
  isNoindexRoute,
} from "../client/src/seo/spaRoutes.mjs";
import { supportHeadMeta } from "../client/src/seo/supportPage.mjs";
import { termsHeadMeta } from "../client/src/seo/termsPage.mjs";

/**
 * The SPA document: index.html with the right HTTP status and head tags.
 *
 * Before this existed every unmatched path (an /api typo, a path no page
 * has, a course id that never existed) came back 200 with the home page's
 * head, and a course page showed crawlers and link previews the home page's
 * title, description and canonical until JavaScript ran. /llms.txt was one of
 * those paths; it is now a route of its own in server/app.mjs
 * (server/llms-txt.mjs) and never reaches this handler. Now:
 *
 * - the router's fixed pages and /courses/<catalog id> answer 200;
 * - a course page carries its own title, description, canonical, Open Graph
 *   and Twitter tags and its JSON-LD, built by the same module CourseView.vue
 *   uses (client/src/seo/courseMeta.mjs);
 * - everything else answers 404 with `robots: noindex`, and the client still
 *   renders its not-found view from the same document.
 *
 * The client imports the shared modules from client/src/seo/, and so does
 * this file; the Dockerfile copies that directory and course-catalog.json
 * into the runtime image for exactly this reason.
 */

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CATALOG_PATH = join(SERVER_DIR, "..", "client", "src", "course-catalog.json");

/**
 * Reads the generated course catalog. Throws rather than returning an empty
 * list: a catalog that could not be read is not a catalog with no courses,
 * and treating it as one would 404 every course page while looking healthy.
 */
export function loadCourseCatalog(path = DEFAULT_CATALOG_PATH) {
  const catalog = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(catalog) || catalog.some((c) => !c || typeof c.id !== "string")) {
    throw new Error(`course catalog at ${path} is not an array of courses`);
  }
  return catalog;
}

/**
 * Which page a request path is, mirroring how vue-router matches it:
 * case-insensitive, one optional trailing slash, and `/courses/:courseId`
 * as a single segment. The course id itself is compared exactly, as
 * CourseView's findCourse() does.
 */
export function classifySpaPath(rawPath, catalog, extraPaths = /** @type {readonly string[]} */ ([])) {
  const path = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const lower = path.toLowerCase();
  if (STATIC_SPA_PATHS.includes(lower) || extraPaths.includes(lower)) return { kind: "page", path: lower };
  if (lower.startsWith(COURSE_PATH_PREFIX)) {
    const id = path.slice(COURSE_PATH_PREFIX.length);
    if (id && !id.includes("/")) {
      const course = catalog.find((c) => c.id === id);
      return course ? { kind: "course", course } : { kind: "course-not-found" };
    }
  }
  return { kind: "not-found" };
}

const HTML_ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

/**
 * JSON for a `<script type="application/ld+json">` body. JSON.parse gives
 * back the identical object, but no `</script>` or `<!--` can end the block
 * early, whatever a course title contains.
 */
export function jsonForScript(value) {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ROBOTS_TAG = { tag: "meta", match: ["name", "robots"], attr: "content" };
const TITLE_RE = /<title>[\s\S]*?<\/title>/g;
const HEAD_CLOSE_RE = /<\/head>/g;
const ROOT_RE = /<div id="root"><\/div>/g;

function tagRegex(spec) {
  const [name, value] = spec.match;
  return new RegExp(`<${spec.tag}\\b[^>]*\\s${name}="${escapeRegex(value)}"[^>]*>`, "g");
}

function countMatches(html, re) {
  return (html.match(re) ?? []).length;
}

/**
 * Fails loudly when index.html lacks a tag this module rewrites. Silently
 * skipping a missing tag would ship course pages with the home page's
 * canonical again, which is the bug this file exists to fix.
 */
export function assertSpaTemplate(html) {
  const problems = [];
  for (const spec of [...COURSE_HEAD_TAGS, ROBOTS_TAG]) {
    const n = countMatches(html, tagRegex(spec));
    if (n !== 1) problems.push(`<${spec.tag} ${spec.match[0]}="${spec.match[1]}"> found ${n} times`);
  }
  if (countMatches(html, TITLE_RE) !== 1) problems.push("<title> must appear exactly once");
  if (countMatches(html, ROOT_RE) !== 1) problems.push('<div id="root"></div> must appear exactly once');
  if (countMatches(html, HEAD_CLOSE_RE) !== 1) problems.push("</head> must appear exactly once");
  if (problems.length > 0) {
    throw new Error(`index.html cannot be rendered per route: ${problems.join("; ")}`);
  }
  return html;
}

/**
 * Sets one attribute on the single tag `spec` names. With `keepDefault`, the
 * tag also gets `data-default` holding the value it replaced, so CourseView
 * can restore the site defaults on navigating away from a server-rendered
 * course page instead of "restoring" the course's own values.
 */
function setTagAttr(html, spec, value, { keepDefault = false } = {}) {
  const attrRe = new RegExp(`\\s${spec.attr}="([^"]*)"`);
  return html.replace(tagRegex(spec), (tag) => {
    const current = tag.match(attrRe);
    if (!current) throw new Error(`<${spec.tag} ${spec.match[0]}="${spec.match[1]}"> has no ${spec.attr}`);
    let out = tag.replace(attrRe, () => ` ${spec.attr}="${escapeHtml(value)}"`);
    if (keepDefault) {
      // current[1] is already HTML-escaped attribute text from index.html.
      out = out.replace(`<${spec.tag}`, () => `<${spec.tag} data-default="${current[1]}"`);
    }
    return out;
  });
}

function setTitle(html, title) {
  return html.replace(TITLE_RE, () => `<title>${escapeHtml(title)}</title>`);
}

const CANONICAL_TAG = { tag: "link", match: ["rel", "canonical"], attr: "href" };
const OG_URL_TAG = { tag: "meta", match: ["property", "og:url"], attr: "content" };

function notFound(html, title) {
  return { status: 404, html: setTagAttr(setTitle(html, title), ROBOTS_TAG, "noindex") };
}

/**
 * index.html as it should be served for one classified path: head tags per
 * route (renderHead) plus, for public pages, a static <noscript> content
 * block after the mount point so the initial HTML is not empty.
 *
 * `now` is the clock of this one rendering, handed on to the content block so
 * that anything dated is decided when the page is rendered. The default reads
 * the time at each call, never when this module is loaded.
 *
 * @param {string} template
 * @param {any} page
 * @param {Array<any>} [catalog]
 * @param {Date | number} [now]
 */
export function renderSpaPage(template, page, catalog = [], now = new Date()) {
  const out = renderHead(template, page);
  const block = noscriptBlock(page, catalog, now);
  if (!block) return out;
  // Home only: a hidden plain-text summary inside the mount point, for
  // fetchers that drop <noscript> when counting content. Vue empties #root on
  // mount, so it never reaches a user running JavaScript.
  const inner = page.kind === "page" && page.path === "/" ? homeRootSummary(catalog) : "";
  return {
    ...out,
    html: out.html.replace(ROOT_RE, () => `<div id="root">${inner}</div>\n    ${block}`),
  };
}

/**
 * The fixed pages with head tags of their own, and the builder each page's
 * view also applies on the client, so the two cannot differ.
 */
const PAGE_HEAD_META = new Map([
  ["/practice", practiceHeadMeta],
  [MCP_GUIDE_PATH, mcpGuideHeadMeta],
  [PRIVACY_PATH, privacyHeadMeta],
  [SUPPORT_PATH, supportHeadMeta],
  [TERMS_PATH, termsHeadMeta],
]);

function renderHead(template, page) {
  switch (page.kind) {
    case "page": {
      const headMeta = PAGE_HEAD_META.get(page.path);
      if (headMeta) {
        // keepDefault: the home page's values survive in data-default, which
        // is what the page's view restores on leaving. Without it a
        // server-rendered /practice would hand its own description and social
        // tags to every page navigated to in-app afterwards.
        const meta = headMeta();
        let html = setTitle(template, meta.title);
        for (const spec of COURSE_HEAD_TAGS) {
          html = setTagAttr(html, spec, meta[spec.field], { keepDefault: true });
        }
        return { status: 200, html };
      }
      if (isNoindexRoute(page.path)) {
        // The header already says noindex (security-headers.mjs); the page
        // says the same and names itself, not the home page, as canonical.
        // data-default keeps the site values for the client to restore.
        const ownUrl = `${SITE_ORIGIN}${page.path}`;
        let html = setTagAttr(template, ROBOTS_TAG, "noindex, follow");
        html = setTagAttr(html, CANONICAL_TAG, ownUrl, { keepDefault: true });
        html = setTagAttr(html, OG_URL_TAG, ownUrl, { keepDefault: true });
        return { status: 200, html };
      }
      return { status: 200, html: template };
    }
    case "course": {
      const meta = courseHeadMeta(page.course);
      let html = setTitle(template, meta.title);
      if (meta.jsonLd) {
        for (const spec of COURSE_HEAD_TAGS) {
          html = setTagAttr(html, spec, meta[spec.field], { keepDefault: true });
        }
        const script = `<script type="application/ld+json" id="${COURSE_JSONLD_ID}">${jsonForScript(meta.jsonLd)}</script>`;
        html = html.replace(HEAD_CLOSE_RE, () => `  ${script}\n  </head>`);
      }
      return { status: 200, html };
    }
    case "course-not-found":
      return notFound(template, COURSE_NOT_FOUND_TITLE);
    default:
      return notFound(template, PAGE_NOT_FOUND_TITLE);
  }
}

/**
 * The X-Robots-Tag of a response kept out of search results: the not-found
 * document below, and /llms.txt (server/app.mjs).
 */
export const NOINDEX_ROBOTS_TAG = "noindex";

/**
 * Hono handler serving index.html per route. The template is read once and
 * kept: client/dist only changes with a new image.
 *
 * A missing index.html is answered 503, not 404 and not a 500 stack trace:
 * the page may well exist, but this server cannot know -- the image (or a
 * local checkout) has no client build. It is logged once per process, not
 * per request, and not cached, so a build appearing later is picked up. Any
 * other read failure, or a template missing a tag renderSpaPage rewrites,
 * still throws to app.onError: those are bugs, not a missing build.
 *
 * `now` is the clock, read once for every page rendered: only the template is
 * kept between requests, never anything that depends on the time.
 *
 * @param {{ indexPath: string, catalog: Array<{ id: string }>, log?: { error(message: string): void }, extraPaths?: readonly string[], now?: () => Date | number }} options
 */
export function createSpaHandler({
  indexPath,
  catalog,
  log = console,
  extraPaths = [],
  now = () => new Date(),
}) {
  let template = null;
  let reportedMissing = false;
  return async (c) => {
    if (template === null) {
      let raw;
      try {
        raw = await readFile(indexPath, "utf8");
      } catch (err) {
        if (err?.code !== "ENOENT") throw err;
        if (!reportedMissing) {
          reportedMissing = true;
          log.error(`[spa] ${indexPath} not found -- the client is not built; SPA paths answer 503.`);
        }
        return c.text("Service unavailable: client build missing", 503);
      }
      template = assertSpaTemplate(raw);
    }
    const { status, html } = renderSpaPage(
      template,
      classifySpaPath(c.req.path, catalog, extraPaths),
      catalog,
      now(),
    );
    if (status === 404) c.header("X-Robots-Tag", NOINDEX_ROBOTS_TAG);
    return c.html(html, status);
  };
}
