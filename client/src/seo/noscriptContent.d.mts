// Types for noscriptContent.mjs (plain JavaScript so the server can import it).
import type { McpClock, McpEndpoint } from "./mcpCapabilities.mjs";
import type { McpGuideRecord } from "./mcpGuide.mjs";

export const HOME_HEADING: string;
export const HOME_LEAD: string;
export const PRACTICE_HEADING: string;
export const PRACTICE_LEAD: string;
export const NOSCRIPT_NOTICE: string;
export function privacyPolicyHtml(blocks?: ReadonlyArray<unknown>): string;
export function mcpGuideHostsHtml(endpoint: McpEndpoint, now: McpClock, record?: McpGuideRecord): string;
export function noscriptBody(page: unknown, catalog: ReadonlyArray<unknown>, now?: McpClock): string;
export function noscriptBlock(page: unknown, catalog: ReadonlyArray<unknown>, now?: McpClock): string;
export function homeRootSummary(catalog: ReadonlyArray<unknown>): string;
