import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import * as record from "../client/src/seo/mcpCapabilities.mjs";
import { MCP_HOSTS, MCP_PERSONAL_HOSTS } from "../client/src/seo/mcpGuide.mjs";
import { MCP_ME_PATH } from "../server/academy/mcp-auth.mjs";
import { MCP_PATH } from "../server/academy/mcp.mjs";

/**
 * The capability record (client/src/seo/mcpCapabilities.mjs, issue #714).
 *
 * Every checker below is a pure function that returns the problems it found.
 * It runs on the real tree, where the only passing answer is an empty list,
 * and on a small synthetic record with its own synthetic docs: clean as
 * written, then broken one way at a time, where it must name the problem. A
 * read that fails (a missing file, heading or table header, a line with the
 * wrong number of cells, a word outside the vocabulary, a marker that does
 * not parse) is a problem, never an empty table.
 *
 * The broken copies are synthetic on purpose. Recording a run changes the
 * docs and the record together and must leave this file alone, so that an
 * edit here always means a rule changed, not the data.
 *
 * What /mcp-guide says from this record is held by tests/mcp-guide.test.mjs.
 */

const {
  MCP_CAPABILITIES,
  MCP_CAPABILITY_RESULTS,
  MCP_CAPABILITY_ROWS,
  MCP_CRITERION_RESULTS,
  MCP_ENDPOINTS,
  MCP_STAGES,
  STALENESS_DAYS,
  capabilityFreshness,
  capabilityStatement,
  daysSinceObserved,
  isCriterionMet,
  isStageMet,
  stageForEndpoint,
} = record;

const ROOT = new URL("../", import.meta.url);
const readRepoFile = (path) => readFileSync(new URL(path, ROOT), "utf8");
const RECORD_PATH = "client/src/seo/mcpCapabilities.mjs";
const LAUNCH_DOC = "docs/mcp-public-launch.md";
const DASHBOARD_DOC = "docs/mcp-personal-dashboard.md";
const DAY_MS = 86_400_000;

/** The files `npm run test:server` runs: a test outside this list never runs in CI. */
const SERVER_TESTS = [
  ...JSON.parse(readRepoFile("package.json")).scripts["test:server"].matchAll(/'([^']+)'/g),
].map((m) => m[1]);

/** Every Markdown file under docs/: the places a marker can sit. */
const DOC_PATHS = readdirSync(new URL("docs/", ROOT), { recursive: true, encoding: "utf8" })
  .map((name) => `docs/${name.split("\\").join("/")}`)
  .filter((path) => path.endsWith(".md"))
  .sort();

// ---------------------------------------------------------------------------
// Reading the docs
// ---------------------------------------------------------------------------

/** GitHub's anchor for a heading: lower case, punctuation dropped, spaces to hyphens. */
const anchorOf = (heading) =>
  heading
    .toLowerCase()
    .replace(/[^\w\- ]/g, "")
    .replace(/ /g, "-");

function headingsOf(text) {
  const out = [];
  let fenced = false;
  text.split("\n").forEach((line, index) => {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const m = fenced ? null : /^(#{1,6}) (.+?)\s*$/.exec(line);
    if (m) out.push({ index, level: m[1].length, text: m[2], anchor: anchorOf(m[2]) });
  });
  return out;
}

const REF_RE = /^(docs\/[a-z0-9-]+\.md)#([a-z0-9_-]+)$/;

/**
 * The part of a docs file an evidence reference names: its heading line and
 * the lines under it, up to the next heading (`deep`: up to the next heading
 * of the same or a higher level, so subsections stay in). `start` and `end`
 * are that part's line numbers in the file, counted from 0.
 */
function resolveRef(ref, readDoc, { deep = false } = {}) {
  const m = typeof ref === "string" ? REF_RE.exec(ref) : null;
  if (!m) return { problem: "not a docs/<file>.md#<anchor> reference" };
  let text;
  try {
    text = readDoc(m[1]);
  } catch (err) {
    return { problem: `${m[1]} cannot be read (${err.code ?? err.message})` };
  }
  const headings = headingsOf(text);
  const found = headings.filter((h) => h.anchor === m[2]);
  if (found.length !== 1) return { problem: `heading found ${found.length} times` };
  const next = headings.find((h) => h.index > found[0].index && (!deep || h.level <= found[0].level));
  const lines = text.split("\n");
  const start = found[0].index;
  const end = next ? next.index : lines.length;
  return { path: m[1], text, start, end, lines: lines.slice(start, end) };
}

/** The lines of the one table with exactly this header; a literal pipe in a cell is written `\|`. */
function readTable(lines, header) {
  const headerLine = `| ${header.join(" | ")} |`;
  const at = lines.flatMap((line, i) => (line.trim() === headerLine ? [i] : []));
  if (at.length !== 1) return { problem: `table header found ${at.length} times: ${headerLine}` };
  if ((lines[at[0] + 1] ?? "").trim() !== `|${" --- |".repeat(header.length)}`) {
    return { problem: `no separator line under: ${headerLine}` };
  }
  const rows = [];
  for (let i = at[0] + 2; i < lines.length && lines[i].trim().startsWith("|"); i += 1) {
    const line = lines[i].trim();
    const cells = line.endsWith("|")
      ? line
          .slice(1, -1)
          .split(/(?<!\\)\|/)
          .map((cell) => cell.trim())
      : [];
    if (cells.length !== header.length) {
      return { problem: `a line with ${cells.length} cells under a header of ${header.length}: ${line}` };
    }
    rows.push(cells);
  }
  return rows.length > 0 ? { rows } : { problem: `table without lines: ${headerLine}` };
}

/**
 * The stable keys the docs carry for this test. A marker is one span of
 * inline code on one line:
 *
 *   `observed: <first cell of a card matrix line>. <day>, release <release>`
 *   `observed: <first cell> / <column header>. <day>, release <release>`
 *   `criterion: <stage id>/<criterion id>. <result>, <day>, release <release>`
 *
 * A span that opens like a marker and does not read as one is a problem: a
 * marker that could not be read is not a marker that is absent.
 */
const MARKER_RES = {
  observed: /^`observed: ([^`]+?)\. (\d{4}-\d{2}-\d{2}), release (\d+\.\d+\.\d+)`/,
  criterion:
    /^`criterion: ([a-z0-9_]+)\/([a-z0-9_]+)\. ([a-z_]+), (\d{4}-\d{2}-\d{2}), release (\d+\.\d+\.\d+)`/,
};

/** The markers of one kind in these lines, each with the number of its line, counted from 0. */
function readMarkers(lines, kind) {
  const marks = [];
  const problems = [];
  lines.forEach((line, index) => {
    for (const open of line.matchAll(new RegExp(`\`${kind}:`, "g"))) {
      const m = MARKER_RES[kind].exec(line.slice(open.index));
      if (m) marks.push({ index, text: m[0], fields: m.slice(1) });
      else problems.push(`a \`${kind}:\` marker that cannot be read: ${line.trim()}`);
    }
  });
  return { marks, problems };
}

// ---------------------------------------------------------------------------
// The three matrices and the record
// ---------------------------------------------------------------------------

const TEXT_MATRIX = {
  ref: `${LAUNCH_DOC}#host-compatibility-matrix`,
  header: ["Host", "Status", "Evidence"],
};

const CARD_MATRICES = [
  {
    ref: `${LAUNCH_DOC}#mcp-apps-view-of-the-catalogue-academy_mcp_apps-issue-704`,
    endpoint: "/mcp",
    header: ["Host / surface", "Renders card", "In-card tool call", "Back", "Text answer with the flag on"],
    capabilities: ["card", "in_card_call", "card_back", "text_with_card"],
  },
  {
    ref: `${DASHBOARD_DOC}#live-matrix`,
    endpoint: "/mcp/me",
    header: [
      "Host / surface",
      "Renders card",
      "Open another course",
      "Load progress",
      "Matches the web",
      "Text answer with the flag on",
      "Old view or fallback after flag off",
    ],
    capabilities: [
      "card",
      "card_open_course",
      "card_load_progress",
      "card_matches_web",
      "text_with_card",
      "card_flag_off_fallback",
    ],
  },
];
const [CATALOGUE, DASHBOARD] = CARD_MATRICES;

const CARD_CELL_RE = /^(PASS|PARTIAL|FAIL|NOT_RUN)(?: \(.+\))?$/;
const LIVE_EVIDENCE_RE = /^verified: ([a-z0-9-]+)\. (\d{4}-\d{2}-\d{2}), /;
// Any case: a sentence that opens with "Release 0.1.117" names a release as much as "release 0.1.117" does.
const RELEASE_MENTION_RE = /\brelease (\d+\.\d+\.\d+)\b/gi;
const releasesIn = (text) => [...text.matchAll(RELEASE_MENTION_RE)].map((m) => m[1]);

/**
 * The status of a live line of the text matrix, and the result of the record
 * row it is tied to. A run that did not fully pass is recorded in the same way
 * as one that passed, so recording it is a data and docs change.
 */
const LIVE_STATUS_RESULT = Object.freeze({
  "verified (live)": "pass",
  "partial (live)": "partial",
  "failed (live)": "fail",
});

/**
 * Words that, in the clause naming a release, say the run was not on it, or on
 * another one. Docs cells are free text: what a sentence means cannot be
 * checked, so this is a consistency guard that catches the plain ways to name
 * the record's release and deny it, not an adversarial one.
 */
const RELEASE_QUALIFIER_RE =
  /\b(?:not|never|unknown|previous|earlier|instead|except|without|older|newer|before|after|rather)\b|n't\b/i;

/** Every release a text names, with the clause that names it: the text between the sentence ends or semicolons around it. */
function releaseClauses(text) {
  const ends = [...text.matchAll(/[;!?]|\.(?=\s|$)/g)].map((m) => m.index);
  return [...text.matchAll(RELEASE_MENTION_RE)].map((m) => {
    const start = ends.filter((at) => at < m.index).pop();
    const end = ends.find((at) => at >= m.index);
    return { release: m[1], clause: text.slice(start === undefined ? 0 : start + 1, end).trim() };
  });
}

/** The first cell of the docs line a row stands for. */
const docsLineOf = (row) => (row.clientVersion ? `${row.surface} ${row.clientVersion}` : row.surface);

/**
 * The docs tell the story of a card run in prose, under a heading
 * "Observations of <day>". This checks that such a section exists in the
 * matrix's file and names the row's release. It is presence in that section
 * and no more: one section can name two releases, which is why the cell is
 * held by a marker as well (markerProblem).
 */
function observationProblem(row, docText) {
  if (!row.observedAt || !row.serverRelease) return "an observed card cell needs a day and a server release";
  const headings = headingsOf(docText);
  const lines = docText.split("\n");
  const named = headings
    .filter((h) => h.text.startsWith(`Observations of ${row.observedAt}`))
    .some((h) => {
      const next = headings.find((n) => n.index > h.index && n.level <= h.level);
      const body = lines.slice(h.index, next ? next.index : lines.length).join("\n");
      return releasesIn(body).includes(row.serverRelease);
    });
  return named ? null : `no "Observations of ${row.observedAt}" section names release ${row.serverRelease}`;
}

/**
 * The day and the release of an observed card cell must be the pair of the
 * `observed:` marker that speaks for it, written in the matrix's section: the
 * one naming its line and column, or else the one naming its line. So a line
 * observed in two runs is held cell by cell. A marker that speaks for a cell
 * leaves `unused`.
 */
