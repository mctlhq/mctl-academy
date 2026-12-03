# Public anonymous MCP launch (issue #683)

Status: LIVE since 2026-12-03 (release 0.1.111, `ACADEMY_MCP="on"`, `ACADEMY_MCP_AUTH="off"`).
Write both flag values quoted in YAML: unquoted `on` is read as boolean `true`, the app
requires the exact string `on`, and stays off (fail closed) otherwise.

## Host compatibility matrix

Only an observed run counts. Record it as a line `verified: <host id>` with
client name, version, date and what was observed. Until then a host is
"unverified" and the website says so.

| Host | Status | Evidence |
| --- | --- | --- |
| Official MCP TypeScript SDK client (pinned 1.32.2) | verified in CI | `tests/academy-mcp.test.mjs`: initialize, tools/list, tools/call |
| Claude Code CLI 2.1.335 | verified (live) | verified: claude-code. 2026-12-03, `claude -p` with a temporary `--strict-mcp-config` entry (`type: http`, no credentials): called `academy_catalog` and `academy_course`, returned `agentic-ai-builder`, 91 published questions, 4 domains; matches a direct curl call |
| Codex CLI 0.172.0 | verified (live) | verified: codex-cli. 2026-12-03, `codex exec` with `-c mcp_servers.academy.url=...` (no credentials): both tools completed, returned `agentic-ai-builder`, 91 |
| ChatGPT (custom MCP server, "Add custom MCP server" dialog) | verified (live) | verified: chatgpt. 2026-12-03, operator-observed (client version not shown in the UI; screenshots kept by the owner): server URL `https://academy.mctl.ai/mcp`, **Authentication: No authentication**. A chat called `academy_catalog` (7 courses, 315 published questions) and `academy_course` for `ai-infrastructure-engineer` (4 domains, mock exam 30 questions / 60 minutes); both match a direct call. Caveat: the dialog defaults to OAuth and then shows "Couldn't discover OAuth settings"; switching to No authentication is required |
| Claude (claude.ai custom connector) | unverified | not run: needs the account owner to add a custom connector in the web UI. The Claude Code CLI result above does not cover it |
| Cursor | unverified | not run: Cursor 3.32.10 is installed on the verifying machine but is a GUI-only app (no headless agent CLI), and adding the server edits the owner's `~/.cursor/mcp.json`. Needs an operator-observed run |

The two CLI rows prove the endpoint speaks Streamable HTTP to real third-party
clients without any credentials. They say nothing about the web connectors, so
the website cards for Claude and Cursor stay "Not yet verified".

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
  example. Host status is data in `client/src/seo/mcpGuide.mjs`.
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
