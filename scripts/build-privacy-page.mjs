#!/usr/bin/env node
/**
 * Generates client/src/seo/privacyPolicy.mjs, the data the /privacy page is
 * rendered from, out of PRIVACY.md.
 *
 * Why a committed module and not a read of PRIVACY.md at run time: the
 * runtime image carries no PRIVACY.md (the Dockerfile copies server/,
 * client/dist and client/src/seo/, not the repository root), so a page that
 * read the file would work in a checkout and in the server tests and fail in
 * production. The module is committed, and tests/privacy-page.test.mjs fails
 * while it is not exactly what this script produces from PRIVACY.md now, so
 * the module cannot lag behind the policy in the repository.
 *
 * The site can: it shows the copy built into the deployed image, and that
 * changes with a release. A `docs:` commit alone cuts none, so a change to
 * PRIVACY.md needs a commit type that does (CONTRIBUTING.md, "Workflow").
 *
 * The page shows the policy as written and adds nothing, so the parser is
 * narrow on purpose and fails closed. It knows the Markdown PRIVACY.md uses
 * (headings, paragraphs, one-level bullet lists, pipe tables, **bold** and
 * `code`) and refuses the rest. A construct it cannot read is an error, never
 * dropped or half-rendered text: a privacy page that silently lost a
 * sentence, or showed a raw `[link](...)`, is worse than a red build. Teach
 * the parser the new construct, and both renderers with it (privacyPolicyHtml
 * in client/src/seo/noscriptContent.mjs and client/src/views/PrivacyView.vue),
 * in the change that introduces it.
 *
 * It is not a Markdown implementation. What it refuses is the list of cases
 * in tests/privacy-page.test.mjs ("the generator fails closed"); text it
 * accepts is held to GitHub's rendering by nothing else. Two things GitHub
 * does to a Markdown file are not Markdown and are not looked for: `:name:`
 * emoji codes and `$math$`.
 *
 * Usage: node scripts/build-privacy-page.mjs          write the module
 *        node scripts/build-privacy-page.mjs --check  exit 1 if it is stale
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMainModule } from "./lib/entry-point.mjs";

export const POLICY_SOURCE = fileURLToPath(new URL("../PRIVACY.md", import.meta.url));
export const POLICY_MODULE = fileURLToPath(new URL("../client/src/seo/privacyPolicy.mjs", import.meta.url));

const REGENERATE = "node scripts/build-privacy-page.mjs";

function fail(where, problem) {
  throw new Error(
    `PRIVACY.md ${where}: ${problem}. scripts/build-privacy-page.mjs renders the policy as written and does not guess: ` +
      "teach it (and both renderers) this Markdown, or write the text with what it already knows.",
  );
}

// Outside `code`, each of these means Markdown this parser does not render:
// emphasis, a link or image, raw HTML, an escape, strikethrough (GitHub reads
// one ~ as well as two), an entity, and a bare address GitHub turns into a
// link (a URL with its scheme, www., an e-mail address).
const UNKNOWN_INLINE = /[*`_[\]<>\\~]|&#?\w+;|[a-z][a-z0-9+.-]*:\/\/|www\.|[\w.+-]+@[\w.-]+/i;

// CommonMark reads ** as bold only when it is flanked the right way: bold text
// that starts or ends with punctuation must have a space, punctuation or the
// edge of the text on the other side of the **. `**Note.**and` is shown with
// its asterisks.
const WORD = /^[\p{L}\p{N}]$/u;
const SPACE_OR_PUNCTUATION = /^[\s\p{P}$+<=>^`|~]$/u;
const flanked = (edge, outside) =>
  WORD.test(edge) || outside === undefined || SPACE_OR_PUNCTUATION.test(outside);

function plainSpan(text, where, kind = "text") {
  const unknown = text.match(UNKNOWN_INLINE);
  if (unknown) fail(where, `"${unknown[0]}" in "${text.trim()}" is inline Markdown the page cannot render`);
  return { kind, text };
}

/**
 * One line of text as spans: plain text, **bold** and `code`, in order.
 * @param {string} text
 * @param {string} where
 */
