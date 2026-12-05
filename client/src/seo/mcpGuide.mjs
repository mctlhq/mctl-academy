/**
 * Shared facts for the public MCP guide (/mcp-guide) and the home page's
 * "Connect via MCP" section. Plain .mjs and pure, like courseMeta.mjs, so the
 * server renders the same head tags and no-JavaScript text the client shows.
 *
 * Nothing here claims the endpoint is live: availability comes from the
 * server at runtime (GET /api/mcp-status). Host compatibility is data, and a
 * host is "verified" only after an observed run is recorded in
 * docs/mcp-public-launch.md; the default for every host is "unverified".
 */
import { SITE_ORIGIN, pageTitle } from "./courseMeta.mjs";

export const MCP_GUIDE_PATH = "/mcp-guide";
export const MCP_URL = `${SITE_ORIGIN}/mcp`;
export const MCP_STATUS_PATH = "/api/mcp-status";
export const MCP_ME_URL = `${SITE_ORIGIN}/mcp/me`;

export const MCP_GUIDE_DESCRIPTION =
  "Connect MCTL Academy to an AI assistant over MCP: the course catalog with no sign-in, or your own progress after you sign in and approve the app.";

export function mcpGuideHeadMeta() {
  return {
    title: pageTitle("Connect via MCP"),
    description: MCP_GUIDE_DESCRIPTION,
    canonicalUrl: `${SITE_ORIGIN}${MCP_GUIDE_PATH}`,
  };
}

/** Exactly the tools server/academy/mcp.mjs registers (a test keeps them equal). */
export const MCP_TOOLS = Object.freeze([
  {
    name: "academy_catalog",
    args: "{}",
    returns: "Every course: id, title, summary, availability, published question count.",
  },
  {
    name: "academy_course",
    args: '{ "courseId": "<id from academy_catalog>" }',
    returns:
      "One course: its domains with weights and published question counts, and the mock exam size and time limit.",
  },
]);

/** The tool /mcp/me adds to the two public ones (server/academy/progress-tool.mjs). */
export const MCP_PERSONAL_TOOL = Object.freeze({
  name: "academy_get_progress",
  args: '{ "courseId": "<id from academy_catalog>" }',
  returns:
    "Your counts in one course, overall and per domain: attempted, correct, open mistakes and unseen. Assistants that support MCP Apps also draw them as a card in the chat.",
});

/** Same status rule as MCP_HOSTS; the evidence line is `verified: personal-<id>`. */
export const MCP_PERSONAL_HOSTS = Object.freeze([
  {
    id: "claude",
    name: "Claude",
    status: "verified",
    steps: [
      "Open Settings, then Connectors, and choose Add custom connector.",
      "Paste the personal server URL and leave the OAuth Client ID and secret fields empty.",
      "Choose Connect, sign in to Academy with the account whose progress you want, and approve the app.",
      'In a chat ask: "Show my progress in AI CloudOps Engineer."',
    ],
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    status: "verified",
    steps: [
      "Open Plugins (or Settings, then Apps), and enable developer mode if your plan requires it.",
      "Add a custom MCP server, paste the personal server URL and keep Authentication set to OAuth. Do not enter a client ID or secret.",
      "Choose Connect, sign in to Academy with the account whose progress you want, then choose Allow at the bottom of the Academy page.",
      'In a chat ask: "Show my progress in AI CloudOps Engineer."',
    ],
  },
]);

/** What the personal endpoint can and cannot do, in the words of PRIVACY.md. */
export const MCP_PERSONAL_FACTS = Object.freeze([
  "Read-only counts of your own progress, for one course at a time. Only attempts saved to your account are counted.",
  "It cannot read your answers, the questions, your e-mail address, your name or any account id.",
  "Each app needs your approval. Disconnect it at any time under Connected apps in your account menu.",
]);

/** What the public endpoint never returns or accepts. */
export const MCP_NEVER = Object.freeze([
  "Question text, answer options, correct answers or explanations.",
  "Anything about a learner: accounts, attempts, mistakes or progress.",
  "Writes of any kind: both tools are read-only.",
]);

/**
 * Host matrix. status: "verified" only with an observed run recorded in
 * docs/mcp-public-launch.md (client name, version, date); otherwise
 * "unverified". The steps are generic "add a custom MCP server by URL" flows
 * and may differ between host versions.
 */
export const MCP_HOSTS = Object.freeze([
  {
    id: "chatgpt",
    name: "ChatGPT",
    status: "verified",
    steps: [
      "Open Settings, then Apps (or Connectors), and enable developer mode if your plan requires it.",
      "Choose Add custom MCP server (or create a custom app) and paste the server URL below.",
      'Set Authentication to "No authentication". The default is OAuth and fails with "Couldn\'t discover OAuth settings" because this server has no sign-in.',
      'Tick the risk acknowledgement, create it, then ask: "List the MCTL Academy courses."',
    ],
  },
  {
    id: "claude",
    name: "Claude",
    status: "verified",
    steps: [
      "Open Settings, then Connectors, and choose Add custom connector.",
      "Paste the server URL below and add it. No sign-in step is needed.",
      'Enable the connector in a chat and ask: "List the MCTL Academy courses."',
    ],
  },
  {
    id: "cursor",
    name: "Cursor",
    status: "verified",
    steps: [
      "Open Settings, then MCP, and choose Add new MCP server (this edits mcp.json).",
      "Add the JSON below, save, and confirm the server shows two tools.",
      'In the agent chat ask: "Use mctl-academy to list the courses."',
    ],
    snippet: `{\n  "mcpServers": {\n    "mctl-academy": { "url": "${MCP_URL}" }\n  }\n}`,
  },
]);

/** The one client run CI can prove: the official SDK, over the real router. */
export const MCP_SDK_EVIDENCE =
  "The official MCP TypeScript SDK client completes initialize, tools/list and tools/call against this endpoint in the project's test suite.";

export const MCP_SAMPLE_CALL = `curl -s ${MCP_URL} \\
  -H 'content-type: application/json' \\
  -H 'accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"academy_catalog","arguments":{}}}'`;
