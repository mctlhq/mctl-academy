import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { MCP_STAGES, isCriterionMet, isStageMet } from "../client/src/seo/mcpCapabilities.mjs";
import { withConflictRetry } from "../server/academy/conflict-retry.mjs";
import { registerProgressTool } from "../server/academy/progress-tool.mjs";
import { emitLog, logFenceOutcome, runtimeReport } from "../server/academy/runtime-report.mjs";
import { withMcpRequestLog } from "../server/academy/mcp-request-log.mjs";
import { rateLimit } from "../server/middleware/rate-limit.mjs";
import { writeRequestLog } from "../server/middleware/request-log.mjs";

/**
 * docs/mcp-metrics.md (issue #714): the metrics, gate and readiness tables and
 * the queries behind them.
 *
 * The gate checklist is a copy of MCP_STAGES and is compared with it cell by
 * cell, in both directions. The log line filters are run over lines written by
 * the application's own code. The rest is prose, so only these rules are held:
 * - every line that starts with a pipe belongs to a table read here;
 * - no metric cell is blank and cross-host resume is "unavailable";
 * - every query label has a heading with a query under it, and every source
 *   label in the document names a source that something cites;
 * - no query reaches back further than its source keeps data, no query reads an
 *   Academy Promtail counter, and a figure that can be empty reads the query
 *   that shows its window was observed;
 * - every required readiness requirement is listed once, no channel is
 *   proposable while one is open, the other gates stay "not met", and no
 *   release is called the latest one.
 * None of this shows that a description or a reading is true or current.
 *
 * Every checker is a pure function that returns the problems it found. It runs
 * on the real document, where the only passing answer is an empty list, and on
 * a synthetic one, clean as written and then broken one way at a time. A table
 * that cannot be read is a problem, never an empty table. The broken copies
 * are synthetic so that recording a run changes the record and the document
 * and leaves this file alone.
 */

const DOC_PATH = "docs/mcp-metrics.md";
const readDoc = () => readFileSync(new URL(`../${DOC_PATH}`, import.meta.url), "utf8");

const STAGE_HEADER = ["Stage", "Endpoint", "Criteria met", "Stage state", "A host may be named verified"];
const CRITERION_HEADER = ["Stage", "Criterion id", "Criterion", "State", "Day", "Release", "Record"];
const METRIC_HEADER = [
  "Metric",
  "Tier",
  "Value here",
  "Source",
  "Definition",
  "Unit",
  "Cannot show",
  "If it cannot be read",
  "Query",
];
const RETENTION_HEADER = ["Source", "Keeps", "Stated in", "Queries"];
const OTHER_GATE_HEADER = ["Gate", "What it needs", "State"];
const CHANNELS = [
  "ChatGPT plugin directory",
  "Claude connectors directory",
  "Official MCP Registry (preview)",
];
const READINESS_HEADER = ["Requirement", ...CHANNELS, "Academy evidence", "Owner action"];
const VERDICT_HEADER = ["Channel", "May a listing be proposed?"];
const SOURCE_HEADER = ["Source", "Page", "Read"];

const DOC_TABLES = [
  STAGE_HEADER,
  CRITERION_HEADER,
  METRIC_HEADER,
  RETENTION_HEADER,
  OTHER_GATE_HEADER,
  READINESS_HEADER,
  VERDICT_HEADER,
  SOURCE_HEADER,
];

/** The metrics the design of #714 names. Dropping a row would hide what cannot be measured. */
const REQUIRED_METRICS = [
  "Activation: guide page views",
  "Activation: sign-ups per day",
  "Completion: attempts per day",
  "Return",
  "Cross-host resume",
  "Render",
  "Errors: failure lines",
  "Host usage: MCP request lines",
  "Errors: event lines",
  "Errors: probe success",
  "Server latency: mean",
  "Server latency: request volume",
  "Host latency",
  "Duplicate attempts",
  "Mandatory model calls",
];

/** Figures whose empty or small answer means nothing unless this query shows the window was observed. */
const COVERAGE = {
  "Errors: failure lines": "Q5",
  "Host usage: MCP request lines": "Q5",
  "Errors: event lines": "Q5",
  "Server latency: mean": "Q11",
  "Server latency: request volume": "Q11",
};

/** The requirements the channels were read against. Dropping a row would drop what keeps one closed. */
const REQUIRED_REQUIREMENTS = [
  "Submitter identity",
  "Published privacy policy URL",
  "Terms of service URL",
  "Website URL",
  "Support contact or page",
  "User documentation",
  "Test account with sample data (authenticated server)",
  "Review test cases or example prompts",
  "Screenshots",
  "Directory terms and policy acknowledgments",
  "No trial or demo submission",
  "Authentication of an authenticated listing",
  "Tool annotations and titles",
  "Own domains and APIs",
  "IP, trademark, no implied endorsement",
  "Audience and content rules (ages 13-17)",
  "One MCP server per listing",
  "Country availability",
  "Cost and review time",
];

/** Gates that have no record to be met by. Meeting one is a decision, taken with a change here. */
const OTHER_GATES = ["Practice or mock exams in a host", "A listing in any directory"];

const LOKI = "Loki";
const METRIC_STORE = "Metric store (VictoriaMetrics)";

