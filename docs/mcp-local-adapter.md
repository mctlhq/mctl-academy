# Local MCP adapter (W1a)

An opt-in, anonymous, read-only MCP endpoint at `/mcp`, mounted only when
`ACADEMY_MCP=on`. With the flag unset the app is unchanged. It is for local and
synthetic use; external exposure, OAuth, personal tools and UI resources are
separate, later decisions and are not part of this change.

## Pins and protocol

- `@modelcontextprotocol/sdk` 1.32.2 (exact), `zod` 4.6.7 (exact, the SDK's
  peer dependency). Spec and SDK: <https://modelcontextprotocol.io/specification>
  and <https://github.com/modelcontextprotocol/typescript-sdk>.
- Transport: the SDK's `WebStandardStreamableHTTPServerTransport`, stateless
  (no `sessionIdGenerator`), JSON responses, one server and transport per
  request. It runs on the Web `Request`/`Response` API, so it works under Hono
  on Bun and Node alike. No SSE, no legacy fallback, no hand-rolled JSON-RPC.
- Revision: the newest the pinned SDK supports is `2025-11-25`
  (`LATEST_PROTOCOL_VERSION`). The 2026-07-28 revision named in the platform
  notes is not in any published SDK release at the time of writing; this
  adapter does not claim it. Revisit when the SDK ships it.
- Local evidence: `tests/academy-mcp.test.mjs` drives the official SDK client
  through initialize, tools/list and tools/call against the router.

## Surface

Tools: `academy_catalog({})` and `academy_course({courseId})`, both
`readOnlyHint: true`, `destructiveHint: false`. No resources, prompts or UI
metadata. Output is an allowlisted projection (course id, title, summary,
availability, published counts, domain id/title/weight/count, mock size and
time limit) built from `server/generated/`, never from `server/questions.mjs`.

## Guards

Exact path `/mcp` only (`/mcp/me` and other sub-paths are 404 here); POST only; any `Authorization` or `Cookie` header is refused; a foreign
`Origin` is refused; 60 requests per minute per client; 8 KiB body limit;
path-and-status-only logging. A missing or corrupt generated artefact is fatal
at boot when the flag is on, and never read when it is off.

## Generated files

`scripts/build-content-bundle.mjs` writes `server/generated/` (git-ignored):
byte copies of the web bundle and catalogue plus `manifest.json` with SHA-256
hashes. The Docker runner copies it, outside `client/dist`.
`shared/progress.mjs` holds the pure progress projection used by both
`client/src/services/progressStore.ts` and the server.