export function parseInline(text, where) {
  const spans = [];
  let last = 0;
  for (const m of text.matchAll(/\*\*([^*`]+)\*\*|`([^`]+)`/g)) {
    if (m.index > last) spans.push(plainSpan(text.slice(last, m.index), where));
    last = m.index + m[0].length;
    const [before, after] = [text[m.index - 1], text[last]];
    if (m[1] !== undefined) {
      if (m[1] !== m[1].trim()) fail(where, `bold text "${m[1]}" starts or ends with a space`);
      const edges = [...m[1]];
      if (before === "*" || after === "*" || !flanked(edges[0], before) || !flanked(edges.at(-1), after)) {
        fail(where, `Markdown does not read "${m[0]}" as bold next to the text it touches`);
      }
      spans.push(plainSpan(m[1], where, "strong"));
    } else {
      // GitHub strips one space from each end of padded code; this does not.
      if (m[2] !== m[2].trim()) fail(where, `code "${m[2]}" starts or ends with a space`);
      // `a``b` is one piece of code holding two backticks, not two pieces.
      if (before === "`" || after === "`") fail(where, `code "${m[0]}" touches another backtick`);
      spans.push({ kind: "code", text: m[2] });
    }
  }
  if (last < text.length) spans.push(plainSpan(text.slice(last), where));
  return spans;
}

function tableCells(line, where) {
  if (line.length < 2 || !line.endsWith("|")) fail(where, "a table row must end with |");
  return line
    .slice(1, -1)
    .split("|")
    .map((cell) => cell.trim());
}

function closeTable(lines, firstLine) {
  const where = (i) => `line ${firstLine + i}`;
  if (lines.length < 2) fail(where(0), "a table needs a header row and a |---| row");
  const header = tableCells(lines[0], where(0));
  const rule = tableCells(lines[1], where(1));
  if (rule.length !== header.length || rule.some((cell) => !/^-+$/.test(cell))) {
    fail(
      where(1),
      "the second row of a table must be |---| with one cell per column and no alignment colons",
    );
  }
  const rows = lines.slice(2).map((line, i) => {
    const cells = tableCells(line, where(i + 2));
    if (cells.length !== header.length) {
      fail(where(i + 2), `the row has ${cells.length} cells and the header has ${header.length}`);
    }
    return cells.map((cell) => parseInline(cell, where(i + 2)));
  });
  return { type: "table", header: header.map((cell) => parseInline(cell, where(0))), rows };
}

// Text that starts like this is a block this parser does not render: a list
// marker (a `- ` item it can read never gets this far at the start of a line;
// inside an item it is a nested list), a quote, a code fence, raw HTML, a link
// definition and, inside a list item, a heading or a table. The last
// alternative is a line of nothing but - * _ = : | and spaces: a rule, the
// underline that turns the line above into a heading, or the |---| row of a
// table written without its outer pipes.
const UNKNOWN_BLOCK = /^(?:[-*+](?: |$)|\d+[.)](?: |$)|>|```|~~~|<|#|\||\[[^\]]*\]:|[-*_=:| ]+$)/;

const NESTED = "nested lists and blocks are not supported";

/**
 * One line of running text: a line of a paragraph, the first line of a list
 * item after its `- `, or a line indented under it.
 */
function textLine(text, where, blockProblem) {
  if (UNKNOWN_BLOCK.test(text)) fail(where, blockProblem);
  // Code that runs over a line break keeps the spaces around the break on
  // GitHub (a trailing one, a deeper indent); joining the lines loses them.
  if ((text.match(/`/g) ?? []).length % 2) fail(where, "`code` must open and close on the same line");
  return text;
}

/**
 * PRIVACY.md as an ordered list of blocks. Throws on Markdown it does not
 * know, on an empty document, and when the document does not start with its
 * one `# ` heading followed by a paragraph (the page title and description).
 * @param {string} markdown
 */
