import "./helpers/client-dist-fixture.mjs";
import { describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { MCP_CAPABILITY_ROWS, MCP_STAGES } from "../client/src/seo/mcpCapabilities.mjs";
import {
  CURSOR_INSTALL_LINK,
  MCP_CAPABILITY_NAMES,
  MCP_GLAMA_URL,
  MCP_GUIDE_CAPABILITIES,
  MCP_HOSTS,
  MCP_ME_URL,
  MCP_PERSONAL_HOSTS,
  MCP_PERSONAL_TOOL,
  MCP_SERVER_KEY,
  MCP_TOOLS,
  MCP_URL,
  MCP_GUIDE_PATH,
  MCP_VERIFIED_RULE,
  mcpHostReport,
} from "../client/src/seo/mcpGuide.mjs";
import { mcpGuideHostsHtml, noscriptBlock } from "../client/src/seo/noscriptContent.mjs";
import { assertSpaTemplate, createSpaHandler, loadCourseCatalog, renderSpaPage } from "../server/spa.mjs";
import { MCP_ME_PATH } from "../server/academy/mcp-auth.mjs";
import { registerProgressTool } from "../server/academy/progress-tool.mjs";
import { createAcademyMcpServer, MCP_PATH } from "../server/academy/mcp.mjs";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

delete process.env.ACADEMY_MCP;
const { app } = await import("../server/app.mjs");

test("the guide's documented tools are exactly the tools the server registers", () => {
  const server = createAcademyMcpServer(loadAcademyCatalog(writeGeneratedFixture()));
  // @ts-ignore: the SDK keeps registrations on a private map; the names are what matters
  const registered = Object.keys(server._registeredTools).sort();
  assert.deepEqual(registered, MCP_TOOLS.map((t) => t.name).sort());
});

test("the guide URL is the endpoint path on the canonical origin", () => {
  assert.equal(MCP_URL, `https://academy.mctl.ai${MCP_PATH}`);
});

test("the personal guide names the real endpoint and tool", () => {
  assert.equal(MCP_ME_URL, `https://academy.mctl.ai${MCP_ME_PATH}`);
  const names = [];
  registerProgressTool(/** @type {any} */ ({ registerTool: (n) => names.push(n) }), /** @type {any} */ ({}));
  assert.deepEqual(names, [MCP_PERSONAL_TOOL.name]);
});

test("/mcp-guide: 200, indexable, own canonical, own title, content without JavaScript", async () => {
  const res = await app.request(MCP_GUIDE_PATH);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-robots-tag"), null);
  const html = await res.text();
  assert.match(html, /<link data-default="https:\/\/academy\.mctl\.ai\/" rel="canonical"/);
  assert.match(html, /href="https:\/\/academy\.mctl\.ai\/mcp-guide"/);
  assert.match(html, /<title>Connect via MCP · mctl academy<\/title>/);
  assert.match(html, /<noscript><main><h1>Connect MCTL Academy over MCP<\/h1>/);
  assert.ok(html.includes("academy_catalog") && html.includes("academy_course"));
  assert.ok(html.includes(MCP_URL));
  assert.ok(html.includes(MCP_ME_URL) && html.includes(MCP_PERSONAL_TOOL.name));
  assert.ok(html.includes(`<a href="${MCP_GLAMA_URL}">Glama directory</a>`));
});

test("/mcp-guide is in the sitemap and /mcp is not a SPA page", async () => {
  const sitemap = readFileSync(new URL("../client/public/sitemap.xml", import.meta.url), "utf8");
  assert.ok(sitemap.includes("<loc>https://academy.mctl.ai/mcp-guide</loc>"));
  assert.ok(!sitemap.includes("https://academy.mctl.ai/mcp<"));
  assert.equal((await app.request("/mcp")).status, 404);
});

// ---------------------------------------------------------------------------
// What the guide says about hosts (issue #714)
//
// This replaces the check that a host marked "verified" by hand had a
// `verified: <id>` line in the docs. No status is written by hand any more:
// every label is read from the capability record, which
// tests/mcp-capabilities.test.mjs holds to the docs matrices in both
// directions. What is held here is that the page says what the record
// justifies, and no more.
//
// Nothing below names a day, a release or a result of the shipped record, so
// recording a run or a stage criterion leaves this file alone. The cases that
// need a particular record bring a synthetic one.
// ---------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const utc = (day) => Date.parse(`${day}T00:00:00.000Z`);
const GUIDE_PAGE = { kind: "page", path: MCP_GUIDE_PATH };
const readRepoFile = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const SHELL = assertSpaTemplate(readRepoFile("client/index.html"));
const catalog = loadCourseCatalog();

/** Every host entry of the guide: its endpoint and its host data, in page order. */
const GUIDE_ENTRIES = [
  ...MCP_HOSTS.map((host) => ({ endpoint: "/mcp", host })),
  ...MCP_PERSONAL_HOSTS.map((host) => ({ endpoint: "/mcp/me", host })),
];
const primaryOf = (endpoint) => MCP_GUIDE_CAPABILITIES[endpoint][0];
const rowsOf = (rows, endpoint, host) => rows.filter((r) => r.client === host.id && r.endpoint === endpoint);
const surfaceWords = (row) => row.surface.replaceAll("`", "");

/** The rows the guide dates: observed ones of a host it lists. */
const SHOWN_ROWS = GUIDE_ENTRIES.flatMap(({ endpoint, host }) =>
  rowsOf(MCP_CAPABILITY_ROWS, endpoint, host).filter((r) => r.observedAt !== null),
);

function noscriptOf(html) {
  const block = html.match(/<noscript><main>[\s\S]*?<\/main><\/noscript>/)?.[0];
  assert.ok(block, "the guide has no <noscript> content block");
  return block;
}

/** The guide's no-JavaScript block as the server renders it at `now`. */
const servedBlock = (now) => noscriptOf(renderSpaPage(SHELL, GUIDE_PAGE, catalog, new Date(now)).html);

const ENTITIES = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const unescapeHtml = (text) => text.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity]);

