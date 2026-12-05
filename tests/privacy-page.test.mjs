// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { app } from "../server/app.mjs";
import { classifySpaPath, escapeHtml, loadCourseCatalog, renderSpaPage } from "../server/spa.mjs";
import { NOSCRIPT_NOTICE, privacyPolicyHtml } from "../client/src/seo/noscriptContent.mjs";
import {
  PRIVACY_DESCRIPTION,
  PRIVACY_POLICY,
  PRIVACY_TITLE,
  policyLead,
  privacyHeadMeta,
} from "../client/src/seo/privacyPage.mjs";
import { PRIVACY_PATH, STATIC_SPA_PATHS } from "../client/src/seo/spaRoutes.mjs";
import { POLICY_MODULE, generatePolicyModule, parsePolicyMarkdown } from "../scripts/build-privacy-page.mjs";

/**
 * /privacy shows PRIVACY.md as written and adds no wording of its own.
 *
 * The runtime image has no PRIVACY.md, so the page is rendered from a
 * committed module generated from it (scripts/build-privacy-page.mjs). Three
 * things can then go wrong, and each has a test here: the module lags behind
 * PRIVACY.md; the renderer loses, reorders or adds text; the generator meets
 * Markdown it does not know and guesses instead of failing.
 */

const PRIVACY_MD = readFileSync(new URL("../PRIVACY.md", import.meta.url), "utf8");
const SOURCE_INDEX = readFileSync(new URL("../client/index.html", import.meta.url), "utf8");
const catalog = loadCourseCatalog();

/**
 * PRIVACY.md as the words a reader sees, reached without the generator's
 * parser: only the markup characters are taken away. This catches lost,
 * added and reordered text. It does not catch Markdown the page shows as raw
 * characters: those stay in the text on both sides and compare equal.
 * Refusing such Markdown is the generator's job ("the generator fails closed"
 * below).
 */