/** What a public file may say instead of a reading. A number is never one of these. */
const METRIC_VALUES = ["unknown", "unavailable", "not measured", "see record", "CI check"];

const headerLineOf = (header) => `| ${header.join(" | ")} |`;
const separatorOf = (header) => `|${" --- |".repeat(header.length)}`;

/** The lines of the document, trimmed, with fenced blocks left blank. */
function unfenced(doc) {
  let fenced = false;
  return doc.split("\n").map((line) => {
    const text = line.trim();
    if (text.startsWith("```")) {
      fenced = !fenced;
      return "";
    }
    return fenced ? "" : text;
  });
}

/**
 * Lines no checker would read: a pipe line outside every known table (a row
 * after a stray blank line), and text that runs on from a table without a blank
 * line (Markdown still draws it as a row).
 */
function layoutProblems(doc) {
  const known = new Map(DOC_TABLES.map((header) => [headerLineOf(header), separatorOf(header)]));
  const lines = unfenced(doc);
  const problems = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith("|")) continue;
    if (known.get(lines[i]) !== lines[i + 1]) {
      problems.push(`a table line outside every known table: ${lines[i]}`);
      continue;
    }
    while (lines[i + 1]?.startsWith("|")) i += 1;
    if (lines[i + 1]) problems.push(`no blank line after a table, before: ${lines[i + 1]}`);
  }
  return problems;
}

/**
 * The rows of the one table with exactly this header, each as an object keyed
 * by column. A literal pipe in a cell is written `\|`. A document with a table
 * line that no table holds is not read at all.
 * @returns {{ rows?: Record<string, string>[], problem?: string }}
 */
function readTable(doc, header) {
  const lines = doc.split("\n").map((line) => line.trim());
  const headerLine = headerLineOf(header);
  const at = lines.flatMap((line, i) => (line === headerLine ? [i] : []));
  if (at.length !== 1) return { problem: `table header found ${at.length} times: ${headerLine}` };
  if (lines[at[0] + 1] !== separatorOf(header)) {
    return { problem: `no separator line under: ${headerLine}` };
  }
  const [stray] = layoutProblems(doc);
  if (stray) return { problem: stray };
  const rows = [];
  for (let i = at[0] + 2; i < lines.length && lines[i].startsWith("|"); i += 1) {
    const cells = lines[i].endsWith("|")
      ? lines[i]
          .slice(1, -1)
          .split(/(?<!\\)\|/)
          .map((cell) => cell.trim())
      : [];
    if (cells.length !== header.length) {
      return { problem: `a line with ${cells.length} cells under a header of ${header.length}: ${lines[i]}` };
    }
    rows.push(Object.fromEntries(header.map((column, n) => [column, cells[n]])));
  }
  return rows.length > 0 ? { rows } : { problem: `table without lines: ${headerLine}` };
}

/** Each required name exactly once, and no name twice. */
function rosterProblems(rows, column, required) {
  const count = new Map();
  for (const row of rows) count.set(row[column], (count.get(row[column]) ?? 0) + 1);
  const problems = required.filter((name) => !count.has(name)).map((name) => `${name}: listed 0 times`);
  for (const [name, times] of count) if (times > 1) problems.push(`${name}: listed ${times} times`);
  return problems;
}

// ---------------------------------------------------------------------------
// The gate checklist against the stage records
// ---------------------------------------------------------------------------

/** How the checklist names the state of a criterion that is not met, by its recorded result. */
const NOT_MET = {
  not_recorded: "not met (not recorded)",
  unknown: "not met (unknown)",
  not_met: "not met (recorded as not met)",
  // "met" that isCriterionMet refuses: a day, release or evidence reference is missing.
  met: "not met (incomplete record)",
};

function stageLine(stage) {
  const met = isStageMet(stage);
  return [
    stage.id,
    `\`${stage.endpoint}\``,
    `${stage.criteria.filter(isCriterionMet).length} of ${stage.criteria.length}`,
    met ? "met" : "not met",
    met ? "only with a fresh capability row" : "no",
  ];
}

function criterionLine(stage, c) {
  return [
    stage.id,
    `\`${c.id}\``,
    c.criterion,
    isCriterionMet(c) ? "met" : (NOT_MET[c.result] ?? `unreadable result "${c.result}"`),
    c.observedAt ?? "not recorded",
    c.release ?? "not recorded",
    c.evidenceRef ? `\`${c.evidenceRef}\`` : "none",
  ];
}

/** Both directions: a line the record does not give, a missing line and a differing cell. */
function compareTable(doc, header, keyColumns, expected) {
  const table = readTable(doc, header);
  if (table.problem) return [table.problem];
  const keyOf = (row) => keyColumns.map((column) => row[column]).join(" ");
  const wanted = new Map(
    expected.map((cells) => {
      const row = Object.fromEntries(header.map((column, n) => [column, cells[n]]));
      return [keyOf(row), row];
    }),
  );
  const problems = [];
  const seen = new Set();
  for (const row of table.rows) {
    const key = keyOf(row);
    const want = wanted.get(key);
    if (seen.has(key)) problems.push(`${key}: listed twice`);
    else if (!want) problems.push(`${key}: not in the stage records`);
    else {
      for (const column of header) {
        if (row[column] !== want[column]) {
          problems.push(`${key}: ${column} is "${row[column]}", the record gives "${want[column]}"`);
        }
      }
    }
    seen.add(key);
  }
  for (const key of wanted.keys()) if (!seen.has(key)) problems.push(`${key}: missing from the checklist`);
  return problems;
}

