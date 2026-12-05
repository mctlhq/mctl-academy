# MCP Apps view of the public catalogue (issue #704)

Status: implemented behind `ACADEMY_MCP_APPS` (default off). Write the value
quoted in YAML (`"on"`); anything else is off. `ACADEMY_MCP_APPS=on` without
`ACADEMY_MCP=on` refuses to boot.

## What it is

| Item | Value |
| --- | --- |
| Resource | `ui://academy/v1/app.html`, `text/html;profile=mcp-app` (`v1` is the tool/view contract) |
| Source | `server/academy/catalog-widget.html`, hand-written, shipped as is |
| Linked tools | `academy_catalog`, `academy_course` on anonymous `/mcp` only |
| CSP metadata | empty `connectDomains` and `resourceDomains` |
| Spec revision of the bridge | MCP Apps (SEP-1865) `2026-01-26` |
| Size | 15.7 KB raw, 4.7 KB gzip; test budget 32 KiB / 10 KiB |
| Protocol eras | 2025-11-25 and older (v1 SDK), 2026-07-28 (v2 SDK) |

No extension capability and no client capability negotiation: the endpoint is
stateless, so the capabilities a client sent at `initialize` are not available
on its later requests. A host without MCP Apps ignores `_meta` and gets the same
text and structured content as with the flag off.

## Behaviour

- The card renders the tool result the host delivers. Until the learner
  navigates, a newer result replaces it; afterwards host notifications are
  ignored, so an echo of the view's own call cannot move the card.
- "View course" and "Back to catalog" need `hostCapabilities.serverTools`.
  Without it the list is read-only and says to ask the assistant.
- One `tools/call` per activation, no automatic retry, a course already read in
  the card is not requested again. This matters because anonymous `/mcp` allows
  60 requests per minute per client IP and hosts call from shared addresses. The
  limit is unchanged.
- If a remounted card receives no result, it offers "Show courses".
- A result that cannot be read exactly is an error, never an empty catalogue.
- "Open in Academy" only with `hostCapabilities.openLinks`, and only to
  `https://academy.mctl.ai/` or `/courses/<id>` with an id matching the course
  slug pattern.

## Verification

| Layer | Where |
| --- | --- |
| Server contract, both eras, guards, `/mcp/me` unchanged, size, no external reference | `tests/academy-mcp-apps.test.mjs` |
| View bridge and states, against a simulated host | `client/src/__tests__/catalogWidget.test.ts` |
| Running server | `node scripts/mcp-public-smoke.mjs <url> --apps on\|off --personal on\|off` |

Production runs with the personal endpoint on, so its smoke is
`--personal on`.

## Rollout

1. Release and deploy with the flag unset; smoke `--apps off --personal on`.
2. mctl-gitops PR: `ACADEMY_MCP_APPS: "on"`; smoke `--apps on --personal on`.
3. Read-only live check in Claude and ChatGPT: render, open a course, go back.
4. Roll back (set `"off"`) if a smoke fails, if a host's text answer breaks, if
   the card renders an error for a successful tool call, or if
   `[rate-limit] rejected POST /mcp` appears after the flag where it did not
   before. Missing navigation buttons in a host without `serverTools` is the
   designed degradation, not a rollback.

## Host matrix (A2, #705)

`NOT_RUN` until observed.

| Host / surface | Renders card | In-card tool call | Back | Text fallback |
| --- | --- | --- | --- | --- |
| ChatGPT | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Claude (claude.ai) | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Claude Code CLI | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Codex CLI | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Cursor | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Grok Chat Web | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Grok Bot | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| MCTL Workspace | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |

## OAuth re-consent cases (planning only)

A1 changes nothing in OAuth. These apply when a later change touches what a
grant covers.

| Case | Expectation |
| --- | --- |
| Existing read grant, tool `_meta` or resource added | Same scope, no new consent |
| Refresh after such a release | Succeeds with the same scope |
| A scope is added later | Old grant keeps only the old scope; step-up needs a new consent |
| Revoke in Connected apps, then reconnect | New consent; old tokens stay refused |
| Token presented to another resource | Refused |
