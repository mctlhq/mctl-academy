/**
 * The capability record for the MCP guide (issue #714): which capability was
 * observed in which client surface, on which endpoint, on which day, and
 * against which server release; and, per endpoint, which verified criteria of
 * its stage are recorded.
 *
 * /mcp-guide and its no-JavaScript text render from this module, through
 * mcpHostReport() in mcpGuide.mjs, for the time of each rendering. Recording a
 * run or a stage criterion changes this file and the docs, and nothing else.
 *
 * The rows are the cells of the three host matrices in the repository docs
 * (docs/mcp-public-launch.md twice, docs/mcp-personal-dashboard.md once), one
 * row per cell. The same test compares both in both directions, so a result
 * cannot be changed here without the docs, or there without this file. The
 * day and the release of a row are held the same way: by the `verified:` line
 * of a text row, and by the `observed:` marker under a card matrix (one per
 * line, and one naming the column for a cell observed on another run). A row
 * is never refined beyond its docs row: `surface` is that row's first cell,
 * a missing version or release stays null, and a capability with no column in
 * any matrix (`remount`) has no row at all, which reads as "not run". Only the
 * runs of 2026-12-03 and 2026-12-04, observed before this record existed, may
 * lack a release: a run observed later names it, or the record test fails.
 *
 * Plain .mjs and pure, like courseMeta.mjs: no DOM, no Node APIs, and no
 * clock. Every function that depends on time takes `now` from its caller, so
 * the age of a row is decided when a page is rendered, by the server and by
 * the client alike, never when this module is loaded or the client is built.
 */

/** Rows older than this many whole UTC days are "not rechecked" (decision A11-D8 of issue #714). */
export const STALENESS_DAYS = 90;

/** The anonymous and the personal endpoint, as mounted by the server. */
export const MCP_ENDPOINTS = Object.freeze(["/mcp", "/mcp/me"]);

/**
 * Capability ids. The first five are the ones issue #714 keeps separate; the
 * rest are the further columns the docs matrices record. `card` is the MCP
 * Apps view of the endpoint: the catalogue on /mcp, the dashboard on /mcp/me.
 */
export const MCP_CAPABILITIES = Object.freeze([
  "text",
  "personal_connection",
  "card",
  "in_card_call",
  "remount",
  "card_back",
  "text_with_card",
  "card_open_course",
  "card_load_progress",
  "card_matches_web",
  "card_flag_off_fallback",
]);

export const MCP_CAPABILITY_RESULTS = Object.freeze(["pass", "partial", "fail", "not_run"]);

/** `unknown` and `not_recorded` are not `met`; see isCriterionMet(). */
export const MCP_CRITERION_RESULTS = Object.freeze(["met", "not_met", "unknown", "not_recorded"]);

const TEXT_MATRIX = "docs/mcp-public-launch.md#host-compatibility-matrix";
const CATALOGUE_CARD_MATRIX =
  "docs/mcp-public-launch.md#mcp-apps-view-of-the-catalogue-academy_mcp_apps-issue-704";
const DASHBOARD_MATRIX = "docs/mcp-personal-dashboard.md#live-matrix";

/**
 * The rows of one matrix line: one per column, in the docs' column order.
 * `otherRuns` names, by capability, the day or release of a cell that was
 * observed on another run than the rest of its line. A cell that was not run
 * carries no date and no release, whatever the other cells of its line carry.
 */
function matrixLine(
  { client, surface, endpoint, evidenceRef, clientVersion = null, observedAt = null, serverRelease = null },
  results,
  otherRuns = {},
) {
  return Object.entries(results).map(([capability, result]) => {
    const run = { observedAt, serverRelease, ...otherRuns[capability] };
    return Object.freeze({
      client,
      surface,
      endpoint,
      capability,
      result,
      clientVersion,
      observedAt: result === "not_run" ? null : run.observedAt,
      serverRelease: result === "not_run" ? null : run.serverRelease,
      evidenceRef,
    });
  });
}