function markerProblem(row, host, column, marks, unused) {
  const mark = marks.get(`${host} / ${column}`) ?? marks.get(host);
  if (!mark) return `no \`observed: ${host}. <day>, release <release>\` marker under the matrix`;
  unused.delete(mark);
  const [subject, day, release] = mark.fields;
  if (day === row.observedAt && release === row.serverRelease) return null;
  return `docs mark ${day} release ${release} (${subject}), record ${row.observedAt} release ${row.serverRelease}`;
}

/**
 * Every difference between the docs matrices and the record rows, in both
 * directions: each docs cell must have exactly one row saying the same, each
 * row must be claimed by exactly one docs cell, and each `observed:` marker
 * must speak for an observed cell.
 */
function matrixDrift({ rows, readDoc, serverTests }) {
  const problems = [];
  const unclaimed = new Set(rows);

  const load = (matrix) => {
    const section = resolveRef(matrix.ref, readDoc);
    const table = section.problem ? section : readTable(section.lines, matrix.header);
    if (table.problem) {
      problems.push(`${matrix.ref}: ${table.problem}`);
      return null;
    }
    return { rows: table.rows, text: section.text, lines: section.lines };
  };

  const claim = (where, ref, line, endpoint, capability) => {
    const found = rows.filter(
      (r) =>
        r.evidenceRef === ref &&
        docsLineOf(r) === line &&
        r.endpoint === endpoint &&
        r.capability === capability,
    );
    if (found.length !== 1) {
      problems.push(`${where}: ${found.length} record rows for ${capability} on ${endpoint}`);
      return null;
    }
    if (!unclaimed.delete(found[0])) {
      problems.push(`${where}: the docs carry this line twice`);
      return null;
    }
    return found[0];
  };

  const text = load(TEXT_MATRIX);
  for (const [host, status, evidence] of text ? text.rows : []) {
    const where = `${TEXT_MATRIX.ref} "${host}"`;
    if (status === "verified in CI") {
      // Proven by the suite on every run: no observed run, no date, so no row.
      if (rows.some((r) => r.evidenceRef === TEXT_MATRIX.ref && docsLineOf(r) === host)) {
        problems.push(`${where}: a line proven by CI is not an observed run and must not be a record row`);
      }
      const cited = [...evidence.matchAll(/`(tests\/[^`]+\.test\.mjs)`/g)].map((m) => m[1]);
      if (cited.length === 0 || !cited.every((file) => serverTests.includes(file))) {
        problems.push(`${where}: "verified in CI" must cite a test the server suite runs`);
      }
      continue;
    }
    const personal = host.includes("`/mcp/me`");
    const endpoint = personal ? "/mcp/me" : "/mcp";
    const capability = personal ? "personal_connection" : "text";
    if (status === "unverified") {
      const row = claim(where, TEXT_MATRIX.ref, host, endpoint, capability);
      if (row && row.result !== "not_run")
        problems.push(`${where}: docs say unverified, record says ${row.result}`);
      continue;
    }
    if (!Object.hasOwn(LIVE_STATUS_RESULT, status)) {
      problems.push(`${where}: unknown status "${status}"`);
      continue;
    }
    const m = LIVE_EVIDENCE_RE.exec(evidence);
    if (!m) {
      problems.push(`${where}: a live line must start with "verified: <id>. <YYYY-MM-DD>, "`);
      continue;
    }
    const row = claim(where, TEXT_MATRIX.ref, host, endpoint, capability);
    if (!row) continue;
    const marker = `${personal ? "personal-" : ""}${row.client}`;
    if (m[1] !== marker)
      problems.push(`${where}: docs marker "verified: ${m[1]}", record gives "verified: ${marker}"`);
    if (row.result !== LIVE_STATUS_RESULT[status]) {
      problems.push(`${where}: docs say ${status}, record says ${row.result}`);
    }
    if (row.observedAt !== m[2]) problems.push(`${where}: docs date ${m[2]}, record ${row.observedAt}`);
    const named = releaseClauses(evidence);
    const releases = named.map((n) => n.release);
    if (releases.length > 1 || (releases[0] ?? null) !== row.serverRelease) {
      problems.push(`${where}: docs name release [${releases.join(", ")}], record ${row.serverRelease}`);
    } else if (named.length === 1) {
      // The one release is the record's own; its clause may not take it back.
      const [{ release, clause }] = named;
      const word = RELEASE_QUALIFIER_RE.exec(clause)?.[0];
      if (word) problems.push(`${where}: the clause naming release ${release} holds "${word}" ("${clause}")`);
    }
  }

  for (const matrix of CARD_MATRICES) {
    const card = load(matrix);
    if (!card) continue;
    const { marks, problems: unread } = readMarkers(card.lines, "observed");
    for (const problem of unread) problems.push(`${matrix.ref}: ${problem}`);
    const bySubject = new Map();
    for (const mark of marks) {
      const [subject] = mark.fields;
      // Two markers for one subject would leave open which of them speaks.
      if (bySubject.has(subject)) problems.push(`${matrix.ref}: two \`observed:\` markers for ${subject}`);
      else bySubject.set(subject, mark);
    }
    const unused = new Set(bySubject.values());
    for (const [host, ...cells] of card.rows) {
      cells.forEach((cell, i) => {
        const capability = matrix.capabilities[i];
        const where = `${matrix.ref} "${host}" / ${matrix.header[i + 1]}`;
        const m = CARD_CELL_RE.exec(cell);
        if (!m) {
          problems.push(`${where}: unknown result "${cell}"`);
          return;
        }
        const row = claim(where, matrix.ref, host, matrix.endpoint, capability);
        if (!row) return;
        const result = m[1].toLowerCase();
        if (row.result !== result) {
          problems.push(`${where}: docs say ${m[1]}, record says ${row.result}`);
        } else if (result !== "not_run") {
          const marked = markerProblem(row, host, matrix.header[i + 1], bySubject, unused);
          const problem = observationProblem(row, card.text) ?? marked;
          if (problem) problems.push(`${where}: ${problem}`);
        }
      });
    }
    for (const mark of unused) {
      problems.push(`${matrix.ref}: ${mark.text} speaks for no observed cell`);
    }
  }

  for (const row of unclaimed) {
    problems.push(
      `record row without a docs cell: ${docsLineOf(row)} / ${row.capability} on ${row.endpoint} (${row.evidenceRef})`,
    );
  }
  return problems;
}

/**
 * The last day an observed row may lack its server release: the runs of
 * 2026-12-03 and 2026-12-04 happened before the record existed and their docs
 * lines name none. Every later run has to say what it ran against.
 */
const LAST_DAY_WITHOUT_RELEASE = "2026-12-04";

const CLIENT_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const VERSION_RE = /^\d+(\.\d+)+$/;
const RELEASE_RE = /^\d+\.\d+\.\d+$/;
const ROW_KEYS = [
  "capability",
  "client",
  "clientVersion",
  "endpoint",
  "evidenceRef",
  "observedAt",
  "result",
  "serverRelease",
  "surface",
];

/** A day that is no "YYYY-MM-DD" day, or lies after `now` (one day of slack for a run recorded east of UTC). */
function dayProblem(day, now) {
  let age;
  try {
    age = daysSinceObserved(day, now);
  } catch {
    return `${String(day)} is not a YYYY-MM-DD day`;
  }
  return age < -1 ? `${day} is in the future` : null;
}

/** What is wrong with the rows as data, whatever the docs say. */
function rowProblems(rows, now) {
  const problems = [];
  const seen = new Set();
  const clientOfSurface = new Map();
  if (!Object.isFrozen(rows)) problems.push("the row list is not frozen");
  rows.forEach((row, i) => {
    const bad = (what) => problems.push(`row ${i} (${row?.surface} / ${row?.capability}): ${what}`);
    if (!row || !Object.isFrozen(row)) return bad("not a frozen object");
    if (Object.keys(row).sort().join() !== ROW_KEYS.join())
      bad(`fields are ${Object.keys(row).sort().join()}`);
    if (!CLIENT_RE.test(row.client)) bad(`client "${row.client}" is not a lower-case id`);
    if (typeof row.surface !== "string" || row.surface.trim() !== row.surface || row.surface === "") {
      return bad("surface is not trimmed text");
    }
    if (/\s\d+(\.\d+)+$/.test(row.surface)) bad("surface ends with a version: it belongs in clientVersion");
    const named = row.surface.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    if (!named.startsWith(row.client)) bad(`surface does not start with its client "${row.client}"`);
    const owner = clientOfSurface.get(row.surface) ?? row.client;
    clientOfSurface.set(row.surface, owner);
    if (owner !== row.client) bad(`surface belongs to client "${owner}" in another row`);
    if (!MCP_ENDPOINTS.includes(row.endpoint)) bad(`unknown endpoint "${row.endpoint}"`);
    if (!MCP_CAPABILITIES.includes(row.capability)) bad(`unknown capability "${row.capability}"`);
    if (!MCP_CAPABILITY_RESULTS.includes(row.result)) bad(`unknown result "${row.result}"`);
    if (row.clientVersion !== null && !VERSION_RE.test(row.clientVersion))
      bad("clientVersion is not a version");
    if (row.result === "not_run") {
      if (row.observedAt !== null || row.serverRelease !== null)
        bad("a cell that was not run has a day or a release");
    } else {
      const problem = dayProblem(row.observedAt, now);
      if (problem) bad(`observedAt ${problem}`);
      else if (row.observedAt > LAST_DAY_WITHOUT_RELEASE && row.serverRelease === null) {
        bad(`observed after ${LAST_DAY_WITHOUT_RELEASE} without a server release`);
      }
    }
    if (row.serverRelease !== null && !RELEASE_RE.test(row.serverRelease))
      bad("serverRelease is not a release");
    if (!REF_RE.test(row.evidenceRef)) bad(`evidenceRef "${row.evidenceRef}" is not docs/<file>.md#<anchor>`);
    const key = [row.client, row.surface, row.endpoint, row.capability].join(" | ");
    if (seen.has(key)) bad("a second row for the same client, surface, endpoint and capability");
    seen.add(key);
  });
  return problems;
}

// ---------------------------------------------------------------------------
// The stage records
// ---------------------------------------------------------------------------

const CRITERION_KEYS = ["criterion", "evidenceRef", "id", "observedAt", "release", "result"];
const STAGE_OF_ENDPOINT = { "/mcp": "anonymous", "/mcp/me": "personal" };

const ALERT_QUIET =
  "not firing, with its rule observed loaded and the series it evaluates present in the observed window (otherwise unknown)";

/**
 * The verified criteria of the two stages, as the design of issue #714 lists
 * them under "Public and personal gates". The design is not in this
 * repository, so this list is the pin: a criterion that is dropped, added,
 * moved or reworded in the record fails here until the same change is made to
 * this list, in front of a reviewer. Recording a result changes neither an id
 * nor a word, so it never needs an edit here.
 */
