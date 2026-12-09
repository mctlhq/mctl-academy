/**
 * Shared result helpers for the MCP tools (anonymous /mcp and personal
 * /mcp/me). Kept in one place so both transports emit identical bytes.
 */

export const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

/**
 * A tool's annotations: read-only, plus `title`, the human-readable name some
 * directories read from the annotations rather than the tool itself (the
 * Claude Connectors Directory flags a tool without it). The same string as the
 * tool's own `title`, so a host shows one name whichever field it reads.
 *
 * @param {string} title
 */
export const readOnlyTool = (title) => ({ title, ...READ_ONLY });

export function ok(payload) {
  return {
    content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

export function typedError(code) {
  const payload = { error: { code } };
  return {
    isError: true,
    content: [{ type: /** @type {const} */ ("text"), text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}
