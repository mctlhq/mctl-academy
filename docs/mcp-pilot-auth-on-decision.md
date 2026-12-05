# Decision: turn on `ACADEMY_MCP_AUTH` for the personal MCP pilot

Refs epic #634, stage W1b. Status 2026-12-05: **decided and activated.** Production runs
0.1.124 with `ACADEMY_MCP="on"`, `ACADEMY_MCP_AUTH="on"` and `ACADEMY_MCP_CIMD="on"`
(mctl-gitops main). The flag went on with mctl-gitops#3214, off with #3222 after a 5xx under
concurrency, on again with #3225; CIMD followed with #3231 (`docs/mcp-cimd.md`). The rest of
this page is the record as prepared on 2026-12-03, before activation, and is not updated. The
procedure is `docs/mcp-pilot-operator-runbook.md` (single account, plus Appendix A for two
accounts).

## What the owner decides

1. GO to merge the gitops PR `env.ACADEMY_MCP_AUTH: "on"` (quoted) for the pilot window.
2. GO to register the client `academy-pilot-synthetic` (dry run first, then `create`) through the
   gated Jobs.
3. Two dedicated synthetic GitHub accounts (A, B) exist, two-factor held by the owner.
4. The rule for an unplanned consent during the window (below).

Access model, unchanged: any user may connect after their own OAuth consent and sees strictly
their own progress; there is no user allow-list. The pilot window uses procedural controls
(unpublished client id, loopback redirects on port 8765, short window), not a product
restriction.

## State observed on 2026-12-03

| Item | Result |
|---|---|
| Release | 0.1.116, image `sha256:298a1cd5...`; Argo Synced and Healthy; one pod, 0 restarts; pod config digest equals the registry config digest |
| Operator script in the image | present; `list` Job ran once on the deployed image (17:27Z), PostSync hook Healthy, output `clients: []`, restricted PodSecurity admitted it, read-only session |
| Public MCP | `/mcp` 200, exactly `academy_catalog` and `academy_course`; refuses an Authorization header (400) |
| Flag off | `smoke --expect off` 8/8; `/mcp/me`, both well-known documents, token, jwks and consent paths all 404 |
| Heartbeat (Loki) | `version 0.1.116, mcp_on 1, mcp_auth_on 0, fence 1`, every minute; no error lines in the last two hours |
| Not observed | database preflight (index validity, empty OAuth tables, migration `1755600000000`; observed read-only on 2026-12-03, all passed), Alertmanager state, the Deployment rollout strategy, the live interaction of `update-config` with gitops env |

The unobserved items need the owner (a read-only SQL session) or a tool this pipeline lacks. They
are part of the GO, not a formality: the heartbeat shows `attempts_index: off` while auth is off.

## Why the flag is safe to flip, and what it does not do

Read from the code on main (equal to tag 0.1.116), not yet observed on a pod with the flag on:

- Fail closed: a refused config or an unreachable database at boot exits the process; a database
  outage after boot gives 500 or `progress_unavailable`, never empty progress.
- Identity comes only from the token row. The tool schema is `{courseId}` and strict, so an extra
  `userId` is rejected; the SQL is `WHERE user_id = $1`.
- GUI revoke deletes the consent and revokes access and refresh tokens in one transaction; the
  next call is 401.
- An unquoted `on` renders as `"true"` and silently leaves the app **off** (heartbeat
  `mcp_auth_on=0` is the only signal).
- Flag off is **not** revocation: rows stay and revive on re-enable; only the `disable` Job ends
  them. `disable` and `list` need a Healthy app (they are PostSync hooks), so a broken `AUTH=on`
  boot is reverted by PR first.
- With one replica a bad boot is the public site's problem too; whether the old pod keeps
  serving during a failed rollout was not observed. Rollback target: under 30 minutes.

## Open questions for the owner

1. **Unplanned consent.** The old stop rule was "consenting learners other than 1". Without an
   allow-list a real learner who finds the client id makes the count exceed the plan. Proposed
   rule (already in the runbook): the count must equal the number of planned accounts logged in
   so far; a higher count stops the run and goes to cleanup, and the owner decides afterwards
   whether to widen the pilot on purpose. Say if you prefer to keep the window open and only
   alert.
2. **"Any user" and clients.** Only the pre-created client exists. Arbitrary MCP clients connecting
   without a pre-registered id (dynamic registration) are not part of this pilot and nobody has
   examined them. The goal's access model is demonstrated here for one client and two accounts;
   a general client story is a separate decision.
3. **Not examined:** rate limiting and abuse of the OAuth endpoints once public, DB growth and
   ledger-sweep load with arbitrary users, personal data kept in the OAuth tables (retention,
   export), the first-use screen for an account with zero progress.
4. **Automation gap:** no CI test compares a refreshed token's output for two users with
   different progress. Appendix A step L5 proves it live; a T10-style test is the follow-up.

## Sequence once the owner says GO

Runbook steps 1 to 10, with Appendix A in place of steps 4 to 8 when both accounts are used.
Each production step is one gitops PR through the normal gates, and each receipt reported back is
one line. No cookie, token or token file goes into chat, an issue or a log.
