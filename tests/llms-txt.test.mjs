// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";
import { assertEndpoints, assertLlmsHeaders, urlsIn } from "./helpers/llms-txt-mount.mjs";
import { INDEPENDENCE_DISCLAIMER, LLMS_TXT_PATH, buildLlmsTxt } from "../server/llms-txt.mjs";
import { loadCourseCatalog } from "../server/spa.mjs";
import { SITE_ORIGIN } from "../client/src/seo/courseMeta.mjs";
import {
  MCP_HOSTS,
  MCP_ME_URL,
  MCP_PERSONAL_HOSTS,
  MCP_URL,
  mcpGuideHeadMeta,
} from "../client/src/seo/mcpGuide.mjs";
import { NOINDEX_PATH_PREFIXES } from "../client/src/seo/spaRoutes.mjs";

/**
 * /llms.txt is addressed to AI agents, so what it may say is narrower than
 * what a page may say: public facts from the course catalog and nothing from
 * the question bank, no certification name, no claim about any assistant.
 *
 * The checks below are detectors. Each runs on the file the app really serves
 * (it must find nothing) and on a fixture that breaks the rule (it must find
 * that), so none of them can only pass.
 */

// This process boots the app with both MCP endpoints mounted, as production
// runs it, so the checks on the served file run on the widest file there is.
// The narrower states have a boot each in their own files (server/app.mjs is a
// module singleton): llms-txt-flag-off.test.mjs and llms-txt-mcp-on.test.mjs.
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
delete process.env.ACADEMY_MCP_APPS;
delete process.env.ACADEMY_MCP_DASHBOARD;
delete process.env.ACADEMY_MCP_CIMD;
const { app } = await import("../server/app.mjs");

const NONE = Object.freeze({ catalog: false, personal: false });
const BOTH = Object.freeze({ catalog: true, personal: true, showcase: false });
const MOUNT_STATES = [NONE, { catalog: true, personal: false }, { catalog: false, personal: true }, BOTH];

const read = (rel) => readFileSync(new URL(rel, import.meta.url), "utf8");
const squash = (text) => String(text).replace(/\s+/g, " ").trim();
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const catalog = loadCourseCatalog();
/** The widest file for a catalog: everything the builder can say is in it. */
const build = (courses) => buildLlmsTxt(courses, BOTH);
const courseUrl = (id) => `${SITE_ORIGIN}/courses/${id}`;

/** A synthetic course in the catalog's shape. None of these ids is in content/. */
const course = (over = {}) => ({
  id: "alpha-track",
  title: "Alpha Track",
  summary: "Plan and run the first synthetic workload.",
  publishedQuestionCount: 7,
  available: true,
  ...over,
});

/** The sentences the file can carry, whatever the catalog holds. */
const FIXED_WORDING = build([]);

async function servedFile() {
  const res = await app.request(LLMS_TXT_PATH);
  assert.equal(res.status, 200, "GET /llms.txt");
  return res.text();
}

/** The non-blank lines of one "## name" section. */
function section(text, name) {
  const lines = text.split("\n");
  const start = lines.indexOf(`## ${name}`);
  assert.notEqual(start, -1, `the file has no "## ${name}" section`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return (end === -1 ? rest : rest.slice(0, end)).filter((line) => line !== "");
}

/** `- [name](url)` or `- [name](url): notes`, the only line a link section may hold. */
const LINK_LINE = /^- \[((?:[^\][\\]|\\.)+)\]\((https:\/\/[^\s()]+)\)(?:: (\S.*))?$/;

/** A host written without a scheme: a domain name, localhost or an IPv4 address, with or without a port. */
const BARE_HOST = String.raw`(?:(?:[a-z0-9-]+\.)+[a-z]{2,}|localhost|(?:\d{1,3}\.){3}\d{1,3})(?::\d+)?`;

/** A host followed by a path, with no scheme in front: a URL all the same. */
const schemelessUrlsIn = (text) =>
  text
    .replace(/https?:\/\/[^\s)]+/gi, " ")
    .match(new RegExp(String.raw`(?<![\w.@-])${BARE_HOST}\/[^\s)]*`, "gi")) ?? [];

