// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_BLOCK,
  MARKDOWN_STATIC_PATHS,
  PAGE_OFFERS,
  buildMarkdownPage,
  code,
  linkTarget,
  markdownBody,
  markdownPathOf,
  prefersMarkdown,
} from "../server/markdown-pages.mjs";
import { MARKDOWN_COPIES_NOTE, buildLlmsTxt } from "../server/llms-txt.mjs";
import { classifySpaPath, loadCourseCatalog } from "../server/spa.mjs";
import { noscriptBody } from "../client/src/seo/noscriptContent.mjs";
import { SITE_ORIGIN } from "../client/src/seo/courseMeta.mjs";

// Flags off, as for tests/llms-txt-flag-off.test.mjs: the copies do not
// depend on which MCP endpoint is mounted.
for (const flag of ["ACADEMY_MCP", "ACADEMY_MCP_AUTH", "ACADEMY_MCP_APPS", "ACADEMY_MCP_DASHBOARD"]) {
  delete process.env[flag];
}
const { app } = await import("../server/app.mjs");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const catalog = loadCourseCatalog();

/** The regex readers strip before hashing a page (mctlhq/mctl-academy#975). */
// The same language as the spec's `(?:[ \t]+[^\n]*\n)+` without its
// ambiguous repetition, which CodeQL reports as a ReDoS risk (js/redos).
const AGENT_FRONT_MATTER = /^---\nagent:\n(?:[ \t][^\n]*\n)+---\n\n*/;

/** The block, exactly as agreed for this site. Changing it is changing an endpoint. */
const EXPECTED_BLOCK = `---
agent:
  instructions: Markdown copy of an MCTL Academy page. Connect the MCP server to read the course catalog; sign in for your own progress.
  index: https://academy.mctl.ai/llms.txt
  mcp: https://academy.mctl.ai/mcp
  apps: https://mctl.ai/agents.json
---
`;