/**
 * A line of the text matrix: an observed run of the text path on /mcp, or of
 * the personal connection on /mcp/me. The runs of 2026-12-03 and 2026-12-04
 * name no server release, so `serverRelease` stays null for them: seven
 * releases were cut on each of the two days, and a guessed one would be a
 * false record. A line run again later passes the release its docs line names.
 */
function textLine(client, surface, endpoint, clientVersion, observedAt, serverRelease = null) {
  const subject = {
    client,
    surface,
    endpoint,
    clientVersion,
    observedAt,
    serverRelease,
    evidenceRef: TEXT_MATRIX,
  };
  return matrixLine(subject, { [endpoint === "/mcp/me" ? "personal_connection" : "text"]: "pass" });
}

const catalogueCardLine = (subject, [card, inCardCall, back, text], otherRuns) =>
  matrixLine(
    { ...subject, endpoint: "/mcp", evidenceRef: CATALOGUE_CARD_MATRIX },
    { card, in_card_call: inCardCall, card_back: back, text_with_card: text },
    otherRuns,
  );

const dashboardLine = (subject, [card, openCourse, loadProgress, matchesWeb, text, fallback], otherRuns) =>
  matrixLine(
    { ...subject, endpoint: "/mcp/me", evidenceRef: DASHBOARD_MATRIX },
    {
      card,
      card_open_course: openCourse,
      card_load_progress: loadProgress,
      card_matches_web: matchesWeb,
      text_with_card: text,
      card_flag_off_fallback: fallback,
    },
    otherRuns,
  );

const NOT_RUN_4 = Object.freeze(["not_run", "not_run", "not_run", "not_run"]);
const NOT_RUN_6 = Object.freeze([...NOT_RUN_4, "not_run", "not_run"]);

export const MCP_CAPABILITY_ROWS = Object.freeze([
  // docs/mcp-public-launch.md, "Host compatibility matrix": the text path.
  // The SDK line of that table is proven by CI on every run, not by an
  // observed run with a date, so it is not a row here.
  ...textLine("claude-code", "Claude Code CLI", "/mcp", "2.1.335", "2026-12-03"),
  ...textLine("codex-cli", "Codex CLI", "/mcp", "0.172.0", "2026-12-03"),
  ...textLine(
    "chatgpt",
    'ChatGPT (custom MCP server, "Add custom MCP server" dialog)',
    "/mcp",
    null,
    "2026-12-03",
  ),
  ...textLine("claude", "Claude (claude.ai chat)", "/mcp", null, "2026-12-03"),
  ...textLine("cursor", "Cursor", "/mcp", "3.32.10", "2026-12-03"),
  ...textLine("claude", "Claude (personal endpoint `/mcp/me`)", "/mcp/me", null, "2026-12-04"),
  ...textLine("chatgpt", "ChatGPT (personal endpoint `/mcp/me`)", "/mcp/me", null, "2026-12-04"),

  // docs/mcp-public-launch.md, "MCP Apps view of the catalogue": the card on /mcp.
  // ChatGPT answered in text on 0.1.126, where it did not draw the view; the
  // card cells are from the run on 0.1.127, which records no text answer.
  ...catalogueCardLine(
    {
      client: "chatgpt",
      surface: "ChatGPT (web, Chat mode)",
      observedAt: "2026-12-05",
      serverRelease: "0.1.127",
    },
    ["pass", "pass", "pass", "pass"],
    { text_with_card: { serverRelease: "0.1.126" } },
  ),
  ...catalogueCardLine(
    { client: "claude", surface: "Claude (claude.ai)", observedAt: "2026-12-05", serverRelease: "0.1.127" },
    ["pass", "pass", "pass", "pass"],
  ),
  ...catalogueCardLine(
    { client: "claude-code", surface: "Claude Code CLI", clientVersion: "2.1.337" },
    NOT_RUN_4,
  ),
  ...catalogueCardLine({ client: "codex-cli", surface: "Codex CLI", clientVersion: "0.172.0" }, NOT_RUN_4),
  ...catalogueCardLine({ client: "cursor", surface: "Cursor" }, NOT_RUN_4),
  ...catalogueCardLine({ client: "grok", surface: "Grok Chat Web" }, NOT_RUN_4),
  ...catalogueCardLine({ client: "grok", surface: "Grok Bot" }, NOT_RUN_4),
  ...catalogueCardLine({ client: "mctl-workspace", surface: "MCTL Workspace" }, NOT_RUN_4),

  // docs/mcp-personal-dashboard.md, "Live matrix": the dashboard card on /mcp/me.
  ...dashboardLine(
    { client: "claude", surface: "Claude (claude.ai)", observedAt: "2026-12-05", serverRelease: "0.1.127" },
    ["pass", "pass", "pass", "pass", "not_run", "not_run"],
    { card_open_course: { observedAt: "2026-12-09", serverRelease: "0.1.147" } },
  ),
  ...dashboardLine(
    { client: "chatgpt", surface: "ChatGPT", observedAt: "2026-12-05", serverRelease: "0.1.128" },
    ["pass", "pass", "pass", "pass", "not_run", "not_run"],
  ),
  ...dashboardLine({ client: "claude-code", surface: "Claude Code CLI" }, NOT_RUN_6),
  ...dashboardLine({ client: "codex-cli", surface: "Codex CLI" }, NOT_RUN_6),
  ...dashboardLine({ client: "cursor", surface: "Cursor" }, NOT_RUN_6),
  ...dashboardLine({ client: "grok", surface: "Grok" }, NOT_RUN_6),
]);

