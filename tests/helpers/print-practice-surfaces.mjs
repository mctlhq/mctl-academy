// Prints, as JSON, what a client sees of the authorization server before it holds a grant: the RFC 8414 AS
// metadata, the protected resource metadata and the 401 challenge of /mcp/me, each as status, the headers that
// matter and the exact body text. Started by tests/academy-mcp-auth-practice.test.mjs in the environment it is
// given, once with the practice-scope latch and once without.
const { app } = await import("../../server/app.mjs");

/** @param {Response} res */
async function capture(res) {
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    cacheControl: res.headers.get("cache-control"),
    wwwAuthenticate: res.headers.get("www-authenticate"),
    body: await res.text(),
  };
}

const out = {
  as: await capture(await app.request("/.well-known/oauth-authorization-server/api/auth")),
  prm: await capture(await app.request("/.well-known/oauth-protected-resource/mcp/me")),
  challenge: await capture(
    await app.request("/mcp/me", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  ),
};
// One marked line: the boot itself writes to stdout too.
process.stdout.write(`\nSURFACES ${JSON.stringify(out)}\n`);
process.exit(0);