function wordsOfMarkdown(markdown) {
  return markdown
    .split("\n")
    .filter((line) => !/^\|(?:-+\|)+$/.test(line))
    .map((line) => line.replace(/^#{1,6} /, "").replace(/^- /, ""))
    .join(" ")
    .replace(/\*\*|`/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

/** The words of an HTML fragment: bold and code are inline, every other tag separates words. */
function wordsOfHtml(html) {
  return html
    .replace(/<\/?(?:strong|code)>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity])
    .replace(/\s+/g, " ")
    .trim();
}

const noscriptMain = (html) => html.match(/<noscript><main>([\s\S]*?)<\/main><\/noscript>/)?.[1];
const attr = (html, re) => html.match(re)?.[1];
const HOME_LINK = '<p><a href="/">mctl academy home</a></p>';

describe("the committed policy module", () => {
  test("is exactly what PRIVACY.md generates now", () => {
    assert.equal(
      readFileSync(POLICY_MODULE, "utf8"),
      generatePolicyModule(),
      "client/src/seo/privacyPolicy.mjs is not what PRIVACY.md generates: run `node scripts/build-privacy-page.mjs` and commit the result",
    );
  });

  test("lives in client/src/seo, the directory the runtime image copies", () => {
    // The image has no PRIVACY.md and no scripts/ (one operator script aside):
    // only what the Dockerfile copies can feed a page.
    assert.match(POLICY_MODULE, /\/client\/src\/seo\/privacyPolicy\.mjs$/);
    const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
    assert.match(dockerfile, /^COPY --from=builder \/app\/client\/src\/seo \.\/client\/src\/seo$/m);
  });
});

describe("/privacy without JavaScript", () => {
  async function policyBlock() {
    const res = await app.request(PRIVACY_PATH);
    assert.equal(res.status, 200);
    const main = noscriptMain(await res.text());
    assert.ok(main, "/privacy has no <noscript> content block");
    const parts = main.match(/^<article>([\s\S]*)<\/article>([\s\S]*)$/);
    assert.ok(parts, "the policy is not one <article> at the start of the block");
    return { policy: parts[1], rest: parts[2] };
  }

  test("is PRIVACY.md, word for word and in order", async () => {
    const { policy } = await policyBlock();
    assert.equal(wordsOfHtml(policy), wordsOfMarkdown(PRIVACY_MD));
  });

  test("adds nothing to the policy but one link back to the home page", async () => {
    // Not even the practice notice other pages end with: it speaks of a course
    // overview this page does not have.
    const { rest } = await policyBlock();
    assert.equal(rest, HOME_LINK);
  });

  test("keeps the policy's structure: one h1, every section, list item and table row", async () => {
    // The words alone would survive a table flattened into paragraphs.
    const { policy } = await policyBlock();
    const count = (re) => (policy.match(re) ?? []).length;
    const lines = PRIVACY_MD.split("\n");
    const tableLines = lines.filter((l) => l.startsWith("|"));
    const ruleRows = tableLines.filter((l) => /^\|(?:-+\|)+$/.test(l));
    assert.equal(count(/<h1>/g), 1);
    assert.equal(count(/<h2>/g), lines.filter((l) => l.startsWith("## ")).length);
    assert.equal(count(/<li>/g), lines.filter((l) => l.startsWith("- ")).length);
    assert.equal(count(/<table>/g), ruleRows.length);
    assert.equal(count(/<tr>/g), tableLines.length - ruleRows.length);
    assert.equal(count(/<code>/g), (PRIVACY_MD.match(/`[^`]+`/g) ?? []).length);
    assert.equal(count(/<strong>/g), (PRIVACY_MD.match(/\*\*[^*]+\*\*/g) ?? []).length);
  });

  test("every other page still ends with the practice notice", () => {
    const notice = `<p>${escapeHtml(NOSCRIPT_NOTICE)}</p>`;
    for (const path of ["/", "/practice", "/mcp-guide", `/courses/${catalog[0].id}`]) {
      const { html } = renderSpaPage(SOURCE_INDEX, classifySpaPath(path, catalog), catalog);
      assert.ok(noscriptMain(html)?.endsWith(notice), path);
    }
  });
});

describe("the comparison is not one that can only pass", () => {
  const expected = wordsOfMarkdown(PRIVACY_MD);
  const rendered = (blocks) => wordsOfHtml(privacyPolicyHtml(blocks));
  /** @returns {any[]} a deep copy the test is free to break */
  const copy = () => JSON.parse(JSON.stringify(PRIVACY_POLICY));

  test("baseline: the committed blocks render to the words of PRIVACY.md", () => {
    assert.equal(rendered(PRIVACY_POLICY), expected);
  });

  test("one word changed in PRIVACY.md is a difference", () => {
    let seen = 0;
    const changed = PRIVACY_MD.replace(/\b[a-z]{6,}\b/g, (word) => (++seen === 40 ? "changed" : word));
    assert.notEqual(changed, PRIVACY_MD, "the fixture changed nothing");
    assert.notEqual(wordsOfMarkdown(changed), rendered(PRIVACY_POLICY));
  });

  test("a table row the renderer dropped is a difference", () => {
    const blocks = copy();
    const table = blocks.find((b) => b.type === "table");
    assert.ok(table && table.rows.length > 1, "the policy has no table to drop a row from");
    table.rows.pop();
    assert.notEqual(rendered(blocks), expected);
  });

  test("two blocks swapped is a difference", () => {
    const blocks = copy();
    const last = blocks.length - 1;
    [blocks[last - 1], blocks[last]] = [blocks[last], blocks[last - 1]];
    assert.notEqual(rendered(blocks), expected);
  });

  test("a sentence added to the page is a difference", () => {
    const blocks = [
      ...copy(),
      { type: "paragraph", content: [{ kind: "text", text: "One more sentence." }] },
    ];
    assert.notEqual(rendered(blocks), expected);
  });
});