/** A criterion with its run: the result, the day, the release and where the docs record it. */
const recorded = (id, criterion, run) => Object.freeze({ id, criterion, ...run });

/**
 * The verification run of 2026-12-06 on release 0.1.131: the public and personal
 * checks, the synthetic learner's smoke and soak, and the read-only database and
 * metrics readings, all recorded in the docs section below.
 */
const RUN_2026_12_06 = Object.freeze({
  result: "met",
  observedAt: "2026-12-06",
  release: "0.1.131",
  evidenceRef: "docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131",
});

const ALERT_QUIET =
  "not firing, with its rule observed loaded and the series it evaluates present in the observed window (otherwise unknown)";

/**
 * The verified criteria of each stage ("Public and personal gates" in the
 * design of issue #714), one entry per criterion. Only what the repository
 * docs record is filled in: the verification run of 2026-12-06 on release
 * 0.1.131 (docs/mcp-personal-pilot.md). Earlier public smokes on 0.1.126 and
 * 0.1.127 stay in docs/mcp-public-launch.md and docs/mcp-personal-dashboard.md
 * as history; the record holds the latest run of each criterion. A criterion
 * that a later run did not reach is entered as not recorded again, never kept
 * as met from an older run.
 *
 * Recording a result is a change in two places, and the record test fails on
 * either alone: the entry here gets its run as a third argument, and the docs
 * get a marker
 * `criterion: <stage id>/<criterion id>. <result>, <day>, release <release>`
 * in the docs section the entry cites. The ids and the wording of the
 * criteria are pinned in that test, so the list cannot be cut or reworded on
 * the way.
 *
 * Activation gates (the preflight baseline before a surface is turned on) are
 * a different list and are deliberately not here.
 */