function gateProblems(doc, stages) {
  return [
    ...compareTable(doc, STAGE_HEADER, ["Stage"], stages.map(stageLine)),
    ...compareTable(
      doc,
      CRITERION_HEADER,
      ["Stage", "Criterion id"],
      stages.flatMap((stage) => stage.criteria.map((c) => criterionLine(stage, c))),
    ),
  ];
}

const blank = (cell) => cell === "" || cell === "-";

function otherGateProblems(doc, required = OTHER_GATES) {
  const table = readTable(doc, OTHER_GATE_HEADER);
  if (table.problem) return [table.problem];
  const problems = rosterProblems(table.rows, "Gate", required);
  for (const row of table.rows) {
    if (blank(row["What it needs"])) problems.push(`${row.Gate}: blank "What it needs"`);
    if (!/^not met: \S/.test(row.State)) {
      problems.push(`${row.Gate}: state "${row.State}" is not "not met" with a reason`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// The metrics table and its queries
// ---------------------------------------------------------------------------

/** A line of a request or a query, not a comment or a placeholder word. */
const QUERY_LINE_RE = /^(?!#|--|\/\/)(GET \S|.*\bSELECT\b|.*[({])/;
/** A line filter, which only a log query has. */
const LINE_FILTER_RE = /\|[=~] (`[^`]*`|"(?:[^"\\]|\\.)*")/g;
const RANGE_RE = /\[(\d+)([smhdw])(?::\d+[smhdw])?\]/g;
const IN_DAYS = { s: 1 / 86400, m: 1 / 1440, h: 1 / 24, d: 1, w: 7 };

/** The query headings (`### Q1. ...`), each with the lines of the fenced blocks under it. */
function queryBlocks(doc) {
  const blocks = new Map();
  let block = null;
  let fence = null;
  for (const line of doc.split("\n")) {
    if (line.startsWith("```")) fence = fence === null ? line.slice(3) : null;
    else if (fence !== null) block?.push({ language: fence, text: line.trim() });
    else if (/^#{1,6} /.test(line)) {
      const id = /^### (Q\d+)\. /.exec(line)?.[1];
      block = id ? [] : null;
      if (id) blocks.set(id, block);
    }
  }
  return blocks;
}

const hasQuery = (block) => block.some((line) => QUERY_LINE_RE.test(line.text));

/** The ranges a block asks for, in days, each once. */
function rangesOf(block) {
  const found = block.flatMap((line) => [...line.text.matchAll(RANGE_RE)]);
  return [...new Set(found.map(([, n, unit]) => Number(n) * IN_DAYS[unit]))].sort((a, b) => a - b);
}

function metricProblems(doc, required = REQUIRED_METRICS) {
  const table = readTable(doc, METRIC_HEADER);
  if (table.problem) return [table.problem];
  const problems = rosterProblems(table.rows, "Metric", required);
  const blocks = queryBlocks(doc);
  const referenced = new Set();
  for (const row of table.rows) {
    const bad = (what) => problems.push(`${row.Metric}: ${what}`);
    for (const column of METRIC_HEADER) if (blank(row[column])) bad(`blank "${column}"`);
    if (!METRIC_VALUES.includes(row["Value here"])) bad(`value "${row["Value here"]}" is not allowed`);
    if (row.Metric === "Cross-host resume" && row["Value here"] !== "unavailable") {
      bad(`must be "unavailable", not "${row["Value here"]}"`);
    }
    if (!/unknown|unavailable|not measured|not run/.test(row["If it cannot be read"])) {
      bad("the unreadable case names no unknown state");
    }
    if (row.Query === "none") continue;
    for (const ref of row.Query.split(", ")) {
      referenced.add(ref);
      if (!blocks.has(ref) || !hasQuery(blocks.get(ref))) bad(`query "${ref}" has no heading with a query`);
    }
  }
  for (const [id, block] of blocks) {
    if (!referenced.has(id)) problems.push(`${id}: no metric refers to it`);
    if (!hasQuery(block)) problems.push(`${id}: no query under its heading`);
  }
  for (const [id] of unfenced(doc)
    .join("\n")
    .matchAll(/\bQ\d+\b/g)) {
    if (!blocks.has(id)) problems.push(`${id}: mentioned, with no query heading`);
  }
  return problems;
}

/** Whole-day windows end before the query runs, so a range must be a day short of what is kept. */
function retentionProblems(doc) {
  const table = readTable(doc, RETENTION_HEADER);
  if (table.problem) return [table.problem];
  const problems = rosterProblems(table.rows, "Source", []);
  const blocks = queryBlocks(doc);
  const listed = new Map();
  for (const row of table.rows) {
    const period = /^(\d+) (days|years)$/.exec(row.Keeps);
    let kept = null;
    if (period) kept = Number(period[1]) * (period[2] === "years" ? 365 : 1);
    else if (row.Keeps === "until the rows are deleted") kept = Infinity;
    else problems.push(`${row.Source}: "${row.Keeps}" is not a period`);
    if ([LOKI, METRIC_STORE].includes(row.Source) && !Number.isFinite(kept)) {
      problems.push(`${row.Source}: needs a number of days`);
    }
    for (const id of row.Queries.split(", ")) {
      if (!blocks.has(id)) {
        problems.push(`${row.Source}: no query "${id}"`);
        continue;
      }
      listed.set(id, [...(listed.get(id) ?? []), row.Source]);
      for (const range of rangesOf(blocks.get(id))) {
        if (kept !== null && range > kept - 1) {
          problems.push(
            `${id}: a range of ${range} days does not fit ${row.Source}, which keeps ${row.Keeps}`,
          );
        }
      }
    }
  }
  for (const [id, block] of blocks) {
    const sources = listed.get(id) ?? [];
    if (sources.length === 0) problems.push(`${id}: no source says how far back it reaches`);
    if (block.some((line) => line.text.match(LINE_FILTER_RE)) && !sources.includes(LOKI)) {
      problems.push(`${id}: a log query, not listed under ${LOKI}`);
    }
    if (block.some((line) => line.language === "promql") && !sources.includes(METRIC_STORE)) {
      problems.push(`${id}: a metric query, not listed under ${METRIC_STORE}`);
    }
  }
  return problems;
}

/**
 * @param {string} doc
 * @param {Record<string, string>} [coverage] metric to the query that covers it
 */
function coverageProblems(doc, coverage = COVERAGE) {
  const table = readTable(doc, METRIC_HEADER);
  if (table.problem) return [table.problem];
  const blocks = queryBlocks(doc);
  const problems = [];
  for (const [metric, cover] of Object.entries(coverage)) {
    const row = table.rows.find((candidate) => candidate.Metric === metric);
    const bad = (what) => problems.push(`${metric}: ${what}`);
    if (!row) {
      bad("not listed");
      continue;
    }
    const refs = row.Query.split(", ");
    if (!refs.includes(cover)) bad(`does not read ${cover}`);
    if (!new RegExp(`\\b${cover}\\b`).test(row["If it cannot be read"])) {
      bad(`the unreadable case does not name ${cover}`);
    }
    const block = blocks.get(cover) ?? [];
    if (!block.some((line) => /^count_over_time\(count\(.*:1m\]\)$/.test(line.text))) {
      bad(`${cover} does not count the minutes that were observed`);
    }
    const window = String(rangesOf(block).at(-1));
    for (const ref of refs.filter((id) => id !== cover)) {
      for (const range of rangesOf(blocks.get(ref) ?? [])) {
        if (String(range) !== window) bad(`${ref} asks for ${range} days, ${cover} covers ${window}`);
      }
    }
  }
  for (const [id, block] of blocks) {
    if (block.some((line) => /\bacademy_\w+_total\b/.test(line.text))) {
      problems.push(`${id}: reads a Promtail counter, which is dropped when idle and born again at 1`);
    }
  }
  return problems;
}

/** For each log query under a heading, the names of the sample lines that pass its line filters. */
function logMatches(doc, id, samples) {
  const queries = (queryBlocks(doc).get(id) ?? []).filter((line) => line.text.includes("count_over_time({"));
  return queries.map(({ text }) => {
    const filters = [...text.matchAll(LINE_FILTER_RE)].map(([whole, literal]) => {
      const value = literal.startsWith("`") ? literal.slice(1, -1) : JSON.parse(literal);
      if (whole.startsWith("|=")) return (line) => line.includes(value);
      return (line) => new RegExp(value).test(line);
    });
    if (filters.length === 0) return ["no line filter"];
    return Object.keys(samples).filter((name) => filters.every((passes) => passes(samples[name])));
  });
}

/** One line of each kind, written by the code that writes it in production. */
async function applicationLines(t) {
  const written = [];
  const write = (line) => written.push(line);
  t.mock.method(console, "log", write);
  t.mock.method(console, "error", write);

  writeRequestLog({ method: "POST", path: "/mcp/me", status: 401, ms: 1 }, write);
  emitLog(runtimeReport({}), write);
  logFenceOutcome("/oauth2/token", new Response(null, { status: 500 }), write);

  const app = new Hono();
  app.use("*", rateLimit({ max: 0, logger: { warn: write }, store: new Map() }));
  await app.request("/mcp", { method: "POST" });

  /** @type {any} */
  let progress;
  /** @type {any} only what a failing read reaches */
  const stubs = {
    server: { registerTool: (_name, _config, handler) => (progress = handler) },
    catalog: { progressScope: () => ({ questions: [], domainTitles: {} }) },
  };
  registerProgressTool(stubs.server, {
    catalog: stubs.catalog,
    getUserLatestAttemptsIn: async () => {
      throw new Error("synthetic read failure");
    },
  });
  await progress({ courseId: "c" }, { authInfo: { extra: { userId: "synthetic" } } });

  const deadlock = Object.assign(new Error("synthetic deadlock"), { code: "40P01" });
  await assert.rejects(withConflictRetry("revoke", () => Promise.reject(deadlock)));

  const handshake = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "h", version: "1" } },
  };
  const toolCall = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "academy_catalog" } };
  for (const body of [handshake, toolCall]) {
    await withMcpRequestLog({ endpoint: "/mcp/me", client: "registered", body, write }, async () =>
      Response.json({ jsonrpc: "2.0", id: body.id, result: {} }),
    );
  }

  const names = [
    "failure",
    "heartbeat",
    "fence refused",
    "no client address",
    "rate limited",
    "progress unavailable",
    "conflict retried",
    "conflict failed",
    "mcp handshake",
    "mcp tool call",
  ];
  assert.equal(written.length, names.length, `one line of each kind: ${JSON.stringify(written)}`);
  return Object.fromEntries(names.map((name, i) => [name, written[i]]));
}