const DESIGN_CRITERIA = {
  anonymous: [
    [
      "public_smoke",
      "`node scripts/mcp-public-smoke.mjs https://academy.mctl.ai --apps <as deployed> --personal <as deployed>` exits 0",
    ],
    ["mcp_status_catalog", "`GET /api/mcp-status` reports `catalog: true`"],
    [
      "runtime_mcp_on_every_pod",
      "every running pod writes `academy_runtime` with `mcp_on:1` (rollout check, `docs/mcp-release-runbook.md`)",
    ],
    ["alert_mcp_unavailable_quiet", `\`AcademyMcpUnavailable\` ${ALERT_QUIET}`],
  ],
  personal: [
    ["pods_run_registry_digest", "every pod runs the registry digest"],
    ["attempts_index_valid", "database, read-only: `attempts_user_question_latest_idx` is valid"],
    ["ledger_migration_applied", "database, read-only: migration `1755600000000` is applied"],
    ["no_waiting_locks", "database, read-only: no waiting locks"],
    ["runtime_series_every_pod", "`academy_runtime_*` series exist for every running pod"],
    ["personal_smoke_expect_on", "`mcp-personal-smoke.mjs --expect on` exits 0"],
    [
      "personal_smoke_authed",
      "with a synthetic learner, `mcp-personal-smoke.mjs --expect on --authed` passes",
    ],
    [
      "soak_40_minutes",
      "with a synthetic learner, the 40-minute soak meets its criteria: no failed call or refresh, at least one refresh, p95 at most 1500 ms",
    ],
    ["revoke_gives_401", "revoking the synthetic learner's grant gives 401 on the next call"],
    [
      "synthetic_account_deleted_zero_rows",
      "deleting the synthetic account leaves zero rows of that account",
    ],
    ["alert_me_challenge_broken_quiet", `\`AcademyMcpMeChallengeBroken\` ${ALERT_QUIET}`],
    ["alert_runtime_report_missing_quiet", `\`AcademyRuntimeReportMissing\` ${ALERT_QUIET}`],
    ["disclosure_equals_privacy", "the disclosure text equals `PRIVACY.md` (existing test)"],
  ],
};

/** The ids and the words of the criteria, per stage, in the record's order. */
const criteriaOf = (stages) =>
  Object.fromEntries(stages.map((s) => [s.id, s.criteria.map((c) => [c.id, c.criterion])]));

/**
 * What is wrong with the stage records, and every difference between them
 * and the `criterion:` markers in the docs, in both directions.
 *
 * A recorded result needs exactly one marker for its criterion anywhere in
 * the docs, inside the section the record cites, saying the same result, day
 * and release. A section that merely carries the day and a release proves
 * nothing about a criterion it does not name. A criterion that is not
 * recorded must have no marker, and a marker must name a criterion.
 */
function stageProblems(stages, { now, readDoc, docPaths }) {
  const problems = [];
  const marks = [];
  for (const path of docPaths) {
    let text;
    try {
      text = readDoc(path);
    } catch (err) {
      problems.push(`${path} cannot be read (${err.code ?? err.message})`);
      continue;
    }
    const read = readMarkers(text.split("\n"), "criterion");
    for (const problem of read.problems) problems.push(`${path}: ${problem}`);
    for (const { index, text: marker, fields } of read.marks) {
      const [stage, id, result, day, release] = fields;
      marks.push({ path, index, marker, key: `${stage}/${id}`, result, day, release });
    }
  }
  const unclaimed = new Set(marks);

  if (!Object.isFrozen(stages)) problems.push("the stage list is not frozen");
  for (const endpoint of MCP_ENDPOINTS) {
    const n = stages.filter((s) => s?.endpoint === endpoint).length;
    if (n !== 1) problems.push(`${n} stages for ${endpoint}`);
  }
  for (const stage of stages) {
    const bad = (what) => problems.push(`stage ${stage?.id}: ${what}`);
    if (!stage || !Object.isFrozen(stage) || !Object.isFrozen(stage.criteria)) {
      bad("not frozen");
      continue;
    }
    if (STAGE_OF_ENDPOINT[stage.endpoint] !== stage.id)
      bad(`id does not belong to endpoint ${stage.endpoint}`);
    if (!Array.isArray(stage.criteria) || stage.criteria.length === 0) {
      bad("no criteria");
      continue;
    }
    const ids = new Set();
    for (const c of stage.criteria) {
      const badCriterion = (what) => bad(`criterion ${c?.id}: ${what}`);
      if (!c || !Object.isFrozen(c)) {
        badCriterion("not a frozen object");
        continue;
      }
      if (Object.keys(c).sort().join() !== CRITERION_KEYS.join()) {
        badCriterion(`fields are ${Object.keys(c).sort().join()}`);
      }
      if (!/^[a-z0-9]+(_[a-z0-9]+)*$/.test(c.id) || ids.has(c.id))
        badCriterion("id is not unique lower_snake");
      ids.add(c.id);
      if (typeof c.criterion !== "string" || c.criterion.trim() === "") badCriterion("no criterion text");
      const key = `${stage.id}/${c.id}`;
      const mine = marks.filter((mark) => mark.key === key);
      for (const mark of mine) unclaimed.delete(mark);
      if (!MCP_CRITERION_RESULTS.includes(c.result)) {
        badCriterion(`unknown result "${c.result}"`);
      } else if (c.result === "not_recorded") {
        if (c.observedAt !== null || c.release !== null || c.evidenceRef !== null) {
          badCriterion("not recorded, yet it has a day, a release or a reference");
        }
        if (mine.length > 0) {
          badCriterion(`not recorded, yet the docs record it: ${mine[0].marker} in ${mine[0].path}`);
        }
      } else {
        const day = dayProblem(c.observedAt, now);
        if (day) badCriterion(`observedAt ${day}`);
        if (typeof c.release !== "string" || !RELEASE_RE.test(c.release))
          badCriterion("recorded without a release");
        const section = resolveRef(c.evidenceRef, readDoc, { deep: true });
        if (section.problem) {
          badCriterion(`evidence ${String(c.evidenceRef)}: ${section.problem}`);
        } else if (mine.length !== 1) {
          badCriterion(
            `${mine.length} \`criterion: ${key}\` markers in the docs, a recorded result needs exactly one`,
          );
        } else {
          const [mark] = mine;
          if (mark.path !== section.path || mark.index < section.start || mark.index >= section.end) {
            badCriterion(`its marker is in ${mark.path}, outside the section it cites (${c.evidenceRef})`);
          }
          if (mark.result !== c.result) badCriterion(`docs say ${mark.result}, record says ${c.result}`);
          if (mark.day !== c.observedAt) badCriterion(`docs day ${mark.day}, record ${c.observedAt}`);
          if (mark.release !== c.release) badCriterion(`docs release ${mark.release}, record ${c.release}`);
        }
      }
      if (isCriterionMet(c) !== (c.result === "met"))
        badCriterion("isCriterionMet disagrees with its result");
    }
    if (isStageMet(stage) !== stage.criteria.every((c) => c?.result === "met")) bad("isStageMet disagrees");
  }
  for (const mark of unclaimed)
    problems.push(`${mark.path}: ${mark.marker} names no criterion of the record`);
  return problems;
}

/** The guide host a docs surface is named after: its name, alone or qualified in parentheses. */
const guideHostNamed = (hosts, surface) =>
  hosts.find((h) => surface === h.name || surface.startsWith(`${h.name} (`));

/** Surfaces named after a guide host and filed under another client id. */
function misfiledSurfaces(hosts, rows) {
  const found = rows.flatMap((r) => {
    const host = guideHostNamed(hosts, r.surface);
    return host && host.id !== r.client ? [`${r.surface}: client ${r.client}`] : [];
  });
  return [...new Set(found)];
}

// ---------------------------------------------------------------------------
// Fixtures: a synthetic record and its synthetic docs
// ---------------------------------------------------------------------------

/** Fails unless one problem equals `expected` (a string) or matches it (a RegExp). */
function assertNamed(problems, expected) {
  const hit =
    typeof expected === "string" ? problems.includes(expected) : problems.some((p) => expected.test(p));
  assert.ok(hit, `${expected} not in ${JSON.stringify(problems, null, 1)}`);
}

const NOW = Date.now();
/** The clock of the synthetic record: after every day it names. */
const FIXTURE_NOW = Date.UTC(2026, 11, 20);
const FIXTURE_SERVER_TESTS = ["tests/fixture.test.mjs"];
const RUN_DOC = "docs/fixture-run.md";
const RUN_REF = `${RUN_DOC}#run-of-2026-12-05-release-01127`;

const dayStart = (day) => {
  const [y, m, d] = day.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};

const tableLines = (header, lines) => [
  `| ${header.join(" | ")} |`,
  `|${" --- |".repeat(header.length)}`,
  ...lines.map((cells) => `| ${cells.join(" | ")} |`),
];

const ALPHA_CARD = "| Alpha (web) | PASS | PARTIAL (one course only) | FAIL | NOT_RUN |";
const CLI_CARD = "| Alpha CLI 1.2.4 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |";
const ALPHA_OBSERVED = "`observed: Alpha (web). 2026-12-05, release 0.1.127`";
const ALPHA_OPENED = "`observed: Alpha (web) / Open another course. 2026-12-06, release 0.1.129`";
const ALPHA_CRITERION = "`criterion: anonymous/alpha. met, 2026-12-05, release 0.1.127`";

/**
 * Two hosts and a CLI in the shape of the real docs: the same headings and
 * table headers, the same kinds of line. The launch file's observation
 * section names two releases for one day, and one cell of the dashboard line
 * was observed on another run than the rest of it.
 */
