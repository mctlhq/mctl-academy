/**
 * What every /llms.txt suite checks, whichever MCP endpoints its process
 * mounted: how the file is served, and what it says about each endpoint. A
 * mounted endpoint is advertised in full; an unmounted one leaves no trace.
 */
import assert from "node:assert/strict";
import {
  MCP_ME_URL,
  MCP_PERSONAL_FACTS,
  MCP_PERSONAL_TOOL,
  MCP_TOOLS,
  MCP_URL,
  mcpGuideHeadMeta,
} from "../../client/src/seo/mcpGuide.mjs";

/** Every URL in the text, in any case; one ends at whitespace or at the ")" closing a link. */
export const urlsIn = (text) => [...text.matchAll(/https?:\/\/[^\s)]+/gi)].map((m) => m[0]);

/** The lines a mounted endpoint is advertised with. */
const LINES = {
  catalog: [
    `Public MCP server URL: ${MCP_URL}`,
    ...MCP_TOOLS.map((tool) => `- ${tool.name}: ${tool.returns}`),
  ],
  personal: [
    `Personal MCP server URL: ${MCP_ME_URL}`,
    `- It adds ${MCP_PERSONAL_TOOL.name} after you sign in.`,
    ...MCP_PERSONAL_FACTS.map((fact) => `- ${fact}`),
  ],
};

const found = (text, strings) => strings.filter((s) => text.includes(s));

/** The public endpoint's address, with or without a scheme. */
const PUBLIC_ADDRESS = new RegExp(
  // Not followed by more path: the guide page's and the personal endpoint's
  // addresses both begin with this one.
  `${new URL(MCP_URL).host.replaceAll(".", "\\.")}${new URL(MCP_URL).pathname}(?![\\w/-])`,
  "i",
);

/** Anything that would tell a reader of an endpoint, wherever and however it is put. */
const TRACES = {
  catalog: (text) => [
    ...(text.match(PUBLIC_ADDRESS) ?? []),
    ...found(text, ["Public MCP server", ...MCP_TOOLS.map((tool) => tool.name)]),
  ],
  personal: (text) =>
    found(text, [
      "Personal MCP server",
      new URL(MCP_ME_URL).pathname,
      MCP_PERSONAL_TOOL.name,
      ...MCP_PERSONAL_FACTS,
    ]),
};

/**
 * @param {string} text the whole file
 * @param {{ catalog: boolean, personal: boolean }} mounted as GET /api/mcp-status reports it
 */
export function assertEndpoints(text, mounted) {
  const lines = text.split("\n");
  const state = JSON.stringify(mounted);
  for (const endpoint of ["catalog", "personal"]) {
    if (mounted[endpoint]) {
      for (const line of LINES[endpoint]) assert.ok(lines.includes(line), `${state}: no line "${line}"`);
    } else {
      assert.deepEqual(TRACES[endpoint](text), [], `${state}: the ${endpoint} endpoint is not mounted`);
    }
  }
  // The guide page exists in every state; its description offers both
  // connections, so it is there only when both are.
  const guide = mcpGuideHeadMeta();
  assert.ok(text.includes(`- [Connect via MCP](${guide.canonicalUrl})`), `${state}: no guide link`);
  assert.equal(
    text.includes(guide.description),
    mounted.catalog && mounted.personal,
    `${state}: the guide's description speaks of both connections`,
  );
}

/** How GET /llms.txt is answered, in every state. */
export function assertLlmsHeaders(res) {
  assert.equal(res.status, 200);
  // The exact value the route sets, not a pattern: a Content-Type left to
  // the runtime reads "text/plain;charset=UTF-8" on Node and is lost
  // altogether on Bun (see the route in server/app.mjs).
  assert.equal(res.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  // For assistants to fetch, not a search result.
  assert.equal(res.headers.get("x-robots-tag"), "noindex");
  // The body follows the running release's catalog and flags: a caching rule
  // is added on purpose, never by accident.
  assert.equal(res.headers.get("cache-control"), null);
}