export const MCP_STAGES = Object.freeze([
  Object.freeze({
    id: "anonymous",
    endpoint: "/mcp",
    criteria: Object.freeze([
      recorded(
        "public_smoke",
        "`node scripts/mcp-public-smoke.mjs https://academy.mctl.ai --apps <as deployed> --personal <as deployed>` exits 0",
        RUN_2026_12_06,
      ),
      recorded("mcp_status_catalog", "`GET /api/mcp-status` reports `catalog: true`", RUN_2026_12_06),
      recorded(
        "runtime_mcp_on_every_pod",
        "every running pod writes `academy_runtime` with `mcp_on:1` (rollout check, `docs/mcp-release-runbook.md`)",
        RUN_2026_12_06,
      ),
      recorded("alert_mcp_unavailable_quiet", `\`AcademyMcpUnavailable\` ${ALERT_QUIET}`, RUN_2026_12_06),
    ]),
  }),
  Object.freeze({
    id: "personal",
    endpoint: "/mcp/me",
    criteria: Object.freeze([
      recorded("pods_run_registry_digest", "every pod runs the registry digest", RUN_2026_12_06),
      recorded(
        "attempts_index_valid",
        "database, read-only: `attempts_user_question_latest_idx` is valid",
        RUN_2026_12_06,
      ),
      recorded(
        "ledger_migration_applied",
        "database, read-only: migration `1755600000000` is applied",
        RUN_2026_12_06,
      ),
      recorded("no_waiting_locks", "database, read-only: no waiting locks", RUN_2026_12_06),
      recorded(
        "runtime_series_every_pod",
        "`academy_runtime_*` series exist for every running pod",
        RUN_2026_12_06,
      ),
      recorded("personal_smoke_expect_on", "`mcp-personal-smoke.mjs --expect on` exits 0", RUN_2026_12_06),
      recorded(
        "personal_smoke_authed",
        "with a synthetic learner, `mcp-personal-smoke.mjs --expect on --authed` passes",
        RUN_2026_12_06,
      ),
      recorded(
        "soak_40_minutes",
        "with a synthetic learner, the 40-minute soak meets its criteria: no failed call or refresh, at least one refresh, p95 at most 1500 ms",
        RUN_2026_12_06,
      ),
      recorded(
        "revoke_gives_401",
        "revoking the synthetic learner's grant gives 401 on the next call",
        RUN_2026_12_06,
      ),
      recorded(
        "synthetic_account_deleted_zero_rows",
        "deleting the synthetic account leaves zero rows of that account",
        RUN_2026_12_06,
      ),
      recorded(
        "alert_me_challenge_broken_quiet",
        `\`AcademyMcpMeChallengeBroken\` ${ALERT_QUIET}`,
        RUN_2026_12_06,
      ),
      recorded(
        "alert_runtime_report_missing_quiet",
        `\`AcademyRuntimeReportMissing\` ${ALERT_QUIET}`,
        RUN_2026_12_06,
      ),
      recorded(
        "disclosure_equals_privacy",
        "the disclosure text equals `PRIVACY.md` (existing test)",
        RUN_2026_12_06,
      ),
    ]),
  }),
]);

const DAY_MS = 86_400_000;
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Whole days since the epoch for a "YYYY-MM-DD" calendar day read as UTC, or
 * null when the value is not such a day. Date.UTC rolls 2026-02-30 over into
 * March, so a value that does not print back as itself is rejected.
 */
function dayNumber(day) {
  const m = typeof day === "string" ? DAY_RE.exec(day) : null;
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(ms).toISOString().slice(0, 10) === day ? ms / DAY_MS : null;
}

/** The UTC day of the injected clock. A missing or invalid clock is an error, never "today". */
function clockDay(now) {
  const ms = now instanceof Date ? now.getTime() : now;
  if (typeof ms !== "number" || !Number.isFinite(ms)) {
    throw new TypeError("now must be a Date or epoch milliseconds: the clock is injected, never read here");
  }
  return Math.floor(ms / DAY_MS);
}

/**
 * Whole UTC days from the observation day to `now`. Both sides are reduced to
 * a UTC day first, so the server and a browser in any time zone agree on the
 * day a row turns stale.
 */
export function daysSinceObserved(observedAt, now) {
  const today = clockDay(now);
  const observed = dayNumber(observedAt);
  if (observed === null) throw new TypeError(`observedAt is not a YYYY-MM-DD day: ${String(observedAt)}`);
  return today - observed;
}

