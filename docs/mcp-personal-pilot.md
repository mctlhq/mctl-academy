# Personal MCP (`/mcp/me`): private-beta pilot kit

Refs epic #634, stage W1b. This page is the operator's kit for a **private beta of
the personal endpoint** `https://academy.mctl.ai/mcp/me`. It prepares; it does not
activate. Nothing here turns `ACADEMY_MCP_AUTH` on, registers a real client or
connects a real account. Each of those needs its own owner GO.

Status 2026-12-05: the endpoint has since been activated. Production runs 0.1.124 with
`ACADEMY_MCP_AUTH="on"` and `ACADEMY_MCP_CIMD="on"` (mctl-gitops main). The preflight and
synthetic smoke below were written for the time before activation.

The public anonymous MCP (`/mcp`, issue #683) is unrelated and stays as it is.

## What the endpoint is

Three read-only tools. `academy_catalog` and `academy_course` are the same two the
public `/mcp` serves, here behind the same token as everything else on this
endpoint. `academy_get_progress` (`courseId` -> counts, accuracy,
coverage, per-domain progress, `scope: "server_recorded_attempts"`). It returns the
same numbers as the website's server projection for that learner and course, with no
identity, token or question id in the answer. The identity comes only from the
access-token row; an argument cannot choose a user. OAuth 2.1 authorization-code
with PKCE, no dynamic registration; pre-registered clients are public, and with CIMD on
chatgpt.com authenticates with `private_key_jwt` (`docs/mcp-cimd.md`). Scopes
`academy:progress.read` and `offline_access`, resource `https://academy.mctl.ai/mcp/me`,
access token 900 s, refresh token rotated on use.

## G1b blockers: reconciled with the code (main `0.1.113`; open rows updated at `0.1.124`)

Every row names the merged change and the test that fails if it is reverted.
"Released" is the production tag that carries it.

| Blocker | State | Change | Released | Evidence |
|---|---|---|---|---|
| B1 index on attempts | closed | #673 | 0.1.109 | `tests/attempts-index-migration.test.mjs`, `tests/concurrent-boot.test.mjs` |
| B2 bounded progress read, same result as the web | closed | #673 | 0.1.109 | `tests/attempts-progress-plan.test.mjs`, `tests/academy-mcp-progress.test.mjs` T12-T14 |
| B3 consent delete revokes refresh | closed | #656 | 0.1.107/108 | `tests/oauth-revocation-*.test.mjs`, `tests/account-connections.test.mjs` |
| B4 session delete ends the access token | closed | #656, #663 | 0.1.108 | `tests/account-connections.test.mjs` R8b |
| B5 in-flight authorize/consent fence | closed, owner risk decisions D1-D3 | #661, #663 | 0.1.108 | `tests/oauth-fence*.test.mjs`, `tests/oauth-revocation-held.test.mjs` |
| B6 bounded grant ledger lifecycle | closed | #680 | 0.1.110 | `tests/oauth-ledger-sweep*.test.mjs` |
| T5 operator client script | closed | #676 | 0.1.110 | `tests/oauth-client-script.test.mjs` |
| T6/T12 consent page, `/login`, privacy | closed (owner approved the copy) | #678 | 0.1.110 | `tests/oauth-pages*.test.mjs`, client tests |
| Observability, app side | closed | #677 | 0.1.110 | `tests/release-readiness-log.test.mjs`, `tests/oauth-fence-refusal-log.test.mjs` |
| Observability, **platform side** (log-derived counters, probes, alert rules) | closed | mctl-gitops#3197, #3200, #3203 (follow-up fixes #3205, #3207) | gitops main | `infra-components/observability/vm-rules/tests/mctl-academy-mcp-alerts_test.yaml` in mctl-gitops |
| #666 sign-out / account deletion deadlock | closed | #693 | 0.1.114 | `tests/deadlock-retry*.test.mjs` |
| #674 missing or INVALID attempts index after boot | closed | #696 | 0.1.115 | `tests/attempts-index-guard.test.mjs`; `academy_get_progress` refuses with `progress_unavailable` unless the index is valid and correctly defined; heartbeat field `attempts_index` |
| #675 cost of `GET /api/attempts` | closed, not a G1b blocker | #731 | not in 0.1.124 | `tests/attempts-latest-per-question.test.mjs` |
| #682 `/login` flag gate | closed | #682 | 0.1.115 | client tests |

The deployed schema, the zero OAuth rows and the closed OAuth paths were verified
read-only after 0.1.110 (`output/academy-pilot-readiness/RELEASE-READINESS-2026-12-02.md`).

## Integration test map (what proves what)

All of these run in CI against PostgreSQL 16 and 17 with the real provider; none
talks to a real client, user or token.

| Requirement | Tests |
|---|---|
| OAuth flow: authorize, consent, code, token, resource binding, challenges, limits | `academy-mcp-auth-me`, `academy-mcp-auth-bearer`, `academy-mcp-auth-provider`, `oauth-pages` |
| One learner cannot read another's data; arguments cannot select a user | `academy-mcp-auth-me` T10, `academy-mcp-progress` T10 (zitadel and github accounts), `account-connections` R14 |
| Web / MCP progress parity | `academy-mcp-progress` T12 (ties, 100 runs), T13 (retired ids), T14 (same fixture as the client test), `progress-shared` |
| Consent (first time, again, narrowing, replay, race) | `oauth-fence`, `oauth-revocation-held`, `oauth-pages`, client `OAuthConsentView` tests |
| Refresh (rotation, resource, old token dead) | `academy-mcp-auth-me` TR, `oauth-fence` F13, **`mcp-personal-pilot-kit`** soak |
| Revoke (consent delete, route, client disable, session delete, account delete) | `account-connections`, `oauth-revocation-*`, `oauth-client-script` T6, `academy-mcp-progress` T-e2e |
| Pilot kit goes red on faults | `mcp-personal-pilot-kit` (revoked grant, wrong token, unreachable), `mcp-personal-pilot-kit-off` |

## Registering the test OAuth client (needs the owner's GO)

In production the script runs as a one-shot Kubernetes Job, not by a shell on a pod:
see `docs/mcp-pilot-operator-runbook.md` (the Jobs live in mctl-gitops, one reviewed PR per
operation). The commands below are what the Job runs; use them as written in a local or CI
environment. Use a synthetic client id, not a person's name. A loopback redirect URI needs an
explicit port and a path.

```
node scripts/oauth-client.mjs create --client-id academy-pilot-cli --name "Academy pilot (Claude Code CLI)" \
  --redirect-uri http://localhost:8765/callback --actor <operator-handle> --dry-run
# then the same without --dry-run; the receipt is one JSON line without a credential
node scripts/oauth-client.mjs list
```

Rollback of the client: `node scripts/oauth-client.mjs disable --client-id academy-pilot-cli --actor <handle> --reason <text>`,
and run it again after the `rerun_after` time in the receipt (a consent query signed before the mark stays
valid for 600 s). A disabled id is never reused.

## Preflight before the activation GO (all read-only)

1. Image digest equals the registry digest; every pod runs it (`docs/mcp-release-runbook.md`, "Rollout check").
2. `node scripts/mcp-personal-smoke.mjs https://academy.mctl.ai --expect off` passes (the baseline: the
   personal surface is absent, the public tools are exactly two). Last run 2026-12-03: 8/8 PASS.
3. Database, read-only: `attempts_user_question_latest_idx` valid (`indisvalid`), migration
   `1755600000000` applied, zero rows in the OAuth tables, no waiting locks.
4. `academy_runtime_*` series (mctl-gitops#3197) exist for every running pod (read-only check).
5. A clean `claude-review` and green CI on the head that is deployed.

## Synthetic smoke and 40-minute soak (after the GO, with a synthetic learner)

Use a **synthetic** GitHub account created for the pilot, never a real learner. Authorize the test
client once with `scripts/mcp-personal-login.mjs` (consent page in the owner's own browser) and keep the
access and refresh tokens in its 0600 token file (`--token-file`); the full procedure, with the
verification after each step, is `docs/mcp-pilot-operator-runbook.md`.

```
# 1. flag on, no credentials: challenge, metadata, public surface unchanged
node scripts/mcp-personal-smoke.mjs https://academy.mctl.ai --expect on
# 2. with the synthetic learner's access token (env only, never argv)
ACADEMY_ME_TOKEN=... node scripts/mcp-personal-smoke.mjs https://academy.mctl.ai --expect on --authed
# 3. 40 minutes, one call per 10 s, refresh with rotation before expiry
ACADEMY_ME_CLIENT_ID=academy-pilot-cli ACADEMY_ME_REFRESH_TOKEN=... \
  node scripts/mcp-personal-soak.mjs https://academy.mctl.ai --minutes 40 --interval-s 10
```

Soak pass criteria: zero failed calls, zero failed refreshes, at least one refresh during the run, after the start-up one (the run is longer than the 900 s
token), p95 latency at most 1500 ms. The result line holds counts and latencies only, never a token. The run is
about 240 requests, far below the per-token and per-IP limits.

Then the closing checks: revoke the grant from the connected-apps page, expect the next call to be 401 and the
smoke `--authed` to turn red; delete the synthetic account and expect zero rows for it in the OAuth tables and in
`attempts`.

## Verification run of 2026-12-06 (release 0.1.131)

The anonymous and personal stages were run against production on release 0.1.131
(pod image `ghcr.io/mctlhq/mctl-academy:0.1.131@sha256:d9e6b8072f966864bb8825b159a0673ad8e0a54bea7a95963dbbde419d8af2dd`,
linux/amd64 manifest `sha256:ce5ec7d04ed785214fa8f883f7c30b7e648456f9dbb9b9aa43cd3d7faaf222f0`).
The synthetic learner used the test client `academy-verify-2026-12` ("Academy
verification run"). It was created through the gated `oauthOps` Jobs of
mctl-gitops (dry run mctl-gitops#3268, create mctl-gitops#3269 at
2026-12-06T06:12:09Z, create gate switched off again in mctl-gitops#3270). The
consent was given by the owner, signed in with a disposable GitHub account in a
separate browser profile; the agent gave no consent, and no token went through
argv, stdout or a chat. The learner answered
five questions of one course (5 attempts, 2 correct, 3 open mistakes). Times are
UTC.

Each line below carries the marker that `tests/mcp-capabilities.test.mjs` compares
with the capability record (`client/src/seo/mcpCapabilities.mjs`).

Anonymous stage (`/mcp`):

- `criterion: anonymous/public_smoke. met, 2026-12-06, release 0.1.131`
  Production smoke with `--apps on --personal on`: 28 checks passed, none failed,
  exit 0 (08:57). It replaces the runs on 0.1.126 and 0.1.127, which stay in
  `docs/mcp-public-launch.md` and `docs/mcp-personal-dashboard.md` as history.
- `criterion: anonymous/mcp_status_catalog. met, 2026-12-06, release 0.1.131`
  `GET /api/mcp-status` answered `{"catalog":true,"personal":true}` (08:57).
- `criterion: anonymous/runtime_mcp_on_every_pod. met, 2026-12-06, release 0.1.131`
  One running pod, and `academy_runtime_mcp_on`, `academy_runtime_mcp_auth_on` and
  `academy_runtime_fence` read 1 for it; no running pod was without them (06:20 and
  09:00). The rollout check of `docs/mcp-release-runbook.md` held for two minutes
  at the rollout of 01:41.
- `criterion: anonymous/alert_mcp_unavailable_quiet. met, 2026-12-06, release 0.1.131`
  The rule `AcademyMcpUnavailable` was loaded (group `mctl-academy.mcp`, health
  ok, inactive, evaluated at 09:00); its series `probe_success{job="academy-mcp"}`
  had 60 samples in the last hour; `ALERTS` held no entry for it in 24 hours.

Personal stage (`/mcp/me`):

- `criterion: personal/pods_run_registry_digest. met, 2026-12-06, release 0.1.131`
  The pod runs `ghcr.io/mctlhq/mctl-academy:0.1.131@sha256:d9e6b807...`, which is
  the registry digest of that tag at 09:44. At the rollout (01:41) the image
  config digest of the pod equalled that of the linux/amd64 manifest.
- `criterion: personal/attempts_index_valid. met, 2026-12-06, release 0.1.131`
  `attempts_user_question_latest_idx` was valid and ready (read-only script run by
  the owner, 09:00).
- `criterion: personal/ledger_migration_applied. met, 2026-12-06, release 0.1.131`
  Migration `1755600000000_oauth-ledger-lifecycle` was recorded as run (09:00).
- `criterion: personal/no_waiting_locks. met, 2026-12-06, release 0.1.131`
  No session was waiting for a lock and no lock was ungranted (09:00).
- `criterion: personal/runtime_series_every_pod. met, 2026-12-06, release 0.1.131`
  The `academy_runtime_*` gauges had a series for the one running pod, 120 samples
  of each in the last hour (09:00).
- `criterion: personal/personal_smoke_expect_on. met, 2026-12-06, release 0.1.131`
  `mcp-personal-smoke.mjs --expect on`: 6 checks passed, exit 0 (08:57).
- `criterion: personal/personal_smoke_authed. met, 2026-12-06, release 0.1.131`
  `--expect on --authed`: 13 checks passed, exit 0 (08:58), and again after the
  soak, right before the revocation (09:42). A run at 09:41 had answered 401
  because the 15-minute access token had lapsed after the soak; it was not a
  revocation, and a one-minute soak refreshed the token before the passing run.
- `criterion: personal/soak_40_minutes. met, 2026-12-06, release 0.1.131`
  08:58:19 to 09:38:22: 235 calls, all ok, 2 refreshes, no refresh or persist
  failure, latency p50 216 ms, p95 279 ms, maximum 307 ms against the 1500 ms
  budget.
- `criterion: personal/alert_me_challenge_broken_quiet. met, 2026-12-06, release 0.1.131`
  The rule `AcademyMcpMeChallengeBroken` was loaded (same group, health ok,
  inactive); its series `probe_success{job="academy-mcp-me"}` had 60 samples in
  the last hour; `ALERTS` held no entry for it in 24 hours (09:00).
- `criterion: personal/alert_runtime_report_missing_quiet. met, 2026-12-06, release 0.1.131`
  The rule `AcademyRuntimeReportMissing` was loaded (same group, health ok,
  inactive), the `academy_runtime_*` series were present, and it was not firing
  at 06:20 or 09:00. In the 24 hours before, its alert had been pending once and
  never fired.
- `criterion: personal/disclosure_equals_privacy. met, 2026-12-06, release 0.1.131`
  `client/src/content/__tests__/consentCopy.test.ts` holds every disclosure sentence
  of the consent page to `PRIVACY.md`; it passed in the checks of the release
  commit of 0.1.131 and in a local run on 2026-12-06.

Revocation and deletion of the same run (the owner decided on 2026-12-06 that the
browser steps may be done by the agent in the owner's Chrome profile; the
disposable account, signed in there, was disconnected and deleted that way after
the owner confirmed the deletion in chat):

- `criterion: personal/revoke_gives_401. met, 2026-12-06, release 0.1.131`
  The authenticated smoke passed 13 checks at 09:49:34 with a token valid until
  about 09:56. The grant was disconnected in the "Connected apps" dialog and
  confirmed; at 09:49:50 the progress call and the smoke answered 401 with the same,
  still unexpired token (8 checks passed, 5 failed, all 401), and the dialog then
  read "No apps are connected". The client was disabled afterwards by the gated Job
  (mctl-gitops#3276, receipt `result: disabled`, `pairs: 1`, every token and
  consent count 0, 10:05).
- `criterion: personal/synthetic_account_deleted_zero_rows. met, 2026-12-06, release 0.1.131`
  After "Delete account permanently" (about 10:06) the page showed the signed-out
  state with 0 answers, the old token still answered 401, and the owner ran the
  read-only script `after` at 10:09:59: 0 rows in all 13 places that name the
  learner (user, academy_oauth_grant, academy_oauth_pair_fence, account, attempts,
  oauthAccessToken, oauthClient, oauthConsent, oauthRefreshToken, question_reports,
  question_votes, session, and mentions in verification), 0 learners paired with the
  test client, which stays registered and disabled (`disabled` true).

Parity of the web Progress page and `academy_get_progress` for the same learner and
course (`agentic-ai-builder`): both gave 90 questions, 5 attempted, 2 correct, 3
open mistakes, 85 not answered, accuracy 40 %, and per-domain solved counts
1 of 19, 0 of 22, 0 of 23 and 1 of 26. No host such as claude.ai or ChatGPT used
this client, so no capability row changes.

## Rate limits

Per minute, in memory, per pod. "Address" is `CF-Connecting-IP`, for the app's limiter and for
the auth library's own.

| What | Key | Limit |
|---|---|---|
| `POST /mcp/me`, before the bearer is read | address | 600 |
| `POST /mcp/me`, after verification | access token | 60 |
| `/api/auth/oauth2/token` and `/revoke` | address | 300 |
| `/api/auth/oauth2/authorize` | address (library default) | 30 |

A hosted client such as claude.ai or ChatGPT calls `/mcp/me` and the token endpoint from its
vendor's addresses, so all of that vendor's users share the address buckets. The per-token limit
is the per-user one.

## Monitoring

In the application (merged, #677): the `academy_runtime` heartbeat (`version`, `mcp_on`, `mcp_auth_on`, `fence`),
`oauth_fence_outcome`, `oauth_db_conflict` (`op`: `revoke`, `sign-out`, `account-delete`) and `attempts_index_not_valid`.
In the platform (mctl-gitops, merged 2026-12-03): Promtail gauges and counters (#3197), blackbox probes for `/mcp`,
`/mcp/me` and its protected resource metadata (#3200) and the attempts-index alerts (#3203), all in
`infra-components/observability`. The alerts are warning or info, with no Telegram route. The application writes no
per-refusal line for `/mcp/me`, so refused calls there have no counter of their own beyond the rate limiter's and the
progress tool's failure line.

## Rollback

`docs/mcp-release-runbook.md`: flag off first, observe it off on every pod, then the earlier image only after that;
never a migration `down`. Target under 30 minutes. The client can be cut off alone with `oauth-client.mjs disable`.

## Connecting a client (for pilot users, once the owner opens the pilot)

The endpoint is `https://academy.mctl.ai/mcp/me`. There is no dynamic client registration: a host without client
metadata discovery (below) needs a client id from an operator (pre-registered, above). The first call opens a browser: sign in to Academy, read the consent
screen (what is shared: your server-recorded progress counts for one course at a time; what is not: answers,
question text, identity), accept. Revoke any time under Account, connected apps.

**Claude Code CLI** (first recommended client; documented behaviour, not yet observed against this server):

```
claude mcp add --transport http --client-id academy-pilot-cli --callback-port 8765 academy-me https://academy.mctl.ai/mcp/me
```

then `/mcp` inside Claude Code and authenticate `academy-me`. Open upstream issues on loopback and pre-registered
clients (anthropics/claude-code #68853, #60260) mean an operator-observed run is required before this is promised.

**claude.ai and ChatGPT**: observed on the personal endpoint with client metadata discovery (no client id to
enter), see `docs/mcp-cimd.md` and the matrix in `docs/mcp-public-launch.md`.

**Other hosts** (Cursor, Codex): unverified for the personal endpoint. Record a host only after an observed run,
as in `docs/mcp-public-launch.md`.

Troubleshooting: 401 `invalid_token` after a while means the access token expired and the host did not refresh
(reconnect); 403 `insufficient_scope` means consent was narrowed; "unavailable" on the consent page means the flag is off.