// ---------------------------------------------------------------------------
// Sources and directory readiness
// ---------------------------------------------------------------------------

/** Every bracketed label anywhere in the document names a source, and every source is cited. */
function sourceProblems(doc) {
  const table = readTable(doc, SOURCE_HEADER);
  if (table.problem) return [table.problem];
  const problems = rosterProblems(table.rows, "Source", []);
  const known = new Set();
  for (const { Source: id, Page: page, Read: day } of table.rows) {
    if (!/^https:\/\/\S+$/.test(page)) problems.push(`source ${id}: no https address`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) problems.push(`source ${id}: no day it was read`);
    known.add(id);
  }
  const cited = new Set();
  const prose = unfenced(doc).join("\n");
  for (const [, inner] of prose.matchAll(/\[([^[\]]*\b[A-Z]\d+\b[^[\]]*)\]/g)) {
    if (!/^[A-Z]\d+(,\s[A-Z]\d+)*$/.test(inner)) {
      problems.push(`[${inner}]: not a list of source labels`);
      continue;
    }
    for (const id of inner.split(/,\s/)) {
      cited.add(id);
      if (!known.has(id)) problems.push(`[${inner}]: unknown source ${id}`);
    }
  }
  for (const id of known) if (!cited.has(id)) problems.push(`source ${id}: nothing cites it`);
  return problems;
}