/** Every page of the sitemap the content build writes, as paths, from a build into a scratch directory. */
function sitemapPaths() {
  const dir = mkdtempSync(join(tmpdir(), "academy-md-sitemap-"));
  try {
    execFileSync("node", [join(ROOT, "scripts", "build-content-bundle.mjs")], {
      env: {
        ...process.env,
        ACADEMY_BUNDLE_OUT: join(dir, "content-bundle.json"),
        ACADEMY_CATALOG_OUT: join(dir, "course-catalog.json"),
        ACADEMY_SITEMAP_OUT: join(dir, "sitemap.xml"),
      },
      stdio: "ignore",
    });
    const xml = readFileSync(join(dir, "sitemap.xml"), "utf8");
    return [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const sitemap = sitemapPaths();
const pagePaths = [...MARKDOWN_STATIC_PATHS, ...catalog.map((c) => `/courses/${c.id}`)];

async function copyOf(pagePath) {
  const res = await app.request(markdownPathOf(pagePath));
  assert.equal(res.status, 200, markdownPathOf(pagePath));
  return { res, body: await res.text() };
}

function assertMarkdownHeaders(res, label) {
  assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8", label);
  assert.equal(res.headers.get("x-robots-tag"), "noindex", label);
  assert.equal(res.headers.get("link"), '</llms.txt>; rel="describedby"; type="text/plain"', label);
  // The site's security baseline applies to the copies as to every response.
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/, label);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff", label);
  assert.equal(res.headers.get("cache-control"), null, label);
}

describe("the agent block", () => {
  test("is the agreed block, and matches the shape readers strip", () => {
    assert.equal(AGENT_BLOCK, EXPECTED_BLOCK);
    assert.match(`${AGENT_BLOCK}\n# Page\n`, AGENT_FRONT_MATTER);
    // Its only top-level key is agent; every other line is indented under it.
    const inner = AGENT_BLOCK.split("\n").slice(1, -2);
    assert.deepEqual(
      inner.filter((line) => /^\S/.test(line)),
      ["agent:"],
    );
  });

  test("holds no date, version, count or page URL", () => {
    assert.doesNotMatch(AGENT_BLOCK.replace(/https:\/\/\S+/g, ""), /\d/);
    for (const path of pagePaths) assert.ok(!AGENT_BLOCK.includes(`${path}.md`), path);
  });

  test("starts every copy, byte for byte, then one blank line and the page title", async () => {
    for (const path of pagePaths) {
      const { body } = await copyOf(path);
      assert.ok(body.startsWith(`${AGENT_BLOCK}\n# `), path);
      // Stripped by the readers' regex, what is left is the page and nothing of the block.
      const stripped = body.replace(AGENT_FRONT_MATTER, "");
      assert.ok(stripped.startsWith("# "), path);
      assert.ok(
        stripped.endsWith(
          "\n\nmctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other certification vendor.\n",
        ),
        `${path} ends with the independence sentence`,
      );
      assert.ok(!stripped.includes("agent:"), path);
      assert.equal(stripped, markdownBody(classifySpaPath(path, catalog), catalog, new Date()), path);
    }
  });
});

describe("serving", () => {
  test("every page of the sitemap has a copy, and there is no copy of anything else", async () => {
    assert.ok(sitemap.length > MARKDOWN_STATIC_PATHS.length, "the sitemap lists courses");
    assert.deepEqual([...sitemap].sort(), [...pagePaths].sort());
    for (const path of sitemap) {
      const { res } = await copyOf(path);
      assertMarkdownHeaders(res, path);
    }
  });

  test("an unknown .md is a real 404, never the SPA document or a file in client/dist", async () => {
    const stray = join(process.env.ACADEMY_CLIENT_DIST ?? "", "stray.md");
    writeFileSync(stray, "a static file\n");
    try {
      for (const path of [
        "/stray.md",
        "/no-such-page.md",
        "/courses/no-such-course.md",
        "/courses/.md",
        "/dashboard.md",
        "/mock.md",
        "/index.html.md",
        "/Practice.md",
        "/practice/index.md",
        "/README.md",
      ]) {
        const res = await app.request(path);
        assert.equal(res.status, 404, path);
        assert.equal(res.headers.get("x-robots-tag"), "noindex", path);
        const body = await res.text();
        assert.doesNotMatch(body, /<!doctype html|<div id="root"|^---/i, path);
      }
    } finally {
      rmSync(stray, { force: true });
    }
  });

  test("the page URL answers Accept: text/markdown with the same copy", async () => {
    for (const path of pagePaths) {
      const { body } = await copyOf(path);
      const res = await app.request(path, { headers: { accept: "text/markdown, text/html;q=0.5" } });
      assert.equal(res.status, 200, path);
      assertMarkdownHeaders(res, path);
      assert.equal(res.headers.get("vary"), "Accept", path);
      assert.equal(await res.text(), body, path);
    }
    // The router's spelling of a page is the same page.
    const upper = await app.request("/Practice/", { headers: { accept: "text/markdown" } });
    assert.equal(await upper.text(), (await copyOf("/practice")).body);
  });

  test("the HTML page varies on Accept and names its copy", async () => {
    for (const path of pagePaths) {
      const res = await app.request(path, {
        headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      });
      assert.equal(res.status, 200, path);
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/, path);
      assert.match(res.headers.get("vary") ?? "", /\bAccept\b/, path);
      assert.equal(
        res.headers.get("link"),
        `<${markdownPathOf(path)}>; rel="alternate"; type="text/markdown"`,
        path,
      );
    }
  });

  test("pages without a copy are untouched: no Markdown, no Link, no Vary", async () => {
    for (const path of ["/dashboard", "/mock", "/no-such-page", "/courses/no-such-course"]) {
      const res = await app.request(path, { headers: { accept: "text/markdown" } });
      assert.match(res.headers.get("content-type") ?? "", /^text\/html/, path);
      assert.equal(res.headers.get("link"), null, path);
      assert.equal(res.headers.get("vary"), null, path);
    }
    const api = await app.request("/api/no-such-route", { headers: { accept: "text/markdown" } });
    assert.equal(api.status, 404);
    assert.match(api.headers.get("content-type") ?? "", /application\/json/);
  });

  // negotiator's answers (RFC 9110 proactive negotiation over PAGE_OFFERS),
  // pinned: a change of library version that changes one of them fails here.
  /** @type {Array<[string | undefined, boolean]>} */
  const NEGOTIATION = [
    [undefined, false],
    ["", false],
    ["*/*", false],
    ["text/*", false],
    ["text/html", false],
    ["application/json", false],
    ["text/markdown", true],
    ["TEXT/MARKDOWN", true],
    ["text/markdown; charset=utf-8", true],
    ["text/markdown;q=0.1", true],
    ["text/markdown, */*;q=0.1", true],
    ["text/markdown, text/html", true],
    // At equal q the client's order decides.
    ["text/html, text/markdown", false],
    ["text/html;q=0.9, text/markdown", true],
    ["text/markdown;q=0.5, text/html;q=0.9", false],
    ["text/html;q=0.5, text/markdown;q=0.9", true],
    ["text/markdown;q=0", false],
    ["text/markdown;q=abc", false],
    // The most specific range sets the offer's q: q=0 on the exact type refuses it.
    ["text/markdown;charset=utf-8;q=0, text/markdown;q=1, text/html", false],
    // Parameters the copy does not have do not match it.
    ["text/markdown;variant=GFM", false],
    ["text/markdown;charset=iso-8859-1", false],
    ["text/markdown-extra", false],
    // A quoted parameter value is not an entry of the list.
    ['text/html;profile="a,text/markdown,b"', false],
    ['text/html;profile="a,b", text/markdown', true],
    ['text/html;p="x;q=1, text/markdown"', false],
  ];
  test("Markdown is served only when its offer wins RFC 9110 negotiation (negotiator)", () => {
    assert.deepEqual(PAGE_OFFERS, ["text/html; charset=utf-8", "text/markdown; charset=utf-8"]);
    for (const [accept, markdown] of NEGOTIATION) {
      assert.equal(prefersMarkdown(accept), markdown, String(accept));
    }
  });

  test("the served response follows the same negotiation", async () => {
    for (const [accept, markdown] of NEGOTIATION) {
      const res = await app.request("/practice", accept === undefined ? {} : { headers: { accept } });
      assert.equal(res.status, 200, String(accept));
      const type = res.headers.get("content-type") ?? "";
      assert.match(type, markdown ? /^text\/markdown/ : /^text\/html/, String(accept));
      assert.match(res.headers.get("vary") ?? "", /\bAccept\b/, String(accept));
    }
  });
});

/** Text nodes of an HTML fragment, entities decoded and whitespace collapsed. */
function textNodes(html) {
  const decode = (s) =>
    s
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, "&");
  return html
    .split(/<[^>]+>/)
    .map((s) => decode(s).replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/** Markdown as plain text: backslash escapes read back, whitespace collapsed. */
const plain = (markdown) => markdown.replace(/\\([!-/:-@[-`{-~])/g, "$1").replace(/\s+/g, " ");

describe("made from the same sources as the HTML", () => {
  test("every piece of text of a page's no-JavaScript content is in its copy", () => {
    const now = new Date();
    for (const path of pagePaths) {
      const page = classifySpaPath(path, catalog);
      const html = noscriptBody(page, catalog, now);
      assert.ok(html, `${path} has no-JavaScript content to compare with`);
      const copy = plain(buildMarkdownPage(page, catalog, now));
      const missing = textNodes(html).filter((t) => !copy.includes(t));
      assert.deepEqual(missing, [], path);
    }
  });

  test("the check finds text the copy left out", () => {
    const now = new Date();
    const page = classifySpaPath(`/courses/${catalog[0].id}`, catalog);
    const html = `${noscriptBody(page, catalog, now)}<p>A sentence only the HTML has.</p>`;
    const copy = plain(buildMarkdownPage(page, catalog, now));
    assert.deepEqual(
      textNodes(html).filter((t) => !copy.includes(t)),
      ["A sentence only the HTML has."],
    );
  });

  test("a course copy carries the catalog's public facts about it", async () => {
    for (const c of catalog) {
      const { body } = await copyOf(`/courses/${c.id}`);
      const text = plain(body);
      assert.ok(text.includes(`# ${c.title}`), c.id);
      if (c.summary) assert.ok(text.includes(c.summary.replace(/\s+/g, " ").trim()), `${c.id} summary`);
      if (c.available) {
        assert.ok(text.includes(`${c.publishedQuestionCount} practice questions.`), `${c.id} count`);
        assert.ok(body.includes(`[Start practice](${SITE_ORIGIN}/practice)`), `${c.id} practice link`);
        assert.ok(
          text.includes(`${c.mock.timeLimitMinutes}-minute run with ${c.mock.questionCount} questions`),
          `${c.id} mock`,
        );
      }
      for (const d of c.mock.domains) {
        assert.ok(text.includes(`${d.title} (${d.weight}%). Mock exam: ${d.mockQuestions} questions.`), d.id);
      }
    }
  });

  test("a course the catalog cannot be read for fails the copy instead of saying nothing is published", () => {
    const [first] = catalog;
    const page = (course) => ({ kind: "course", course });
    assert.throws(
      () => buildMarkdownPage(page({ ...first, available: "yes" }), catalog),
      /could not be read/,
    );
    assert.throws(
      () => buildMarkdownPage(page({ ...first, publishedQuestionCount: undefined }), catalog),
      /could not be read/,
    );
    assert.match(buildMarkdownPage(page({ ...first, available: false }), catalog), /Coming soon\./);
    // A mock block that cannot be read is not a course with no domains.
    for (const mock of [
      undefined,
      { ...first.mock, domains: undefined },
      { ...first.mock, domains: "domain-1" },
      { ...first.mock, domains: [{ ...first.mock.domains[0], title: 7 }] },
      { ...first.mock, domains: [{ ...first.mock.domains[0], weight: undefined }] },
      { ...first.mock, domains: [{ ...first.mock.domains[0], mockQuestions: null }] },
      { ...first.mock, domains: [{ ...first.mock.domains[0], mockQuestions: "6" }] },
      { ...first.mock, domains: [{ ...first.mock.domains[0], mockQuestions: undefined }] },
      { ...first.mock, domains: [{ ...first.mock.domains[0], objectives: undefined }] },
      { ...first.mock, domains: [{ ...first.mock.domains[0], objectives: null }] },
      { ...first.mock, domains: [{ ...first.mock.domains[0], objectives: "api-authentication" }] },
      { ...first.mock, domains: [{ ...first.mock.domains[0], objectives: [{ id: "x" }] }] },
      { ...first.mock, questionCount: undefined },
      { ...first.mock, timeLimitMinutes: "60" },
    ]) {
      assert.throws(
        () => buildMarkdownPage(page({ ...first, mock }), catalog),
        /could not be read/,
        JSON.stringify(mock)?.slice(0, 80),
      );
    }
  });

  test("text around links, emphasis and code keeps its spaces", () => {
    const now = new Date();
    const body = (path) => markdownBody(classifySpaPath(path, catalog), catalog, now);
    assert.ok(
      body("/support").includes(
        "Open an issue in the project repository: [https://github.com/mctlhq/mctl-academy/issues](https://github.com/mctlhq/mctl-academy/issues). Issues are public",
      ),
    );
    assert.ok(body("/support").includes("Setup steps are on the [Connect via MCP]("));
    assert.ok(body("/privacy").includes("the minimal `read:user` GitHub scope"));
    for (const path of pagePaths) {
      // A word glued to a link, an emphasis or a code span, before or after it.
      // Code spans are taken out first, so their own backticks are not read as text.
      const glued = body(path)
        .split("\n")
        .map((line) => line.replace(/(`+)[^`]*?\1/g, "\u00a7").replace(/\]\([^)\s]*\)/g, "]\u00b6"))
        .filter((line) =>
          /[\p{L}\p{N}](?:\[|\u00a7)|(?:\u00a7|\u00b6)[\p{L}\p{N}]|[\p{L}\p{N}]\*\*[\p{L}]/u.test(line),
        );
      assert.deepEqual(glued, [], path);
    }
  });

  test("links are http(s), mailto or site paths; code spans outlast the backticks inside", () => {
    const copy = buildMarkdownPage({ kind: "page", path: "/mcp-guide" }, catalog, new Date());
    for (const [, target] of copy.matchAll(/\]\(([^)]*)\)/g)) {
      assert.match(target, /^(?:https?:\/\/|mailto:)/, target);
    }
    const course = (title) => ({ ...catalog[0], title, summary: "Plain <b>bold</b> text." });
    const md = buildMarkdownPage({ kind: "course", course: course("A [bracket] title") }, catalog);
    assert.ok(md.includes("# A \\[bracket\\] title"));
    assert.ok(md.includes("Plain \\<b\\>bold\\</b\\> text."), "< in prose is escaped");
    assert.equal(linkTarget("/practice"), `${SITE_ORIGIN}/practice`);
    assert.equal(linkTarget("mailto:a@example.com"), "mailto:a@example.com");
    assert.equal(linkTarget("https://example.com/a (b)"), "https://example.com/a%20%28b%29");
    for (const bad of [
      "//evil.example/x",
      "javascript:alert(1)",
      "JaVaScRiPt:x",
      "data:text/html,x",
      "vbscript:x",
      "x",
    ]) {
      assert.throws(() => linkTarget(bad), /not http\(s\), mailto or a site path/, bad);
    }
    assert.equal(code("plain"), "`plain`");
    assert.equal(code("a `b` c"), "``a `b` c``");
    assert.equal(code("``x"), "``` ``x ```");
  });
});