describe("/privacy head tags", () => {
  // Read from PRIVACY.md here, not from the generated module: its first two
  // blocks are the `# ` heading and the paragraph under it.
  const [headingBlock, leadBlock] = PRIVACY_MD.split("\n\n");
  const heading = headingBlock.replace(/^# /, "");
  const lead = leadBlock.replace(/\n/g, " ");

  test("the title is the policy's heading and the description its first paragraph", () => {
    assert.equal(PRIVACY_TITLE, heading);
    assert.equal(PRIVACY_DESCRIPTION, lead);
    assert.deepEqual(privacyHeadMeta(), {
      title: `${heading} · mctl academy`,
      description: lead,
      canonicalUrl: "https://academy.mctl.ai/privacy",
    });
  });

  test("a module that does not start with the heading and first paragraph is an error, not a title", () => {
    const h1 = { type: "heading", level: 1, content: [{ kind: "text", text: "Privacy" }] };
    const h2 = { ...h1, level: 2 };
    const p = { type: "paragraph", content: [{ kind: "text", text: "Lead." }] };
    assert.deepEqual(policyLead([h1, p]), { title: "Privacy", description: "Lead." });
    for (const blocks of [[], [h1], [p, h1], [h2, p], [h1, h2]]) {
      assert.throws(() => policyLead(blocks), /must start with the policy's heading and first paragraph/);
    }
  });

  test("200, indexable, own canonical, title and description, site defaults kept for the client", async () => {
    assert.ok(STATIC_SPA_PATHS.includes(PRIVACY_PATH));
    for (const path of [PRIVACY_PATH, "/privacy/", "/Privacy"]) {
      const res = await app.request(path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get("x-robots-tag"), null, path);
      const html = await res.text();
      assert.equal(attr(html, /<meta\s+name="robots"\s+content="([^"]*)"/), "index, follow", path);
      assert.equal(attr(html, /<title>([^<]*)<\/title>/), `${heading} · mctl academy`, path);
      assert.equal(
        attr(html, /<link[^>]*rel="canonical"[^>]*href="([^"]*)"/),
        "https://academy.mctl.ai/privacy",
        path,
      );
      assert.equal(
        attr(html, /<meta[^>]*property="og:url"[^>]*content="([^"]*)"/),
        "https://academy.mctl.ai/privacy",
        path,
      );
      for (const re of [
        /<meta[^>]*\sname="description"[^>]*\scontent="([^"]*)"/,
        /<meta[^>]*property="og:description"[^>]*content="([^"]*)"/,
        /<meta[^>]*name="twitter:description"[^>]*content="([^"]*)"/,
      ]) {
        assert.equal(attr(html, re), escapeHtml(lead), `${path} ${re}`);
      }
      assert.match(html, /<link data-default="https:\/\/academy\.mctl\.ai\/" rel="canonical"/, path);
      assert.match(html, /<div id="root"><\/div>/, `${path} leaves the mount point empty`);
    }
  });

  test("/privacy is in the sitemap", () => {
    const sitemap = readFileSync(new URL("../client/public/sitemap.xml", import.meta.url), "utf8");
    assert.ok(sitemap.includes("<loc>https://academy.mctl.ai/privacy</loc>"));
  });
});

describe("the renderer fails closed", () => {
  test("an unknown block or inline kind is an error, never skipped text", () => {
    assert.throws(() => privacyPolicyHtml([{ type: "quote", content: [] }]), /unknown block type "quote"/);
    assert.throws(
      () => privacyPolicyHtml([{ type: "paragraph", content: [{ kind: "link", text: "x" }] }]),
      /unknown inline kind "link"/,
    );
    assert.throws(() => privacyPolicyHtml([{ type: "heading", level: 7, content: [] }]), /heading level 7/);
  });

  test("plain text, bold and code are all HTML-escaped", () => {
    const html = privacyPolicyHtml([
      {
        type: "paragraph",
        content: [
          { kind: "text", text: "a < b & " },
          { kind: "strong", text: "<b>" },
          { kind: "code", text: `<script>alert("x")</script> & 'y'` },
        ],
      },
    ]);
    assert.equal(
      html,
      "<p>a &lt; b &amp; <strong>&lt;b&gt;</strong>" +
        "<code>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;y&#39;</code></p>",
    );
  });
});

