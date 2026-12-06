// Types for mcpCapabilities.mjs (plain JavaScript so the server can import it).

export type McpEndpoint = "/mcp" | "/mcp/me";

export type McpCapability =
  | "text"
  | "personal_connection"
  | "card"
  | "in_card_call"
  | "remount"
  | "card_back"
  | "text_with_card"
  | "card_open_course"
  | "card_load_progress"
  | "card_matches_web"
  | "card_flag_off_fallback";

export type McpCapabilityResult = "pass" | "partial" | "fail" | "not_run";

/** One cell of a host matrix in the repository docs. */
export interface McpCapabilityRow {
  /** Stable client id; equal to the site guide's host id where the guide lists the host. */
  client: string;
  /**
   * The first cell of the docs matrix line, without a trailing client version:
   * the docs name the surface, this record never refines it.
   */
  surface: string;
  endpoint: McpEndpoint;
  capability: McpCapability;
  result: McpCapabilityResult;
  /** The version the docs line names; null when it names none. */
  clientVersion: string | null;
  /**
   * The UTC calendar day of the observed run, "YYYY-MM-DD"; null exactly when
   * `result` is "not_run", because a run that did not happen has no date.
   */
  observedAt: string | null;
  /**
   * The server release the run was observed against.
   *
   * Deviation from the design of issue #714, whose row makes only
   * `clientVersion` nullable: this is null for a row observed before the
   * record existed whose docs line names no release (the rows of 2026-12-03
   * and 2026-12-04), and for a row that was not run. A run observed after
   * 2026-12-04 names its release (the record test requires it). A release is
   * never invented; a guide words null as "release not recorded".
   */
  serverRelease: string | null;
  /** `<docs path>#<heading anchor>` of the matrix that carries the cell. */
  evidenceRef: string;
}

export type McpCriterionResult = "met" | "not_met" | "unknown" | "not_recorded";

/** One verified criterion of a stage. */
export interface McpStageCriterion {
  id: string;
  /** The criterion in words, as the design of issue #714 states it. */
  criterion: string;
  result: McpCriterionResult;
  /** "YYYY-MM-DD"; null exactly when `result` is "not_recorded". */
  observedAt: string | null;
  /** The server release the result was observed on; null exactly when not recorded. */
  release: string | null;
  /** `<docs path>#<heading anchor>` of the record; null exactly when not recorded. */
  evidenceRef: string | null;
}

export interface McpStage {
  id: "anonymous" | "personal";
  endpoint: McpEndpoint;
  criteria: readonly McpStageCriterion[];
}

/** The clock a caller injects: a Date or epoch milliseconds. */
export type McpClock = Date | number;

/**
 * "not_rechecked" is a row more than STALENESS_DAYS past its observation day,
 * and also a row read by a clock set more than a day before that day: an age
 * that cannot be told is never "current".
 */
export type McpFreshness = "not_run" | "current" | "not_rechecked";

export type McpStatementState =
  "verified" | "unverified" | "partial" | "failed" | "not_rechecked" | "not_run";

export interface McpCapabilityStatement {
  state: McpStatementState;
  /** The row's observation day; null when the state is "not_run". */
  observedAt: string | null;
}

export const STALENESS_DAYS: number;
export const MCP_ENDPOINTS: readonly McpEndpoint[];
export const MCP_CAPABILITIES: readonly McpCapability[];
export const MCP_CAPABILITY_RESULTS: readonly McpCapabilityResult[];
export const MCP_CRITERION_RESULTS: readonly McpCriterionResult[];
export const MCP_CAPABILITY_ROWS: readonly Readonly<McpCapabilityRow>[];
export const MCP_STAGES: readonly Readonly<McpStage>[];

export function daysSinceObserved(observedAt: string, now: McpClock): number;
export function capabilityFreshness(
  row: Readonly<McpCapabilityRow> | null | undefined,
  now: McpClock,
): McpFreshness;
export function isCriterionMet(criterion: Readonly<McpStageCriterion> | null | undefined): boolean;
export function isStageMet(stage: Readonly<McpStage> | null | undefined): boolean;
export function stageForEndpoint(
  endpoint: McpEndpoint,
  stages?: readonly Readonly<McpStage>[],
): Readonly<McpStage> | null;
export function capabilityStatement(
  row: Readonly<McpCapabilityRow> | null | undefined,
  now: McpClock,
  stages?: readonly Readonly<McpStage>[],
): McpCapabilityStatement;