/** A state, with a reason when not applicable, then the sources it was read from. */
const CELL_RE = /^(met|gap|n\/v|n\/a: [^[\]]+?) \[[A-Z]\d+(?:, [A-Z]\d+)*\]$/;

function readinessProblems(doc, required = REQUIRED_REQUIREMENTS) {
  const readiness = readTable(doc, READINESS_HEADER);
  const verdicts = readTable(doc, VERDICT_HEADER);
  const unread = [readiness, verdicts].flatMap((t) => (t.problem ? [t.problem] : []));
  if (unread.length > 0) return unread;
  const problems = rosterProblems(readiness.rows, "Requirement", required);
  const open = new Set();
  for (const row of readiness.rows) {
    const bad = (what) => problems.push(`${row.Requirement}: ${what}`);
    for (const column of ["Requirement", "Academy evidence", "Owner action"]) {
      if (blank(row[column])) bad(`blank "${column}"`);
    }
    for (const channel of CHANNELS) {
      const m = CELL_RE.exec(row[channel]);
      if (!m) bad(`${channel}: "${row[channel]}" is not a state with its sources`);
      if (!m || m[1] === "gap" || m[1] === "n/v") open.add(channel);
    }
  }
  for (const { Channel: channel } of verdicts.rows) {
    if (!CHANNELS.includes(channel)) problems.push(`${channel}: a verdict for a channel with no column`);
  }
  for (const channel of CHANNELS) {
    const lines = verdicts.rows.filter((row) => row.Channel === channel);
    const verdict = lines.length === 1 ? lines[0]["May a listing be proposed?"] : null;
    if (verdict !== "yes" && verdict !== "no") problems.push(`${channel}: no single yes or no verdict`);
    else if (verdict === "yes" && open.has(channel)) {
      problems.push(`${channel}: proposable while a requirement is not met`);
    }
  }
  return problems;
}

