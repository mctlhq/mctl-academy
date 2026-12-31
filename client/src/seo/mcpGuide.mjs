/**
 * Shared facts for the public MCP guide (/mcp-guide) and the home page's
 * "Connect via MCP" section. Plain .mjs and pure, like courseMeta.mjs, so the
 * server renders the same head tags and no-JavaScript text the client shows.
 *
 * Nothing here claims the endpoint is live: availability comes from the
 * server at runtime (GET /api/mcp-status). Nor is any host compatibility
 * written here: what the guide says about a host is read from the capability
 * record (mcpCapabilities.mjs) by mcpHostReport() below, for the clock of the
 * page being rendered. No clock is read in this module.
 */
import { SITE_ORIGIN, pageTitle } from "./courseMeta.mjs";
import { MCP_CAPABILITY_ROWS, MCP_STAGES, STALENESS_DAYS, capabilityStatement } from "./mcpCapabilities.mjs";

export const MCP_GUIDE_PATH = "/mcp-guide";
export const MCP_URL = `${SITE_ORIGIN}/mcp`;
export const MCP_STATUS_PATH = "/api/mcp-status";
export const MCP_ME_URL = `${SITE_ORIGIN}/mcp/me`;

/** The public server's page in Glama's connector directory. */
export const MCP_GLAMA_URL = "https://glama.ai/mcp/connectors/io.github.mctlhq/mctl-academy-catalog";

export const MCP_GUIDE_DESCRIPTION =
  "Connect MCTL Academy to an AI assistant over MCP: the course catalog with no sign-in, or your own progress and practice sessions after you sign in and approve the app.";

/** Home-page connect card. Practice in chat is live on /mcp/me; mock exams stay on the site. */
export const MCP_CONNECT_LEAD =
  "Ask ChatGPT, Claude, Cursor or Grok about the courses, or about your own progress. With a personal connection you can practise in chat. Mock exams stay on this site. The public endpoint is read-only for the catalog and domains.";

/** Catalog MCP App on the home page: the card itself stays read-only. */
export const MCP_APP_CHAT_NOTE =
  "The catalog card is read-only. Practice in chat needs a personal connection in ChatGPT, Claude, Cursor or Grok; mock exams stay on this site.";

/** Footer line on /mcp-guide. */
export const MCP_GUIDE_SCOPE =
  "The public endpoint is read-only for the catalog and domains. With a personal connection, ChatGPT, Claude, Cursor and Grok can run practice sessions in chat. Mock exams stay on the website.";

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

/**
 * The hosts with setup steps for the personal endpoint. `id` is the client id
 * of the capability record's rows; what was observed in the host is read from
 * those rows (mcpHostReport), never set here.
 */
export const MCP_PERSONAL_HOSTS = Object.freeze([
  {
    id: "claude",
    name: "Claude",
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
    steps: [
      "Open Plugins (or Settings, then Apps), and enable developer mode if your plan requires it.",
      "Add a custom MCP server, paste the personal server URL and keep Authentication set to OAuth. Do not enter a client ID or secret.",
      "Choose Connect, sign in to Academy with the account whose progress you want, then choose Allow at the bottom of the Academy page.",
      'In a chat ask: "Show my progress in AI CloudOps Engineer."',
    ],
  },
]);

/**
 * What the personal endpoint can and cannot do. The "cannot read" fact is the sentence
 * of PRIVACY.md and of the consent page (COPY_CANNOT_READ), word for word;
 * consentCopy.test.ts holds the three together.
 */
export const MCP_PERSONAL_FACTS = Object.freeze([
  "Read-only counts of your own progress, for one course at a time. Only attempts saved to your account are counted.",
  "With practice access, practice sessions in the app you connected: you answer course questions there, and each answer you choose counts in your progress.",
  "Except with practice access, it cannot read your answers or the questions. It can never read your e-mail address, your name or any account id.",
  "Each app needs your approval. Disconnect it at any time under Connected apps in your account menu.",
]);

/** What the public endpoint never returns or accepts. */
export const MCP_NEVER = Object.freeze([
  "Question text, answer options, correct answers or explanations.",
  "Anything about a learner: accounts, attempts, mistakes or progress.",
  "Writes of any kind: both tools are read-only.",
]);

