# MCP Apps view of the public catalogue (issue #704)

Status: implemented behind `ACADEMY_MCP_APPS` (default off). Write the value
quoted in YAML (`"on"`); anything else is off. `ACADEMY_MCP_APPS=on` without
`ACADEMY_MCP=on` refuses to boot.

## What it is

| Item | Value |
| --- | --- |
| Resource | `ui://academy/app/1.1.0` linked by both tools, `1.0.0` still served; `text/html;profile=mcp-app`; immutable, every byte change gets a new version |
| Source | `server/academy/catalog-widget.html`, hand-written, shipped as is; SHA-256 pinned per URI in the server test |
| Linked tools | `academy_catalog`, `academy_course` on anonymous `/mcp` only |
| CSP metadata | empty `connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains`; `prefersBorder` |
| Spec revision of the bridge | MCP Apps (SEP-1865) `2026-01-26` |
| Size | 16.3 KB raw, 4.8 KB gzip -9 (1 KB = 1,000 B); test budget 32 KiB / 10 KiB |
| Protocol eras | 2025-11-25 and older (v1 SDK), 2026-07-28 (v2 SDK) |

No extension capability and no client capability negotiation. In the legacy era
the endpoint is stateless, so capabilities sent at `initialize` are not
available later. In 2026-07-28 every request carries them and the spec says a
server should check; here `tools/list` is deliberately identical for every
client in both eras. Tool results are identical whether or not a client
advertised the Apps MIME type, and a host without MCP Apps ignores `_meta`.
The legacy era advertises `resources.listChanged: true` (SDK default), the
modern era `false`; the list never changes.

## Behaviour

- After a remount the card renders the result the host delivers, which is the
  originating tool's result: in-card navigation is not restored, and nothing is
  persisted.

- The card renders the tool result the host delivers. Until the learner
  navigates, a newer result replaces it; afterwards host notifications are
  ignored, so an echo of the view's own call cannot move the card.
- "View course" and "All courses" need `hostCapabilities.serverTools`.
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
4. Roll back (mctl-gitops PR setting `"off"`) if a smoke fails, if a host's text answer breaks, if
   the card renders an error for a successful tool call, or if
   `[rate-limit] rejected POST /mcp` appears after the flag where it did not
   before. Missing navigation buttons in a host without `serverTools` is the
   designed degradation, not a rollback.

## Host matrix

