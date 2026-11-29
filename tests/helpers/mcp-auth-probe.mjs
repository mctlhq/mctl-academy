// Paths whose behaviour must not change because of ACADEMY_MCP_AUTH, and the
// statuses recorded on base 929b216 (before the flag existed). The
// /api/auth/* paths are compared with a control path instead of a literal:
// better-auth's answer for an unknown path depends on the database in use.
export const PROBE_PATHS = [
  "/mcp",
  "/mcp/me",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-protected-resource/mcp/me",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/api/auth",
  "/.well-known/openid-configuration",
  "/api/auth/oauth2/authorize",
  "/api/auth/oauth2/token",
  "/api/auth/oauth2/register",
  "/api/auth/.well-known/oauth-authorization-server",
];

const OTHER = Object.fromEntries(PROBE_PATHS.filter((p) => !p.startsWith("/api/auth/")).map((p) => [p, 404]));

/** Statuses on base 929b216 for GET and POST, ACADEMY_MCP unset. */
export const BASE_STATUS_MCP_OFF = {
  GET: OTHER,
  POST: OTHER,
};

/** Same, with ACADEMY_MCP=on (only /mcp and /mcp/me reach the adapter). */
export const BASE_STATUS_MCP_ON = {
  GET: { ...OTHER, "/mcp": 405, "/mcp/me": 405 },
  POST: { ...OTHER, "/mcp": 406, "/mcp/me": 406 },
};

/**
 * ACADEMY_MCP=on and ACADEMY_MCP_AUTH=on: /mcp/me is the personal router (401
 * without a token, GET 405), and the PRM and the RFC 8414 AS metadata are
 * served (GET only). Every other path keeps its ACADEMY_MCP=on status.
 */
export const BASE_STATUS_MCP_AUTH_ON = {
  GET: {
    ...BASE_STATUS_MCP_ON.GET,
    "/mcp/me": 405,
    "/.well-known/oauth-protected-resource/mcp/me": 200,
    "/.well-known/oauth-authorization-server/api/auth": 200,
  },
  POST: { ...BASE_STATUS_MCP_ON.POST, "/mcp/me": 401 },
};

const CONTROL = "/api/auth/oauth2/__control__";

export async function probe(app, expected) {
  const results = [];
  for (const method of ["GET", "POST"]) {
    const init = (m) => ({
      method: m,
      headers: { "content-type": "application/json" },
      body: m === "POST" ? "{}" : undefined,
    });
    const control = (await app.request(CONTROL, init(method))).status;
    for (const path of PROBE_PATHS) {
      const status = (await app.request(path, init(method))).status;
      results.push({ method, path, status, control, expected: expected[method][path] });
    }
  }
  return results;
}

export function assertProbe(assert, results) {
  for (const { method, path, status, control, expected } of results) {
    if (expected !== undefined) assert.equal(status, expected, `${method} ${path}`);
    else {
      assert.ok(status >= 400, `${method} ${path} must not succeed`);
      assert.equal(status, control, `${method} ${path} must behave like an unknown /api/auth path`);
    }
  }
}