/** The key the public server is given in a host's mcp.json, here and in Cursor's install link. */
export const MCP_SERVER_KEY = "mctl-academy";

/**
 * Cursor's one-click install link for the public endpoint, in the form its
 * docs give (cursor://anysphere.cursor-deeplink/mcp/install): `name` is the
 * mcp.json key and `config` that key's entry, as JSON, then base64, then
 * URL-encoded. The link only opens Cursor's own install prompt with that
 * entry; Cursor adds nothing until the user confirms there. It claims nothing
 * about the host: what was observed in Cursor is the capability record's.
 */
export const CURSOR_INSTALL_LINK =
  `cursor://anysphere.cursor-deeplink/mcp/install?name=${MCP_SERVER_KEY}` +
  `&config=${encodeURIComponent(btoa(JSON.stringify({ url: MCP_URL })))}`;

/**
 * The hosts with setup steps for the public endpoint, identified like
 * MCP_PERSONAL_HOSTS. The steps are generic "add a custom MCP server by URL"
 * flows and may differ between host versions. `installLink` is a host's own
 * one-click install link for the same entry as `snippet`.
 */
export const MCP_HOSTS = Object.freeze([
  {
    id: "chatgpt",
    name: "ChatGPT",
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
    steps: [
      "Open Settings, then Connectors, and choose Add custom connector.",
      "Paste the server URL below and add it. No sign-in step is needed.",
      'Enable the connector in a chat and ask: "List the MCTL Academy courses."',
    ],
  },
  {
    id: "cursor",
    name: "Cursor",
    steps: [
      "Open Settings, then MCP, and choose Add new MCP server (this edits mcp.json).",
      "Add the JSON below, save, and confirm the server shows two tools.",
      `In the agent chat ask: "Use ${MCP_SERVER_KEY} to list the courses."`,
    ],
    snippet: `{\n  "mcpServers": {\n    "${MCP_SERVER_KEY}": { "url": "${MCP_URL}" }\n  }\n}`,
    installLink: Object.freeze({
      href: CURSOR_INSTALL_LINK,
      text: "Add to Cursor",
      note: "opens Cursor's install prompt with the same entry, instead of editing mcp.json by hand.",
    }),
  },
]);

/** The one client run CI can prove: the official SDK, over the real router. */
export const MCP_SDK_EVIDENCE =
  "The official MCP TypeScript SDK client completes initialize, tools/list and tools/call against this endpoint in the project's test suite.";

export const MCP_SAMPLE_CALL = `curl -s ${MCP_URL} \\
  -H 'content-type: application/json' \\
  -H 'accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"academy_catalog","arguments":{}}}'`;

/**
 * What a host entry speaks about on each endpoint, in the order shown, whether
 * or not it was observed: a capability without a row reads as "Not run". The
 * first one is the endpoint's primary capability, and its statement is the
 * label beside the host's name.
 */
export const MCP_GUIDE_CAPABILITIES = Object.freeze({
  "/mcp": Object.freeze(["text", "card", "in_card_call", "card_back", "text_with_card", "remount"]),
  "/mcp/me": Object.freeze([
    "personal_connection",
    "card",
    "card_open_course",
    "card_load_progress",
    "card_matches_web",
    "text_with_card",
    "card_flag_off_fallback",
    "remount",
  ]),
});

/**
 * The name of each capability on a host entry. A name claims no more than its
 * docs column records, because a dated line is read as an observation of it:
 * "text_with_card" is a text answer while the server had the card feature on,
 * not one beside a card the host drew, and "card_matches_web" compared some
 * courses, not every course.
 */
export const MCP_CAPABILITY_NAMES = Object.freeze({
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
});

/** When the guide says "Verified", in words; both renderers show it above the host entries. */
export const MCP_VERIFIED_RULE = `A host, or one capability of it, is marked verified only when the run passed, was observed no more than ${STALENESS_DAYS} days ago, and every verification criterion of that endpoint is recorded as met. The label beside a host's name is for the first capability listed under it.`;