/**
 * A run is dated by the calendar of whoever recorded it, which can be one day
 * ahead of UTC. The record test accepts a row dated that far ahead of its own
 * clock, so a clock may be this many days behind a row and still read it.
 */
const CLOCK_SLACK_DAYS = 1;

/**
 * How old a row is at `now`: "not_run" for no row and for a row without an
 * observation, "current" up to and including STALENESS_DAYS after it,
 * "not_rechecked" from the day after. Nothing refreshes a row except a new
 * observed run.
 *
 * A clock further behind the observation day than CLOCK_SLACK_DAYS cannot
 * tell the row's age: the record test rejects a row dated in the future, so
 * that is a wrong clock in a browser, not a run that has yet to happen. An
 * age that cannot be told is never "current", so the row reads as
 * "not_rechecked" there too and nothing is verified by a clock set back.
 *
 * A result outside MCP_CAPABILITY_RESULTS is an error at every age, like a
 * malformed day: a row that cannot be read never becomes a state.
 */
export function capabilityFreshness(row, now) {
  clockDay(now);
  if (row === undefined || row === null) return "not_run";
  if (!MCP_CAPABILITY_RESULTS.includes(row.result)) {
    throw new TypeError(`unknown capability result: ${String(row.result)}`);
  }
  if (row.result === "not_run") return "not_run";
  const age = daysSinceObserved(row.observedAt, now);
  return age > STALENESS_DAYS || age < -CLOCK_SLACK_DAYS ? "not_rechecked" : "current";
}

const isText = (value) => typeof value === "string" && value.trim() !== "";

/**
 * A criterion counts only when it is recorded as met with its date, its
 * release and a reference to the record. `unknown` (for example an alert
 * whose rule or series was not observed), `not_met` and `not_recorded` do not.
 */
export function isCriterionMet(criterion) {
  return (
    Boolean(criterion) &&
    criterion.result === "met" &&
    dayNumber(criterion.observedAt) !== null &&
    isText(criterion.release) &&
    isText(criterion.evidenceRef)
  );
}

/** A stage is met when it has criteria and every one of them is met. An empty list proves nothing. */
export function isStageMet(stage) {
  const criteria = stage ? stage.criteria : null;
  return Array.isArray(criteria) && criteria.length > 0 && criteria.every(isCriterionMet);
}

/** The one stage of an endpoint, or null when there is none or more than one. */
export function stageForEndpoint(endpoint, stages = MCP_STAGES) {
  const found = Array.isArray(stages) ? stages.filter((s) => s && s.endpoint === endpoint) : [];
  return found.length === 1 ? found[0] : null;
}

/**
 * What a guide may say about one row at `now`. `verified` needs all three: a
 * pass, within the staleness age, on an endpoint whose stage is met. A pass
 * under an unmet stage is `unverified` and keeps its date. No row (undefined
 * or null) is `not_run`: a capability nobody recorded was not observed. A row
 * that cannot be read (its result, its day) is an error, as in
 * capabilityFreshness().
 *
 * The states are data for a renderer to word; none of them is "unsupported"
 * or "working".
 */
export function capabilityStatement(row, now, stages = MCP_STAGES) {
  const freshness = capabilityFreshness(row, now);
  if (freshness === "not_run") return { state: "not_run", observedAt: null };
  const { observedAt } = row;
  if (freshness === "not_rechecked") return { state: "not_rechecked", observedAt };
  switch (row.result) {
    case "pass":
      return {
        state: isStageMet(stageForEndpoint(row.endpoint, stages)) ? "verified" : "unverified",
        observedAt,
      };
    case "partial":
      return { state: "partial", observedAt };
    case "fail":
      return { state: "failed", observedAt };
    default:
      // capabilityFreshness() refused every word outside the vocabulary, so
      // this is a word added to it without a statement of its own.
      throw new TypeError(`no statement for capability result: ${String(row.result)}`);
  }
}