const FIXTURE_DOCS = Object.freeze({
  [LAUNCH_DOC]: [
    "# Fixture launch",
    "",
    "## Host compatibility matrix",
    "",
    ...tableLines(TEXT_MATRIX.header, [
      ["Suite client (pinned 1.0.0)", "verified in CI", "`tests/fixture.test.mjs`: initialize, tools/list"],
      ["Alpha CLI 1.2.3", "verified (live)", "verified: alpha-cli. 2026-12-03, ran both tools"],
      [
        "Alpha (chat)",
        "verified (live)",
        "verified: alpha. 2026-12-03, release 0.1.117, a chat called both tools",
      ],
      ["Beta", "unverified", "not run"],
      [
        "Alpha (personal endpoint `/mcp/me`)",
        "verified (live)",
        "verified: personal-alpha. 2026-12-04, consent and one call",
      ],
    ]),
    "",
    "### MCP Apps view of the catalogue (`ACADEMY_MCP_APPS`, issue #704)",
    "",
    ...tableLines(CATALOGUE.header, []),
    ALPHA_CARD,
    CLI_CARD,
    "",
    `- ${ALPHA_OBSERVED}`,
    "",
    "#### Observations of 2026-12-05 (release 0.1.126)",
    "",
    "- Alpha web drew another layout. After a reconnect on release 0.1.127 it drew the card.",
    "",
    "## Rollback",
    "",
    "Nothing to undo.",
    "",
  ].join("\n"),
  [DASHBOARD_DOC]: [
    "# Fixture dashboard",
    "",
    "## Live matrix",
    "",
    ...tableLines(DASHBOARD.header, [
      ["Alpha (web)", "PASS", "PASS", "PASS (3 of 3 courses)", "PASS", "NOT_RUN", "NOT_RUN"],
      ["Beta", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN", "NOT_RUN"],
    ]),
    "",
    "- `observed: Alpha (web). 2026-12-05, release 0.1.128`",
    `- ${ALPHA_OPENED}`,
    "",
    "### Observations of 2026-12-05 (release 0.1.128)",
    "",
    "- Alpha web drew the dashboard and loaded progress.",
    "",
    "### Observations of 2026-12-06 (release 0.1.129)",
    "",
    "- Alpha web opened another course. The day began on release 0.1.128.",
    "",
  ].join("\n"),
  [RUN_DOC]: [
    "# Fixture runs",
    "",
    "## Plan",
    "",
    "Nothing was run here; the run of 2026-12-05 on release 0.1.127 is below.",
    "",
    "## Run of 2026-12-05 (release 0.1.127)",
    "",
    `- Smoke: 5 checks passed. ${ALPHA_CRITERION}`,
    "- Alert: its rule was not loaded. `criterion: anonymous/beta. unknown, 2026-12-05, release 0.1.127`",
    "",
    "### Notes",
    "",
    "- Soak: one call failed. `criterion: personal/delta. not_met, 2026-12-05, release 0.1.127`",
    "",
  ].join("\n"),
});

/** Reads the synthetic docs; a file that is not among them, or is overridden with undefined, is missing. */
const fixtureDocs =
  (overrides = {}) =>
  (path) => {
    const text = { ...FIXTURE_DOCS, ...overrides }[path];
    if (text === undefined) throw Object.assign(new Error(`no such file: ${path}`), { code: "ENOENT" });
    return text;
  };

/** A synthetic doc with one occurrence of `from` replaced. An edit that changes nothing would be a test that cannot fail. */
function edited(path, from, to) {
  const text = FIXTURE_DOCS[path];
  assert.equal(text.split(from).length - 1, 1, `fixture: "${from}" must occur once in ${path}`);
  return { [path]: text.replace(from, () => to) };
}

const fixtureRow = (ref, client, surface, endpoint, capability, result, at = {}) =>
  /** @type {any} */ (
    Object.freeze({
      client,
      surface,
      endpoint,
      capability,
      result,
      clientVersion: null,
      observedAt: null,
      serverRelease: null,
      evidenceRef: ref,
      ...at,
    })
  );

/**
 * The rows of one card matrix line: its client version, and the day and
 * release of its observed cells.
 *
 * @param {{ ref: string, endpoint: string, capabilities: string[] }} matrix
 * @param {string} client
 * @param {string} surface
 * @param {string[]} results
 * @param {{ clientVersion?: string, observedAt?: string, serverRelease?: string }} [line]
 */
const cardRows = (matrix, client, surface, results, { clientVersion = null, ...run } = {}) =>
  matrix.capabilities.map((capability, i) =>
    fixtureRow(matrix.ref, client, surface, matrix.endpoint, capability, results[i], {
      clientVersion,
      ...(results[i] === "not_run" ? {} : run),
    }),
  );

const FIXTURE_ROWS = Object.freeze([
  fixtureRow(TEXT_MATRIX.ref, "alpha-cli", "Alpha CLI", "/mcp", "text", "pass", {
    clientVersion: "1.2.3",
    observedAt: "2026-12-03",
  }),
  fixtureRow(TEXT_MATRIX.ref, "alpha", "Alpha (chat)", "/mcp", "text", "pass", {
    observedAt: "2026-12-03",
    serverRelease: "0.1.117",
  }),
  fixtureRow(TEXT_MATRIX.ref, "beta", "Beta", "/mcp", "text", "not_run"),
  fixtureRow(
    TEXT_MATRIX.ref,
    "alpha",
    "Alpha (personal endpoint `/mcp/me`)",
    "/mcp/me",
    "personal_connection",
    "pass",
    { observedAt: "2026-12-04" },
  ),
  ...cardRows(CATALOGUE, "alpha", "Alpha (web)", ["pass", "partial", "fail", "not_run"], {
    observedAt: "2026-12-05",
    serverRelease: "0.1.127",
  }),
  ...cardRows(CATALOGUE, "alpha-cli", "Alpha CLI", ["not_run", "not_run", "not_run", "not_run"], {
    clientVersion: "1.2.4",
  }),
  ...cardRows(DASHBOARD, "alpha", "Alpha (web)", ["pass", "pass", "pass", "pass", "not_run", "not_run"], {
    observedAt: "2026-12-05",
    serverRelease: "0.1.128",
  }).map((row) =>
    row.capability === "card_open_course"
      ? Object.freeze({ ...row, observedAt: "2026-12-06", serverRelease: "0.1.129" })
      : row,
  ),
  ...cardRows(DASHBOARD, "beta", "Beta", ["not_run", "not_run", "not_run", "not_run", "not_run", "not_run"]),
]);

const drift = ({ rows = FIXTURE_ROWS, docs = {}, serverTests = FIXTURE_SERVER_TESTS } = {}) =>
  matrixDrift({ rows, readDoc: fixtureDocs(docs), serverTests });
const launch = (from, to) => ({ docs: edited(LAUNCH_DOC, from, to) });
const dashboard = (from, to) => ({ docs: edited(DASHBOARD_DOC, from, to) });

const rowAt = (matrix, surface, capability) => {
  const row = FIXTURE_ROWS.find(
    (r) => r.evidenceRef === matrix.ref && r.surface === surface && r.capability === capability,
  );
  assert.ok(row, `fixture: no row ${surface} / ${capability} in ${matrix.ref}`);
  return row;
};

/** The synthetic rows with one row replaced by a patched, frozen copy. */
const rowsWith = (row, patch) =>
  Object.freeze(FIXTURE_ROWS.map((r) => (r === row ? Object.freeze({ ...r, ...patch }) : r)));
const patched = (row, patch) => ({ rows: rowsWith(row, patch) });

const passRow = (patch = {}) =>
  fixtureRow("docs/fixture.md#fixture", "fixture", "Fixture (chat)", "/mcp", "text", "pass", {
    observedAt: "2026-12-03",
    ...patch,
  });

const metCriterion = (id, patch = {}) =>
  /** @type {any} */ (
    Object.freeze({
      id,
      criterion: "fixture criterion",
      result: "met",
      observedAt: "2026-12-05",
      release: "0.1.127",
      evidenceRef: "docs/fixture.md#fixture",
      ...patch,
    })
  );

const stageOf = (endpoint, criteria) =>
  /** @type {any} */ (
    Object.freeze({ id: STAGE_OF_ENDPOINT[endpoint], endpoint, criteria: Object.freeze(criteria) })
  );

const MET_STAGES = Object.freeze([
  stageOf("/mcp", [metCriterion("a"), metCriterion("b")]),
  stageOf("/mcp/me", [metCriterion("c")]),
]);

/** A result as the synthetic run doc marks it, and a criterion nobody ran. */
const RUN = Object.freeze({ observedAt: "2026-12-05", release: "0.1.127", evidenceRef: RUN_REF });
const ranAs = (id, result) => metCriterion(id, { ...RUN, result });
const notRecorded = (id) =>
  metCriterion(id, { result: "not_recorded", observedAt: null, release: null, evidenceRef: null });

const FIXTURE_STAGES = Object.freeze([
  stageOf("/mcp", [ranAs("alpha", "met"), ranAs("beta", "unknown"), notRecorded("gamma")]),
  stageOf("/mcp/me", [ranAs("delta", "not_met"), notRecorded("epsilon")]),
]);

/** The synthetic stages with one criterion patched. */
const stagesWith = (id, patch) =>
  Object.freeze(
    FIXTURE_STAGES.map((stage) =>
      stageOf(
        stage.endpoint,
        stage.criteria.map((c) => (c.id === id ? Object.freeze({ ...c, ...patch }) : c)),
      ),
    ),
  );

const checkStages = ({ stages = FIXTURE_STAGES, docs = {}, docPaths = [RUN_DOC] } = {}) =>
  stageProblems(stages, { now: FIXTURE_NOW, readDoc: fixtureDocs(docs), docPaths });
const run = (from, to) => ({ docs: edited(RUN_DOC, from, to) });

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("the capability record as data", () => {
  test("the real rows are well formed", () => {
    assert.deepEqual(rowProblems(MCP_CAPABILITY_ROWS, NOW), []);
    assert.deepEqual([...MCP_ENDPOINTS], [MCP_PATH, MCP_ME_PATH], "the endpoints the server mounts");
    for (const list of [MCP_ENDPOINTS, MCP_CAPABILITIES, MCP_CAPABILITY_RESULTS, MCP_CRITERION_RESULTS]) {
      assert.ok(Object.isFrozen(list));
      assert.equal(new Set(list).size, list.length);
    }
  });

  test("a malformed row is named", () => {
    assert.deepEqual(rowProblems(FIXTURE_ROWS, FIXTURE_NOW), []);
    const text = rowAt(TEXT_MATRIX, "Alpha (chat)", "text");
    const notRun = rowAt(CATALOGUE, "Alpha CLI", "card");
    const plus = (row) => Object.freeze([...FIXTURE_ROWS, row]);
    /** @type {Array<[readonly any[], RegExp]>} */
    const cases = [
      [rowsWith(text, { result: "works" }), /unknown result "works"/],
      [rowsWith(text, { capability: "telepathy" }), /unknown capability "telepathy"/],
      [rowsWith(text, { endpoint: "/mcp/admin" }), /unknown endpoint "\/mcp\/admin"/],
      [rowsWith(text, { client: "Alpha" }), /client "Alpha" is not a lower-case id/],
      [rowsWith(text, { client: "beta" }), /surface does not start with its client "beta"/],
      // One surface, two clients: the CLI lines must not slide under the chat host.
      [rowsWith(notRun, { client: "alpha" }), /surface belongs to client "alpha-cli" in another row/],
      [rowsWith(text, { surface: "Alpha 1.2.3", clientVersion: null }), /surface ends with a version/],
      [rowsWith(text, { surface: " Alpha" }), /surface is not trimmed text/],
      [rowsWith(text, { clientVersion: "latest" }), /clientVersion is not a version/],
      [rowsWith(text, { observedAt: null }), /observedAt null is not a YYYY-MM-DD day/],
      [rowsWith(text, { observedAt: "2026-02-30" }), /observedAt 2026-02-30 is not a YYYY-MM-DD day/],
      [rowsWith(text, { observedAt: "2999-01-01" }), /observedAt 2999-01-01 is in the future/],
      [rowsWith(text, { serverRelease: "one" }), /serverRelease is not a release/],
      [rowsWith(text, { evidenceRef: "https://example.invalid/run" }), /is not docs\/<file>\.md#<anchor>/],
      [rowsWith(notRun, { observedAt: "2026-12-05" }), /a cell that was not run has a day or a release/],
      [rowsWith(notRun, { serverRelease: "0.1.127" }), /a cell that was not run has a day or a release/],
      [plus(text), /a second row for the same client, surface, endpoint and capability/],
      [plus({ ...text }), /not a frozen object/],
      [plus(Object.freeze({ ...text, note: "x" })), /fields are .*note/],
      [[...FIXTURE_ROWS], /the row list is not frozen/],
    ];
    for (const [rows, expected] of cases) assertNamed(rowProblems(rows, FIXTURE_NOW), expected);
  });

  test("a run observed after 2026-12-04 names its server release", () => {
    const personal = rowAt(TEXT_MATRIX, "Alpha (personal endpoint `/mcp/me`)", "personal_connection");
    assert.deepEqual([personal.observedAt, personal.serverRelease], ["2026-12-04", null]);
    const missing = /observed after 2026-12-04 without a server release/;
    const dated = (patch) => rowProblems(rowsWith(personal, patch), FIXTURE_NOW);
    // The last day without one is accepted as it stands, and a later day with its release.
    assert.deepEqual(dated({}), []);
    assert.deepEqual(dated({ observedAt: "2026-12-05", serverRelease: "0.1.129" }), []);
    for (const result of ["pass", "partial", "fail"]) {
      assertNamed(dated({ observedAt: "2026-12-05", result }), missing);
    }
    assertNamed(dated({ observedAt: "2026-12-19" }), missing);
    const card = rowAt(CATALOGUE, "Alpha (web)", "card");
    assertNamed(rowProblems(rowsWith(card, { serverRelease: null }), FIXTURE_NOW), missing);
  });

  test("a surface named after a guide host is filed under the guide's id for it", () => {
    const guide = [...MCP_HOSTS, ...MCP_PERSONAL_HOSTS];
    assert.deepEqual(misfiledSurfaces(guide, MCP_CAPABILITY_ROWS), []);
    assert.ok(
      MCP_CAPABILITY_ROWS.some((r) => guideHostNamed(guide, r.surface)),
      "no surface was recognised as a guide host, so nothing was held",
    );
    const hosts = [{ id: "alpha", name: "Alpha" }];
    assert.deepEqual(misfiledSurfaces(hosts, FIXTURE_ROWS), []);
    // The bare name and a qualified one. A longer product name is another host and keeps its own id.
    const filed = (surface, client) => misfiledSurfaces(hosts, [{ surface, client }]);
    assert.deepEqual(filed("Alpha", "alpha-web"), ["Alpha: client alpha-web"]);
    assert.deepEqual(filed("Alpha (web)", "alpha-web"), ["Alpha (web): client alpha-web"]);
    assert.deepEqual(filed("Alpha CLI", "alpha-cli"), []);
  });

  test("the declarations name exactly what the module exports", () => {
    const declarations = readRepoFile("client/src/seo/mcpCapabilities.d.mts");
    const declared = [...declarations.matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]);
    assert.deepEqual(declared.sort(), Object.keys(record).sort());
  });
});

describe("docs matrices and record agree, in both directions", () => {
  test("on the real tree there is no difference", () => {
    assert.deepEqual(
      matrixDrift({ rows: MCP_CAPABILITY_ROWS, readDoc: readRepoFile, serverTests: SERVER_TESTS }),
      [],
    );
    // Every docs cell claimed one row and every row was claimed, so the three tables were read.
    for (const { ref } of [TEXT_MATRIX, ...CARD_MATRICES]) {
      assert.ok(
        MCP_CAPABILITY_ROWS.some((r) => r.evidenceRef === ref),
        ref,
      );
    }
    // The capability ids are the matrix columns, plus remount, which no matrix has a column for.
    const columns = ["text", "personal_connection", ...CARD_MATRICES.flatMap((m) => m.capabilities)];
    const ids = /** @type {readonly string[]} */ (MCP_CAPABILITIES);
    assert.deepEqual(
      ids.filter((id) => !columns.includes(id)),
      ["remount"],
    );
    assert.deepEqual(
      columns.filter((column) => !ids.includes(column)),
      [],
    );
  });

  test("a docs cell and its row that say different things are red", () => {
    assert.deepEqual(drift(), [], "the synthetic record and docs agree before they are broken");
    assert.deepEqual(drift(launch("| Alpha (web) | PASS |", "| Alpha (web) | NOT_RUN |")), [
      `${CATALOGUE.ref} "Alpha (web)" / Renders card: docs say NOT_RUN, record says pass`,
    ]);
    assert.deepEqual(drift(dashboard("| PASS (3 of 3 courses) |", "| PARTIAL (2 of 3 courses) |")), [
      `${DASHBOARD.ref} "Alpha (web)" / Load progress: docs say PARTIAL, record says pass`,
    ]);
    // The other way round: the row changes, the docs do not.
    assert.deepEqual(drift(patched(rowAt(CATALOGUE, "Alpha CLI", "in_card_call"), { result: "pass" })), [
      `${CATALOGUE.ref} "Alpha CLI 1.2.4" / In-card tool call: docs say NOT_RUN, record says pass`,
    ]);
  });

  test("a docs line without rows, and a row without a docs cell, are red", () => {
    const removed = FIXTURE_ROWS.filter((r) => r !== rowAt(DASHBOARD, "Beta", "card_load_progress"));
    assert.deepEqual(drift({ rows: removed }), [
      `${DASHBOARD.ref} "Beta" / Load progress: 0 record rows for card_load_progress on /mcp/me`,
    ]);

    const added = drift(launch(CLI_CARD, `${CLI_CARD}\n| Gamma | PASS | NOT_RUN | NOT_RUN | NOT_RUN |`));
    assert.equal(added.length, 4, "one problem per cell of the new line");
    assert.equal(added[0], `${CATALOGUE.ref} "Gamma" / Renders card: 0 record rows for card on /mcp`);

    // No matrix has a remount column, so a remount result has nowhere to come from.
    const remount = fixtureRow(CATALOGUE.ref, "alpha", "Alpha (web)", "/mcp", "remount", "pass", {
      observedAt: "2026-12-05",
      serverRelease: "0.1.127",
    });
    assert.deepEqual(drift({ rows: [...FIXTURE_ROWS, remount] }), [
      `record row without a docs cell: Alpha (web) / remount on /mcp (${CATALOGUE.ref})`,
    ]);
    // Nor may a row cite a place that is none of the three matrices.
    const elsewhere = drift(
      patched(rowAt(TEXT_MATRIX, "Alpha (chat)", "text"), { evidenceRef: `${LAUNCH_DOC}#rollback` }),
    );
    assertNamed(elsewhere, `${TEXT_MATRIX.ref} "Alpha (chat)": 0 record rows for text on /mcp`);
    assertNamed(
      elsewhere,
      `record row without a docs cell: Alpha (chat) / text on /mcp (${LAUNCH_DOC}#rollback)`,
    );
    assertNamed(drift(launch(ALPHA_CARD, `${ALPHA_CARD}\n${ALPHA_CARD}`)), /the docs carry this line twice/);
  });

  test("a table that cannot be read is a failure, never an empty table", () => {
    const header = `| ${CATALOGUE.header.join(" | ")} |`;
    const separator = `|${" --- |".repeat(DASHBOARD.header.length)}\n| Alpha (web)`;
    /** @type {Array<[any, string | RegExp]>} */
    const cases = [
      [
        launch(header, header.replace("Back", "Go back")),
        `${CATALOGUE.ref}: table header found 0 times: ${header}`,
      ],
      [dashboard("## Live matrix\n", "## Results\n"), `${DASHBOARD.ref}: heading found 0 times`],
      // The table must sit under the heading the rows cite, not merely somewhere in the file.
      [
        launch("## Host compatibility matrix\n", "## Host compatibility matrix\n\n## Hosts\n"),
        /table header found 0 times/,
      ],
      [launch(CLI_CARD, CLI_CARD.replace(" NOT_RUN |", "")), /a line with 4 cells under a header of 5/],
      [dashboard(separator, "| Alpha (web)"), /no separator line under/],
      [launch(ALPHA_CARD, ALPHA_CARD.replace("FAIL", "WORKS")), /unknown result "WORKS"/],
      [
        launch(CLI_CARD, CLI_CARD.replaceAll("NOT_RUN", "")),
        /"Alpha CLI 1\.2\.4" \/ Back: unknown result ""/,
      ],
    ];
    for (const [input, expected] of cases) assertNamed(drift(input), expected);

    const unreadable = drift({ docs: { [DASHBOARD_DOC]: undefined } });
    assertNamed(unreadable, `${DASHBOARD.ref}: ${DASHBOARD_DOC} cannot be read (ENOENT)`);
    // Nothing is assumed about the rows of the matrix that could not be read.
    const orphans = FIXTURE_ROWS.filter((r) => r.evidenceRef === DASHBOARD.ref);
    assert.equal(orphans.length, 2 * DASHBOARD.capabilities.length);
    assert.equal(unreadable.length, 1 + orphans.length);
  });

  test("the text matrix: status, marker, day, version and release are all compared", () => {
    const cli = rowAt(TEXT_MATRIX, "Alpha CLI", "text");
    const where = `${TEXT_MATRIX.ref} "Alpha CLI 1.2.3"`;
    const live = "| Alpha CLI 1.2.3 | verified (live) |";
    const mark = "verified: alpha-cli. 2026-12-03,";
    /** @type {Array<[any, string]>} */
    const cases = [
      [launch(live, "| Alpha CLI 1.2.3 | unverified |"), "docs say unverified, record says pass"],
      [launch(live, "| Alpha CLI 1.2.3 | works |"), 'unknown status "works"'],
      [launch(mark, "verified: alpha-cli. 2026-12-02,"), "docs date 2026-12-02, record 2026-12-03"],
      [
        launch(mark, "verified: alpha-ide. 2026-12-03,"),
        'docs marker "verified: alpha-ide", record gives "verified: alpha-cli"',
      ],
      [launch(mark, "seen on 2026-12-03,"), 'a live line must start with "verified: <id>. <YYYY-MM-DD>, "'],
      [launch(mark, `${mark} release 0.1.117,`), "docs name release [0.1.117], record null"],
      [patched(cli, { serverRelease: "0.1.117" }), "docs name release [], record 0.1.117"],
      [patched(cli, { observedAt: "2026-12-04" }), "docs date 2026-12-03, record 2026-12-04"],
      [patched(cli, { result: "partial" }), "docs say verified (live), record says partial"],
      // The client version is part of the docs line: without it the line has no row.
      [patched(cli, { clientVersion: null }), "0 record rows for text on /mcp"],
    ];
    for (const [input, expected] of cases) assertNamed(drift(input), `${where}: ${expected}`);
    assertNamed(
      drift(launch("| Alpha CLI 1.2.3 |", "| Alpha CLI 1.2.5 |")),
      `${TEXT_MATRIX.ref} "Alpha CLI 1.2.5": 0 record rows for text on /mcp`,
    );

    // A line that names its release: the record must carry that one, and the line no second one.
    const chat = `${TEXT_MATRIX.ref} "Alpha (chat)"`;
    assertNamed(
      drift(patched(rowAt(TEXT_MATRIX, "Alpha (chat)", "text"), { serverRelease: "0.1.118" })),
      `${chat}: docs name release [0.1.117], record 0.1.118`,
    );
    assertNamed(
      drift(launch("release 0.1.117, a chat", "release 0.1.117 or release 0.1.118, a chat")),
      `${chat}: docs name release [0.1.117, 0.1.118], record 0.1.117`,
    );

    // A personal line is a personal connection on /mcp/me, and its marker says so.
    const personal = rowAt(TEXT_MATRIX, "Alpha (personal endpoint `/mcp/me`)", "personal_connection");
    assertNamed(
      drift(patched(personal, { endpoint: "/mcp", capability: "text" })),
      /0 record rows for personal_connection on \/mcp\/me/,
    );
    assertNamed(
      drift(launch("verified: personal-alpha.", "verified: alpha.")),
      /docs marker "verified: alpha", record gives "verified: personal-alpha"/,
    );
  });

  test("a partial or failed live run has a status of its own, tied to its result", () => {
    const cli = rowAt(TEXT_MATRIX, "Alpha CLI", "text");
    const where = `${TEXT_MATRIX.ref} "Alpha CLI 1.2.3"`;
    const live = "| Alpha CLI 1.2.3 | verified (live) |";
    const mark = "verified: alpha-cli. 2026-12-03,";
    /** The row with its result, and the docs line with its status. */
    const recorded = (result, status, rowPatch = {}) => ({
      ...patched(cli, { result, ...rowPatch }),
      ...launch(live, `| Alpha CLI 1.2.3 | ${status} |`),
    });

    // Recording a run that did not fully pass needs no change to the checks.
    assert.deepEqual(drift(recorded("partial", "partial (live)")), []);
    assert.deepEqual(drift(recorded("fail", "failed (live)")), []);
    assert.deepEqual(drift(recorded("pass", "verified (live)")), []);

    // Each status is tied to its own result, and the problem names both sides.
    /** @type {Array<[any, string]>} */
    const mismatches = [
      [recorded("pass", "failed (live)"), "docs say failed (live), record says pass"],
      [recorded("pass", "partial (live)"), "docs say partial (live), record says pass"],
      [recorded("fail", "verified (live)"), "docs say verified (live), record says fail"],
      [recorded("fail", "partial (live)"), "docs say partial (live), record says fail"],
      [recorded("partial", "failed (live)"), "docs say failed (live), record says partial"],
      [recorded("partial", "verified (live)"), "docs say verified (live), record says partial"],
      [recorded("not_run", "partial (live)"), "docs say partial (live), record says not_run"],
      [recorded("not_run", "failed (live)"), "docs say failed (live), record says not_run"],
    ];
    for (const [input, expected] of mismatches) assert.deepEqual(drift(input), [`${where}: ${expected}`]);

    // The live-evidence rules are those of "verified (live)": the marker, the day and the release.
    for (const [result, status] of [
      ["partial", "partial (live)"],
      ["fail", "failed (live)"],
    ]) {
      const as = (docsLine, rowPatch = {}) => ({
        ...patched(cli, { result, ...rowPatch }),
        ...launch(`${live} ${mark}`, `| Alpha CLI 1.2.3 | ${status} | ${docsLine}`),
      });
      assert.deepEqual(drift(as(mark)), [], status);
      assertNamed(
        drift(as("verified: alpha-cli. 2026-12-02,")),
        `${where}: docs date 2026-12-02, record 2026-12-03`,
      );
      assertNamed(
        drift(as("verified: alpha-ide. 2026-12-03,")),
        `${where}: docs marker "verified: alpha-ide", record gives "verified: alpha-cli"`,
      );
      assertNamed(
        drift(as("seen on 2026-12-03,")),
        `${where}: a live line must start with "verified: <id>. <YYYY-MM-DD>, "`,
      );
      assertNamed(
        drift(as(`${mark} release 0.1.117,`)),
        `${where}: docs name release [0.1.117], record null`,
      );
      assertNamed(
        drift(as(mark, { serverRelease: "0.1.117" })),
        `${where}: docs name release [], record 0.1.117`,
      );
    }
    // Only these three statuses are live; a near miss is unknown, not a pass.
    for (const status of ["failed", "partial", "fail (live)", "partially verified (live)"]) {
      assertNamed(
        drift(launch(live, `| Alpha CLI 1.2.3 | ${status} |`)),
        `${where}: unknown status "${status}"`,
      );
    }
  });

  test("a live line may not deny the release it names (a consistency guard, not an adversarial one)", () => {
    // Docs cells are free text, so what a sentence means cannot be checked. This catches the plain ways
    // a cell can name the record's release and still say the run was not on it.
    const chat = `${TEXT_MATRIX.ref} "Alpha (chat)"`;
    const named = "release 0.1.117, a chat called both tools";
    const withCell = (cell) => drift(launch(named, cell));
    assert.deepEqual(withCell(named), []);
    // The reviewer's fixture: the release is named, in a clause that says it was not used.
    const denied = (clause, word) =>
      assertNamed(
        withCell(`server release unknown. ${clause}`),
        `${chat}: the clause naming release 0.1.117 holds "${word}" ("${clause}")`,
      );
    denied("The previous release 0.1.117 was not used", "previous");
    for (const word of [
      "not",
      "never",
      "unknown",
      "previous",
      "earlier",
      "instead",
      "except",
      "without",
      "older",
      "newer",
      "before",
      "after",
      "rather",
    ]) {
      denied(`The run was ${word} release 0.1.117`, word);
      denied(`The run was ${word.toUpperCase()} release 0.1.117`, word.toUpperCase());
    }
    denied("It wasn't on release 0.1.117", "n't");
    // The words of another clause are not held against the release.
    assert.deepEqual(withCell("client version not shown; release 0.1.117, a chat called both tools"), []);
    assert.deepEqual(withCell("a chat was not slow. It ran on release 0.1.117."), []);
    assert.deepEqual(withCell("release 0.1.117. Nothing was unknown or noted about it"), []);
    // A word that only contains one is no negation.
    assert.deepEqual(withCell("release 0.1.117, a chat noted a knot and a beforehand note"), []);
    // The release is still compared with the record, and named once.
    assertNamed(
      withCell("release 0.1.117 and release 0.1.117"),
      `${chat}: docs name release [0.1.117, 0.1.117], record 0.1.117`,
    );
    assertNamed(withCell("release unknown"), `${chat}: docs name release [], record 0.1.117`);
    // A comma ends no clause: what follows it still speaks of the release.
    denied("Release 0.1.117, which was never deployed", "never");
    // The word "release" is read in any case.
    assertNamed(
      withCell("Release 0.1.117 ran. Release 0.1.116 was the one"),
      `${chat}: docs name release [0.1.117, 0.1.116], record 0.1.117`,
    );
    // A record without a release takes none from the docs, whatever the clause says.
    const cli = `${TEXT_MATRIX.ref} "Alpha CLI 1.2.3"`;
    const mark = "verified: alpha-cli. 2026-12-03, ran both tools";
    assertNamed(
      drift(launch(mark, "verified: alpha-cli. 2026-12-03, ran on release 0.1.117")),
      `${cli}: docs name release [0.1.117], record null`,
    );
    assertNamed(
      drift(
        launch(
          mark,
          "verified: alpha-cli. 2026-12-03, ran both tools. The previous release 0.1.117 was not used",
        ),
      ),
      `${cli}: docs name release [0.1.117], record null`,
    );
    assertNamed(
      drift(launch(mark, "verified: alpha-cli. 2026-12-03, ran both tools. Release 0.1.117 ran")),
      `${cli}: docs name release [0.1.117], record null`,
    );
  });

  test("the line proven by CI is no observed run: not a row, and its test must run", () => {
    const suite = "Suite client (pinned 1.0.0)";
    const asRow = fixtureRow(TEXT_MATRIX.ref, "suite", suite, "/mcp", "text", "pass", {
      observedAt: "2026-12-03",
    });
    const notARow = /a line proven by CI is not an observed run and must not be a record row/;
    const mustRun = `${TEXT_MATRIX.ref} "${suite}": "verified in CI" must cite a test the server suite runs`;
    assertNamed(drift({ rows: [...FIXTURE_ROWS, asRow] }), notARow);
    assertNamed(drift({ serverTests: ["tests/another.test.mjs"] }), mustRun);
    assertNamed(drift(launch("`tests/fixture.test.mjs`: initialize", "the suite: initialize")), mustRun);
    // A live host cannot be parked under the CI status to escape the record.
    assertNamed(
      drift(launch("| Alpha CLI 1.2.3 | verified (live) |", "| Alpha CLI 1.2.3 | verified in CI |")),
      notARow,
    );
  });

  test("an observed card cell needs its day and release in the prose of the docs", () => {
    const card = rowAt(DASHBOARD, "Alpha (web)", "card");
    const where = `${DASHBOARD.ref} "Alpha (web)" / Renders card`;
    /** @type {Array<[object, string]>} */
    const cases = [
      [{ observedAt: "2026-12-07" }, 'no "Observations of 2026-12-07" section names release 0.1.128'],
      [{ serverRelease: "0.1.12" }, 'no "Observations of 2026-12-05" section names release 0.1.12'],
      [{ serverRelease: null }, "an observed card cell needs a day and a server release"],
    ];
    for (const [patch, expected] of cases) {
      assert.deepEqual(drift(patched(card, patch)), [`${where}: ${expected}`]);
    }
    // The prose loses the release: every cell observed on it loses its backing.
    const backed = FIXTURE_ROWS.filter(
      (r) => r.evidenceRef === DASHBOARD.ref && r.serverRelease === "0.1.128",
    );
    assert.equal(backed.length, 3);
    const lost = drift(
      dashboard("### Observations of 2026-12-05 (release 0.1.128)", "### Observations of 2026-12-05"),
    );
    assert.equal(lost.length, backed.length);
  });

  test("an observed card cell is held to the day and release of the marker that speaks for it", () => {
    const where = `${CATALOGUE.ref} "Alpha (web)"`;
    const dash = `${DASHBOARD.ref} "Alpha (web)"`;
    const differs = (day, release, subject, recordDay, recordRelease) =>
      `docs mark ${day} release ${release} (${subject}), record ${recordDay} release ${recordRelease}`;
    const redated = (matrix, capability, observedAt, serverRelease) =>
      drift(patched(rowAt(matrix, "Alpha (web)", capability), { observedAt, serverRelease }));
    const lineRun = ["2026-12-05", "0.1.128"];
    const openRun = ["2026-12-06", "0.1.129"];
    const column = "Alpha (web) / Open another course";

    // The prose names two releases for the day. Naming one of them is not enough: the marker says which.
    assert.deepEqual(redated(CATALOGUE, "card", "2026-12-05", "0.1.126"), [
      `${where} / Renders card: ${differs("2026-12-05", "0.1.127", "Alpha (web)", "2026-12-05", "0.1.126")}`,
    ]);
    // A line observed in two runs: each cell is held to its own run, not to either of them.
    assert.deepEqual(redated(DASHBOARD, "card", ...openRun), [
      `${dash} / Renders card: ${differs(...lineRun, "Alpha (web)", ...openRun)}`,
    ]);
    assert.deepEqual(redated(DASHBOARD, "card_open_course", ...lineRun), [
      `${dash} / Open another course: ${differs(...openRun, column, ...lineRun)}`,
    ]);
    // Nor a mix of the two, even where the prose of the day names the release.
    assert.deepEqual(redated(DASHBOARD, "card", "2026-12-06", "0.1.128"), [
      `${dash} / Renders card: ${differs(...lineRun, "Alpha (web)", "2026-12-06", "0.1.128")}`,
    ]);
    // Without the marker of its column a cell falls back to its line's, which is another run.
    assert.deepEqual(drift(dashboard(`- ${ALPHA_OPENED}\n`, "")), [
      `${dash} / Open another course: ${differs(...lineRun, "Alpha (web)", ...openRun)}`,
    ]);

    // The other way round: the docs change, the record does not.
    const unmarked = [`${where} / Renders card`, `${where} / In-card tool call`, `${where} / Back`].map(
      (cell) => `${cell}: no \`observed: Alpha (web). <day>, release <release>\` marker under the matrix`,
    );
    assert.deepEqual(drift(launch(`- ${ALPHA_OBSERVED}\n`, "")), unmarked);
    // A marker counts in the section of its matrix, not anywhere in the file.
    const moved = FIXTURE_DOCS[LAUNCH_DOC].replace(`- ${ALPHA_OBSERVED}\n`, "") + `- ${ALPHA_OBSERVED}\n`;
    assert.deepEqual(drift({ docs: { [LAUNCH_DOC]: moved } }), unmarked);
    assertNamed(
      drift(launch(ALPHA_OBSERVED, ALPHA_OBSERVED.replace("0.1.127", "0.1.126"))),
      `${where} / Back: ${differs("2026-12-05", "0.1.126", "Alpha (web)", "2026-12-05", "0.1.127")}`,
    );
    // A marker that speaks for no observed cell: a line or a column that was not run, a column no matrix has.
    for (const subject of [
      "Alpha CLI 1.2.4",
      "Alpha (web) / Text answer with the flag on",
      "Alpha (web) / Bak",
    ]) {
      const stray = `\`observed: ${subject}. 2026-12-05, release 0.1.127\``;
      assert.deepEqual(drift(launch(ALPHA_OBSERVED, `${ALPHA_OBSERVED}\n- ${stray}`)), [
        `${CATALOGUE.ref}: ${stray} speaks for no observed cell`,
      ]);
    }
    // Two markers for one line or column leave open which of them speaks, whether or not they agree.
    for (const second of [ALPHA_OBSERVED, ALPHA_OBSERVED.replace("0.1.127", "0.1.126")]) {
      assert.deepEqual(drift(launch(ALPHA_OBSERVED, `${ALPHA_OBSERVED}\n- ${second}`)), [
        `${CATALOGUE.ref}: two \`observed:\` markers for Alpha (web)`,
      ]);
    }
    // A marker that cannot be read is a failure, and backs nothing.
    const unread = drift(launch(ALPHA_OBSERVED, "`observed: Alpha (web), 2026-12-05`"));
    assertNamed(
      unread,
      `${CATALOGUE.ref}: a \`observed:\` marker that cannot be read: - \`observed: Alpha (web), 2026-12-05\``,
    );
    assert.equal(unread.length, 1 + unmarked.length);
  });
});

describe("staleness is counted in whole UTC days from the observation day", () => {
  const row = passRow({ observedAt: "2026-12-03" });
  const at = (iso) => new Date(iso);
  const loose = /** @type {any} */ (record);

  test("observedAt + 90 days is still current, + 91 days is not rechecked", () => {
    assert.equal(STALENESS_DAYS, 90);
    assert.equal(daysSinceObserved("2026-12-03", at("2027-03-03T00:00:00.000Z")), 90);
    assert.equal(capabilityFreshness(row, at("2027-03-03T00:00:00.000Z")), "current");
    assert.equal(capabilityFreshness(row, at("2027-03-03T23:59:59.999Z")), "current");
    assert.equal(daysSinceObserved("2026-12-03", at("2027-03-04T00:00:00.000Z")), 91);
    assert.equal(capabilityFreshness(row, at("2027-03-04T00:00:00.000Z")), "not_rechecked");
    assert.equal(capabilityFreshness(row, at("2030-01-01T00:00:00.000Z")), "not_rechecked");
  });

  test("the day changes at UTC midnight, wherever the clock's owner lives", () => {
    assert.equal(daysSinceObserved("2026-12-03", at("2026-12-03T00:00:00.000Z")), 0);
    assert.equal(daysSinceObserved("2026-12-03", at("2026-12-03T23:59:59.999Z")), 0);
    assert.equal(daysSinceObserved("2026-12-03", at("2026-12-04T00:00:00.000Z")), 1);
    // 01:30 on 2027-03-04 in UTC+14 is still 2027-03-03 in UTC: current.
    assert.equal(capabilityFreshness(row, at("2027-03-04T01:30:00.000+14:00")), "current");
    // 23:30 on 2027-03-03 in UTC-10 is already 2027-03-04 in UTC: not rechecked.
    assert.equal(capabilityFreshness(row, at("2027-03-03T23:30:00.000-10:00")), "not_rechecked");
    // A leap day is a day like any other: 2027-12-03 + 90 days is 2028-03-02.
    const leap = passRow({ observedAt: "2027-12-03" });
    assert.equal(capabilityFreshness(leap, at("2028-03-02T23:59:59.999Z")), "current");
    assert.equal(capabilityFreshness(leap, at("2028-03-03T00:00:00.000Z")), "not_rechecked");
  });

  test("a clock set back before the observation cannot tell the age, so the row is not current", () => {
    // One day behind is the slack the record test gives a run dated east of UTC.
    assert.equal(daysSinceObserved("2026-12-03", at("2026-12-02T00:00:00.000Z")), -1);
    assert.equal(capabilityFreshness(row, at("2026-12-02T00:00:00.000Z")), "current");
    assert.equal(dayProblem("2026-12-03", at("2026-12-02T00:00:00.000Z")), null);
    // Further back the age is not known, and a row of unknown age is never current.
    assert.equal(daysSinceObserved("2026-12-03", at("2026-12-01T23:59:59.999Z")), -2);
    assert.equal(capabilityFreshness(row, at("2026-12-01T23:59:59.999Z")), "not_rechecked");
    assert.equal(dayProblem("2026-12-03", at("2026-12-01T23:59:59.999Z")), "2026-12-03 is in the future");
    assert.equal(capabilityFreshness(row, at("2001-01-01T00:00:00.000Z")), "not_rechecked");
    assert.equal(capabilityFreshness(row, 0), "not_rechecked");
  });

  test("a Date and epoch milliseconds are the same clock", () => {
    const day91 = Date.UTC(2027, 2, 4);
    assert.equal(capabilityFreshness(row, day91), "not_rechecked");
    assert.equal(capabilityFreshness(row, day91 - 1), "current");
    assert.equal(capabilityFreshness(row, new Date(day91 - 1)), "current");
  });

  test("a missing or invalid clock and a malformed day are errors, never a state", () => {
    const notRun = passRow({ result: "not_run", observedAt: null });
    for (const now of [undefined, null, "2027-03-04", Number.NaN, Infinity, at("not a date"), {}]) {
      assert.throws(() => loose.capabilityFreshness(row, now), TypeError, String(now));
      assert.throws(() => loose.capabilityStatement(row, now), TypeError, String(now));
      assert.throws(() => loose.daysSinceObserved("2026-12-03", now), TypeError, String(now));
      // Not even a row that was never run is answered without a clock.
      assert.throws(() => loose.capabilityFreshness(notRun, now), TypeError, String(now));
    }
    const days = [null, undefined, "", "2026-12-3", "03.12.2026", "2026-02-30", "2026-13-01", 20261203];
    for (const observedAt of days) {
      assert.throws(() => capabilityFreshness(passRow({ observedAt }), NOW), TypeError, String(observedAt));
    }
  });

  test("a result outside the vocabulary is an error at every age, never a state", () => {
    // Fresh, on day 90, on day 91, long after, and on a clock set back: the answer must not depend on the age.
    const clocks = ["2026-12-03", "2027-03-03", "2027-03-04", "2030-01-01", "2001-01-01"].map(dayStart);
    for (const result of ["works", "PASS", "", null, undefined, 1]) {
      for (const now of clocks) {
        const where = `${String(result)} at ${new Date(now).toISOString()}`;
        assert.throws(() => capabilityFreshness(passRow({ result }), now), TypeError, where);
        assert.throws(() => capabilityStatement(passRow({ result }), now, MET_STAGES), TypeError, where);
      }
    }
    // Only undefined and null are "no row". Anything else that is no row was not read.
    for (const value of [{}, "row", "", 0, false, Number.NaN]) {
      assert.throws(() => loose.capabilityFreshness(value, NOW), TypeError, String(value));
      assert.throws(() => loose.capabilityStatement(value, NOW), TypeError, String(value));
    }
  });

  test("a row that was not run, and no row at all, have no age", () => {
    assert.equal(capabilityFreshness(passRow({ result: "not_run", observedAt: null }), NOW), "not_run");
    assert.equal(capabilityFreshness(undefined, NOW), "not_run");
    assert.equal(capabilityFreshness(null, NOW), "not_run");
  });

  test("every dated row of the real record turns on its own day 91", () => {
    const dated = MCP_CAPABILITY_ROWS.filter((r) => r.observedAt !== null);
    assert.ok(dated.length > 0);
    for (const r of dated) {
      const day91 = dayStart(r.observedAt) + (STALENESS_DAYS + 1) * DAY_MS;
      assert.equal(capabilityFreshness(r, day91 - 1), "current", docsLineOf(r));
      assert.equal(capabilityFreshness(r, day91), "not_rechecked", docsLineOf(r));
    }
  });

  test("the module reads no clock: the age is decided by the caller's `now`", () => {
    const CLOCK_READ =
      /\bDate\.now\b|\bperformance\.now\b|\bnew\s+Date\s*\(\s*\)|\bnew\s+Date\b(?!\s*\()|(?<!new\s)\bDate\s*\(\s*\)/g;
    const clockReads = (source) => source.match(CLOCK_READ) ?? [];
    assert.deepEqual(clockReads(readRepoFile(RECORD_PATH)), []);
    const reads = "a = Date.now(); b = new Date(); c = new Date; d = Date(); e = performance.now();";
    assert.deepEqual(clockReads(`${reads} f = new Date(0); g = Date.UTC(2026, 11, 3);`), [
      "Date.now",
      "new Date()",
      "new Date",
      "Date()",
      "performance.now",
    ]);
  });
});

describe("a stage is met only when every criterion is recorded as met", () => {
  test("the real stages are the design's criteria, and what they record is marked in the docs", () => {
    for (const path of [LAUNCH_DOC, DASHBOARD_DOC]) {
      assert.ok(DOC_PATHS.includes(path), `the scan did not reach ${path}`);
    }
    assert.deepEqual(stageProblems(MCP_STAGES, { now: NOW, readDoc: readRepoFile, docPaths: DOC_PATHS }), []);
    assert.deepEqual(
      MCP_STAGES.map((s) => `${s.id} ${s.endpoint}`),
      ["anonymous /mcp", "personal /mcp/me"],
    );
    assert.deepEqual(criteriaOf(MCP_STAGES), DESIGN_CRITERIA);
  });

  test("unknown, not recorded and not met are not met", () => {
    assert.equal(isStageMet(MET_STAGES[0]), true);
    assert.equal(isStageMet(MET_STAGES[1]), true);
    for (const result of ["unknown", "not_recorded", "not_met", "MET", undefined]) {
      const stage = stageOf("/mcp", [metCriterion("a"), metCriterion("b", { result }), metCriterion("c")]);
      assert.equal(isStageMet(stage), false, String(result));
      assert.equal(isCriterionMet(stage.criteria[1]), false, String(result));
    }
  });

  test("met counts only with its day, its release and its evidence reference", () => {
    assert.equal(isCriterionMet(metCriterion("a")), true);
    const patches = [
      { observedAt: null },
      { observedAt: "2026-02-30" },
      { observedAt: "yesterday" },
      { release: null },
      { release: "  " },
      { evidenceRef: null },
      { evidenceRef: "" },
    ];
    for (const patch of patches) {
      assert.equal(isCriterionMet(metCriterion("a", patch)), false, JSON.stringify(patch));
      assert.equal(isStageMet(stageOf("/mcp", [metCriterion("a", patch)])), false, JSON.stringify(patch));
    }
  });

  test("a stage without criteria, or no stage at all, is not met", () => {
    const loose = /** @type {any} */ (isStageMet);
    for (const stage of [
      stageOf("/mcp", []),
      undefined,
      null,
      {},
      { criteria: "all" },
      { criteria: [null] },
    ]) {
      assert.equal(loose(stage), false, JSON.stringify(stage));
    }
    assert.equal(isCriterionMet(undefined), false);
    assert.equal(isCriterionMet(null), false);
  });

  test("an endpoint has one stage, or none that counts", () => {
    assert.equal(stageForEndpoint("/mcp"), MCP_STAGES[0]);
    assert.equal(stageForEndpoint("/mcp/me"), MCP_STAGES[1]);
    assert.equal(stageForEndpoint("/mcp/me", MET_STAGES), MET_STAGES[1]);
    assert.equal(stageForEndpoint("/mcp", [MET_STAGES[1]]), null);
    assert.equal(stageForEndpoint("/mcp", [MET_STAGES[0], MET_STAGES[0]]), null);
    assert.equal(stageForEndpoint("/mcp", /** @type {any} */ (null)), null);
  });

  test("a recorded criterion is held to its own marker in the docs section it cites", () => {
    assert.deepEqual(
      checkStages(),
      [],
      "the synthetic stages and their run doc agree before they are broken",
    );
    const alpha = "stage anonymous: criterion alpha";
    const none = (key) => `0 \`criterion: ${key}\` markers in the docs, a recorded result needs exactly one`;
    const before = `${RUN_DOC}#plan`;
    const after = `${RUN_DOC}#notes`;
    const marker = (key) => `\`criterion: ${key}. met, 2026-12-05, release 0.1.127\``;
    /** @type {Array<[any, string | RegExp]>} */
    const cases = [
      // A result recorded with the day, the release and the section of another criterion's run. The
      // section carries both, in its marker for alpha and in prose, and says nothing about gamma.
      [
        { stages: stagesWith("gamma", { ...RUN, result: "met" }) },
        `stage anonymous: criterion gamma: ${none("anonymous/gamma")}`,
      ],
      [
        { stages: stagesWith("epsilon", { ...RUN, result: "met" }) },
        `stage personal: criterion epsilon: ${none("personal/epsilon")}`,
      ],
      // The record says something else than the marker.
      [{ stages: stagesWith("alpha", { result: "not_met" }) }, `${alpha}: docs say met, record says not_met`],
      [
        { stages: stagesWith("beta", { result: "met" }) },
        /criterion beta: docs say unknown, record says met/,
      ],
      [
        { stages: stagesWith("alpha", { observedAt: "2026-12-04" }) },
        `${alpha}: docs day 2026-12-05, record 2026-12-04`,
      ],
      [
        { stages: stagesWith("alpha", { release: "0.1.129" }) },
        `${alpha}: docs release 0.1.127, record 0.1.129`,
      ],
      // The marker exists, but not where the record points: "Plan", above it, has the day and the
      // release in prose, and "Notes", below it, has them in another criterion's marker.
      [
        { stages: stagesWith("alpha", { evidenceRef: before }) },
        `${alpha}: its marker is in ${RUN_DOC}, outside the section it cites (${before})`,
      ],
      [
        { stages: stagesWith("alpha", { evidenceRef: after }) },
        `${alpha}: its marker is in ${RUN_DOC}, outside the section it cites (${after})`,
      ],
      // The docs change, the record does not.
      [
        run(ALPHA_CRITERION, ALPHA_CRITERION.replace(". met,", ". not_met,")),
        `${alpha}: docs say not_met, record says met`,
      ],
      [run(ALPHA_CRITERION, "no marker"), `${alpha}: ${none("anonymous/alpha")}`],
      [run(ALPHA_CRITERION, `${ALPHA_CRITERION} ${ALPHA_CRITERION}`), /criterion alpha: 2 `criterion: /],
      [
        run(ALPHA_CRITERION, `${ALPHA_CRITERION} ${marker("anonymous/gamma")}`),
        `stage anonymous: criterion gamma: not recorded, yet the docs record it: ${marker("anonymous/gamma")} in ${RUN_DOC}`,
      ],
      // A marker must name a criterion of its own stage.
      [
        run(ALPHA_CRITERION, `${ALPHA_CRITERION} ${marker("anonymous/omega")}`),
        `${RUN_DOC}: ${marker("anonymous/omega")} names no criterion of the record`,
      ],
      [
        run(ALPHA_CRITERION, marker("personal/alpha")),
        `${RUN_DOC}: ${marker("personal/alpha")} names no criterion of the record`,
      ],
      // A marker or a doc that cannot be read is a failure, not an absent marker.
      [
        run(ALPHA_CRITERION, "`criterion: anonymous/alpha met 2026-12-05`"),
        /fixture-run\.md: a `criterion:` marker that cannot be read: - Smoke/,
      ],
      [{ docPaths: [RUN_DOC, "docs/gone.md"] }, "docs/gone.md cannot be read (ENOENT)"],
    ];
    for (const [input, expected] of cases) assertNamed(checkStages(input), expected);

    // The same lines in the right place are accepted: a subsection belongs to the section cited above it.
    assert.deepEqual(checkStages({ stages: stagesWith("delta", { evidenceRef: after }) }), []);
    // A marker in another file is not under the cited section, even on a line number that is.
    const other = "docs/fixture-other.md";
    const line = FIXTURE_DOCS[RUN_DOC].split("\n").findIndex((text) => text.includes(ALPHA_CRITERION));
    const moved = {
      ...edited(RUN_DOC, ALPHA_CRITERION, "see the other file"),
      [other]: `# Other${"\n".repeat(line)}${ALPHA_CRITERION}\n`,
    };
    assert.deepEqual(checkStages({ docs: moved, docPaths: [RUN_DOC, other] }), [
      `${alpha}: its marker is in ${other}, outside the section it cites (${RUN_REF})`,
    ]);
  });

  test("a malformed stage record is named", () => {
    const [anonymous, personal] = FIXTURE_STAGES;
    const stages = (stage) => Object.freeze([Object.freeze(stage), personal]);
    /** @type {Array<[readonly any[], RegExp]>} */
    const cases = [
      [stagesWith("gamma", { result: "met" }), /criterion gamma: observedAt null is not a YYYY-MM-DD day/],
      [stagesWith("gamma", { result: "unknown" }), /criterion gamma: recorded without a release/],
      [
        stagesWith("gamma", { result: "unknown" }),
        /evidence null: not a docs\/<file>\.md#<anchor> reference/,
      ],
      [stagesWith("gamma", { result: "passed" }), /unknown result "passed"/],
      [
        stagesWith("gamma", { observedAt: "2026-12-05" }),
        /not recorded, yet it has a day, a release or a reference/,
      ],
      [stagesWith("gamma", { id: "alpha" }), /id is not unique lower_snake/],
      [stagesWith("gamma", { id: "Gamma-1" }), /id is not unique lower_snake/],
      [stagesWith("gamma", { criterion: " " }), /no criterion text/],
      [stagesWith("gamma", { note: "x" }), /fields are .*note/],
      [stagesWith("alpha", { observedAt: "2999-01-01" }), /observedAt 2999-01-01 is in the future/],
      [
        stagesWith("alpha", { evidenceRef: "https://example.invalid/1" }),
        /not a docs\/<file>\.md#<anchor> reference/,
      ],
      [stagesWith("alpha", { evidenceRef: `${RUN_DOC}#no-such-heading` }), /heading found 0 times/],
      [stagesWith("alpha", { evidenceRef: "docs/no-such-file.md#x" }), /cannot be read \(ENOENT\)/],
      [Object.freeze([anonymous]), /0 stages for \/mcp\/me/],
      [Object.freeze([anonymous, personal, anonymous]), /2 stages for \/mcp$/],
      [stages({ ...anonymous, criteria: Object.freeze([]) }), /stage anonymous: no criteria/],
      [stages({ ...anonymous, id: "personal" }), /id does not belong to endpoint \/mcp/],
      [Object.freeze([{ ...anonymous }, personal]), /stage anonymous: not frozen/],
      [[...FIXTURE_STAGES], /the stage list is not frozen/],
    ];
    for (const [broken, expected] of cases) assertNamed(checkStages({ stages: broken }), expected);
  });
});

describe("what a guide may say about one row", () => {
  const fresh = new Date("2026-12-10T12:00:00.000Z");
  const day91 = new Date("2027-03-04T00:00:00.000Z");
  const pass = passRow();
  const dated = (state) => ({ state, observedAt: "2026-12-03" });
  const unmet = Object.freeze([
    stageOf("/mcp", [metCriterion("a"), metCriterion("b", { result: "unknown" })]),
    MET_STAGES[1],
  ]);

  test("verified needs a pass, within the staleness age, under a met stage", () => {
    assert.deepEqual(capabilityStatement(pass, fresh, MET_STAGES), dated("verified"));
    assert.deepEqual(capabilityStatement(pass, fresh, unmet), dated("unverified"));
    assert.deepEqual(capabilityStatement(pass, day91, MET_STAGES), dated("not_rechecked"));
    assert.deepEqual(capabilityStatement(pass, new Date(day91.getTime() - 1), MET_STAGES), dated("verified"));
    // A clock set back before the observation verifies nothing, however the stage stands.
    const setBack = new Date("2001-01-01T00:00:00.000Z");
    assert.deepEqual(capabilityStatement(pass, setBack, MET_STAGES), dated("not_rechecked"));
    assert.deepEqual(capabilityStatement(pass, setBack, unmet), dated("not_rechecked"));
  });

  test("the stage is the one of the row's own endpoint", () => {
    const personal = passRow({ endpoint: "/mcp/me", capability: "personal_connection" });
    assert.equal(capabilityStatement(personal, fresh, unmet).state, "verified");
    assert.equal(capabilityStatement(pass, fresh, unmet).state, "unverified");
    // No stage for the endpoint, or two of them, verifies nothing.
    assert.equal(capabilityStatement(personal, fresh, [MET_STAGES[0]]).state, "unverified");
    assert.equal(capabilityStatement(pass, fresh, [MET_STAGES[0], MET_STAGES[0]]).state, "unverified");
    assert.equal(capabilityStatement(pass, fresh, []).state, "unverified");
  });

  test("partial, failed and not run are never verified, whatever the stage", () => {
    const notRun = { state: "not_run", observedAt: null };
    assert.deepEqual(
      capabilityStatement(passRow({ result: "partial" }), fresh, MET_STAGES),
      dated("partial"),
    );
    assert.deepEqual(capabilityStatement(passRow({ result: "fail" }), fresh, MET_STAGES), dated("failed"));
    assert.deepEqual(
      capabilityStatement(passRow({ result: "partial" }), day91, MET_STAGES),
      dated("not_rechecked"),
    );
    assert.deepEqual(
      capabilityStatement(passRow({ result: "not_run", observedAt: null }), fresh, MET_STAGES),
      notRun,
    );
    // A capability with no row (remount has no column in any matrix) was not observed.
    assert.deepEqual(capabilityStatement(undefined, fresh, MET_STAGES), notRun);
    assert.deepEqual(capabilityStatement(null, fresh, MET_STAGES), notRun);
    assert.throws(() => capabilityStatement(passRow({ result: "works" }), fresh, MET_STAGES), TypeError);
    // Every word of the vocabulary has a statement: a new result cannot be added without one.
    const states = MCP_CAPABILITY_RESULTS.map((result) => {
      const observedAt = result === "not_run" ? null : "2026-12-03";
      return capabilityStatement(passRow({ result, observedAt }), fresh, MET_STAGES).state;
    });
    assert.deepEqual(states, ["verified", "partial", "failed", "not_run"]);
  });

  test("on the real record a row is verified only under a met stage, and never past day 90", () => {
    // Every row is read by clocks counted from its own observation day, so a row that is
    // run again and dated anew needs no change here.
    const ages = [-2, -1, 0, STALENESS_DAYS, STALENESS_DAYS + 1, STALENESS_DAYS + 400];
    let verified = 0;
    for (const row of MCP_CAPABILITY_ROWS) {
      const day0 = row.observedAt === null ? fresh.getTime() : dayStart(row.observedAt);
      for (const age of ages) {
        const now = new Date(day0 + age * DAY_MS + DAY_MS / 2);
        for (const stages of [MCP_STAGES, MET_STAGES]) {
          const { state, observedAt } = capabilityStatement(row, now, stages);
          const where = `${docsLineOf(row)} / ${row.capability} at ${now.toISOString()}`;
          assert.equal(observedAt, row.observedAt, where);
          assert.equal(state === "not_run", row.result === "not_run", where);
          const mayBeVerified =
            row.result === "pass" &&
            age >= -1 &&
            age <= STALENESS_DAYS &&
            isStageMet(stageForEndpoint(row.endpoint, stages));
          assert.equal(state === "verified", mayBeVerified, where);
          if (state === "verified") verified += 1;
        }
      }
    }
    // The loop is not vacuous: under met stages a pass row is verified on each of its three current days.
    assert.ok(verified >= 3 * MCP_CAPABILITY_ROWS.filter((r) => r.result === "pass").length);
    assert.ok(verified > 0);
  });
});