const SECTION_RE =
  /<section data-endpoint="([^"]*)" data-host="([^"]*)"><(h[34])>([^<]*): <span data-state="[^"]*">([^<]*)<\/span><\/\3><ul>([\s\S]*?)<\/ul><\/section>/g;
const LINE_RE = /<li data-capability="([^"]*)" data-state="[^"]*">([^<]*)<\/li>/g;

/** The host entries of rendered HTML. An entry or line that cannot be read is an error, never skipped. */
function hostEntries(html) {
  const entries = [...html.matchAll(SECTION_RE)].map(([, endpoint, host, , name, label, body]) => {
    const lines = [...body.matchAll(LINE_RE)].map(([, capability, text]) => ({
      capability,
      text: unescapeHtml(text),
    }));
    assert.equal(lines.length, body.split("<li").length - 1, `${endpoint} ${host}: a line was not read`);
    return { endpoint, host, name: unescapeHtml(name), label: unescapeHtml(label), lines };
  });
  assert.equal(entries.length, html.split("<section").length - 1, "a host section was not read");
  return entries;
}

const entryFor = (html, endpoint, id) => {
  const found = hostEntries(html).filter((e) => e.endpoint === endpoint && e.host === id);
  assert.equal(found.length, 1, `${endpoint} ${id}`);
  return found[0];
};
const lineFor = (html, endpoint, id, capability) => {
  const found = entryFor(html, endpoint, id).lines.filter((l) => l.capability === capability);
  assert.equal(found.length, 1, `${endpoint} ${id} ${capability}`);
  return found[0].text;
};

/** Whether an observed row is past 90 whole UTC days at `now`, or dated further ahead than one day of slack. */
function staleAt(row, now) {
  const age = Math.floor(now / DAY_MS) - utc(row.observedAt) / DAY_MS;
  return age > 90 || age < -1;
}

/**
 * The label the record justifies for one row at `now`, worked out here from the
 * row's and the stage's own fields: not through capabilityStatement() or
 * mcpHostReport(), which are what the page uses.
 */
function justifiedLabel(row, now, stages) {
  if (!row || row.result === "not_run") return "Not run";
  if (staleAt(row, now)) return `Observed on ${row.observedAt}, not rechecked`;
  if (row.result === "partial") return "Partly observed";
  if (row.result !== "pass") return "Unverified";
  const own = stages.filter((s) => s.endpoint === row.endpoint);
  const met =
    own.length === 1 &&
    own[0].criteria.length > 0 &&
    own[0].criteria.every((c) => c.result === "met" && c.observedAt && c.release && c.evidenceRef);
  return met ? "Verified" : "Unverified";
}

/**
 * The whole line the record justifies for a capability of a host at `now`, in the
 * guide's wording and worked out here from the same fields as justifiedLabel, not
 * through mcpHostReport() or its runDetail(). `row` is the record's row for it
 * (undefined when there is none) and `several` is whether the host has rows for
 * this capability on more than one surface. The wording:
 *
 * - every line is "<name of the capability>: <label>." and then, for a run that was observed,
 *   "Observed on <day> in <surface>; client version <v or "not recorded">; release <r or "not
 *   recorded">." When the label is "not rechecked" it already carries the day, so the sentence
 *   opens "In <surface>;" instead;
 * - " The run did not pass." follows for a failed run, and " The run passed only in part." for
 *   a partial one that reads "not rechecked";
 * - a surface nobody ran, of a capability that has several, says "In <surface>.";
 * - nothing else follows a line.
 */
function justifiedLine(capability, row, several, now, stages) {
  const label = justifiedLabel(row, now, stages);
  let detail = "";
  if (row && row.result !== "not_run") {
    const stale = staleAt(row, now);
    const version = row.clientVersion === null ? "not recorded" : row.clientVersion;
    const release = row.serverRelease === null ? "not recorded" : row.serverRelease;
    let outcome = "";
    if (row.result === "fail") outcome = " The run did not pass.";
    else if (row.result === "partial" && stale) outcome = " The run passed only in part.";
    const opening = stale ? "In" : `Observed on ${row.observedAt} in`;
    detail = ` ${opening} ${surfaceWords(row)}; client version ${version}; release ${release}.${outcome}`;
  } else if (row && several) {
    detail = ` In ${surfaceWords(row)}.`;
  }
  return `${MCP_CAPABILITY_NAMES[capability]}: ${label}.${detail}`;
}

/**
 * Everything rendered host entries say that the record does not justify at
 * `now`, and everything they leave out. Empty is the only passing answer.
 */
function hostProblems(html, { now, rows, stages }) {
  const problems = [];
  const entries = hostEntries(html);
  const listed = entries.map((e) => `${e.endpoint} ${e.host}`);
  const expectedHosts = GUIDE_ENTRIES.map((e) => `${e.endpoint} ${e.host.id}`);
  if (listed.join() !== expectedHosts.join()) problems.push(`host entries: ${listed.join(", ")}`);
  let justified = 0;
  for (const { endpoint, host } of GUIDE_ENTRIES) {
    const where = `${endpoint} ${host.id}`;
    const entry = entries.find((e) => e.endpoint === endpoint && e.host === host.id);
    if (!entry) continue;
    if (entry.name !== host.name) problems.push(`${where}: headed "${entry.name}", the host is ${host.name}`);
    const own = rowsOf(rows, endpoint, host);
    for (const row of own.filter((r) => !MCP_GUIDE_CAPABILITIES[endpoint].includes(r.capability))) {
      problems.push(`${where}: no line for the row of ${row.capability}`);
    }
    const expected = MCP_GUIDE_CAPABILITIES[endpoint].flatMap((capability) => {
      const found = own.filter((r) => r.capability === capability);
      return (found.length > 0 ? found : [undefined]).map((row) => ({
        capability,
        row,
        label: justifiedLabel(row, now, stages),
        line: justifiedLine(capability, row, found.length > 1, now, stages),
      }));
    });
    const shown = entry.lines.map((l) => l.capability).join();
    if (shown !== expected.map((e) => e.capability).join()) {
      problems.push(`${where}: lines for ${shown}`);
      continue;
    }
    expected.forEach(({ capability, label, line }, i) => {
      const { text } = entry.lines[i];
      // The whole line, not its start: text added to a line that begins right is said by the page too.
      if (text !== line) problems.push(`${where} ${capability}: "${text}", the record justifies "${line}"`);
      if (label === "Verified") justified += 1;
    });
    // The label beside the host's name stands on all of its primary lines, a surface nobody ran
    // among them. It may say "Verified" only when each of those does.
    const primary = expected.filter((e) => e.capability === primaryOf(endpoint));
    const labels = primary.map((e) => e.label);
    const allVerified = labels.every((label) => label === "Verified");
    const allowed = allVerified ? ["Verified"] : labels.filter((label) => label !== "Verified");
    if (!allowed.includes(entry.label)) {
      problems.push(
        `${where}: labelled "${entry.label}", its primary lines justify "${allowed.join('" or "')}"`,
      );
    }
    if (allVerified) justified += 1;
  }
  // No "Verified" anywhere in the block beyond the ones counted above.
  const claimed = html.match(/\bVerified\b/g)?.length ?? 0;
  if (claimed !== justified) {
    problems.push(`"Verified" appears ${claimed} times, the record justifies ${justified}`);
  }
  const forbidden = html.match(/\b(?:unsupported|working|works)\b/i);
  if (forbidden) problems.push(`the guide says "${forbidden[0]}"`);
  return problems;
}

/** Clocks around every day the shipped record names, both sides of day 91 among them, and today. */
function clocksOf(rows) {
  const days = [...new Set(rows.map((r) => r.observedAt))];
  assert.ok(days.length > 0, "the guide dates no row: nothing would be checked");
  return [
    Date.now(),
    ...days.flatMap((day) => {
      const day91 = utc(day) + 91 * DAY_MS;
      return [utc(day) - 2 * DAY_MS, utc(day) - DAY_MS, utc(day), day91 - 1, day91, day91 + 400 * DAY_MS];
    }),
  ];
}

// A synthetic record for the guide's hosts, and the stages above it.
const FIXTURE_NOW = utc("2026-12-10");
const fixtureRow = (client, endpoint, capability, result, patch = {}) =>
  /** @type {any} */ (
    Object.freeze({
      client,
      surface: `Fixture ${client}`,
      endpoint,
      capability,
      result,
      clientVersion: null,
      observedAt: result === "not_run" ? null : "2026-12-03",
      serverRelease: null,
      evidenceRef: "docs/fixture.md#fixture",
      ...patch,
    })
  );
const FIXTURE_ROWS = Object.freeze([
  fixtureRow("chatgpt", "/mcp", "text", "pass"),
  fixtureRow("chatgpt", "/mcp", "card", "partial", { clientVersion: "1.2.3", serverRelease: "0.1.129" }),
  fixtureRow("claude", "/mcp", "text", "fail"),
  fixtureRow("cursor", "/mcp", "text", "pass"),
  fixtureRow("cursor", "/mcp", "card", "not_run"),
  fixtureRow("claude", "/mcp/me", "personal_connection", "pass"),
  fixtureRow("chatgpt", "/mcp/me", "personal_connection", "pass", { surface: "Fixture `/mcp/me` <chat>" }),
]);
const criterion = (result) =>
  /** @type {any} */ ({
    id: "fixture",
    criterion: "fixture criterion",
    result,
    observedAt: "2026-12-05",
    release: "0.1.127",
    evidenceRef: "docs/fixture.md#fixture",
  });
/** Two stages: the anonymous one with a met criterion and one more, the personal one with one. */
const fixtureStages = (anonymous = "met", personal = "met") =>
  /** @type {any} */ ([
    { id: "anonymous", endpoint: "/mcp", criteria: [criterion("met"), criterion(anonymous)] },
    { id: "personal", endpoint: "/mcp/me", criteria: [criterion(personal)] },
  ]);
/** The host entries of both endpoints, as the server's renderer writes them for a record. */
const renderHosts = (now, rows = FIXTURE_ROWS, stages = fixtureStages()) =>
  ["/mcp", "/mcp/me"]
    .map((endpoint) => mcpGuideHostsHtml(/** @type {any} */ (endpoint), now, { rows, stages }))
    .join("");

describe("Cursor's one-click install link", () => {
  // Cursor's documented form: cursor://anysphere.cursor-deeplink/mcp/install?name=<key>&config=<base64 JSON>,
  // URL-encoded. URLSearchParams undoes the URL encoding, Buffer the base64.
  const link = new URL(CURSOR_INSTALL_LINK);
  const cursor = MCP_HOSTS.find((h) => h.id === "cursor");

  test("uses the documented scheme, host and path", () => {
    assert.equal(link.protocol, "cursor:");
    assert.equal(link.host, "anysphere.cursor-deeplink");
    assert.equal(link.pathname, "/mcp/install");
    assert.deepEqual([...link.searchParams.keys()].sort(), ["config", "name"]);
  });

  test("installs exactly the entry the guide's mcp.json snippet shows", () => {
    const config = JSON.parse(Buffer.from(link.searchParams.get("config") ?? "", "base64").toString("utf8"));
    assert.deepEqual(config, { url: MCP_URL });
    assert.equal(link.searchParams.get("name"), MCP_SERVER_KEY);
    assert.deepEqual(JSON.parse(cursor?.snippet ?? "").mcpServers, { [MCP_SERVER_KEY]: config });
  });

  test("keeps base64 padding out of the raw query", () => {
    // "=" padding left raw would be read as a second key/value separator by a strict parser.
    assert.doesNotMatch(CURSOR_INSTALL_LINK.split("config=")[1], /[=+/]/);
  });

  test("is the Cursor entry's link and no other host's", () => {
    assert.equal(cursor?.installLink?.href, CURSOR_INSTALL_LINK);
    assert.deepEqual(
      [...MCP_HOSTS, ...MCP_PERSONAL_HOSTS].filter((h) => "installLink" in h).map((h) => h.id),
      ["cursor"],
    );
  });

  test("points at the public endpoint, never the personal one", () => {
    assert.doesNotMatch(
      Buffer.from(link.searchParams.get("config") ?? "", "base64").toString("utf8"),
      /\/mcp\/me/,
    );
  });
});

describe("the guide says about a host only what the record justifies", () => {
  /** Hosts that carry more than their name and setup steps: a status written by hand would be one. */
  const handWritten = (hosts) =>
    hosts.flatMap((h) =>
      Object.keys(h)
        .filter((key) => !["id", "name", "steps", "snippet", "installLink"].includes(key))
        .map((key) => `${h.id}: ${key}`),
    );

  test("no host in the guide's data carries a status of its own", () => {
    assert.deepEqual(handWritten([...MCP_HOSTS, ...MCP_PERSONAL_HOSTS]), []);
    assert.deepEqual(handWritten([{ id: "x", name: "X", steps: [], status: "verified" }]), ["x: status"]);
  });

  test("a capability is named for what its docs column records, and no wider", () => {
    // Public wording, pinned whole: every other check takes the names from the module, so nothing
    // else would notice a name that came to claim more than the docs record. Two names carry a
    // limit the docs carry. "text_with_card" is the card matrices' "Text answer with the flag on":
    // it says what the server had switched on, not that the host drew the card, and the docs record
    // a text answer in a run where it did not. "card_matches_web" is a comparison of some courses.
    assert.deepEqual(
      { ...MCP_CAPABILITY_NAMES },
      {
        text: "Text answer",
        personal_connection: "Personal connection",
        card: "Card",
        in_card_call: "Tool call from inside the card",
        card_back: "Back inside the card",
        text_with_card: "Text answer with the card feature switched on",
        card_open_course: "Opening another course in the card",
        card_load_progress: "Loading progress in the card",
        card_matches_web: "Same figures in the card as on the website, for the courses compared",
        card_flag_off_fallback: "Fallback after the card is switched off",
        remount: "Card remount",
      },
    );
  });

  test("the verified rule says all that a reader needs to judge a label by", () => {
    // Public wording, pinned whole like the names: a dropped condition would promise more.
    assert.equal(
      MCP_VERIFIED_RULE,
      "A host, or one capability of it, is marked verified only when the run passed, was observed no more " +
        "than 90 days ago, and every verification criterion of that endpoint is recorded as met. " +
        "The label beside a host's name is for the first capability listed under it.",
    );
  });

  test("the served guide states the verified rule above the hosts of each endpoint", () => {
    // Without JavaScript this paragraph is all that says what the labels under it mean.
    const ruled = [
      ...servedBlock(Date.now()).matchAll(
        /<(h[23])>(Hosts on the [a-z]+ server)<\/\1><p>([^<]*)<\/p><section data-endpoint="([^"]*)"/g,
      ),
    ].map(([, , heading, paragraph, endpoint]) => [heading, endpoint, unescapeHtml(paragraph)]);
    assert.deepEqual(ruled, [
      ["Hosts on the public server", "/mcp", MCP_VERIFIED_RULE],
      ["Hosts on the personal server", "/mcp/me", MCP_VERIFIED_RULE],
    ]);
  });

  test("every host the guide lists finds its primary capability in the record", () => {
    // A mistyped id would read as "Not run" everywhere: a failed lookup, not an observation.
    const unfound = (rows) =>
      GUIDE_ENTRIES.filter(
        ({ endpoint, host }) =>
          !rowsOf(rows, endpoint, host).some((r) => r.capability === primaryOf(endpoint)),
      ).map(({ endpoint, host }) => `${endpoint} ${host.id}`);
    assert.deepEqual(unfound(MCP_CAPABILITY_ROWS), []);
    assert.deepEqual(unfound(MCP_CAPABILITY_ROWS.filter((r) => r.client !== "cursor")), ["/mcp cursor"]);
  });

  test("a host the page could call verified has its dated live line in the docs", () => {
    /** Passing primary rows of a listed host without `verified: <marker>. <that day>,` on a live line. */
    const undocumented = (rows, doc) =>
      GUIDE_ENTRIES.flatMap(({ endpoint, host }) =>
        rowsOf(rows, endpoint, host)
          .filter((r) => r.capability === primaryOf(endpoint) && r.result === "pass")
          .map((r) => ({
            marker: `${endpoint === "/mcp/me" ? "personal-" : ""}${host.id}`,
            day: r.observedAt,
          }))
          .filter(({ marker, day }) => !doc.includes(`| verified (live) | verified: ${marker}. ${day}, `))
          .map(({ marker }) => marker),
      );
    assert.deepEqual(undocumented(MCP_CAPABILITY_ROWS, readRepoFile("docs/mcp-public-launch.md")), []);
    // Red where the check this replaces passed: another host's marker that starts the same way, and
    // the right marker on another day.
    const claude = [fixtureRow("claude", "/mcp", "text", "pass")];
    const line = (marker) => `| Fixture | verified (live) | verified: ${marker}, seen |`;
    assert.deepEqual(undocumented(claude, line("claude. 2026-12-03")), []);
    assert.deepEqual(undocumented(claude, line("claude-code. 2026-12-03")), ["claude"]);
    assert.deepEqual(undocumented(claude, line("claude. 2026-12-02")), ["claude"]);
    assert.deepEqual(undocumented(claude, "verified: claude. 2026-12-03, in prose"), ["claude"]);
  });

  test("the served no-JavaScript guide is what the shipped record justifies, at every age", () => {
    for (const now of clocksOf(SHOWN_ROWS)) {
      assert.deepEqual(
        hostProblems(servedBlock(now), { now, rows: MCP_CAPABILITY_ROWS, stages: MCP_STAGES }),
        [],
        new Date(now).toISOString(),
      );
    }
  });

  test("that audit is red on a page that says more, or less, than its record", () => {
    const unmet = fixtureStages("unknown", "unknown");
    const html = renderHosts(FIXTURE_NOW, FIXTURE_ROWS, unmet);
    const audit = (page, stages = unmet) =>
      hostProblems(page, { now: FIXTURE_NOW, rows: FIXTURE_ROWS, stages }).join("\n");
    assert.equal(audit(html), "", "the synthetic page and record agree before the page is broken");
    const broken = (from, to) => {
      assert.ok(html.includes(from), `fixture: ${from} is not in the page`);
      return audit(html.replace(from, () => to));
    };
    assert.match(
      broken("Text answer: Unverified.", "Text answer: Verified."),
      /the record justifies "Text answer: Unverified\. Observed on 2026-12-03 in Fixture chatgpt;/,
    );
    assert.match(broken(">Unverified</span>", ">Verified</span>"), /labelled "Verified"/);
    assert.match(broken(">ChatGPT: <span", ">chatgpt: <span"), /headed "chatgpt", the host is ChatGPT/);
    assert.match(
      broken("release not recorded.", "release 0.1.117."),
      /the record justifies "[^"]*; release not recorded\."/,
    );
    assert.match(
      broken("client version 1.2.3;", "client version 9;"),
      /the record justifies "[^"]*; client version 1\.2\.3; release 0\.1\.129\."/,
    );
    assert.match(
      broken("Fixture chatgpt;", "Another surface;"),
      /the record justifies "[^"]* in Fixture chatgpt; client version/,
    );
    assert.match(
      broken("Card remount: Not run.", "Card remount: Not run. It is unsupported."),
      /says "unsupported"/,
    );
    assert.match(
      broken("Card remount: Not run.", "Card remount: Not run. Verified."),
      /"Verified" appears 1 times/,
    );
    const line = html.match(/<li data-capability="remount"[^>]*>[^<]*<\/li>/)[0];
    assert.match(
      broken(line, ""),
      /\/mcp chatgpt: lines for text,card,in_card_call,card_back,text_with_card$/m,
    );
    const section = html.match(/<section data-endpoint="\/mcp" data-host="cursor">[\s\S]*?<\/section>/)[0];
    assert.match(broken(section, ""), /^host entries: /);
    // A renderer that ignored the stage: the page of met stages, against a record whose stages are not.
    assert.match(audit(renderHosts(FIXTURE_NOW), unmet), /the record justifies "Text answer: Unverified\./);
    // And the other way round: a verified run the page does not call verified.
    assert.match(audit(html, fixtureStages()), /the record justifies "Text answer: Verified\./);
    // A host with two surfaces may not be labelled by the better of them.
    const second = fixtureRow("chatgpt", "/mcp", "text", "partial", { surface: "Fixture phone" });
    const rows = [...FIXTURE_ROWS, second];
    const two = renderHosts(FIXTURE_NOW, rows);
    const auditTwo = (page) =>
      hostProblems(page, { now: FIXTURE_NOW, rows, stages: fixtureStages() }).join("\n");
    assert.equal(auditTwo(two), "");
    assert.match(auditTwo(two.replace(">Partly observed</span>", ">Verified</span>")), /labelled "Verified"/);
    // Nor by the one that was run, when another was never run: the host is "Not run" as a whole.
    const unrun = fixtureRow("chatgpt", "/mcp", "text", "not_run", { surface: "Fixture phone" });
    const rowsUnrun = [...FIXTURE_ROWS, unrun];
    const withUnrun = renderHosts(FIXTURE_NOW, rowsUnrun);
    const auditUnrun = (page) =>
      hostProblems(page, { now: FIXTURE_NOW, rows: rowsUnrun, stages: fixtureStages() }).join("\n");
    assert.equal(auditUnrun(withUnrun), "");
    assert.ok(withUnrun.includes(">Not run</span>"), "fixture: the host is not labelled Not run");
    assert.match(auditUnrun(withUnrun.replace(">Not run</span>", ">Verified</span>")), /labelled "Verified"/);
  });

  test("that audit holds every rendered line whole: nothing may be added to any of them", () => {
    const extra = "Supported on every client version";
    const two = [
      ...FIXTURE_ROWS,
      fixtureRow("chatgpt", "/mcp", "text", "not_run", { surface: "Fixture phone" }),
    ];
    // A verified and a partial line, a failed one, a run nobody made, a capability without a row, a
    // surface nobody ran beside another; and at a later clock every dated line reads "not rechecked".
    const records = [
      { now: FIXTURE_NOW, rows: FIXTURE_ROWS, stages: fixtureStages() },
      { now: FIXTURE_NOW, rows: FIXTURE_ROWS, stages: fixtureStages("unknown", "unknown") },
      { now: FIXTURE_NOW, rows: two, stages: fixtureStages() },
      { now: utc("2028-01-01"), rows: FIXTURE_ROWS, stages: fixtureStages() },
      // The shipped record, today and long after every run in it, whatever it holds.
      { now: Date.now(), rows: MCP_CAPABILITY_ROWS, stages: MCP_STAGES },
      { now: utc("2035-01-01"), rows: MCP_CAPABILITY_ROWS, stages: MCP_STAGES },
    ];
    /** Each way to add to a line: after all of it, and straight after its label. */
    const additions = [(text) => `${text} ${extra}`, (text) => text.replace(/^([^.]*\.)/, `$1 ${extra}.`)];
    let held = 0;
    for (const record of records) {
      const page = renderHosts(record.now, record.rows, record.stages);
      assert.equal(hostProblems(page, record).length, 0, "the page and its record agree before it grows");
      const lines = [...page.matchAll(/<li data-capability="[^"]*" data-state="[^"]*">([^<]*)(?=<\/li>)/g)];
      assert.ok(lines.length > 0);
      for (const [li, text] of lines) {
        for (const add of additions) {
          const grown = li.replace(text, () => add(text));
          assert.notEqual(grown, li);
          const problems = hostProblems(
            page.replace(li, () => grown),
            record,
          ).join("\n");
          assert.match(problems, /Supported on every client version/, `${text} + ${extra}`);
          held += 1;
        }
      }
    }
    assert.ok(held > 40, "the cases of every kind were tried");
  });
});

