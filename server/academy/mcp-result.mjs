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
