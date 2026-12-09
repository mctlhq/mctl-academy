# Public anonymous MCP launch (issue #683)

Status: LIVE since 2026-12-03 (release 0.1.111, `ACADEMY_MCP="on"`, `ACADEMY_MCP_AUTH="off"`).
Write both flag values quoted in YAML: unquoted `on` is read as boolean `true`, the app
requires the exact string `on`, and stays off (fail closed) otherwise.

## Host compatibility matrix

Only an observed run counts. Record it as a line `verified: <host id>` with
client name, version, date, server release and what was observed. Until then a
host is "unverified" here.

The website does not repeat this table's status. It words every host from the
capability record (`client/src/seo/mcpCapabilities.mjs`), which a test holds to
the matrices in the docs. A host, or one capability of it, reads as "Verified"
there only for a passing run observed no more than 90 days ago on an endpoint
whose verification criteria are all recorded as met. A run observed while they
are not reads as "Unverified" with its date, a partial one as "Partly
observed", a run past that age as "not rechecked" with its date, and anything
not observed as "Not run". "verified (live)" below says only that a live run
was observed; a live run that passed only in part or did not pass is recorded
with the same evidence line, under the status "partial (live)" or "failed (live)".

| Host | Status | Evidence |
| --- | --- | --- |
| Official MCP TypeScript SDK client (pinned 1.32.2) | verified in CI | `tests/academy-mcp.test.mjs`: initialize, tools/list, tools/call |
| Claude Code CLI 2.1.335 | verified (live) | verified: claude-code. 2026-12-03, `claude -p` with a temporary `--strict-mcp-config` entry (`type: http`, no credentials): called `academy_catalog` and `academy_course`, returned `agentic-ai-builder`, 91 published questions, 4 domains; matches a direct curl call |
| Codex CLI 0.172.0 | verified (live) | verified: codex-cli. 2026-12-03, `codex exec` with `-c mcp_servers.academy.url=...` (no credentials): both tools completed, returned `agentic-ai-builder`, 91 |
| ChatGPT (custom MCP server, "Add custom MCP server" dialog) | verified (live) | verified: chatgpt. 2026-12-03, operator-observed (client version not shown in the UI; screenshots kept by the owner): server URL `https://academy.mctl.ai/mcp`, **Authentication: No authentication**. A chat called `academy_catalog` (7 courses, 315 published questions) and `academy_course` for `ai-infrastructure-engineer` (4 domains, mock exam 30 questions / 60 minutes); both match a direct call. Caveat: the dialog defaults to OAuth and then shows "Couldn't discover OAuth settings"; switching to No authentication is required |
| Claude (claude.ai chat) | verified (live) | verified: claude. 2026-12-03, operator-observed (client version not shown; owner's screenshot): a claude.ai chat showed "Used academy" and answered from both tools: all 7 courses with counts 91/53/45/39/37/28/22 and, for `agentic-ai-builder`, 4 domains weighted 20/35/20/25 and a 30 question / 60 minute mock exam; all match a direct call. Caveat: the model itself said the server does not appear in the claude.ai plugin list although its tools worked in that session, so the run proves the endpoint works in a claude.ai session, not which exact connector UI path was used |
| Cursor 3.32.10 | verified (live) | verified: cursor. 2026-12-03, operator-observed (owner's screenshot): the Cursor chat reported one tool call and then two, and answered with all 7 courses and their exact published counts and the two-tool description, matching a direct call. Caveat: the tool-call detail panel was not expanded in the screenshot, and the same turns also did web searches/fetches, so the per-tool evidence is the matching data rather than a visible request log |
| Claude (personal endpoint `/mcp/me`) | verified (live) | verified: personal-claude. 2026-12-04, operator-observed (owner's screenshots) with two different Academy accounts: each connected through OAuth consent and `academy_get_progress` returned that account's own counts, matching its Progress page |
| ChatGPT (personal endpoint `/mcp/me`) | verified (live) | verified: personal-chatgpt. 2026-12-04, observed in the owner's desktop browser, driven by the agent with the owner's permission (ChatGPT web, Work mode; client version not shown), one Academy account: Connect on a custom app, Allow on the Academy consent page, redirect back to ChatGPT; `academy_get_progress` drew the progress card and the answer gave 37 questions, 7 attempted, 0 correct, 30 unseen, matching the counts recorded from that account's Progress page the same day. A phone attempt reached the consent page; no completed grant was observed from it |

The two CLI rows were run by the agent against the live URL and are
reproducible with the commands shown. The ChatGPT, Claude and Cursor rows are
operator-observed in each product's UI (screenshots kept by the owner); CI cannot
reproduce them, so a future client version may behave differently and the row
should then be re-run and re-dated.

### MCP Apps view of the catalogue (`ACADEMY_MCP_APPS`, issue #704)

The rows above are the text path. The card is a separate observation; see
`docs/mcp-apps-conformance.md`. `NOT_RUN` until observed.

| Host / surface | Renders card | In-card tool call | Back | Text answer with the flag on |
| --- | --- | --- | --- | --- |
| ChatGPT (web, Chat mode) | PASS | PASS | PASS | PASS |
| Claude (claude.ai) | PASS | PASS | PASS | PASS |
| Claude Code CLI 2.1.337 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Codex CLI 0.172.0 | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Cursor | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Grok Chat Web | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Grok Bot | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| MCTL Workspace | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |

Each observed line has one marker below with its day and server release, and a
cell observed on another run has one that also names its column.
`tests/mcp-capabilities.test.mjs` compares the markers with the capability
record (`client/src/seo/mcpCapabilities.mjs`). The ChatGPT text answer is the
one of the first observation below; the later run records none.

- `observed: ChatGPT (web, Chat mode). 2026-12-05, release 0.1.127`
- `observed: ChatGPT (web, Chat mode) / Text answer with the flag on. 2026-12-05, release 0.1.126`
- `observed: Claude (claude.ai). 2026-12-05, release 0.1.127`

#### Observations of 2026-12-05 (issue #705, release 0.1.126, flag on since 02:30Z)

- Production smoke `--apps on --personal on`: 28 checks passed, none failed.
- ChatGPT web, observed in the owner's browser, driven by the agent: two
  connected Academy apps each answered a catalogue question with 7 courses and
  315 published questions. What was drawn was a layout composed by ChatGPT
  (paraphrased course texts, differing between the two chats), not this view.
  Likely, not verified: the apps still hold tool metadata from before the flag.
  Refreshing an app is an account setting and was left to the owner.
- claude.ai: only the personal connector (`/mcp/me`, no view by design) was
  available to the chat, so the anonymous card could not be observed. On that
  connector a catalogue question was answered correctly in text and
  `academy_get_progress` drew the progress card.
- Claude Code 2.1.337, isolated config without credentials, local server:
  `claude mcp list` connected (`server/discover`, `tools/list`); no MCP Apps
  capability was advertised in that health check. No tool call (it needs a
  model session).
- Codex CLI 0.172.0, isolated config, local server, `app-server` client calls
  without a model turn: protocol `2025-06-18`, `tools/list` with the view URI,
  three tool calls with `structuredContent` matching the text block (unknown
  course `isError`), `resources/list` and `resources/read`. Nothing rendered.
- Cursor: `cursor-agent` is not installed and the IDE needs the user's profile.
  Grok CLI: none found; Grok surfaces need a signed-in account.

After the owner reconnected both products later the same day (release 0.1.127,
read-only, the owner's browser, driven by the agent, client versions not shown):

- ChatGPT web: one Academy plugin (`mctl academy`, anonymous: two tools) drew
  the catalogue card; "View course" opened a course inside the card and "All
  courses" returned to the list. This replaces the first ChatGPT observation
  above.
- claude.ai: the anonymous connector, displayed as "Mctl MCP" (its URL was not
  visible to the agent), drew the card; "View course" and "All courses" worked,
  and the text answer listed the 7 courses.
- Remount, "Open in Academy", transport errors in a host and screen readers were
  not run. ChatGPT had no personal (`/mcp/me`) plugin at this time, so the
  dashboard row for ChatGPT stays `NOT_RUN`.

#### Synthetic and local evidence

| Item | Result | Evidence |
| --- | --- | --- |
| SDK v1 1.32.2 (2025-11-25) and v2 2.4.0 (2026-07-28): list, calls, `resources/read`, identical results flag on and off | PASS | local server and read-only production probe; `tests/academy-mcp-apps.test.mjs` |
| Official `AppBridge` 2.0.4: render, in-card call, back, teardown, remount, transport error, CSP | PASS | `docs/mcp-apps-conformance.md` |
| Capability negotiation | none by design | `docs/mcp-apps-conformance.md` |
| In-card navigation without a model turn | PASS in the reference host only | same |
| Keyboard, headings, polite status, focus | PASS in jsdom only; no screen reader run | `client/src/__tests__/catalogWidget.test.ts` |
| Revocation refuses the next call; every way a grant can end | PASS in CI | `tests/academy-mcp-auth-bearer.test.mjs` T6, T7 |
| Refresh, refresh reuse, token for another resource | PASS in CI | same file T4, T8 |
| Revoke then connect again: new grant works, old tokens stay refused | PASS in CI | `tests/account-connections.test.mjs` T7, `tests/oauth-fence.test.mjs` F1, F2 |
| Read to write step-up and re-consent | NOT_RUN | no write scope exists and none was added; design in the A4 proposal (#707) |

Related: mctlhq/.github#376 and #426.

### Personal dashboard (`ACADEMY_MCP_DASHBOARD`, issue #706)

Activated on 2026-12-05 (#738, release 0.1.127, flag set on by
mctlhq/mctl-gitops#3255). The canonical results are in the
[live matrix](mcp-personal-dashboard.md#live-matrix). Observed on the personal
endpoint `/mcp/me`, read-only, in the owner's browser, driven by the agent:

- claude.ai (release 0.1.127, #740): the card rendered, "Read progress for all
  7 available courses" ran from inside it, and one course matched the web
  Progress page of the same account. Opening another course was `PARTIAL`
  then; on 2026-12-09 (release 0.1.147) it opened Physical AI from the course
  list inside the card (see the dashboard's live matrix).
- ChatGPT web, Chat mode (release 0.1.128, #744): after the owner added a
  personal plugin, the card rendered, switched to another course, loaded all 7
  courses and ran "Refresh"; two courses were compared with web Progress. This
  supersedes the observation above that ChatGPT had no personal plugin.
- Text answer with the flag on, behaviour after flag off and the other hosts:
  `NOT_RUN`.

## Edge evidence recorded at launch (2026-12-03)

- A request carrying any client-supplied `CF-Connecting-IP` (public, private,
  IPv6, `unknown`) is answered by Cloudflare itself: `403`, `text/plain`,
  `error code: 1000`, with none of the app's security headers. Control: the
  same header gets the same answer on other Cloudflare-proxied hosts, and the
  same request without the header returns `200`. So a forged value never
  reaches the app through the edge.
- The genuine header does reach the app: the limiter logged
  `rejected POST /mcp: a per-IP bucket exceeded 60 requests per 60000ms` (a
  per-IP bucket, not the shared `no-ip` one) and never logged
  `no cf-connecting-ip header`.
- Direct HTTPS to the origin load balancer fails the TLS handshake
  (Authenticated Origin Pulls); plain HTTP only redirects. Known residual: a
  pod inside the cluster can present its own PROXY header (gitops#1138).

## What this change does

- `/` explains what the Academy is, the problem it solves, who it is for, what
  it does not offer, and carries a "Connect via MCP" section; course figures
  come from the generated catalog, never from literals.
- `/mcp-guide` (indexable, in the sitemap, linked from the main navigation)
  holds the URL, the two tools, what is never returned, host steps and a curl
  example. Host steps are data in `client/src/seo/mcpGuide.mjs`; what the page
  says about each host comes from `client/src/seo/mcpCapabilities.mjs`.
- `GET /api/mcp-status` reports `{ catalog, personal }` from the same flags
  that mount the routes, so the pages say "live" or "not enabled" truthfully
  and without spending the caller's `/mcp` rate quota. A failed read is shown
  as "could not be read", never as "off".
- The anonymous `/mcp` router now answers only the exact path `/mcp` (and
  `/mcp/`). Before, with `ACADEMY_MCP=on` and `ACADEMY_MCP_AUTH=off`, its
  catch-all also answered `/mcp/me` and any sub-path with the catalog tools.
  With the personal router off, `/mcp/me` is now a plain 404.
- No security control was loosened: credentials, Origin, Host, body size and
  rate limit guards are unchanged.

## Exact configuration for launch (not applied by this PR)

| Variable | Value |
| --- | --- |
| `ACADEMY_MCP` | `on` |
| `ACADEMY_MCP_AUTH` | `off` (or unset; anything but `on` is off) |
| `PUBLIC_BASE_URL` | already set to `https://academy.mctl.ai`; without it the Host guard fails closed to loopback |

Colon-free scalars only, per CLAUDE.md. No ingress change is required: `/mcp`
is the same host and the app owns the path. Verify before the flip that the
ingress forwards `CF-Connecting-IP`: the limiter keys on it, and without it
every caller shares one bucket of 60 requests per minute (the app logs
`no cf-connecting-ip header`).

## Preflight (read-only, before the GO flip)

1. The release containing this PR is live and verified by config digest.
2. `GET /api/mcp-status` returns `{"catalog":false,"personal":false}` and
   `/mcp` is 404 (baseline).
3. `server/generated/manifest.json` is present in the image; with the flag on a
   missing or corrupt artefact is fatal at boot (fail closed, rollback below).
4. Zero PII: the endpoint touches no database; the smoke below reads none.

## Post-flip verification

`node scripts/mcp-public-smoke.mjs https://academy.mctl.ai` must exit 0. It
runs the official SDK client with no credentials (initialize, tools/list,
tools/call for both tools), checks the output carries no answer or learner
fields (it checks exact keys, not text), and checks that `/mcp/me` (also `/mcp/me/`, `/mcp//me`, `/mcp/x`, GET and POST), the OAuth well-known paths and
`/oauth/consent` stay 404, GET is 405, an `Authorization` header is 400 and a
foreign `Origin` is 403. An unreachable server fails it.
Then confirm `GET /api/mcp-status` is `{"catalog":true,"personal":false}` and
the `academy_runtime` boot log line shows `mcp_on:1,mcp_auth_on:0`.

## Monitoring

Watch `api_response` log lines for path `/mcp`: 429 (abuse or a collapsed rate
bucket), 413, 403 `origin_not_allowed`, 400 `credentials_not_accepted`, and
any 5xx. Params are never logged. Alert on a sustained 429 share and on any 5xx.

## Rollback

The flag lives in the academy service values (mctl-gitops, rendered by `mctl_deploy_service`); a change there is a gitops PR or a service re-deploy, not a pod edit. Set `ACADEMY_MCP` back to `off` (or remove it) and redeploy the same image:
`/mcp` returns 404 and `/api/mcp-status` reports `catalog:false`; the pages
keep working and say "not enabled yet". No data migration is involved, so
nothing needs undoing. Image rollback is the previous tag if the page itself
must go.

## Out of scope and still off

`/mcp/me`, OAuth routes, client registration, the personal pilot and PRs #682,
#666, #674, #675 are untouched. `ACADEMY_MCP_AUTH` stays off.

## Owner GO required

1. Merge of the implementation PR (and the release PR it triggers).
2. A separate GO to set `ACADEMY_MCP=on` in production, after the preflight.