describe("the verified rule and the age of a run, in the server's renderer", () => {
  const chip = (html, endpoint, id) => entryFor(html, endpoint, id).label;

  test("a fresh pass is verified only while every criterion of its endpoint is met", () => {
    const met = renderHosts(FIXTURE_NOW);
    assert.equal(chip(met, "/mcp", "chatgpt"), "Verified");
    assert.equal(chip(met, "/mcp/me", "claude"), "Verified");
    assert.deepEqual(
      hostProblems(met, { now: FIXTURE_NOW, rows: FIXTURE_ROWS, stages: fixtureStages() }),
      [],
    );
    for (const result of ["unknown", "not_recorded", "not_met"]) {
      const html = renderHosts(FIXTURE_NOW, FIXTURE_ROWS, fixtureStages(result));
      assert.equal(chip(html, "/mcp", "chatgpt"), "Unverified", result);
      assert.equal(
        lineFor(html, "/mcp", "chatgpt", "text"),
        "Text answer: Unverified. Observed on 2026-12-03 in Fixture chatgpt; client version not recorded; release not recorded.",
      );
      // The other endpoint has its own stage.
      assert.equal(chip(html, "/mcp/me", "claude"), "Verified", result);
    }
    const none = renderHosts(FIXTURE_NOW, FIXTURE_ROWS, []);
    assert.doesNotMatch(none, /\bVerified\b/);
  });

  test("a run of 2026-12-03 is current through 2027-03-03 and not rechecked from 2027-03-04", () => {
    const last = renderHosts(new Date("2027-03-03T23:59:59.999Z"));
    const next = renderHosts(new Date("2027-03-04T00:00:00.000Z"));
    assert.equal(chip(last, "/mcp", "chatgpt"), "Verified");
    assert.equal(chip(next, "/mcp", "chatgpt"), "Observed on 2026-12-03, not rechecked");
    assert.equal(
      lineFor(next, "/mcp", "chatgpt", "text"),
      "Text answer: Observed on 2026-12-03, not rechecked. In Fixture chatgpt; client version not recorded; release not recorded.",
    );
    assert.doesNotMatch(next, /\bVerified\b/);
  });

  test("partial, failed, not run and never recorded are each said as what they are", () => {
    const html = renderHosts(FIXTURE_NOW);
    assert.equal(
      lineFor(html, "/mcp", "chatgpt", "card"),
      "Card: Partly observed. Observed on 2026-12-03 in Fixture chatgpt; client version 1.2.3; release 0.1.129.",
    );
    assert.equal(chip(html, "/mcp", "claude"), "Unverified");
    assert.equal(
      lineFor(html, "/mcp", "claude", "text"),
      "Text answer: Unverified. Observed on 2026-12-03 in Fixture claude; client version not recorded; release not recorded. The run did not pass.",
    );
    assert.equal(lineFor(html, "/mcp", "cursor", "card"), "Card: Not run.");
    assert.equal(lineFor(html, "/mcp", "cursor", "remount"), "Card remount: Not run.");
    // The words of a record's path come without the docs' code marks, and escaped.
    assert.match(
      lineFor(html, "/mcp/me", "chatgpt", "personal_connection"),
      / in Fixture \/mcp\/me <chat>; /,
    );
    assert.doesNotMatch(html, /<chat>/);
    const stale = renderHosts(utc("2028-01-01"));
    assert.match(
      lineFor(stale, "/mcp", "chatgpt", "card"),
      /not rechecked\. .*\. The run passed only in part\.$/,
    );
    assert.match(lineFor(stale, "/mcp", "claude", "text"), /not rechecked\. .*\. The run did not pass\.$/);
    for (const page of [html, stale]) assert.doesNotMatch(page, /\b(?:unsupported|working|works)\b/i);
  });

  test("several surfaces of one host: a line each, and the weakest one labels the host", () => {
    const second = (result) => fixtureRow("chatgpt", "/mcp", "text", result, { surface: "Fixture phone" });
    const entryWith = (result) =>
      entryFor(renderHosts(FIXTURE_NOW, [...FIXTURE_ROWS, second(result)]), "/mcp", "chatgpt");
    const texts = (entry) => entry.lines.filter((l) => l.capability === "text").map((l) => l.text);
    assert.equal(entryWith("pass").label, "Verified");
    assert.equal(entryWith("partial").label, "Partly observed");
    assert.equal(entryWith("fail").label, "Unverified");
    assert.equal(texts(entryWith("partial")).length, 2);
    // A surface nobody ran is named, and the host is not called better than that: one surface never
    // speaks for another.
    assert.equal(entryWith("not_run").label, "Not run");
    assert.equal(texts(entryWith("not_run"))[1], "Text answer: Not run. In Fixture phone.");
    assert.match(texts(entryWith("not_run"))[0], /^Text answer: Verified\. /);
    // The order of the rows does not choose the label.
    const first = renderHosts(FIXTURE_NOW, [second("partial"), ...FIXTURE_ROWS]);
    assert.equal(chip(first, "/mcp", "chatgpt"), "Partly observed");
    const unrunFirst = renderHosts(FIXTURE_NOW, [second("not_run"), ...FIXTURE_ROWS]);
    assert.equal(chip(unrunFirst, "/mcp", "chatgpt"), "Not run");
    // A worse state still outranks "Not run", and a host with one surface that was never run, or no row
    // at all, reads "Not run" as it always did.
    const worse = (result) => [
      ...FIXTURE_ROWS,
      second("not_run"),
      fixtureRow("chatgpt", "/mcp", "text", result, { surface: "Fixture tablet" }),
    ];
    assert.equal(chip(renderHosts(FIXTURE_NOW, worse("partial")), "/mcp", "chatgpt"), "Partly observed");
    assert.equal(chip(renderHosts(FIXTURE_NOW, worse("fail")), "/mcp", "chatgpt"), "Unverified");
    const only = (rows) => chip(renderHosts(FIXTURE_NOW, rows), "/mcp", "chatgpt");
    const others = FIXTURE_ROWS.filter((r) => !(r.client === "chatgpt" && r.endpoint === "/mcp"));
    assert.equal(only([...others, fixtureRow("chatgpt", "/mcp", "text", "not_run")]), "Not run");
    assert.equal(only(others), "Not run");
  });

  test("a row the guide has no line for, and an endpoint it does not know, stop the render", () => {
    const stray = fixtureRow("chatgpt", "/mcp", "personal_connection", "pass");
    assert.throws(
      () => renderHosts(FIXTURE_NOW, [...FIXTURE_ROWS, stray]),
      /"personal_connection", which the guide does not list/,
    );
    const report = /** @type {any} */ (mcpHostReport);
    assert.throws(() => report("chatgpt", "/mcp/admin", FIXTURE_NOW), /no capabilities listed/);
    assert.throws(() => mcpGuideHostsHtml(/** @type {any} */ ("/mcp/admin"), FIXTURE_NOW), /no host section/);
  });
});