/** "The latest release" is false at the next one, and a reading of production holds for its minute. */
function readingProblems(doc) {
  const problems = [];
  if (/\d+\.\d+\.\d+\b[^.|]*\blatest\b/i.test(doc)) problems.push("a release is called the latest one");
  for (const cell of doc.split(/[|\n]/)) {
    if (/production site answered/.test(cell) && !/\d{2}:\d{2} UTC/.test(cell)) {
      problems.push(`a reading of production without its time: ${cell.trim()}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------------------
// Synthetic documents
// ---------------------------------------------------------------------------

const table = (header, rows) =>
  [header, header.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`).join("\n");
const fenced = (language, ...lines) => ["```" + language, ...lines, "```"].join("\n");

const ran = (id) => ({
  id,
  criterion: "`run` exits 0",
  result: "met",
  observedAt: "2026-01-02",
  release: "1.2.3",
  evidenceRef: "docs/x.md#y",
});
const never = (id) => ({
  id,
  criterion: "the alert is quiet",
  result: "not_recorded",
  observedAt: null,
  release: null,
  evidenceRef: null,
});
const STAGES = [
  { id: "open", endpoint: "/x", criteria: [ran("smoke"), never("alert")] },
  { id: "closed", endpoint: "/y", criteria: [ran("smoke")] },
];
const RAN = ["`run` exits 0", "met", "2026-01-02", "1.2.3", "`docs/x.md#y`"];
const GATE_DOC = [
  table(STAGE_HEADER, [
    ["open", "`/x`", "1 of 2", "not met", "no"],
    ["closed", "`/y`", "1 of 1", "met", "only with a fresh capability row"],
  ]),
  table(CRITERION_HEADER, [
    ["open", "`smoke`", ...RAN],
    [
      "open",
      "`alert`",
      "the alert is quiet",
      "not met (not recorded)",
      "not recorded",
      "not recorded",
      "none",
    ],
    ["closed", "`smoke`", ...RAN],
  ]),
].join("\n\n");

const OTHER_GATE_DOC = table(OTHER_GATE_HEADER, [
  ["Listing", "an approval", "not met: nobody asked"],
  ["Exams", "a decision", "not met: not offered"],
]);

const METRIC_DOC = [
  table(METRIC_HEADER, [
    ["Cross-host resume", "none", "unavailable", "none", "d", "sessions", "all", "unavailable", "none"],
    ["Views", "A", "unknown", "a store", "d", "views", "people", "A failed read is `unknown`", "Q1"],
  ]),
  "### Q1. Views",
  fenced("text", "GET /views"),
].join("\n\n");

const COVERED_DOC = [
  table(METRIC_HEADER, [
    ["Lines", "A", "unknown", "a store", "d", "lines", "x", "Unless Q2 covers it, `unknown`", "Q1, Q2"],
  ]),
  "### Q1. Lines",
  fenced("text", 'sum(count_over_time({a="b"} |= `x` [13d]))'),
  "### Q2. Covered",
  fenced("promql", "count_over_time(count(up)[13d:1m])"),
].join("\n\n");

const RETENTION_DOC = [
  table(RETENTION_HEADER, [
    [LOKI, "14 days", "a file", "Q1"],
    [METRIC_STORE, "28 days", "a file", "Q2"],
  ]),
  "### Q1. Lines",
  fenced("text", 'sum(count_over_time({a="b"} |= `x` [13d]))'),
  "### Q2. Samples",
  fenced("promql", "count_over_time(up[27d:1m])"),
].join("\n\n");

const SOURCE_DOC = [
  "A fact [S1], and another [S1, S2].",
  table(SOURCE_HEADER, [
    ["S1", "https://example.com/a", "2026-01-02"],
    ["S2", "https://example.com/b", "2026-01-02"],
  ]),
].join("\n\n");

const READINESS_DOC = [
  table(READINESS_HEADER, [
    ["Policy", "gap [S1]", "met [S1, S2]", "n/a: no such rule [S2]", "none yet", "write it"],
    ["Terms", "gap [S1]", "met [S1]", "met [S2]", "none", "ask"],
  ]),
  table(VERDICT_HEADER, [
    [CHANNELS[0], "no"],
    [CHANNELS[1], "yes"],
    [CHANNELS[2], "yes"],
  ]),
].join("\n\n");

/** Replace the one occurrence: a mutation that changed nothing would prove nothing. */
function broken(doc, from, to) {
  assert.equal(doc.split(from).length, 2, `the fixture holds this once: ${from}`);
  return doc.replace(from, () => to);
}

const names = (problems, expected) =>
  assert.ok(
    problems.some((problem) => expected.test(problem)),
    `expected ${expected} among: ${JSON.stringify(problems)}`,
  );

describe("the gate checklist is the stage records", () => {
  test("on the real tree there is no difference", () => {
    assert.deepEqual(gateProblems(readDoc(), MCP_STAGES), []);
  });

  test("a checklist that says more than the record is red", () => {
    assert.deepEqual(gateProblems(GATE_DOC, STAGES), []);
    const claimed = broken(GATE_DOC, "not met (not recorded)", "met");
    names(gateProblems(claimed, STAGES), /^open `alert`: State is "met"/);
    const stage = broken(GATE_DOC, "| 1 of 2 | not met | no |", "| 2 of 2 | met | no |");
    names(gateProblems(stage, STAGES), /^open: Stage state is "met"/);
    const host = broken(GATE_DOC, "| not met | no |", "| not met | only with a fresh capability row |");
    names(gateProblems(host, STAGES), /^open: A host may be named verified/);
  });

  test("a record that changed without the checklist is red", () => {
    const recorded = [{ ...STAGES[0], criteria: [ran("smoke"), ran("alert")] }, STAGES[1]];
    const problems = gateProblems(GATE_DOC, recorded);
    names(problems, /^open `alert`: State is "not met \(not recorded\)", the record gives "met"/);
    names(problems, /^open: Criteria met is "1 of 2", the record gives "2 of 2"/);
  });

  test("a record that does not count as met is named by what it lacks", () => {
    const closedWith = (change) => [STAGES[0], { ...STAGES[1], criteria: [{ ...ran("smoke"), ...change }] }];
    const state = (change) => gateProblems(GATE_DOC, closedWith(change));
    names(state({ release: null }), /^closed `smoke`: State .*"not met \(incomplete record\)"/);
    names(state({ result: "unknown" }), /^closed `smoke`: State .*"not met \(unknown\)"/);
    names(state({ result: "not_met" }), /^closed `smoke`: State .*"not met \(recorded as not met\)"/);
    names(state({ result: "ok" }), /^closed `smoke`: State .*"unreadable result "ok""/);
  });

  test("a missing, extra or unreadable line is red, never an empty checklist", () => {
    const dropped = broken(GATE_DOC, `\n| closed | \`smoke\` | ${RAN.join(" | ")} |`, "");
    names(gateProblems(dropped, STAGES), /^closed `smoke`: missing from the checklist/);
    names(gateProblems(GATE_DOC, [STAGES[0]]), /^closed `smoke`: not in the stage records/);
    names(gateProblems(broken(GATE_DOC, "| Criterion id |", "| Id |"), STAGES), /header found 0 times/);
    names(gateProblems("", STAGES), /header found 0 times/);
  });

  test("the other gates are not met on the real tree, and saying otherwise is red", () => {
    assert.deepEqual(otherGateProblems(readDoc()), []);
    const synthetic = (doc) => otherGateProblems(doc, ["Listing", "Exams"]);
    assert.deepEqual(synthetic(OTHER_GATE_DOC), []);
    for (const state of ["met", "met: approved", "not met"]) {
      names(synthetic(broken(OTHER_GATE_DOC, "not met: nobody asked", state)), /^Listing: state/);
    }
    const dropped = broken(OTHER_GATE_DOC, "\n| Listing | an approval | not met: nobody asked |", "");
    names(synthetic(dropped), /^Listing: listed 0 times/);
  });
});

describe("the metrics table and its queries", () => {
  const problems = (doc) => metricProblems(doc, ["Cross-host resume", "Views"]);

  test("the real table is complete", () => {
    assert.deepEqual(metricProblems(readDoc()), []);
  });

  test("cross-host resume is unavailable, never a number or another word", () => {
    assert.deepEqual(problems(METRIC_DOC), []);
    for (const value of ["0", "unknown"]) {
      const doc = broken(METRIC_DOC, "| none | unavailable | none |", `| none | ${value} | none |`);
      names(problems(doc), new RegExp(`^Cross-host resume: must be "unavailable", not "${value}"`));
    }
  });

  test("a blank cell, a number, or an unreadable case without a state is red", () => {
    names(problems(broken(METRIC_DOC, "| a store |", "|  |")), /^Views: blank "Source"/);
    names(problems(broken(METRIC_DOC, "| people |", "| - |")), /^Views: blank "Cannot show"/);
    names(problems(broken(METRIC_DOC, "| A failed read is `unknown` |", "|  |")), /blank "If it cannot/);
    names(problems(broken(METRIC_DOC, "is `unknown`", "is zero")), /^Views: the unreadable case/);
    names(problems(broken(METRIC_DOC, "| A | unknown |", "| A | 12 |")), /^Views: value "12"/);
  });

  test("a dropped metric and a query reference that leads nowhere are red", () => {
    names(metricProblems(METRIC_DOC, ["Return"]), /^Return: listed 0 times/);
    names(problems(broken(METRIC_DOC, "| Q1 |", "| Q2 |")), /^Views: query "Q2" has no heading/);
    names(problems(broken(METRIC_DOC, "| Q1 |", "| Q2 |")), /^Q1: no metric refers to it/);
    names(problems(broken(METRIC_DOC, "| people |", "| see Q7 |")), /^Q7: mentioned, with no query heading/);
    names(problems(""), /header found 0 times/);
  });

  test("a heading with nothing, a comment or a placeholder under it is red", () => {
    for (const body of ["", "#", "-- later", "TODO"]) {
      const doc = broken(METRIC_DOC, "GET /views", body);
      names(problems(doc), /^Views: query "Q1" has no heading with a query/);
      names(problems(doc), /^Q1: no query under its heading/);
    }
  });
});

describe("a query never reaches past what was observed", () => {
  test("on the real tree every range fits its source and every figure reads its coverage", () => {
    assert.deepEqual(retentionProblems(readDoc()), []);
    assert.deepEqual(coverageProblems(readDoc()), []);
  });

  test("a range its source no longer holds, or a query with no stated retention, is red", () => {
    assert.deepEqual(retentionProblems(RETENTION_DOC), []);
    const mutated = (from, to) => retentionProblems(broken(RETENTION_DOC, from, to));
    names(mutated("[13d]", "[14d]"), /^Q1: a range of 14 days does not fit Loki/);
    names(mutated("[13d]", "[28d]"), /^Q1: a range of 28 days does not fit Loki/);
    names(mutated("[27d:1m]", "[28d:1m]"), /^Q2: a range of 28 days does not fit Metric store/);
    names(mutated("[13d]", "[4w]"), /^Q1: a range of 28 days does not fit Loki/);
    names(mutated("| 14 days |", "| a while |"), /^Loki: "a while" is not a period/);
    names(mutated("| 14 days |", "| until the rows are deleted |"), /^Loki: needs a number of days/);
    names(mutated("| a file | Q1 |", "| a file | Q2 |"), /^Q1: no source says how far back/);
    names(mutated("| Loki |", "| Logs |"), /^Q1: a log query, not listed under Loki/);
    names(mutated(`| ${METRIC_STORE} |`, "| Metrics |"), /^Q2: a metric query, not listed under/);
    names(retentionProblems(""), /header found 0 times/);
  });

  test("a figure without its coverage query, or covering another window, is red", () => {
    const coverage = { Lines: "Q2" };
    assert.deepEqual(coverageProblems(COVERED_DOC, coverage), []);
    const mutated = (from, to) => coverageProblems(broken(COVERED_DOC, from, to), coverage);
    names(mutated("| Q1, Q2 |", "| Q1 |"), /^Lines: does not read Q2/);
    names(mutated("Unless Q2 covers it, ", "Else "), /^Lines: the unreadable case does not name Q2/);
    names(
      mutated("count_over_time(count(up)[13d:1m])", "count(up)"),
      /^Lines: Q2 does not count the minutes/,
    );
    names(mutated("[13d:1m]", "[1d:1m]"), /^Lines: Q1 asks for 13 days, Q2 covers 1/);
    const counter = mutated(
      'sum(count_over_time({a="b"} |= `x` [13d]))',
      "sum(increase(academy_x_total[13d]))",
    );
    names(counter, /^Q1: reads a Promtail counter/);
    names(coverageProblems(COVERED_DOC, { Gone: "Q2" }), /^Gone: not listed/);
  });

  test("each log query selects the lines the application writes, and no others", async (t) => {
    const samples = await applicationLines(t);
    const doc = readDoc();
    assert.deepEqual(logMatches(doc, "Q4", samples), [["failure"], ["failure"]]);
    assert.deepEqual(logMatches(doc, "Q5", samples), [["heartbeat"]]);
    assert.deepEqual(logMatches(doc, "Q6", samples), [
      ["rate limited"],
      ["progress unavailable"],
      ["fence refused"],
      ["conflict failed"],
    ]);
    assert.deepEqual(logMatches(doc, "Q12", samples), [
      ["mcp handshake", "mcp tool call"],
      ["mcp handshake", "mcp tool call"],
      // The boot line of the flag, written by server/app.mjs, is none of these samples.
      [],
    ]);
  });
});

describe("directory readiness", () => {
  const problems = (doc) => readinessProblems(doc, ["Policy", "Terms"]);

  test("the real record is well formed and proposes no open channel", () => {
    assert.deepEqual(readinessProblems(readDoc()), []);
    assert.deepEqual(sourceProblems(readDoc()), []);
    assert.deepEqual(readingProblems(readDoc()), []);
  });

  test("a channel with an open requirement cannot be proposable", () => {
    assert.deepEqual(problems(READINESS_DOC), []);
    for (const state of ["gap", "n/v"]) {
      const doc = broken(READINESS_DOC, "met [S1, S2]", `${state} [S1]`);
      names(problems(doc), /^Claude connectors directory: proposable while/);
    }
  });

  test("a requirement that was dropped, doubled or cut off its table is red", () => {
    const line = "| Terms | gap [S1] | met [S1] | met [S2] | none | ask |";
    names(problems(broken(READINESS_DOC, `\n${line}`, "")), /^Terms: listed 0 times/);
    names(problems(broken(READINESS_DOC, line, `${line}\n${line}`)), /^Terms: listed 2 times/);
    names(problems(broken(READINESS_DOC, `\n${line}`, `\n\n${line}`)), /outside every known table: \| Terms/);
    const bare = broken(READINESS_DOC, line, `${line}\nCost | gap [S1] | gap [S1] | gap [S1] | x | y`);
    names(problems(bare), /^no blank line after a table, before: Cost/);
  });

  test("a state or a verdict that cannot be read is red", () => {
    const cell = (to) => problems(broken(READINESS_DOC, "met [S1, S2]", to));
    names(cell("partly [S1]"), /Claude connectors directory: "partly \[S1\]" is not a state/);
    names(cell("met"), /"met" is not a state with its sources/);
    names(cell("n/a [S1]"), /"n\/a \[S1\]" is not a state/);
    names(cell("-"), /"-" is not a state/);
    names(cell("-"), /^Claude connectors directory: proposable while/);
    names(problems(broken(READINESS_DOC, "| write it |", "|  |")), /blank "Owner action"/);
    const last = `| ${CHANNELS[2]} | yes |`;
    names(
      problems(broken(READINESS_DOC, last, `${last}\n| Another store | yes |`)),
      /^Another store: a verdict/,
    );
    names(problems(broken(READINESS_DOC, `\n${last}`, "")), /^Official MCP Registry .*: no single yes or no/);
  });

  test("a source label that leads nowhere, or a source nobody cites, is red", () => {
    assert.deepEqual(sourceProblems(SOURCE_DOC), []);
    const mutated = (from, to) => sourceProblems(broken(SOURCE_DOC, from, to));
    names(mutated("A fact [S1]", "A fact [S9]"), /unknown source S9/);
    names(mutated("\n| S2 | https://example.com/b | 2026-01-02 |", ""), /unknown source S2/);
    names(mutated("another [S1, S2]", "another [S1]"), /^source S2: nothing cites it/);
    names(mutated("[S1, S2]", "[S1; S2]"), /^\[S1; S2\]: not a list of source labels/);
    names(mutated("/b | 2026-01-02 |", "/b | lately |"), /^source S2: no day it was read/);
    names(mutated("https://example.com/a", "memory"), /^source S1: no https address/);
  });

  test("a release called the latest, or a reading without its time, is red", () => {
    const dated = "| Release 1.2.3 has it; the production site answered 200 at 01:02 UTC |";
    assert.deepEqual(readingProblems(dated), []);
    names(readingProblems(broken(dated, "has it", "is the latest")), /called the latest/);
    names(readingProblems(broken(dated, " at 01:02 UTC", "")), /without its time/);
  });
});
