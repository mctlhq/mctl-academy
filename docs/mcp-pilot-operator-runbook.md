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

How a flag starts a Job: the Jobs are PostSync hooks, which run only inside an Argo CD sync,
and a change confined to hook resources leaves the app Synced (observed on gitops#3210, which
merged with no sync and no Job). A plain ConfigMap `labs-mctl-academy-oauth-ops-trigger` records
the four flag values (gitops#3211), so a flip is a real diff, auto-sync fires and the hooks run.
Nothing mounts it. A hook also runs after **every** sync while its flag is `"true"`, and only when
the app is Healthy: an unhealthy app (for example a refused `AUTH=on` boot) runs no Job at all.
First verified run: `list` on 2026-12-03 17:27Z on the 0.1.116 image printed
`{"action":"list","script":"oauth-client@0.1.116","clients":[]}` (restricted PodSecurity admitted
the pod, the role could read the tables, the read-only session held).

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
   `liveRefresh`. During the pilot window the count must equal the number of synthetic accounts
   the owner has logged in so far (1 for the single-account run, 0/1/2/1/0 across Appendix A).
   A higher count is an **unplanned consent**: the product has no allow-list, so it is not by
   itself an attack, but it is outside the planned window. Stop the run and go to step 10; the
   owner decides afterwards whether the pilot is widened on purpose.
4. A hard gate (an allow-list of user ids checked at authorize or at the token endpoint) is
   not implemented. If the pilot is ever opened beyond the synthetic account it must be
   designed and reviewed first.

## 3. Preconditions

1. mctl-academy release 0.1.116 or later is deployed (the image carries the script) and
   gitops#3208 is merged. Check: `mctl_get_service_status` shows the tag; the first `list`
   Job fails at once with a missing-script error on an older image and changes nothing.
2. Final read-only preflight on the deployed image (as in `docs/mcp-release-runbook.md`):
   image digest equals the registry digest on every pod, `attempts_user_question_latest_idx`
   valid, zero rows in the OAuth tables, the migration `1755600000000` applied, no
   Academy alert firing, public `/mcp` `tools/list` unchanged, `smoke --expect off` passes.
3. The owner has a **dedicated synthetic GitHub account** (not a person's own, no real name or
   data, two-factor held by the owner) and a machine with Node 22 or later and this repository.

## 4. Procedure

Each step: do, verify, and what to do if it fails.

**Step 1. Baseline.** `node scripts/mcp-personal-smoke.mjs https://academy.mctl.ai --expect off`
passes (8/8). Save the public `tools/list` response hash (step 2 and step 7 compare against it).
The owner runs the read-only database preflight of `docs/mcp-release-runbook.md` (`BEGIN READ
ONLY`): `attempts_user_question_latest_idx` valid, zero rows in the OAuth tables,
the migration `1755600000000` applied (read-only, 2026-12-03: all passed). The heartbeat reports `attempts_index` as `off`
while auth is off, so it cannot prove the index: this check is not optional. Also check that no
Academy alert fires (Alertmanager or Grafana).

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

Each flag PR merges through the queue and then Argo syncs (ConfigMap diff); confirm an
`OperationStarted` event on `labs-mctl-academy` and exactly one Job pod per run. Because a hook
reruns on every sync while its flag is `"true"`, the revert PR follows immediately.
`createDryRun` also proves the `oauthResource` row exists: a Healthy app does not (the seed
failure is logged and retried on first use), and `create` refuses with `resource_refused`
otherwise, so the dry run is mandatory before `create`.

Read the Job log from Loki (`{namespace="labs", pod=~"labs-mctl-academy-oauth-ops-.*"}`) or
`argocd_get_application_workload_logs` for the Job pod; confirm the access path on the first
run. Exit 0 is success; 1 usage, 2 refused (`conflict`, `refused_disabled`, `refused_reused_id`,
`resource_refused`), 4 preflight or database error. A refusal changes nothing. A refused connection is retried for about 20 s before
it counts as a database error: a Job pod can start before the network policy admits it.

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
0. Flag off is **not** revocation. With the flag off the routes are unmounted, but unexpired
   token rows stay (access 900 s, refresh 30 days) and come back if the flag is turned on
   again, and a learner cannot revoke in the GUI meanwhile. Revocation is the `disable` Job.
   If the incident concerns tokens or isolation, run `disable` first (the app must be Healthy);
   if the app does not boot, revert the flag first, wait for Healthy, then `disable`.
1. `disable` Job (PR: `disable: "true"`): expect `"result":"disabled"`, note `rerun_after`.
   A consent query signed before the mark stays valid for 600 s, so the Job must run a second
   time after `rerun_after`. A hook reruns at every sync while its flag is `"true"`, but a sync
   needs a diff: after `rerun_after`, merge a second PR that keeps `disable: "true"` and sets
   `list: "true"`. The trigger ConfigMap changes, Argo syncs, `disable` runs again and `list`
   shows the result: expect a second `"disabled"` receipt and, for the client, `liveAccess: 0`,
   `liveRefresh: 0`, `consentingLearners: 0`. Hooks of one sync are not ordered, so a non-zero
   count means running `list` once more, not that `disable` failed. Then one PR sets both flags
   to `"false"`. Any other sync while the flag is `"true"`, a release deploy included, also
   reruns `disable`; a rerun before `rerun_after` does not count. A disabled id is never reused.
2. Only for a rollback, not for routine cleanup while the personal endpoint stays public: a
   gitops PR with `env.ACADEMY_MCP_AUTH: "off"` (quoted), merged after the second receipt. If it
   has to go first (the app does not boot, step 10.0), merge it, wait for Healthy and run 1: the
   Job works with the app off, it needs only `DATABASE_URL`. Verify every pod new,
   `mcp_auth_on=0`, `POST /mcp/me` 404, `smoke --expect off` 8/8, public `/mcp` hash equals
   step 1.
3. Delete the token file and any shell history that held a token. Ask the owner to delete the
   synthetic GitHub account or revoke its Academy authorization.
4. Never run a migration `down`. The flags live in the `env:` block of the gitops values
   (`ACADEMY_MCP: "on"`, `ACADEMY_MCP_AUTH: "off"`), so the normal path is a gitops PR. If that
   cannot land in time, `mctl_deploy_service action=update-config` with `ACADEMY_MCP_AUTH=off`
   is the emergency override; afterwards confirm that gitops holds the quoted string `"off"`
   so the next sync does not undo it. How `update-config` and a gitops-held env block interact
   has not been observed on this service. Target under 30 minutes.

## 5. Stop conditions

Stop and go to step 10 on: any red smoke or soak check, a parity or isolation mismatch, a
consenting learner count other than the planned one (see section 2, point 3), a call that succeeds after revoke, an Academy alert that
fires, a change in the public `/mcp` `tools/list`, or a `5xx` from `/mcp/me`.

## Appendix A. Two-account isolation run

The goal requires two independent synthetic accounts A and B with different progress. One
client (`academy-pilot-synthetic`) serves both: no second client is registered. Each account has
its own refresh-token family and its own token file (mode 0600, named `tokenA`, `tokenB`).
Logins run one after the other on port 8765, never at once. Still one refresher per family, and
every receipt reported back is pass or fail, never a token, a user id or an email.

Preparation: two dedicated synthetic GitHub accounts in two browser profiles. A answers 5
Practice questions (3 correct), B answers 2 (2 correct), and B has a course with zero attempts.
Record each account's expected attempted, correct and unseen counts from its own Progress page.
Steps 1 to 3 of section 4 run unchanged.

| Step | Action | Expect |
|---|---|---|
| L1 | Step 4 login for A; `list` Job. Then login for B; `list` Job | `consentingLearners` 1, then 2; `liveAccess` and `liveRefresh` at least 2 each |
| L2 | `mcp-personal-progress` and authenticated smoke with each token file | each equals its own Progress page; the two outputs differ |
| L3 | With `tokenA`: `tools/call` with extra `userId`, `email`, `accountId` set to B's real identifiers (read from B's own session; never printed); A's token modified or truncated; `tokenB`'s refresh token sent as an access token; a token in the query string; `tokenA` against public `/mcp` | refused (tool error or 401 `invalid_token`), no counts, nothing issued. A wrong `resource` at the token endpoint issues nothing |
| L4 | Without a token: `smoke --expect on`, raw `POST /mcp/me` with no header, a bare `Bearer ` and a `Basic` header | 401 with a Bearer challenge; public `/mcp` hash equals step 1 |
| L5 | Step 7 soak for A (for example 20 minutes, at least one refresh), then the same for B, one after the other; rerun `mcp-personal-progress` on each refreshed file | counts still equal that account's own Progress page (a swapped binding would show, the data differ by construction) |
| L6 | Owner revokes the client in A's connected apps. Then `tokenA` smoke, A's refresh, then `tokenB` progress and smoke, then `list` | A: 401 and `invalid_grant`. B: still green with B's counts. `consentingLearners` 1, `liveAccess` and `liveRefresh` fall by A's share only. Then revoke B: all 0 (step 8) |
| L7 | Step 9 for both accounts, then step 10 for the flag and the token files | no row left for either user |

