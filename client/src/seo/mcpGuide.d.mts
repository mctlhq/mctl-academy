import type {
  McpCapability,
  McpCapabilityRow,
  McpClock,
  McpEndpoint,
  McpStage,
  McpStatementState,
} from "./mcpCapabilities.mjs";

export const MCP_GUIDE_PATH: string;
export const MCP_URL: string;
export const MCP_STATUS_PATH: string;
export const MCP_GUIDE_DESCRIPTION: string;
export const MCP_CONNECT_LEAD: string;
export const MCP_APP_CHAT_NOTE: string;
export const MCP_GUIDE_SCOPE: string;
export function mcpGuideHeadMeta(): { title: string; description: string; canonicalUrl: string };
export const MCP_TOOLS: readonly { name: string; args: string; returns: string }[];
export const MCP_ME_URL: string;
export const MCP_GLAMA_URL: string;
export const MCP_PERSONAL_TOOL: { name: string; args: string; returns: string };
export const MCP_PERSONAL_HOSTS: readonly {
  id: string;
  name: string;
  steps: readonly string[];
}[];
export const MCP_PERSONAL_FACTS: readonly string[];
export const MCP_NEVER: readonly string[];
export const MCP_SERVER_KEY: string;
export const CURSOR_INSTALL_LINK: string;
export const MCP_HOSTS: readonly {
  id: string;
  name: string;
  steps: readonly string[];
  snippet?: string;
  installLink?: Readonly<{ href: string; text: string; note: string }>;
}[];
export const MCP_SDK_EVIDENCE: string;
export const MCP_SAMPLE_CALL: string;
export const MCP_GUIDE_CAPABILITIES: Readonly<Record<McpEndpoint, readonly McpCapability[]>>;
export const MCP_CAPABILITY_NAMES: Readonly<Record<McpCapability, string>>;
export const MCP_VERIFIED_RULE: string;

/** The record a report is read from; each part defaults to the shipped one. */
export interface McpGuideRecord {
  rows?: readonly Readonly<McpCapabilityRow>[];
  stages?: readonly Readonly<McpStage>[];
}

export interface McpGuideLine {
  capability: McpCapability;
  state: McpStatementState;
  /** The state in words, as shown. */
  label: string;
  /** The whole line as shown: capability, label and, for an observed run, where and against what. */
  text: string;
}

export interface McpHostReport {
  /** The state and label of the endpoint's primary capability: the label beside the host's name. */
  state: McpStatementState;
  label: string;
  lines: readonly McpGuideLine[];
}

export function mcpHostReport(
  hostId: string,
  endpoint: McpEndpoint,
  now: McpClock,
  record?: McpGuideRecord,
): McpHostReport;