One matrix, in `docs/mcp-public-launch.md`. A2 (#705) fills it, and includes a
LEGAL, CONTENT-POLICY and SOURCES check of what the card shows.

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


## Why a hand-written bridge

`@modelcontextprotocol/ext-apps` 2.0.4 `app-with-deps.js` is 541,828 B raw,
about 129 KB gzip; the whole view is about 16 KB raw, 5 KB gzip. The bridge
follows the one already live on `/mcp/me`, adds `tools/call`, and was checked in
a headless browser against the official `AppBridge` (above).

## Reference host validation (2026-12-05)

Local, headless Chromium, against the official `AppBridge` of
`@modelcontextprotocol/ext-apps` 2.0.4 with a v2 `Client` forwarding
`tools/call` to this router on localhost, in both protocol eras (32 checks
each). The view was loaded unmodified from `resources/read` into a
`sandbox="allow-scripts"` iframe under a CSP derived from `_meta.ui.csp`
(`connect-src 'none'`). The first run found one defect (a refused
`ui/open-link` returning `isError` was ignored), fixed here; all checks pass
since. No schema validation error, no CSP violation, no request from the
iframe; a mutated view that fetches turned the CSP check red. `AppBridge` does
not echo `tool-result` after an app-initiated call. The harness is not part of
the repository. Not covered: the double-iframe proxy of web hosts, any
commercial host, and the two timeouts (unit-tested only).

```
view  ui/initialize {protocolVersion:"2026-01-26", appCapabilities}
host  result {hostCapabilities:{serverTools, openLinks}, hostContext}
view  ui/notifications/initialized
host  ui/notifications/tool-input, ui/notifications/tool-result
view  tools/call {name:"academy_course", arguments:{courseId}}
host  result {content, structuredContent}
view  ui/open-link {url}
host  host-context-changed, ping, ui/resource-teardown
```

## Reference host validation: personal dashboard (issue #706, 2026-12-05)

`ui://academy/dashboard/1.0.0` (SHA-256 `ba80fc5a...a01f59`), behind
`ACADEMY_MCP_DASHBOARD`; see [`mcp-personal-dashboard.md`](mcp-personal-dashboard.md).
Same method as above: headless Chromium, the official `AppBridge` of
`@modelcontextprotocol/ext-apps` 2.0.4 with a v2 `Client` forwarding
`tools/call` to the personal router on localhost (real course catalogue,
synthetic verifier and attempt reader, no real token), both protocol eras, 42
checks each, all passing. The view was loaded unmodified from `resources/read`
into a `sandbox="allow-scripts"` iframe under a CSP derived from `_meta.ui.csp`
(`connect-src 'none'`).

Covered: handshake and schemas; no tool call on mount; figures and
recommendation equal to the shared projection; Refresh, All courses and Load
progress (7 courses, one call in flight, catalogue order); no `tool-result` echo
after an app-initiated call; a refused call (429) stops the batch, leaves no
number and is not retried; a refused bearer (401) on the next call shows an
error with no number; links, including both refusal forms; theme, size, ping,
teardown; no `serverTools`; stripped `_meta` with and without tool input;
remount without a result. No schema validation error, no CSP violation, no
request from the iframe; a mutated view that fetches turned the CSP check red.
The harness is not part of the repository. Not covered: the double-iframe proxy
of web hosts, any commercial host, and the two timeouts (unit-tested only).

## Catalogue version 1.1.0: the MCTL palette

`ui://academy/app/1.1.0` (`server/academy/catalog-branded-widget.html`, SHA-256
pinned in `tests/academy-mcp-apps.test.mjs`) is linked by `academy_catalog` and
`academy_course` instead of `1.0.0`; `1.0.0` stays served unchanged for hosts
that cached the earlier tool list. It sends the same messages and requests as
`1.0.0` and draws the same nodes, restyled: the MCTL palette as the fallback,
the host's standard style variables (`--color-text-*`, `--color-background-*`,
`--color-border-primary`, `--border-radius-*`, `--font-*`) taking precedence,
a bar for each domain's weight and the primary actions in the card's own
accent. For a host that shows the card at a fixed height it keeps a thin
scrollbar in view and a "Scroll for more" fade at the bottom until the end is
reached, since overlay scrollbars hide that the card is cut off. The site's home page frames this version (`/app-frame/catalog/1.1.0`)
and hands it the page's palette, but no font: web fonts do not load under the
frame's `default-src 'none'`. A link to the page the frame is on (Open
Academy on the home page) scrolls to the course list instead of a no-op push.

Reference host: `NOT_RUN`. CI runs every case of
`client/src/__tests__/catalogWidget.test.ts` against both versions. ChatGPT and
Claude have not been observed with this version; as with the dashboard, a
connector may keep rendering `1.0.0` until its tool list is refreshed.

## Dashboard version 1.0.1: hosts that do not answer