A failed B call after A's revocation, or any cross-account count, is a blocker: step 10.
Known automation gap, not a blocker for the live run: no CI test compares the output of a
*refreshed* token for two users with different progress (T8 and R23 cover refresh and the grant
binding, T10 covers two users before refresh); L5 is the first proof of it. Follow-up: a T10-style
test with offline_access and a refresh for both users.

## Appendix B. Login instructions for accounts A and B (owner)

Do this only after the operator side is done: `AUTH` is on, `create` returned `created`, and the
agent has said so. Nothing below is ever pasted into a chat: the chat gets only the one-line
receipts named here.

Once per account, in its own browser profile (so the two sessions never mix):

1. Sign in to `https://academy.mctl.ai` with the synthetic GitHub account. In Practice mode
   answer the planned questions: A 5 questions (3 correct), B 2 questions (2 correct).
   Note the Progress page counts of that account for the check in L2.
2. In a terminal, in this repository, with Node 22 or later, run the login **with that
   account's own token file** (the default path is shared, so always pass `--token-file`):
   `node scripts/mcp-personal-login.mjs https://academy.mctl.ai --client-id academy-pilot-synthetic --port 8765 --token-file ~/.config/academy-pilot/tokenA.json`
   (B: `tokenB.json`). Run them one after the other, never together: both use port 8765.
3. Open the printed URL **in that account's browser profile**. Check the consent page: client
   "Academy synthetic pilot"; shared: progress counts for one course; not shared: answers,
   question text, identity. Accept.
4. The helper prints one line `{"ok":true,"tokenFile":"...","refreshToken":true,"expiresInS":900}`.
   Report back only that line (or its error code: `authorization_refused`, `login_timeout`,
   `token_exchange_failed_<status>`; nothing is written then). Never open or print the file.
5. Say "A logged in" or "B logged in". The agent then runs the matching `list` Job step and the
   smoke, parity, isolation and soak steps of Appendix A with `--token-file`.

If the page asks you to sign in as a different person, or shows a client name other than
"Academy synthetic pilot", stop and report it: that is a stop condition, not a retry.
