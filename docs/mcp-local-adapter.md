# Local MCP adapter (W1a)

An opt-in, anonymous, read-only MCP endpoint at `/mcp`, mounted only when
`ACADEMY_MCP=on`. With the flag unset the app is unchanged. It is for local and
synthetic use; external exposure, OAuth, personal tools and UI resources are
separate, later decisions and are not part of this change.

## Pins and protocol

- `@modelcontextprotocol/sdk` 1.32.2 and `@modelcontextprotocol/server` 2.4.0
  (both exact), `zod` 4.6.7 (exact, their shared dependency). The tests also pin
  `@modelcontextprotocol/client` 2.4.0. Spec and SDKs:
  <https://modelcontextprotocol.io/specification> and
  <https://github.com/modelcontextprotocol/typescript-sdk>.
- Both protocol eras are served on `/mcp` and `/mcp/me`
  (`server/academy/mcp-protocol.mjs`):
  - `2025-11-25` and older (`initialize` handshake): the v1 SDK's
    `WebStandardStreamableHTTPServerTransport`, stateless (no
    `sessionIdGenerator`), JSON responses. This wiring is unchanged by the
    addition of the newer revision.
  - `2026-07-28` (per-request `_meta` envelope, `server/discover`): the v2 SDK's
    `createMcpHandler` with `legacy: "reject"`. A request goes here when it
    claims that revision (envelope key or `MCP-Protocol-Version`) and the SDK's
    own `isLegacyRequest` agrees; a malformed or unsupported modern claim is
    refused there, never served as legacy. A request that claims nothing, junk
    included, is answered by the v1 wiring as before.
- One server per request in both eras, no sessions, no hand-rolled JSON-RPC.
  Responses are `application/json`. `subscriptions/listen` is refused
  (`maxSubscriptions: 0`) and no `listChanged` capability is advertised on the
  newer revision, so there is no long-lived stream, and none that could outlive a
  revoked token.
- The v1 SDK stays because it is the code current clients already run against.
  Moving the older revisions onto the v2 packages is a separate change.
- Local evidence: `tests/academy-mcp.test.mjs` drives the v1 SDK client against
  the router; `tests/academy-mcp-protocol.test.mjs` drives the v1 and v2 clients
  against both endpoints.

## Surface

Tools: `academy_catalog({})` and `academy_course({courseId})`, both
`readOnlyHint: true`, `destructiveHint: false`. No resources, prompts or UI
metadata. Output is an allowlisted projection (course id, title, summary,
availability, published counts, domain id/title/weight/count, mock size and
time limit) built from `server/generated/`, never from `server/questions.mjs`.

### Mock availability counts (flag `ACADEMY_MCP_MOCK_AVAILABILITY`, issue #710, A7-D6)

With `ACADEMY_MCP_MOCK_AVAILABILITY` exactly `on` (needs `ACADEMY_MCP`; default off) `academy_course` also
returns `mockAvailability`: `available`, `reason` (`null`, `deficit` or `quota_mismatch`), `questionCount`,
`timeLimitMinutes`, `discloseBankSize`, `bankSize`, `domains` (`domainId`, `title`, `need`, `eligible`) and
`deficits`. Counts only: no question text, id, option, key or source, so it is not a question-bank payload (A4 D3)
and needs no scope and no session tool. It is the same pure function the web start uses
(`server/academy/session/mock-policy.mjs`, `mockAvailability`), computed once at boot from the verified eligible
bundle; a mock block that cannot be read stops a flag-on boot. Nothing else of any tool, schema or description
changes, and with the flag off the answers are those of main byte for byte
(`tests/academy-mcp-mock-availability.test.mjs`). The personal `/mcp/me` serves the same tool and carries the
same field. It is not the MCP mock read shape (A8) and adds no MCP mutation.

## Guards

Exact path `/mcp` only (`/mcp/me` and other sub-paths are 404 here); POST only; any `Authorization` or `Cookie` header is refused; a foreign
`Origin` is refused; 60 requests per minute per client; 8 KiB body limit;
path-and-status-only logging. The guards run before the protocol revision is
looked at, and one rate limit covers both. A missing or corrupt generated artefact is fatal
at boot when the flag is on, and never read when it is off.

## Generated files

`scripts/build-content-bundle.mjs` writes `server/generated/` (git-ignored):
byte copies of the web bundle and catalogue plus `manifest.json` with SHA-256
hashes. The Docker runner copies it, outside `client/dist`.
`shared/progress.mjs` holds the pure progress projection used by both
`client/src/services/progressStore.ts` and the server.