`ui://academy/dashboard/1.0.1` (SHA-256 `65cadfc3...a5c2cf`), linked instead of
`1.0.0` with `ACADEMY_MCP_DASHBOARD` on and the study plan off; `1.0.0` stays
served unchanged. It gives up on `ui/open-link` after 3 s and shows the address
as selectable text, and on `tools/call` after 10 s and asks the learner to ask
the assistant; see
[`mcp-personal-dashboard.md`](mcp-personal-dashboard.md#version-101-hosts-that-do-not-answer).
Reference host: `NOT_RUN`. CI covers it with a simulated host
(`client/src/__tests__/dashboardFallbackWidget.test.ts`): for a host that
answers, the same card and the same requests as `1.0.0`; for one that declares
the capabilities and never answers, the fallbacks.

## Dashboard version 1.0.2: hosts that cut the card off

`ui://academy/dashboard/1.0.2` (SHA-256 `d19efea9...21f9dc78`), linked instead of
`1.0.1` with `ACADEMY_MCP_DASHBOARD` on and the study plan off; `1.0.0` and
`1.0.1` stay served unchanged. On a course it puts the row of actions right
under the headline, for a host that shows the card at a fixed height and cuts
off its end (Grok on Android); see
[`mcp-personal-dashboard.md`](mcp-personal-dashboard.md#version-102-hosts-that-cut-the-card-off).
Reference host: `NOT_RUN`. CI: the same requests and the same nodes as `1.0.1`
in every scenario, and the order of a course screen
(`client/src/__tests__/dashboardFallbackWidget.test.ts`).

### Observed on commercial hosts: Android, 2026-12-06

This is a manual observation on production, not a reference-host run: no schema
validation, no CSP check, no harness. Same learner account on all three hosts,
course `agentic-ai-builder`, release 0.1.139 with the study plan off, so the
tool linked `1.0.2`.

| Host (Android app) | Card | Refresh | Open progress in Academy |
| --- | --- | --- | --- |
| ChatGPT | rendered, actions under the headline | card shows Loading, then the same figures, no new assistant message | host asks "Check this link is safe", then opens `https://academy.mctl.ai/dashboard?course=agentic-ai-builder` |
| Claude | rendered, actions under the headline | as ChatGPT | host asks "Open this website?", then opens the same page |
| Grok | rendered; the title is the slug `agentic-ai-builder` because the host drops `_meta` | as ChatGPT | opens the same page in the browser without a prompt |

All three cards and the opened page showed the same figures: 73 %, 66 of 90
solved, 3 open mistakes, 96 % accuracy on latest attempts. The server log shows
`resources/read` of `ui://academy/dashboard/1.0.2` from each of the three hosts.

ChatGPT and Grok had cached the earlier tool list and template URI and kept
rendering the older view until the connector was refreshed by hand: ChatGPT
"Refresh tools" in the app settings, Grok "Reauthenticate" in its connected
apps. A new view version therefore reaches these hosts only after that step.
Claude was reconnected too, because its connector was signed in to a different
Academy account and showed that account's 0 %.

Not observed: All courses, Review mistakes, the study-plan view `1.1.1`,
refusal and timeout paths, iOS, desktop and web clients.

## Reference host validation: dashboard with study plan (issue #712)

`ui://academy/dashboard/1.1.0` (SHA-256 `89c2af95...2d6e6a`), behind
`ACADEMY_MCP_STUDY_PLAN` together with `ACADEMY_MCP_DASHBOARD`; see
[`mcp-personal-dashboard.md`](mcp-personal-dashboard.md#study-plan-on-the-card-issue-712).

`ui://academy/dashboard/1.1.1` (SHA-256 `87aee012...169fe2b`) is the one the tool
links: `1.0.2` with the plan section. CI checks that without a plan it renders
and sends what `1.0.2` does, that the `1.0.1` timeout cases and the plan cases
hold for it, and that the actions of a course come first.

Reference host: `NOT_RUN`. The harness of the runs above is not part of the
repository and was not run for this version, and no commercial host was
observed. What CI covers instead is a simulated host
(`client/src/__tests__/dashboardPlanWidget.test.ts`): the same messages as to
`1.0.0` give the same card and the same requests when no plan is sent, and the
plan, its links and its unreadable forms are drawn as described. The server test
checks the document's digest, size budget, CSP metadata and forbidden
constructs. None of that validates a schema with the official `AppBridge`, runs
a sandboxed iframe or has a browser enforce the CSP.

## Rate limit

Anonymous `/mcp` stays at 60 requests per minute per client IP, and hosted
assistants share a few egress addresses (see #725). A card costs one
`resources/read` per mount plus one `tools/call` per course not yet read; a
legacy-era host that opens a session per call spends three POSTs for it. A
refused or failed call shows "the service may be busy" with a manual retry and
nothing automatic.

## Open points (owner)

- Remount: in-card navigation is not restored. The agreed amendment restores it
  only where a host supplies a stable per-card namespace; MCP Apps 2026-01-26
  defines no such field, so the originating result is rendered.
- Whether 60/min suffices behind shared egress is not yet measured: single-user
  in-card calls in ChatGPT and claude.ai (2026-12-05) hit no limit, which says
  nothing about concurrent users.