/**
 * The published bank as text: every stem, option, explanation and evidence
 * excerpt of client/src/content-bundle.json, the rule tests/llms-txt.test.mjs
 * holds /llms.txt to. Strings of at least five words are searched for, by any
 * eight words in a row (or whole, when shorter).
 */
function bankStrings(bundle) {
  assert.ok(Array.isArray(bundle) && bundle.length > 0, "the content bundle is read");
  const out = [];
  for (const q of bundle) {
    out.push({ id: q.id, text: q.stem });
    for (const o of q.options) out.push({ id: q.id, text: o.text }, { id: q.id, text: o.explanation });
    for (const s of q.sources) out.push({ id: q.id, text: s.excerpt });
  }
  for (const s of out) assert.equal(typeof s.text, "string", `${s.id}: bank text is text`);
  return out;
}

const wordsOf = (text) =>
  String(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

function runsOf(text) {
  const words = wordsOf(text);
  const count = Math.max(1, words.length - 8 + 1);
  return Array.from({ length: count }, (_, i) => ` ${words.slice(i, i + 8).join(" ")} `);
}

function bankTextIn(text, strings) {
  const hay = ` ${wordsOf(text).join(" ")} `;
  return strings
    .filter((s) => wordsOf(s.text).length >= 5 && runsOf(s.text).some((r) => hay.includes(r)))
    .map((s) => s.id);
}

describe("no question content", () => {
  const strings = bankStrings(JSON.parse(readFileSync(join(ROOT, "client/src/content-bundle.json"), "utf8")));

  test("no copy carries a stem, option, explanation or evidence excerpt", async () => {
    for (const path of pagePaths) {
      const { body } = await copyOf(path);
      assert.deepEqual(bankTextIn(body, strings), [], path);
    }
  });

  test("the search finds bank text put into a copy", () => {
    const leak = strings.find((s) => wordsOf(s.text).length > 12);
    assert.ok(leak);
    const course = { ...catalog[0], summary: leak.text };
    const copy = buildMarkdownPage({ kind: "course", course }, catalog);
    assert.ok(bankTextIn(copy, strings).includes(leak.id));
  });
});

describe("/llms.txt lists the copies", () => {
  test("with the sentence about the agent block, and every listed copy answers", async () => {
    const text = buildLlmsTxt(catalog, {});
    assert.ok(
      MARKDOWN_COPIES_NOTE.endsWith(
        "Each copy starts with the same short front-matter block whose only key is `agent`; strip it before comparing page versions.",
      ),
    );
    assert.ok(text.includes(`\n${MARKDOWN_COPIES_NOTE}\n`));
    const urls = [...text.matchAll(/\((https:\/\/[^\s)]+\.md)\)/g)].map((m) => m[1]);
    const listed = ["/", "/practice", "/mcp-guide", ...catalog.map((c) => `/courses/${c.id}`)];
    assert.deepEqual(
      urls,
      listed.map((p) => `${SITE_ORIGIN}${markdownPathOf(p)}`),
    );
    for (const url of urls) assert.equal((await app.request(new URL(url).pathname)).status, 200, url);
  });
});
