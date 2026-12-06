// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { app } from "../server/app.mjs";
import { escapeHtml } from "../server/spa.mjs";
import { STATIC_SPA_PATHS, SUPPORT_PATH } from "../client/src/seo/spaRoutes.mjs";

/**
 * /support is public wording, fixed as a whole: it says where to report a
 * problem and promises nothing else. The text below is that wording, one entry
 * per block, with a heading written in front of its paragraph. It is repeated
 * here rather than imported on purpose: a changed, dropped or added sentence
 * in client/src/seo/supportPage.mjs or in the renderer fails this file.
 * Changing it is the owner's decision.
 *
 * What the client view shows is compared with the no-JavaScript text in
 * client/src/views/__tests__/SupportView.test.ts.
 */
const WORDING = [
  "Support. mctl Academy is a small project with one main maintainer. There is no guaranteed response time. Reports are read and triaged as they come in.",
  "Questions and problems: Open an issue in the project repository: https://github.com/mctlhq/mctl-academy/issues. Issues are public, so do not put personal data, passwords or tokens in one.",
  "A problem with a practice question: Choose 'Report' on the question. It opens a pre-filled GitHub issue for that question, which you can review before you submit it.",
  "Connecting an AI assistant: Setup steps are on the Connect via MCP page. If the connection to your progress stops working: 'invalid token' after some time means the app's access expired and it did not renew it, so connect the app again; 'insufficient scope' means the app was allowed less than it asks for, so connect it again and approve the request; in ChatGPT, for the public server, set Authentication to 'No authentication'. You can disconnect an app at any time under Connected apps in your account menu.",
  "Your data: The Privacy page lists what is stored. You can delete your account from the account menu; deletion takes effect immediately.",
  "Security problems: Do not open a public issue for a vulnerability. Report it privately through GitHub Security Advisories: https://github.com/mctlhq/mctl-academy/security/advisories/new.",
  "mctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other certification vendor.",
];

const LEAD = WORDING[0].replace(/^Support\. /, "");
const ISSUES_URL = "https://github.com/mctlhq/mctl-academy/issues";
const ADVISORY_URL = "https://github.com/mctlhq/mctl-academy/security/advisories/new";
const HOME_LINK = '<p><a href="/">mctl academy home</a></p>';

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

/** A block's text. Links are inline; any other tag stays and so counts as a difference. */
function textOf(html) {
  return html
    .replace(/<a href="[^"]*">|<\/a>/g, "")
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity]);
}

/** The page's <article> in the shape of WORDING. Every byte of it belongs to a heading or a paragraph. */
function blocksOf(article) {
  const blocks = [...article.matchAll(/<(h1|h2|p)>(.*?)<\/\1>/g)].map(([whole, tag, inner]) => ({
    whole,
    tag,
    text: textOf(inner),
  }));
  assert.equal(
    blocks.map((block) => block.whole).join(""),
    article,
    "the page holds something besides headings and paragraphs",
  );
  const [heading, lead, ...rest] = blocks;
  assert.deepEqual(
    [heading?.tag, lead?.tag],
    ["h1", "p"],
    "the page does not open with a heading and a lead",
  );
  const out = [`${heading.text}. ${lead.text}`];
  while (rest[0]?.tag === "h2" && rest[1]?.tag === "p") {
    const [title, body] = rest.splice(0, 2);
    out.push(`${title.text}: ${body.text}`);
  }
  // The closing paragraph. Anything beside it shows up as one entry too many.
  return [...out, ...rest.map((block) => (block.tag === "p" ? block.text : `<${block.tag}> ${block.text}`))];
}

const noscriptMain = (html) => html.match(/<noscript><main>([\s\S]*?)<\/main><\/noscript>/)?.[1];
const attr = (html, re) => html.match(re)?.[1];

async function supportBlock() {
  const res = await app.request(SUPPORT_PATH);
  assert.equal(res.status, 200);
  const main = noscriptMain(await res.text());
  assert.ok(main, "/support has no <noscript> content block");
  const parts = main.match(/^<article>([\s\S]*)<\/article>([\s\S]*)$/);
  assert.ok(parts, "the page text is not one <article> at the start of the block");
  return { article: parts[1], rest: parts[2] };
}