describe("the generator fails closed", () => {
  const doc = (body) => `# Privacy\n\nLead paragraph.\n\n${body}\n`;
  const start = [
    { type: "heading", level: 1, content: [{ kind: "text", text: "Privacy" }] },
    { type: "paragraph", content: [{ kind: "text", text: "Lead paragraph." }] },
  ];

  test("reads the Markdown PRIVACY.md uses: wrapped text, bold, code, a list, a table", () => {
    assert.deepEqual(
      parsePolicyMarkdown(
        doc(
          "## Section\n\nOne line\nand the next.\n\n- **Bold.** and `a_b*c`\n  wrapped\n    twice\n- second\n\n| A | B |\n|---|---|\n| 1 | `2` |",
        ),
      ),
      [
        ...start,
        { type: "heading", level: 2, content: [{ kind: "text", text: "Section" }] },
        { type: "paragraph", content: [{ kind: "text", text: "One line and the next." }] },
        {
          type: "list",
          items: [
            [
              { kind: "strong", text: "Bold." },
              { kind: "text", text: " and " },
              { kind: "code", text: "a_b*c" },
              { kind: "text", text: " wrapped twice" },
            ],
            [{ kind: "text", text: "second" }],
          ],
        },
        {
          type: "table",
          header: [[{ kind: "text", text: "A" }], [{ kind: "text", text: "B" }]],
          rows: [[[{ kind: "text", text: "1" }], [{ kind: "code", text: "2" }]]],
        },
      ],
    );
  });

  test("reads bold the way Markdown does: inside a word, and next to punctuation when both sides are", () => {
    assert.deepEqual(parsePolicyMarkdown(doc("a**b**c (**Note.**) **Last.**")).at(-1), {
      type: "paragraph",
      content: [
        { kind: "text", text: "a" },
        { kind: "strong", text: "b" },
        { kind: "text", text: "c (" },
        { kind: "strong", text: "Note." },
        { kind: "text", text: ") " },
        { kind: "strong", text: "Last." },
      ],
    });
  });

  // Each is Markdown that GitHub renders differently from a page built by a
  // parser that ignored it (or, for a lone ] or >, half of such a construct,
  // kept out with its other half). The generator must refuse it, naming the
  // line and the reason, rather than emit the raw characters or drop them.
  //
  // A case guards the rule it is named after only if no other rule refuses
  // its fixture for the same reason. So an inline case also says which
  // characters the message must blame: with the backslash rule gone,
  // `Not \*bold\*.` is still refused, for its `*`.
  const inline = (blamed) =>
    new RegExp(
      `: "${blamed.replace(/[.*+?^$()|[\]\\/]/g, "\\$&")}" in ".*" is inline Markdown the page cannot render`,
    );
  const BLOCK = /starts a block the page cannot render/;
  const NESTED = /nested lists and blocks are not supported/;
  const ONE_LINE = /`code` must open and close on the same line/;
  const FLANKED = /Markdown does not read "\*\*.*\*\*" as bold next to the text it touches/;
  const SEPARATED = /blocks must be separated by a blank line/;
  const TABLE_RULE = /the second row of a table must be \|---\|/;
  const TABLE_END = /a table row must end with \|/;
  /** @type {[string, string, number, RegExp][]} */
  const refused = [
    ["a link", "See [the docs](https://example.test/docs).", 5, inline("[")],
    ["a closing bracket with nothing to close", "Clause 3] applies.", 5, inline("]")],
    ["emphasis", "This is *important*.", 5, inline("*")],
    ["underscore emphasis", "This is _important_.", 5, inline("_")],
    ["raw HTML", "A <b>bold</b> claim.", 5, inline("<")],
    ["a greater-than sign", "Two > one.", 5, inline(">")],
    ["an HTML entity", "Fish &amp; chips.", 5, inline("&amp;")],
    ["a backslash escape", "Fish \\& chips.", 5, inline("\\")],
    ["a line break written with a backslash", "Line one\\\nline two.", 5, inline("\\")],
    ["strikethrough", "This is ~~gone~~.", 5, inline("~")],
    ["strikethrough with one tilde", "This is ~gone~.", 5, inline("~")],
    ["a bare URL", "See https://example.test/docs for more.", 5, inline("https://")],
    ["a bare www address", "See www.example.test for more.", 5, inline("www.")],
    ["an e-mail address", "Write to someone@example.test please.", 5, inline("someone@example.test")],
    ["bold that never closes", "**No password. Authentication is elsewhere.", 5, inline("*")],
    ["emphasis inside bold", "**really _very_ bold**", 5, inline("_")],
    ["double-backtick code", "Use ``code`` here.", 5, inline("`")],
    ["code that never closes", "Run `npm test and wait.", 5, ONE_LINE],
    ["code that runs over a line break", "Run `npm\ntest` and wait.", 5, ONE_LINE],
    ["code that runs over a line break in a list item", "- Run `npm\n  test` and wait.", 5, ONE_LINE],
    ["two pieces of code with nothing between them", "Use `a``b` here.", 5, /touches another backtick/],
    ["code padded with spaces", "Use ` a ` here.", 5, /code " a " starts or ends with a space/],
    ["bold padded with spaces", "** not bold **", 5, /bold text " not bold " starts or ends with a space/],
    ["bold that ends in punctuation and touches a word", "**Note.**and more.", 5, FLANKED],
    ["bold that starts with punctuation and touches a word", 'see**"this"** now.', 5, FLANKED],
    ["two bolds with nothing between them", "**a****b**", 5, FLANKED],
    ["a numbered list", "1. first\n2. second", 5, BLOCK],
    ["a numbered list that uses )", "1) first\n2) second", 5, BLOCK],
    ["an empty numbered item", "1.", 5, BLOCK],
    ["a star list", "* first\n* second", 5, BLOCK],
    ["a plus list", "+ first\n+ second", 5, BLOCK],
    ["an empty list item", "-", 5, BLOCK],
    ["an empty plus item", "+", 5, BLOCK],
    ["a list item with two spaces after its dash", "-  first", 5, BLOCK],
    ["a quote", "> quoted", 5, BLOCK],
    ["a code fence", "```\ncode\n```", 5, BLOCK],
    ["a tilde fence", "~~~\ncode\n~~~", 5, BLOCK],
    ["a rule", "---", 5, BLOCK],
    ["a rule of stars", "***", 5, BLOCK],
    ["a rule of underscores", "___", 5, BLOCK],
    ["a rule written with spaces", "-- -", 5, BLOCK],
    ["a heading underlined with =", "Section\n=======", 6, BLOCK],
    ["a heading underlined with one =", "Section\n=", 6, BLOCK],
    ["a table without its outer pipes", "A | B\n--- | ---\n1 | 2", 6, BLOCK],
    ["a table without its outer pipes, with alignment colons", "A | B\n:-- | --:", 6, BLOCK],
    ["an HTML block", "<details>More</details>", 5, BLOCK],
    ["a link definition", "[docs]: https://example.test/docs", 5, BLOCK],
    ["a nested list", "- outer\n  - inner", 6, NESTED],
    ["a list on the first line of a list item", "- - inner", 5, NESTED],
    ["a numbered list on the first line of a list item", "- 1. first", 5, NESTED],
    ["a rule that starts like a list item", "- - -", 5, NESTED],
    ["a heading on the first line of a list item", "- # Heading", 5, NESTED],
    ["a heading under a list item", "- item\n  # Heading", 6, NESTED],
    ["a table on the first line of a list item", "- | A |\n  |---|", 5, NESTED],
    ["a table under a list item", "- item\n  | A |\n  |---|", 6, NESTED],
    ["a heading underline under a list item", "- item\n  =", 6, NESTED],
    ["two lists with only a blank line between them", "- first\n\n- second", 7, /are one list in Markdown/],
    ["an indented code block", "    indented", 5, /indented text .* is not supported/],
    ["a heading without its space", "##Section", 5, /a heading is one to six #/],
    ["a heading of seven #", "####### Seven", 5, /a heading is one to six #/],
    ["a heading with closing #", "## Section ##", 5, /with no closing #/],
    ["a heading that is only its closing #", "## #", 5, /with no closing #/],
    ["a table row with a missing cell", "| A | B |\n|---|---|\n| only one |", 7, /the row has 1 cells/],
    ["a table row without its closing |", "| A | B |\n|---|---|\n| 1 | 2", 7, TABLE_END],
    ["a table row that is one | and nothing else", "|\n|---|", 5, TABLE_END],
    ["a table of one row", "| A | B |", 5, /a table needs a header row and a \|---\| row/],
    ["a table without its |---| row", "| A | B |\n| 1 | 2 |", 6, TABLE_RULE],
    ["a table whose |---| row is a cell short", "| A | B |\n|---|\n| 1 | 2 |", 6, TABLE_RULE],
    ["a table with alignment colons", "| A | B |\n|:--|--:|\n| 1 | 2 |", 6, TABLE_RULE],
    ["text glued to a list", "Paragraph\n- item", 6, SEPARATED],
    ["text glued under a list", "- item\nlazy continuation", 6, SEPARATED],
    ["a line under a list item indented by one space", "- item\n continued", 6, SEPARATED],
    ["text glued under a table", "| A |\n|---|\n| 1 |\ntext", 8, SEPARATED],
    ["text glued to a heading", "## Section\nParagraph", 6, SEPARATED],
    ["a hard line break", "One line  \nand the next.", 5, /two trailing spaces are a hard line break/],
  ];
  for (const [name, body, line, reason] of refused) {
    test(`refuses ${name}`, () => {
      assert.throws(
        () => parsePolicyMarkdown(doc(body)),
        (/** @type {Error} */ err) => {
          assert.ok(err.message.startsWith(`PRIVACY.md line ${line}: `), err.message);
          assert.match(err.message, reason);
          return true;
        },
      );
    });
  }

  const EMPTY = /the file is empty/;
  const START = /must start with its `# ` heading and one paragraph/;
  const WHITESPACE = /tabs, carriage returns and no-break spaces are not supported/;
  /** @type {[string, string, RegExp][]} */
  const refusedWhole = [
    ["an empty file", "", EMPTY],
    ["a file of blank lines", "  \n\n", EMPTY],
    ["a file without its heading", "Privacy\n\nLead.\n", START],
    ["a file whose heading is not followed by a paragraph", "# Privacy\n\n- a list first\n", START],
    ["a file that starts with a section heading", "## Privacy\n\nLead.\n", START],
    ["a file with a second title", doc("# Second title"), /exactly one `# ` heading/],
    ["a file with Windows line endings", "# Privacy\r\n\r\nLead.\r\n", WHITESPACE],
    ["a file with a tab", "# Privacy\n\nLead\twith a tab.\n", WHITESPACE],
    ["a file with a no-break space", "# Privacy\n\nLead\u00a0paragraph.\n", WHITESPACE],
  ];
  for (const [name, markdown, reason] of refusedWhole) {
    test(`refuses ${name}`, () => {
      assert.throws(
        () => parsePolicyMarkdown(markdown),
        (/** @type {Error} */ err) => {
          assert.ok(err.message.startsWith("PRIVACY.md as a whole: "), err.message);
          assert.match(err.message, reason);
          return true;
        },
      );
    });
  }
});