describe("GET /llms.txt", () => {
  test("answers 200 as plain text, kept out of search and uncached, and is not the SPA document", async () => {
    const res = await app.request(LLMS_TXT_PATH);
    assertLlmsHeaders(res);
    // The same X-Robots-Tag the site's own not-found page is sent with.
    const unknown = await app.request("/no-such-page");
    assert.equal(unknown.status, 404);
    assert.equal(res.headers.get("x-robots-tag"), unknown.headers.get("x-robots-tag"));
    const body = await res.text();
    assert.doesNotMatch(body, /<!doctype html|<html|<div id="root"/i);
    assert.equal(body, build(catalog), "the route serves what the builder makes of the loaded catalog");
    const head = await app.request(LLMS_TXT_PATH, { method: "HEAD" });
    assertLlmsHeaders(head);
    assert.equal(await head.text(), "");
  });

  test("advertises the endpoints GET /api/mcp-status reports as mounted, and they answer", async () => {
    const status = await (await app.request("/api/mcp-status")).json();
    assert.deepEqual(status, BOTH);
    assertEndpoints(await servedFile(), status);
    const rpc = await app.request("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(rpc.status, 200);
    // The personal endpoint is there and asks for a token.
    assert.equal((await app.request("/mcp/me", { method: "POST" })).status, 401);
  });

  test("is answered by the route: a file of that name in client/dist is never served", async () => {
    assert.equal(
      existsSync(new URL("../client/public/llms.txt", import.meta.url)),
      false,
      "client/public must hold no llms.txt: the file is rendered per request, not built",
    );
    const dist = process.env.ACADEMY_CLIENT_DIST;
    const stray = join(dist, "llms.txt");
    const control = join(dist, "llms-control.txt");
    writeFileSync(stray, "stale static copy\n");
    writeFileSync(control, "static control\n");
    try {
      // The control proves the static middleware does serve a file written
      // here just now; without it this test could pass for the wrong reason.
      const served = await app.request("/llms-control.txt");
      assert.equal(served.status, 200);
      assert.equal(await served.text(), "static control\n");
      assert.equal(await servedFile(), build(catalog));
    } finally {
      rmSync(stray, { force: true });
      rmSync(control, { force: true });
    }
  });
});

describe("generated from the catalog", () => {
  test("a fixture catalog yields exactly its courses, in order, with their own facts", () => {
    const fixture = [
      course(),
      course({ id: "beta-track", title: "Beta Track", summary: "Planned.", available: false }),
      course({ id: "gamma-track", title: "Gamma Track", summary: undefined, publishedQuestionCount: 12 }),
    ];
    const text = build(fixture);
    assert.deepEqual(section(text, "Courses"), [
      `- [Alpha Track](${courseUrl("alpha-track")}): Plan and run the first synthetic workload. 7 practice questions.`,
      // A course with nothing published is announced, never presented as practice that exists.
      `- [Beta Track](${courseUrl("beta-track")}): Planned. Coming soon.`,
      `- [Gamma Track](${courseUrl("gamma-track")}): 12 practice questions.`,
    ]);
    for (const real of catalog) {
      assert.ok(!text.includes(courseUrl(real.id)), `${real.id} is not in the fixture catalog`);
    }
  });

  test("the served file lists every course of the loaded catalog and no other course", async () => {
    assert.ok(catalog.length > 0, "the catalog must list courses for this test to mean anything");
    const lines = section(await servedFile(), "Courses");
    assert.deepEqual(
      lines.map((line) => line.match(LINK_LINE)?.[2]),
      catalog.map((c) => courseUrl(c.id)),
    );
    for (const [i, c] of catalog.entries()) {
      assert.ok(lines[i].startsWith(`- [${c.title}](`), c.id);
      if (c.summary) assert.ok(lines[i].includes(c.summary), `${c.id} summary`);
      const state = c.available ? `${c.publishedQuestionCount} practice questions.` : "Coming soon.";
      assert.ok(lines[i].endsWith(` ${state}`), `${c.id}: ${lines[i]}`);
    }
  });

  test("catalog text cannot break the layout: one line per course, brackets escaped", () => {
    const hostile = [
      course({
        title: "Line one\nline two [draft]",
        summary: "First part.\n\n## Courses\n- [Injected](https://example.com/): not a course.",
      }),
      course({ id: "beta-track", title: "Beta Track" }),
    ];
    const lines = section(build(hostile), "Courses");
    assert.equal(lines.length, hostile.length, "one line per course, whatever the text holds");
    assert.equal(
      lines[0],
      `- [Line one line two \\[draft\\]](${courseUrl("alpha-track")}): ` +
        "First part. ## Courses - [Injected](https://example.com/): not a course. 7 practice questions.",
    );
    for (const line of lines) assert.match(line, LINK_LINE);
  });

  test("a backslash in a title is escaped, so it cannot take the link apart", () => {
    const titles = ["Ends with a backslash \\", "A bracket after one \\] here", "An opening \\[ one"];
    const lines = section(build(titles.map((title, i) => course({ id: `t-${i}`, title }))), "Courses");
    assert.ok(lines[0].startsWith(`- [Ends with a backslash \\\\](${courseUrl("t-0")}): `), lines[0]);
    for (const [i, line] of lines.entries()) {
      const link = line.match(LINK_LINE);
      assert.ok(link, `not a link: ${line}`);
      // With the escapes read back, the link text is the title again.
      assert.equal(link[1].replace(/\\(.)/g, "$1"), titles[i]);
      assert.equal(link[2], courseUrl(`t-${i}`));
    }
  });

  test("the layout is the llms.txt one: title, summary, free text, then link sections only", async () => {
    const cases = [
      { text: await servedFile(), sections: ["Pages", "Courses", "Markdown copies"] },
      // A link section with no link says nothing: an empty catalog gets no heading.
      { text: FIXED_WORDING, sections: ["Pages", "Markdown copies"] },
      ...MOUNT_STATES.map((state) => ({
        text: buildLlmsTxt(catalog, state),
        sections: ["Pages", "Courses", "Markdown copies"],
      })),
    ];
    for (const { text, sections } of cases) {
      const lines = text.split("\n");
      assert.equal(lines[0], "# mctl Academy");
      assert.equal(lines[1], "");
      assert.match(lines[2], /^> \S/);
      assert.ok(text.endsWith("\n") && !text.endsWith("\n\n"), "ends with exactly one newline");
      assert.ok(
        !text.includes("\r") && lines.every((line) => line === line.trimEnd()),
        "no stray whitespace",
      );
      // One H1, an H2 per link section, and no deeper heading.
      assert.deepEqual(
        lines.filter((line) => /^#+ /.test(line)),
        ["# mctl Academy", ...sections.map((name) => `## ${name}`)],
      );
      for (const name of sections) {
        const links = section(text, name);
        assert.ok(links.length > 0, `"## ${name}" is empty`);
        for (const line of links) assert.match(line, LINK_LINE, `in "## ${name}"`);
      }
    }
  });
});

describe("could not read is never nothing published", () => {
  const ok = course({ id: "fine-track" });

  test("an available course whose question count cannot be read fails the file", () => {
    const absent = course();
    delete absent.publishedQuestionCount;
    const unreadable = [undefined, null, "12", Number.NaN, Number.POSITIVE_INFINITY].map((count) =>
      course({ publishedQuestionCount: count }),
    );
    for (const bad of [absent, ...unreadable]) {
      assert.throws(
        () => build([ok, bad]),
        /course alpha-track is available but its published question count could not be read/,
        String(bad.publishedQuestionCount),
      );
    }
    // Only a course the catalog marks unavailable is announced; it needs no count.
    const planned = course({ available: false, publishedQuestionCount: undefined });
    assert.match(build([planned]), /Coming soon\./);
    assert.doesNotMatch(build([ok]), /Coming soon\./);
  });

  test("an availability that is neither true nor false fails the file", () => {
    for (const available of [undefined, null, 0, 1, "false", "true"]) {
      assert.throws(
        () => build([course({ available })]),
        /the availability of course alpha-track could not be read/,
        String(available),
      );
    }
  });

  test("a title or a summary that is not text fails the file", () => {
    for (const title of [undefined, null, "", "  ", 7]) {
      assert.throws(() => build([course({ title })]), /the title of course alpha-track/, String(title));
    }
    for (const summary of [null, 7, {}, ["Text."]]) {
      assert.throws(() => build([course({ summary })]), /the summary of course alpha-track/, String(summary));
    }
    // The catalog may omit a summary.
    assert.deepEqual(section(build([course({ summary: undefined })]), "Courses"), [
      `- [Alpha Track](${courseUrl("alpha-track")}): 7 practice questions.`,
    ]);
  });
});

describe("an MCP endpoint is advertised only while it is mounted", () => {
  test("each combination of the mount state advertises exactly the mounted endpoints", () => {
    for (const state of MOUNT_STATES) assertEndpoints(buildLlmsTxt(catalog, state), state);
  });

  test("a state that is missing or is not exactly true is not mounted", () => {
    const none = buildLlmsTxt(catalog, NONE);
    assert.equal(buildLlmsTxt(catalog), none, "no mount state at all");
    for (const unknown of [
      null,
      {},
      { catalog: undefined, personal: undefined },
      { catalog: null, personal: null },
      { catalog: "true", personal: "true" },
      { catalog: "on", personal: "on" },
      { catalog: 1, personal: 1 },
      { catalog: {}, personal: [] },
    ]) {
      assert.equal(buildLlmsTxt(catalog, unknown), none, JSON.stringify(unknown));
    }
    // One unknown half neither hides nor reveals the other.
    assertEndpoints(buildLlmsTxt(catalog, { catalog: true }), { catalog: true, personal: false });
    assertEndpoints(buildLlmsTxt(catalog, { catalog: "true", personal: true }), {
      catalog: false,
      personal: true,
    });
  });

  test("the check finds an endpoint that should not be there, and one that is missing", () => {
    const none = buildLlmsTxt(catalog, NONE);
    for (const endpoint of ["catalog", "personal"]) {
      const one = { ...NONE, [endpoint]: true };
      assert.throws(() => assertEndpoints(build(catalog), { ...BOTH, [endpoint]: false }), /not mounted/);
      assert.throws(() => assertEndpoints(buildLlmsTxt(catalog, one), NONE), /not mounted/);
      assert.throws(() => assertEndpoints(none, one), /no line/);
    }
    // A bare mention counts as a trace, and so does the description that offers both.
    for (const mention of ["Ask academy_catalog.", MCP_URL, "At academy.mctl.ai/mcp today.", MCP_ME_URL]) {
      assert.throws(() => assertEndpoints(`${none}${mention}\n`, NONE), /not mounted/, mention);
    }
    assert.throws(
      () => assertEndpoints(`${none}${mcpGuideHeadMeta().description}\n`, NONE),
      /speaks of both connections/,
    );
  });
});

/**
 * A site path of the API or of a per-learner page, written as a path of its own
 * or after a host name that has no scheme. A slash between two words
 * ("REST/API") is neither.
 */
const PRIVATE_ROOTS = ["/api", ...NOINDEX_PATH_PREFIXES];
const PRIVATE_PATH = new RegExp(
  String.raw`(?:(?<![\w.])|(?<=${BARE_HOST}))(?:${PRIVATE_ROOTS.map(escapeRegExp).join("|")})(?![\w-])`,
  "i",
);

/** Host names, and the words the guide uses for what was observed in a host. */
function hostStatementsIn(text) {
  const hosts = [...new Set([...MCP_HOSTS, ...MCP_PERSONAL_HOSTS].map((h) => h.name))];
  assert.ok(hosts.length > 0, "the guide must name hosts for this check to mean anything");
  const found = hosts.filter((name) => new RegExp(`\\b${escapeRegExp(name)}\\b`, "i").test(text));
  const status = text.match(/\b(?:un)?verified\b|\bnot run\b|\bcard\b|\bremount\w*/i);
  return status ? [...found, status[0]] : found;
}

describe("public facts only", () => {
  test("every URL is an indexable page of this site or one of the two MCP endpoints", async () => {
    const served = await servedFile();
    assert.deepEqual(schemelessUrlsIn(served), []);
    const urls = urlsIn(served);
    const pages = [`${SITE_ORIGIN}/`, `${SITE_ORIGIN}/practice`, `${SITE_ORIGIN}/mcp-guide`].concat(
      catalog.map((c) => courseUrl(c.id)),
    );
    // The Markdown copy of each page (server/markdown-pages.mjs).
    const copies = pages.map((url) => (url === `${SITE_ORIGIN}/` ? `${url}index.md` : `${url}.md`));
    // Exact equality, so a new URL of any kind (a per-learner page, an API
    // path, another origin) fails here until it is added on purpose.
    assert.deepEqual([...urls].sort(), [...pages, ...copies, MCP_URL, MCP_ME_URL].sort());
    for (const url of pages) {
      const res = await app.request(new URL(url).pathname);
      assert.equal(res.status, 200, url);
      assert.match(res.headers.get("content-type") ?? "", /text\/html/, url);
      assert.equal(res.headers.get("x-robots-tag"), null, `${url} must not be a noindex page`);
    }
    // A copy is for agents, not a search result: it is served, and kept out of the index.
    for (const url of copies) {
      const res = await app.request(new URL(url).pathname);
      assert.equal(res.status, 200, url);
      assert.equal(res.headers.get("content-type"), "text/markdown; charset=utf-8", url);
      assert.equal(res.headers.get("x-robots-tag"), "noindex", url);
    }
  });

  test("a URL is found with its scheme in any case, and a host with a path without one", () => {
    assert.deepEqual(urlsIn("See HTTPS://example.com/a now."), ["HTTPS://example.com/a"]);
    for (const [prose, found] of [
      ["See example.com/exam-guide today.", "example.com/exam-guide"],
      ["See //docs.example.com/x today.", "docs.example.com/x"],
      ["At www.example.org:8443/ now.", "www.example.org:8443/"],
    ]) {
      assert.deepEqual(schemelessUrlsIn(build([course({ summary: prose })])), [found], prose);
    }
    assert.deepEqual(schemelessUrlsIn("Build with Node.js, CI/CD and read/write access."), []);
  });

  test("no path of the API or of a per-learner page is written out in prose", async () => {
    assert.doesNotMatch(await servedFile(), PRIVATE_PATH);
    // Both ways: the same pattern finds each such path when a catalog field carries one.
    for (const path of [
      "/api/attempts",
      "/admin/stats",
      "/dashboard",
      "/mistakes",
      "/mock",
      "/oauth/consent",
      "/login",
      ...PRIVATE_ROOTS,
    ]) {
      assert.match(build([course({ summary: `See ${path} for more.` })]), PRIVATE_PATH, path);
    }
  });

  test("a private path is found after a host written without a scheme", () => {
    for (const prose of [
      "Your numbers are at academy.mctl.ai/dashboard.",
      "Read academy.mctl.ai/api/attempts for them.",
      "Open ACADEMY.MCTL.AI/Mistakes first.",
      "Follow //academy.mctl.ai/login now.",
      "Try localhost:8080/admin/stats here.",
      "Try 192.0.2.1/oauth/consent here.",
      "Try example.com:8443/mock here.",
      "Spelled out: https://academy.mctl.ai/api/attempts",
    ]) {
      assert.match(build([course({ summary: prose })]), PRIVATE_PATH, prose);
    }
    // A slash between two words is not a path.
    for (const prose of [
      "Design a REST/API gateway.",
      "Run unit/mock tests.",
      "Set up SSO/login flows.",
      "Compare /apiary with /mockery.",
    ]) {
      assert.doesNotMatch(build([course({ summary: prose })]), PRIVATE_PATH, prose);
    }
  });

  test("both MCP endpoints are named with their tools, each URL once", async () => {
    const text = await servedFile();
    assertEndpoints(text, BOTH);
    const urls = urlsIn(text);
    assert.equal(urls.filter((u) => u === MCP_URL).length, 1);
    assert.equal(urls.filter((u) => u === MCP_ME_URL).length, 1);
  });

  test("the fixed wording says nothing about any host: none is named, nothing is called verified", () => {
    assert.deepEqual(hostStatementsIn(FIXED_WORDING), []);
    // Both ways, on text the file could have carried: each host name, a
    // status word, and a sentence about what an assistant draws.
    for (const host of new Set([...MCP_HOSTS, ...MCP_PERSONAL_HOSTS].map((h) => h.name))) {
      assert.deepEqual(hostStatementsIn(`${FIXED_WORDING}Works in ${host.toLowerCase()}.\n`), [host]);
    }
    for (const [sentence, word] of [
      ["Verified today.", "Verified"],
      ["Still unverified.", "unverified"],
      ["Not run in that app.", "Not run"],
      ["It is drawn as a card in the chat.", "card"],
      ["The view remounts on every call.", "remounts"],
    ]) {
      assert.deepEqual(hostStatementsIn(`${FIXED_WORDING}${sentence}\n`), [word], sentence);
    }
  });
});

/**
 * The published bank, as text: every stem, option, explanation and evidence
 * excerpt of client/src/content-bundle.json. Throws on a bundle that cannot be
 * read that way: a bank this test cannot read must fail it, not empty it.
 */
function bankStrings(bundle) {
  if (!Array.isArray(bundle) || bundle.length === 0) {
    throw new Error("content bundle is not a non-empty array");
  }
  const out = [];
  const add = (kind, id, text) => {
    if (typeof text !== "string" || !text.trim()) throw new Error(`${id}: ${kind} is not text`);
    out.push({ kind, id, text: squash(text) });
  };
  for (const q of bundle) {
    for (const list of ["options", "sources"]) {
      if (!Array.isArray(q[list]) || q[list].length === 0) throw new Error(`${q.id}: no ${list} to read`);
    }
    add("stem", q.id, q.stem);
    for (const option of q.options) {
      add("option", q.id, option.text);
      add("explanation", q.id, option.explanation);
    }
    for (const source of q.sources) add("excerpt", q.id, source.excerpt);
  }
  return out;
}

/**
 * Text as its words: lower case, punctuation gone. A copy cannot hide behind
 * another case, a dropped full stop, other quote marks or a new line.
 */
const wordsOf = (text) =>
  String(text)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['\u2019]/g, "")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * Bank strings of fewer words, as written, are single terms and short noun
 * phrases ("Tag", "Ready", "predictable capacity") that a course summary may
 * use on its own. They cannot be told from ordinary copy, so they are not
 * searched for.
 */
const MIN_BANK_WORDS = 5;
const wordCount = (text) => text.split(" ").filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
const isSearched = (s) => wordCount(s.text) >= MIN_BANK_WORDS;

/** This many words in a row of a longer bank string are a copy of it. */
const BANK_RUN_WORDS = 8;

/** What is looked for: each such run of a bank string, or the whole of a shorter one. */
function runsOf(text) {
  const words = wordsOf(text);
  const count = Math.max(1, words.length - BANK_RUN_WORDS + 1);
  return Array.from({ length: count }, (_, i) => ` ${words.slice(i, i + BANK_RUN_WORDS).join(" ")} `);
}

/** The bank is searched many times; each of its strings is cut into runs once. */
const runCache = new WeakMap();
const cachedRuns = (s) => runCache.get(s) ?? runCache.set(s, runsOf(s.text)).get(s);

/** Which bank strings the text copies, in whole or in a run of words. */
function bankTextIn(text, strings) {
  const hay = ` ${wordsOf(text).join(" ")} `;
  return strings
    .filter((s) => isSearched(s) && cachedRuns(s).some((run) => hay.includes(run)))
    .map((s) => `${s.kind} of ${s.id}`);
}

describe("no bank content", () => {
  const bundle = JSON.parse(read("../client/src/content-bundle.json"));
  const strings = bankStrings(bundle);
  const KINDS = ["stem", "option", "explanation", "excerpt"];

  test("the bank is read: every question, and text of every kind long enough to search for", () => {
    assert.deepEqual([...new Set(strings.map((s) => s.id))].sort(), bundle.map((q) => q.id).sort());
    for (const kind of KINDS) {
      assert.ok(
        strings.some((s) => s.kind === kind && isSearched(s)),
        `no ${kind} is searched for`,
      );
    }
    // The larger part of the bank is searched for, not a corner of it.
    assert.ok(strings.filter(isSearched).length > strings.length / 2);
    assert.throws(() => bankStrings([]), /not a non-empty array/);
    const readable = {
      id: "q-x",
      stem: "A synthetic stem.",
      options: [{ text: "An option.", explanation: "A reason." }],
      sources: [{ excerpt: "An excerpt." }],
    };
    assert.equal(bankStrings([readable]).length, 4);
    assert.throws(() => bankStrings([{ ...readable, stem: "" }]), /stem is not text/);
    assert.throws(() => bankStrings([{ ...readable, options: [] }]), /no options to read/);
    assert.throws(() => bankStrings([{ ...readable, sources: undefined }]), /no sources to read/);
  });

  test("the served file carries no stem, option, explanation or evidence excerpt", async () => {
    assert.deepEqual(bankTextIn(await servedFile(), strings), []);
  });

  test("the limit is five words: bank text that long is searched for, shorter text is not", () => {
    const five = { kind: "option", id: "q-five", text: "Rotate the synthetic widget key" };
    const four = { kind: "option", id: "q-four", text: "Rotate the widget key" };
    const text = `${FIXED_WORDING}${five.text}\n${four.text}\n`;
    assert.deepEqual(bankTextIn(text, [five, four]), ["option of q-five"]);
  });

  test("a longer bank string is found by any eight of its words in a row", () => {
    const words = "alpha bravo charlie delta echo foxtrot golf hotel india juliett kilo lima".split(" ");
    const long = { kind: "stem", id: "q-long", text: words.join(" ") };
    const found = (part) => bankTextIn(build([course({ summary: part.join(" ") })]), [long]);
    for (let i = 0; i + 8 <= words.length; i++) {
      assert.deepEqual(found(words.slice(i, i + 8)), ["stem of q-long"], `eight words from ${i}`);
    }
    for (let i = 0; i + 7 <= words.length; i++) {
      assert.deepEqual(found(words.slice(i, i + 7)), [], `seven words from ${i}`);
    }
    // A string shorter than a run has to be there whole.
    const six = { kind: "option", id: "q-six", text: words.slice(0, 6).join(" ") };
    assert.deepEqual(bankTextIn(words.slice(0, 6).join(" "), [six]), ["option of q-six"]);
    assert.deepEqual(bankTextIn(words.slice(0, 5).join(" "), [six]), []);
  });

  // The three ways a copy got past a search for whole strings, on a real stem.
  const stem = strings.find((s) => s.kind === "stem" && wordCount(s.text) > 12 && /[.?]$/.test(s.text));
  for (const { how, copyOf } of [
    { how: "in lower case", copyOf: (text) => text.toLowerCase() },
    // No run of words is left as it was: only ignoring case can find this one.
    { how: "in upper case", copyOf: (text) => text.toUpperCase() },
    { how: "without its final punctuation mark", copyOf: (text) => text.slice(0, -1) },
    { how: "cut to its first twelve words", copyOf: (text) => text.split(" ").slice(0, 12).join(" ") },
  ]) {
    test(`a real stem is found ${how}`, () => {
      assert.ok(stem, "the bank has no stem of more than twelve words that ends in punctuation");
      const copy = copyOf(stem.text);
      assert.notEqual(copy, stem.text);
      const file = build([course({ summary: copy })]);
      assert.ok(!file.includes(stem.text), "the copy must not be the whole stem, word for word");
      assert.ok(bankTextIn(file, strings).includes(`stem of ${stem.id}`), copy);
    });
  }

  test("other punctuation does not hide a copy either", () => {
    // Seven words, fewer than a run: the whole string has to be recognised.
    const bank = { kind: "option", id: "q-marks", text: "Rotate the widget's signing key, then redeploy." };
    for (const copy of [
      "Rotate the widget\u2019s signing-key; then redeploy!",
      "Rotate the widgets signing key then redeploy",
      "(Rotate) the widget's signing key,then [redeploy]",
    ]) {
      assert.deepEqual(bankTextIn(build([course({ summary: copy })]), [bank]), ["option of q-marks"], copy);
    }
  });

  test("bank text is found, for each kind of text, in a catalog field or anywhere else", () => {
    for (const kind of KINDS) {
      const leak = strings.find((s) => s.kind === kind && isSearched(s));
      assert.ok(leak, `the bank has no ${kind} to try`);
      const expected = `${kind} of ${leak.id}`;
      for (const field of ["summary", "title"]) {
        const found = bankTextIn(build([course({ [field]: leak.text })]), strings);
        assert.ok(found.includes(expected), `${kind} in ${field}: found [${found}]`);
      }
      // Wrapped over several lines, as free text of the file would be.
      const wrapped = `${FIXED_WORDING}\n${leak.text.replace(/ /g, "\n")}\n`;
      assert.ok(bankTextIn(wrapped, strings).includes(expected), `${kind}, wrapped`);
    }
  });
});

/**
 * Certification naming as content/courses/ records it: every `prepares_for`,
 * and the vendor names by the rule of courseVendorNames in
 * scripts/validate-content.mjs (a script, so it exports nothing): the words
 * of `prepares_for` the vendor-neutral title does not use, and every party
 * the short disclaimer disowns.
 */
function certificationNaming(courses) {
  const names = [];
  const vendors = new Set();
  for (const c of courses) {
    // An independent track names no certification: it adds no name and no
    // vendor word, so its own title is an ordinary, allowed word.
    if (c?.track === "independent") {
      if (c.prepares_for !== undefined) throw new Error(`independent course ${c.id} has prepares_for`);
      continue;
    }
    if (typeof c?.prepares_for !== "string" || typeof c?.title !== "string") {
      throw new Error(`course ${c?.id} has no prepares_for or title`);
    }
    names.push(c.prepares_for);
    const titleWords = new Set(c.title.toLowerCase().split(/\s+/));
    for (const raw of c.prepares_for.split(/\s+/)) {
      const word = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/['’]s$/u, "");
      if (word.length > 1 && !titleWords.has(word.toLowerCase())) vendors.add(word);
    }
    const disowned = /sponsored by (.+?)\.?$/i.exec(String(c.disclaimer?.short ?? ""))?.[1];
    for (const party of disowned?.split(/,\s*|\s+or\s+|\s+and\s+/) ?? []) {
      if (party.trim()) vendors.add(party.trim());
    }
  }
  return { names, vendors: [...vendors].sort() };
}

/**
 * Certification naming found in the text. The independence sentence names the
 * vendor on purpose, so it is taken out first, and it must be there exactly
 * once: a second or a reworded copy is not covered by that allowance.
 */
function certificationNamingIn(text, { names, vendors }) {
  const problems = [];
  const parts = text.split(INDEPENDENCE_DISCLAIMER);
  if (parts.length !== 2) {
    problems.push(`the independence sentence appears ${parts.length - 1} times, expected once`);
  }
  const rest = parts.join(" ");
  // Names are compared word by word, so a hyphen or a colon does not hide one.
  const words = ` ${wordsOf(rest).join(" ")} `;
  for (const name of names) {
    if (words.includes(` ${wordsOf(name).join(" ")} `)) problems.push(`certification name: ${name}`);
  }
  for (const vendor of vendors) {
    if (new RegExp(`\\b${escapeRegExp(vendor)}\\b`, "i").test(rest)) problems.push(`vendor name: ${vendor}`);
  }
  return problems;
}

/** Words that would make a claim LEGAL.md rules out: official standing, affiliation, an outcome. */
const CLAIM_WORDS =
  /\b(?:official\w*|affiliat\w*|endors\w*|sponsor\w*|partner\w*|accredit\w*|guarantee\w*|pass(?:es|ed|ing)?)\b/i;

describe("no certification naming, no claim", () => {
  const dir = new URL("../content/courses/", import.meta.url);
  const courseFiles = readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
    .map((f) => parseYaml(readFileSync(new URL(f, dir), "utf8")));
  const naming = certificationNaming(courseFiles);

  test("the course files are read: a name for every catalog course, and the vendor names", () => {
    // An independent track with no published question is in no public artefact.
    const inCatalog = (c) => catalog.some((entry) => entry.id === c.id);
    const expected = courseFiles.filter((c) => c.track !== "independent" || inCatalog(c));
    assert.deepEqual(expected.map((c) => c.id).sort(), catalog.map((c) => c.id).sort());
    assert.equal(naming.names.length, courseFiles.filter((c) => c.track !== "independent").length);
    assert.ok(naming.vendors.length > 0, "no vendor name was derived from content/courses/");
    assert.throws(() => certificationNaming([{ id: "x", title: "X" }]), /no prepares_for/);
    // Both derivation rules, on a synthetic course file.
    assert.deepEqual(
      certificationNaming([
        {
          id: "widget-engineer",
          title: "Widget Engineer",
          prepares_for: "Acme Widget Engineer",
          disclaimer: { short: "Not affiliated with, endorsed by, or sponsored by Globex or Widgetco." },
        },
      ]),
      { names: ["Acme Widget Engineer"], vendors: ["Acme", "Globex", "Widgetco"] },
    );
  });

  test("an independent track allows its own title and carries the non-certification notice", () => {
    const independent = {
      id: "independent-track",
      track: "independent",
      title: "Independent Track Engineer",
    };
    const withIndependent = certificationNaming([...courseFiles, independent]);
    // No certification name or vendor word is derived from it.
    assert.deepEqual(withIndependent, naming);
    const served = build([
      course({
        id: independent.id,
        title: independent.title,
        summary: "Independent MCTL training track. Not a certification. Ship a synthetic workload.",
      }),
    ]);
    assert.deepEqual(certificationNamingIn(served, naming), []);
    assert.ok(served.includes("Independent Track Engineer"));
    assert.ok(served.includes("Not a certification."));
    // A vendor certification name in an independent course's public text fails.
    const vendor = naming.vendors[0];
    assert.ok(
      certificationNamingIn(
        build([
          course({
            id: independent.id,
            title: independent.title,
            summary: `Runs on ${vendor} hardware today.`,
          }),
        ]),
        naming,
      ).includes(`vendor name: ${vendor}`),
    );
    assert.throws(
      () => certificationNaming([{ ...independent, prepares_for: independent.title }]),
      /has prepares_for/,
    );
  });

  // Two traps a naive check falls into, both met by the real file: every
  // course title is part of its certification name, so titles must stay
  // allowed; and the independence sentence names the vendor on purpose.
  test("the served file names no certification, and no vendor outside the independence sentence", async () => {
    assert.deepEqual(certificationNamingIn(await servedFile(), naming), []);
  });

  test("a certification name or a vendor name in a catalog field is found", () => {
    const real = courseFiles[0];
    // A title equal to the certification name.
    assert.ok(
      certificationNamingIn(build([course({ title: real.prepares_for })]), naming).includes(
        `certification name: ${real.prepares_for}`,
      ),
    );
    // The name inside a sentence, in another case and wrapped.
    const wrapped = real.prepares_for.toLowerCase().replace(/ /g, "\n");
    assert.ok(
      certificationNamingIn(
        build([course({ summary: `Prepares for the ${wrapped} exam.` })]),
        naming,
      ).includes(`certification name: ${real.prepares_for}`),
    );
    // A certification name with no separate vendor word: only the name rule can
    // find it, however it is punctuated.
    for (const title of ["Certified Widget Engineer", "Certified: Widget-Engineer."]) {
      assert.deepEqual(
        certificationNamingIn(build([course({ title })]), {
          names: ["Certified Widget Engineer"],
          vendors: [],
        }),
        ["certification name: Certified Widget Engineer"],
        title,
      );
    }
    // A vendor word alone, in lower case: only the vendor rule can find it.
    for (const vendor of naming.vendors) {
      assert.deepEqual(
        certificationNamingIn(
          build([course({ summary: `Runs on ${vendor.toLowerCase()} hardware.` })]),
          naming,
        ),
        [`vendor name: ${vendor}`],
      );
    }
  });

  test("the independence sentence is allowed once, verbatim, and nowhere else", () => {
    const [vendor] = INDEPENDENCE_DISCLAIMER.match(new RegExp(naming.vendors.map(escapeRegExp).join("|")));
    const twice = build([course({ summary: INDEPENDENCE_DISCLAIMER })]);
    assert.deepEqual(certificationNamingIn(twice, naming), [
      "the independence sentence appears 2 times, expected once",
    ]);
    const reworded = FIXED_WORDING.replace(INDEPENDENCE_DISCLAIMER, `Independent of ${vendor}.`);
    assert.deepEqual(certificationNamingIn(reworded, naming), [
      "the independence sentence appears 0 times, expected once",
      `vendor name: ${vendor}`,
    ]);
  });

  test("the independence sentence is the footer's and LEGAL.md's, word for word", () => {
    assert.ok(
      squash(read("../client/src/components/AppFooter.vue")).includes(`> ${INDEPENDENCE_DISCLAIMER} </p>`),
      "client/src/components/AppFooter.vue shows another sentence",
    );
    assert.ok(
      squash(read("../LEGAL.md")).includes(`**${INDEPENDENCE_DISCLAIMER}**`),
      "LEGAL.md states another sentence",
    );
  });

  test("the fixed wording makes no official, affiliation or outcome claim", () => {
    // About the sentences the file always carries; catalog text is held
    // vendor-neutral by the content lint (scripts/validate-content.mjs).
    const parts = FIXED_WORDING.split(INDEPENDENCE_DISCLAIMER);
    assert.equal(parts.length, 2);
    assert.doesNotMatch(parts.join(" "), CLAIM_WORDS);
    // Both ways: the sentence taken out is exactly the kind of text this finds.
    assert.match(INDEPENDENCE_DISCLAIMER, CLAIM_WORDS);
    for (const claim of [
      "The official practice site.",
      "Affiliated with the exam's owner.",
      "Endorsed by the exam's owner.",
      "Sponsored by the exam's owner.",
      "A training partner of the exam's owner.",
      "An accredited course.",
      "A guaranteed result.",
      "Practice here and pass.",
      "Everyone who practises here passes.",
      "Nine in ten learners passed.",
      "Passing is certain.",
    ]) {
      assert.match(`${parts.join(" ")}${claim}`, CLAIM_WORDS, claim);
    }
  });
});