describe("/support without JavaScript", () => {
  test("is the fixed wording, block for block", async () => {
    const { article } = await supportBlock();
    assert.deepEqual(blocksOf(article), WORDING);
  });

  test("adds nothing to it but one link back to the home page", async () => {
    // Not even the practice notice other pages end with: it speaks of a course
    // overview this page does not have, and it is not part of the wording.
    const { rest } = await supportBlock();
    assert.equal(rest, HOME_LINK);
  });

  test("the comparison notices a changed word, an added sentence and added markup", async () => {
    const { article } = await supportBlock();
    const changed = article.replace("no guaranteed response time", "a guaranteed response time");
    assert.notEqual(changed, article, "the fixture changed nothing");
    assert.notDeepEqual(blocksOf(changed), WORDING);
    assert.notDeepEqual(blocksOf(`${article}<p>We answer within a day.</p>`), WORDING);
    assert.notDeepEqual(blocksOf(article.replace("immediately", "<strong>immediately</strong>")), WORDING);
  });

  test("links the issue tracker, the guide, the privacy page and private vulnerability reporting", async () => {
    const { article } = await supportBlock();
    const links = [...article.matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map(([, href, label]) => [
      label,
      href,
    ]);
    assert.deepEqual(links, [
      [ISSUES_URL, ISSUES_URL],
      ["Connect via MCP", "/mcp-guide"],
      ["Privacy", "/privacy"],
      [ADVISORY_URL, ADVISORY_URL],
    ]);
    for (const path of ["/mcp-guide", "/privacy"]) {
      assert.equal((await app.request(path)).status, 200, path);
    }
  });

  test("sends a vulnerability to the same private channel SECURITY.md names", () => {
    const security = readFileSync(new URL("../SECURITY.md", import.meta.url), "utf8");
    assert.ok(security.includes(`](${ADVISORY_URL})`), "SECURITY.md names another reporting address");
  });

  test("ends with the independence disclaimer of LEGAL.md, word for word", async () => {
    const legal = readFileSync(new URL("../LEGAL.md", import.meta.url), "utf8");
    const section = legal.split(/^## /m).find((part) => part.startsWith("Independence\n"));
    const bold = section?.match(/\*\*([\s\S]*?)\*\*/);
    assert.ok(bold, "LEGAL.md has no bold disclaimer under ## Independence");
    const disclaimer = bold[1].replace(/\s+/g, " ").trim();
    const { article } = await supportBlock();
    assert.equal(blocksOf(article).at(-1), disclaimer);
  });
});

describe("/support head tags", () => {
  test("200, indexable, own canonical, title and description, site defaults kept for the client", async () => {
    assert.ok(STATIC_SPA_PATHS.includes(SUPPORT_PATH));
    for (const path of [SUPPORT_PATH, "/support/", "/Support"]) {
      const res = await app.request(path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("x-robots-tag"), null, path);
      const html = await res.text();
      assert.equal(attr(html, /<meta\s+name="robots"\s+content="([^"]*)"/), "index, follow", path);
      assert.equal(attr(html, /<title>([^<]*)<\/title>/), "Support · mctl academy", path);
      assert.equal(
        attr(html, /<link[^>]*rel="canonical"[^>]*href="([^"]*)"/),
        "https://academy.mctl.ai/support",
        path,
      );
      assert.equal(
        attr(html, /<meta[^>]*property="og:url"[^>]*content="([^"]*)"/),
        "https://academy.mctl.ai/support",
        path,
      );
      for (const re of [
        /<meta[^>]*\sname="description"[^>]*\scontent="([^"]*)"/,
        /<meta[^>]*property="og:description"[^>]*content="([^"]*)"/,
        /<meta[^>]*name="twitter:description"[^>]*content="([^"]*)"/,
      ]) {
        assert.equal(attr(html, re), escapeHtml(LEAD), `${path} ${re}`);
      }
      assert.match(html, /<link data-default="https:\/\/academy\.mctl\.ai\/" rel="canonical"/, path);
      assert.match(html, /<div id="root"><\/div>/, `${path} leaves the mount point empty`);
    }
  });

  test("/support is in the sitemap", () => {
    const sitemap = readFileSync(new URL("../client/public/sitemap.xml", import.meta.url), "utf8");
    assert.ok(sitemap.includes("<loc>https://academy.mctl.ai/support</loc>"));
  });
});
