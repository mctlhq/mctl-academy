export const MCP_GUIDE_PATH: string;
export const MCP_URL: string;
export const MCP_STATUS_PATH: string;
export const MCP_GUIDE_DESCRIPTION: string;
export function mcpGuideHeadMeta(): { title: string; description: string; canonicalUrl: string };
export const MCP_TOOLS: readonly { name: string; args: string; returns: string }[];
export const MCP_ME_URL: string;
export const MCP_PERSONAL_TOOL: { name: string; args: string; returns: string };
export const MCP_PERSONAL_HOSTS: readonly {
  id: string;
  name: string;
  status: "verified" | "unverified";
  steps: readonly string[];
}[];
export const MCP_PERSONAL_FACTS: readonly string[];
export const MCP_NEVER: readonly string[];
export const MCP_HOSTS: readonly {
  id: string;
  name: string;
  status: "verified" | "unverified";
  steps: readonly string[];
  snippet?: string;
}[];
export const MCP_SDK_EVIDENCE: string;
export const MCP_SAMPLE_CALL: string;