export function parsePolicyMarkdown(markdown) {
  if (typeof markdown !== "string" || markdown.trim() === "") fail("as a whole", "the file is empty");
  // Every check below can then take "white space" to mean a plain space.
  if (/[^\S \n]/.test(markdown)) {
    fail(
      "as a whole",
      "tabs, carriage returns and no-break spaces are not supported, only spaces and line feeds",
    );
  }

  const blocks = [];
  /** @type {{ type: string, firstLine: number, lines: string[], items?: string[][] } | null} */
  let open = null;
  let closedByHeading = false;

  const close = () => {
    if (!open) return;
    const where = `line ${open.firstLine}`;
    if (open.type === "paragraph") {
      blocks.push({ type: "paragraph", content: parseInline(open.lines.join(" "), where) });
    } else if (open.type === "list") {
      if (blocks.at(-1)?.type === "list") {
        fail(
          where,
          "two lists with only blank lines between them are one list in Markdown, with wider spacing",
        );
      }
      blocks.push({ type: "list", items: open.items.map((item) => parseInline(item.join(" "), where)) });
    } else {
      blocks.push(closeTable(open.lines, open.firstLine));
    }
    open = null;
  };

  markdown.split("\n").forEach((raw, index) => {
    const where = `line ${index + 1}`;
    if (raw.trim() === "") {
      close();
      closedByHeading = false;
      return;
    }
    if (/ {2,}$/.test(raw)) fail(where, "two trailing spaces are a hard line break");
    const line = raw.trimEnd();
    const kind = line.startsWith("#")
      ? "heading"
      : line.startsWith("|")
        ? "table"
        : /^- \S/.test(line)
          ? "list"
          : /^ {2,}\S/.test(line) && open?.type === "list"
            ? "list-continuation"
            : "paragraph";

    if (closedByHeading || (open && kind !== "list-continuation" && kind !== open.type)) {
      fail(where, "blocks must be separated by a blank line");
    }

    if (kind === "heading") {
      const m = line.match(/^(#{1,6}) (\S.*)$/);
      if (!m || /(?:^|\s)#+$/.test(m[2])) {
        fail(where, "a heading is one to six # followed by one space and its text, with no closing #");
      }
      blocks.push({ type: "heading", level: m[1].length, content: parseInline(m[2], where) });
      closedByHeading = true;
      return;
    }
    if (kind === "table") {
      open ??= { type: "table", firstLine: index + 1, lines: [] };
      open.lines.push(line);
      return;
    }
    if (kind === "list") {
      open ??= { type: "list", firstLine: index + 1, lines: [], items: [] };
      open.items.push([textLine(line.slice(2).trim(), where, NESTED)]);
      return;
    }
    if (kind === "list-continuation") {
      open.items.at(-1).push(textLine(line.trim(), where, NESTED));
      return;
    }
    if (/^\s/.test(line)) fail(where, "indented text (a code block or a nested list) is not supported");
    open ??= { type: "paragraph", firstLine: index + 1, lines: [] };
    open.lines.push(textLine(line, where, `"${line.slice(0, 20)}" starts a block the page cannot render`));
  });
  close();

  const [heading, lead] = blocks;
  if (heading?.type !== "heading" || heading.level !== 1 || lead?.type !== "paragraph") {
    fail(
      "as a whole",
      "the policy must start with its `# ` heading and one paragraph (the page title and description)",
    );
  }
  if (blocks.filter((b) => b.type === "heading" && b.level === 1).length !== 1) {
    fail("as a whole", "the policy must have exactly one `# ` heading");
  }
  return blocks;
}

/**
 * The exact text of client/src/seo/privacyPolicy.mjs for these blocks.
 * @param {unknown[]} blocks
 */
export function renderPolicyModule(blocks) {
  return [
    "// GENERATED from PRIVACY.md by scripts/build-privacy-page.mjs. Do not edit:",
    `// change PRIVACY.md, then run \`${REGENERATE}\`.`,
    "// tests/privacy-page.test.mjs fails while this file is not what that script",
    "// produces from PRIVACY.md.",
    `export const PRIVACY_POLICY = ${JSON.stringify(blocks, null, 2)};`,
    "",
  ].join("\n");
}

/** The module text PRIVACY.md generates right now. */
export function generatePolicyModule(sourcePath = POLICY_SOURCE) {
  return renderPolicyModule(parsePolicyMarkdown(readFileSync(sourcePath, "utf8")));
}

if (isMainModule(import.meta.url)) {
  const generated = generatePolicyModule();
  if (process.argv.includes("--check")) {
    // A module that cannot be read is stale too, not "nothing to compare".
    let committed = null;
    try {
      committed = readFileSync(POLICY_MODULE, "utf8");
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (committed !== generated) {
      console.error(`ERROR: ${POLICY_MODULE} is not what PRIVACY.md generates. Run: ${REGENERATE}`);
      process.exit(1);
    }
    console.log("client/src/seo/privacyPolicy.mjs matches PRIVACY.md.");
  } else {
    writeFileSync(POLICY_MODULE, generated);
    console.log(`Privacy page data written to ${POLICY_MODULE}.`);
    console.log("The site shows it after the next release: see CONTRIBUTING.md for the commit type.");
  }
}