describe("the guide is dated when it is served", () => {
  /** One row the guide shows, and the first millisecond of its day 91. */
  const sample = () => {
    const row = SHOWN_ROWS.find((r) => r.capability === primaryOf(r.endpoint));
    assert.ok(row, "the guide dates no primary row");
    return { row, day91: utc(row.observedAt) + 91 * DAY_MS };
  };
  const lineOfRow = (block, row) => {
    const found = entryFor(block, row.endpoint, row.client).lines.filter(
      (l) => l.capability === row.capability && l.text.includes(`${surfaceWords(row)};`),
    );
    assert.equal(found.length, 1, `${row.endpoint} ${row.client} ${row.capability}`);
    return found[0].text;
  };

  test("every dated run in the served guide turns on its own day 91", () => {
    assert.ok(SHOWN_ROWS.length > 0);
    for (const row of SHOWN_ROWS) {
      const day91 = utc(row.observedAt) + 91 * DAY_MS;
      const stale = `Observed on ${row.observedAt}, not rechecked.`;
      assert.ok(!lineOfRow(servedBlock(day91 - 1), row).includes(stale), `${surfaceWords(row)} on day 90`);
      assert.ok(lineOfRow(servedBlock(day91), row).includes(stale), `${surfaceWords(row)} on day 91`);
    }
  });

  test("one handler renders each request for the time of that request", async () => {
    const { row, day91 } = sample();
    const dir = mkdtempSync(join(tmpdir(), "academy-guide-clock-"));
    const indexPath = join(dir, "index.html");
    writeFileSync(indexPath, SHELL);
    let time = day91 - 1;
    const probe = new Hono();
    probe.get("/*", createSpaHandler({ indexPath, catalog, now: () => time }));
    const get = async () => noscriptOf(await (await probe.request(MCP_GUIDE_PATH)).text());
    const before = await get();
    time = day91;
    const after = await get();
    time = day91 - 1;
    const again = await get();
    rmSync(dir, { recursive: true, force: true });
    assert.ok(!lineOfRow(before, row).includes("not rechecked"));
    assert.ok(lineOfRow(after, row).includes("not rechecked"));
    assert.equal(again, before, "nothing dated is kept between requests");
  });

  test("the running app dates the guide by the time of the request, and adds nothing of its own", async (t) => {
    const { row, day91 } = sample();
    mock.timers.enable({ apis: ["Date"], now: day91 - 1 });
    t.after(() => mock.timers.reset());
    for (const now of [day91 - 1, day91, day91 - 1]) {
      mock.timers.setTime(now);
      const served = await (await app.request(MCP_GUIDE_PATH)).text();
      assert.equal(served, renderSpaPage(SHELL, GUIDE_PAGE, catalog, now).html, new Date(now).toISOString());
      assert.equal(lineOfRow(noscriptOf(served), row).includes("not rechecked"), now === day91);
    }
  });

  test("the guide's data and no-JavaScript renderer read no clock, and cannot render without one", () => {
    assert.throws(() => noscriptBlock(GUIDE_PAGE, catalog), TypeError);
    const CLOCK_READ =
      /\bDate\.now\b|\bperformance\.now\b|\bnew\s+Date\s*\(\s*\)|\bnew\s+Date\b(?!\s*\()|(?<!new\s)\bDate\s*\(\s*\)/g;
    for (const path of ["client/src/seo/mcpGuide.mjs", "client/src/seo/noscriptContent.mjs"]) {
      assert.deepEqual(readRepoFile(path).match(CLOCK_READ) ?? [], [], path);
    }
    assert.deepEqual("a = Date.now(); b = new Date();".match(CLOCK_READ), ["Date.now", "new Date()"]);
  });
});