/**
 * The words for a statement of the record. A run that failed is "Unverified"
 * like a run under an unmet stage, and its line says that it did not pass. No
 * state is ever worded as "unsupported" or "working".
 */
const STATE_LABELS = Object.freeze({
  verified: "Verified",
  unverified: "Unverified",
  partial: "Partly observed",
  failed: "Unverified",
  not_run: "Not run",
});

function statementLabel({ state, observedAt }) {
  if (state === "not_rechecked") return `Observed on ${observedAt}, not rechecked`;
  const label = STATE_LABELS[state];
  if (!label) throw new Error(`MCP guide: no wording for the state "${state}"`);
  return label;
}

/** The record quotes the docs, which mark a path as code; a page shows the words alone. */
const surfaceName = (row) => row.surface.replaceAll("`", "");

/** Where and against what a run was observed. A missing version or release is said to be missing. */
function runDetail(row, state) {
  const version =
    row.clientVersion === null ? "client version not recorded" : `client version ${row.clientVersion}`;
  const release = row.serverRelease === null ? "release not recorded" : `release ${row.serverRelease}`;
  // A stale label already carries the day.
  const where = state === "not_rechecked" ? "In" : `Observed on ${row.observedAt} in`;
  let outcome = "";
  if (row.result === "fail") outcome = " The run did not pass.";
  else if (row.result === "partial" && state === "not_rechecked") outcome = " The run passed only in part.";
  return `${where} ${surfaceName(row)}; ${version}; ${release}.${outcome}`;
}

/**
 * When the primary capability has a line for more than one surface of a host,
 * the host's label is the first of these that any of them has, so that one
 * surface never speaks for a weaker one. A surface that was never run is
 * weaker than a verified one: the host is not "Verified" while one of its
 * surfaces was not observed.
 */
const WEAKEST_FIRST = Object.freeze([
  "failed",
  "partial",
  "not_rechecked",
  "unverified",
  "not_run",
  "verified",
]);

/**
 * What the guide says about one host on one endpoint at `now`: one line per
 * capability of MCP_GUIDE_CAPABILITIES (one per surface where the record has
 * several), and the label beside the host's name. The server's no-JavaScript
 * text (noscriptContent.mjs) and McpGuideView.vue both show exactly this.
 *
 * `now` is the caller's clock; capabilityStatement() throws without one. The
 * record is the shipped one unless a caller hands in another. A row of this
 * host with a capability the guide does not list throws: leaving it out would
 * shorten the page with nothing to show for it.
 */
export function mcpHostReport(
  hostId,
  endpoint,
  now,
  { rows = MCP_CAPABILITY_ROWS, stages = MCP_STAGES } = {},
) {
  const capabilities = MCP_GUIDE_CAPABILITIES[endpoint];
  if (!capabilities) throw new Error(`MCP guide: no capabilities listed for the endpoint ${endpoint}`);
  const own = rows.filter((row) => row.client === hostId && row.endpoint === endpoint);
  const unlisted = own.find((row) => !capabilities.includes(row.capability));
  if (unlisted) {
    throw new Error(
      `MCP guide: ${hostId} on ${endpoint} has a row for "${unlisted.capability}", which the guide does not list`,
    );
  }
  const lines = capabilities.flatMap((capability) => {
    const found = own.filter((row) => row.capability === capability);
    return (found.length > 0 ? found : [undefined]).map((row) => {
      const statement = capabilityStatement(row, now, stages);
      const label = statementLabel(statement);
      let detail = "";
      if (statement.state !== "not_run") detail = runDetail(row, statement.state);
      else if (found.length > 1) detail = `In ${surfaceName(row)}.`;
      const text = `${MCP_CAPABILITY_NAMES[capability]}: ${label}.${detail ? ` ${detail}` : ""}`;
      return Object.freeze({ capability, state: statement.state, label, text });
    });
  });
  const primary = lines.filter((line) => line.capability === capabilities[0]);
  const weakestFirst = WEAKEST_FIRST.flatMap((state) => primary.filter((line) => line.state === state));
  const { state, label } = weakestFirst[0] ?? primary[0];
  return Object.freeze({ state, label, lines: Object.freeze(lines) });
}
