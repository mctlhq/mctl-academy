# Personal MCP pilot: operator runbook (synthetic account)

Refs epic #634, stage W1b. This is the exact procedure for the synthetic pilot of
`https://academy.mctl.ai/mcp/me`, from enabling the flag to cleanup. It complements
`docs/mcp-personal-pilot.md` (what the endpoint is, the G1b map, the kit). It prepares;
every production step below needs its own decision to activate. Real learner accounts,
a public personal beta and W2/W3 are out of scope.

Rules that hold at every step:

- No cookie, token, authorization URL with a code, or token file is pasted into a chat,
  an issue or a log. The chat receives only the one-line receipts named below.
- `ACADEMY_MCP=on` (the public catalogue) stays as it is. `ACADEMY_MCP_AUTH` is `off`
  except during the window between step 2 and step 10.
- One refresh-token family, one refresher: only the soak refreshes. Never run the login
  helper or a second soak while a soak runs.

## 1. What exists

| Piece | Where | What it does |
|---|---|---|
| Operator script | `scripts/oauth-client.mjs`, shipped in the image from 0.1.116 | `create` (idempotent, `--dry-run`), `disable` (repeatable), `list` (aggregates only) |
| Operator Jobs | mctl-gitops `services/labs/mctl-academy/values.yaml`, `oauthOps.*` (gitops#3208) | One-shot PostSync Jobs `list`, `createDryRun`, `create`, `disable`, each behind its own flag, default `"false"` |
| Login helper | `scripts/mcp-personal-login.mjs` | PKCE on `127.0.0.1`, run by the account owner; writes a 0600 token file |
| Smoke, soak, parity | `scripts/mcp-personal-smoke.mjs`, `-soak.mjs`, `-progress.mjs` | Accept `--token-file` |
| CI proof | `scripts/ci-image-operator-smoke.sh` | Runs the script from the built image with the Job's hardening |

Why a Job and not `kubectl exec`: no MCTL operation runs a command with the app image, and
production writes by `kubectl exec` are not allowed. A Job is reviewed in git, its arguments
and actor are in history, and it needs no shell on a live pod.

### Privileges and secrets of the Job

- Same database role as the application (it owns the OAuth tables and the revoke functions
  that `disable` calls). A narrower role would be a cluster change; it is not needed.
- Only `DATABASE_URL` and `PUBLIC_BASE_URL` are injected. `BETTER_AUTH_SECRET` and the GitHub
  client secret never reach the pod.
- `list` and `createDryRun` run in a read-only database session
  (`default_transaction_read_only=on`); CI proves a write is refused there.
- Output is receipts and aggregates only: no token, user id, connection string or password,
  also on a connection failure (CI checks a wrong-password run).
- Audit: `oauthClient.metadata.academy` keeps actor, script version and time; the PR that
  flipped the flag is the second record; `PGAPPNAME=academy-oauth-ops` marks the session.

## 2. Who can reach the pilot (finding)

Sign-in to Academy is open to any GitHub user, and there is no per-user allow-list in the
code. While `ACADEMY_MCP_AUTH=on` and the client exists, any signed-in learner who knows the
client id and runs a client on the registered loopback redirect can obtain a token **for their
own progress only** (tokens carry the user id; the tool takes no user argument; tests
`academy-mcp-progress` T10 and `account-connections` R14). It cannot expose another person's
data, but it is not restricted to the planned account. The controls are therefore operational:

1. The client id is not published; the window is as short as the procedure.
2. Redirects are loopback only (`127.0.0.1` and `localhost` on port 8765): a stranger can
   complete the flow only on their own machine.
3. Detector: the `list` Job shows per client `consentingLearners`, `liveAccess` and
   `liveRefresh`. During the pilot `consentingLearners` must be exactly 1. Anything else:
   stop, run the `disable` Job, flip the flag off (step 10).
4. A hard gate (an allow-list of user ids checked at authorize or at the token endpoint) is
   not implemented. If the pilot is ever opened beyond the synthetic account it must be
   designed and reviewed first.

## 3. Preconditions

1. mctl-academy release 0.1.116 or later is deployed (the image carries the script) and
   gitops#3208 is merged. Check: `mctl_get_service_status` shows the tag; the first `list`
   Job fails at once with a missing-script error on an older image and changes nothing.
2. Final read-only preflight on the deployed image (as in `docs/mcp-release-runbook.md`):
   image digest equals the registry digest on every pod, `attempts_user_question_latest_idx`
   valid, zero rows in the OAuth tables, `academy_runtime_attempts_index_code` present, no
   Academy alert firing, public `/mcp` `tools/list` unchanged, `smoke --expect off` passes.
3. The owner has a **dedicated synthetic GitHub account** (not a person's own, no real name or
   data, two-factor held by the owner) and a machine with Node 22 or later and this repository.

## 4. Procedure

Each step: do, verify, and what to do if it fails.

**Step 1. Baseline.** `node scripts/mcp-personal-smoke.mjs https://academy.mctl.ai --expect off`
passes (8/8). Save the public `tools/list` response hash.

**Step 2. Flag on.** Gitops PR: `env.ACADEMY_MCP_AUTH: "on"` (quoted: an unquoted `on` is a YAML
boolean and leaves the app off). Verify: every pod new,
`academy_runtime` heartbeat `mcp_auth_on=1`, `smoke --expect on` passes (401 challenge, PRM,
AS metadata, public tools unchanged), `POST /mcp/me` without a token is 401. If the app does
not boot (config refused), revert the PR: the flag is fail-closed.

**Step 3. Client.** The provider seeded `oauthResource` at boot, so `create` can run now. Three
PRs, each flipping one flag in `oauthOps` and removing it after the run:
1. `list: "true"`: expect `{"action":"list","clients":[]}`. Then `list: "false"`.
2. `createDryRun: "true"`: expect `"result":"dry_run"` with the row for `academy-pilot-synthetic`
   (redirects `http://127.0.0.1:8765/callback` and `http://localhost:8765/callback`, actor
   `gitops-oauth-ops`). Then back to `"false"`.
3. `create: "true"`: expect `"result":"created"`; a second sync gives `"unchanged"`. Then `"false"`.

Read the Job log from Loki (`{namespace="labs", pod=~"labs-mctl-academy-oauth-ops-.*"}`) or
`argocd_get_application_workload_logs` for the Job pod; confirm the access path on the first
run. Exit 0 is success; 1 usage, 2 refused (`conflict`, `refused_disabled`, `refused_reused_id`,
`resource_refused`), 4 preflight or database error. A refusal changes nothing.

**Step 4. Login (owner, own machine).**
1. In a normal browser sign in to `https://academy.mctl.ai` with the synthetic GitHub account
   once. In Practice mode answer 5 questions (this seeds data for the parity check).
2. `node scripts/mcp-personal-login.mjs https://academy.mctl.ai --client-id academy-pilot-synthetic --port 8765`
3. Open the printed URL in the same browser. The consent page must show the client name
   "Academy synthetic pilot" and the two things shared (progress counts for one course) and not
   shared (answers, question text, identity). Accept.
4. The helper prints one line `{"ok":true,"tokenFile":"...","refreshToken":true,"expiresInS":900}`
   and writes the file with mode 0600. Only that line is reported back. If it prints
   `authorization_refused`, `login_timeout` or `token_exchange_failed_<status>`, nothing was written.

**Step 5. Authenticated smoke.**
`node scripts/mcp-personal-smoke.mjs https://academy.mctl.ai --expect on --authed --token-file <file>`
must pass every check. Red: do not continue; go to step 10.

**Step 6. Isolation and parity.**
- Parity: `node scripts/mcp-personal-progress.mjs https://academy.mctl.ai --token-file <file>`
  and the account's Progress page for the same course show the same attempted, correct and
  unseen counts. (CI ties these with `academy-mcp-progress` T12-T14; this is the live check.)
- Isolation: the `list` Job (flag `list`) shows `consentingLearners: 1` for the client. The tool
  accepts only `courseId`; an extra argument such as a user id is rejected by its strict schema.
- Parity or isolation mismatch: stop, step 10.

**Step 7. Soak, 40 minutes.**
`node scripts/mcp-personal-soak.mjs https://academy.mctl.ai --token-file <file> --minutes 40 --interval-s 10`
Pass: zero failed calls, zero failed refreshes, at least one refresh during the run, p95 at most
1500 ms. The rotated refresh token is written back to the file after each refresh. In parallel,
read-only only: `smoke --expect on` without credentials every 10 minutes, the public `/mcp`
regression (`tools/list` hash equals step 1), `academy_runtime_*` and probe series
(`academy-mcp-me` and `academy-mcp-prm` equal 1 while the flag is on), no Academy alert firing,
and Loki for `[mcp-me]` refusal lines. Do not run the login helper, a second soak, or any other
refresh against this token family during the run.

**Step 8. Revoke (owner, GUI).** Account, connected apps, revoke the client. Then
`smoke --authed --token-file <file>` must go red (401), and the `list` Job must show
`liveAccess: 0`, `liveRefresh: 0`, `consentingLearners: 0`. A call that still succeeds is a
blocker: step 10 at once.

**Step 9. Account deletion (owner, GUI).** Delete the synthetic Academy account. Verify with the
`list` Job (all counts zero) and, read-only, in the database (the method of the release
preflight, `BEGIN READ ONLY`): no row for that user in `user`, `attempts`, `oauthConsent`,
`oauthAccessToken`, `oauthRefreshToken`, `academy_oauth_grant`.

**Step 10. Cleanup and rollback (also the path for any earlier failure).**
1. `disable` Job (PR: `disable: "true"`): expect `"result":"disabled"`, note `rerun_after`.
   Run it again after that time (a consent query signed before the mark stays valid for 600 s),
   expect `"disabled"` again. Then `disable: "false"`. A disabled id is never reused.
2. Gitops PR: `env.ACADEMY_MCP_AUTH: "off"` (quoted). Verify every pod new, `mcp_auth_on=0`,
   `POST /mcp/me` 404, `smoke --expect off` 8/8, public `/mcp` hash equals step 1.
3. Delete the token file and any shell history that held a token. Ask the owner to delete the
   synthetic GitHub account or revoke its Academy authorization.
4. Never run a migration `down`. If the flag cannot be reverted by PR in time, use
   `mctl_deploy_service action=update-config` with `ACADEMY_MCP_AUTH=off` (check afterwards that
   the value in gitops is the quoted string), per `docs/mcp-release-runbook.md`. Target under 30 minutes.

## 5. Stop conditions

Stop and go to step 10 on: any red smoke or soak check, a parity or isolation mismatch, a
consenting learner count other than 1, a call that succeeds after revoke, an Academy alert that
fires, a change in the public `/mcp` `tools/list`, or a `5xx` from `/mcp/me`.
