# MCP OAuth: revocation and the request fence

Notes for operators and for later work on the MCP OAuth provider
(`ACADEMY_MCP_AUTH`). The design and the evidence are in issue #661. The code:

- `migrations/1755300000000_oauth-revocation.mjs` (#656): revocation, the grant
  ledger, the exchange and refresh fence;
- `migrations/1755400000000_oauth-request-fence.mjs` (#661): the request fence;
  its header lists the provider facts it relies on and the lock order;
- `server/academy/oauth-fence.mjs` and `server/auth.mjs`: the request stamp;
- `server/routes/account-connections.mjs`: the connected-apps routes.

Nothing here activates OAuth. Releasing and enabling it are separate decisions.

## Definitions

- **Request start**: the moment the server takes a database snapshot for an HTTP
  request, before better-auth handles it. Not the moment a page was rendered or a
  browser sent bytes.
- **Grant change** of a (user, client) pair: a consent row inserted, deleted, or
  updated so that its `referenceId`, scopes, resources or requested claims
  differ; or a revocation through the connections route, even one that finds no
  consent row. A re-approval that changes none of these is not a grant change.
- **Stale** write: a consent write or authorization code insert made by a request
  for whose pair another request, or any unfenced actor, committed a grant change
  that the request's start snapshot does not see. A change recorded by another
  database cluster is history and never makes a write stale.

A stale write is skipped. The caller gets the provider's own answer: the redirect
back to the consent page, or `error=server_error` on the registered
`redirect_uri`. Never a code. Some requests that race an account or client
deletion, and some unfenced writes, answer an empty 500 and store nothing.

## Rules for writers

- A consent never changes its pair: an update of `userId` or `clientId` is
  rejected, setting `userId` to NULL included.
- Without a request stamp only a removal of access is written (a deletion, or an
  update that keeps `referenceId` and shrinks scopes, resources or claims). A
  consent insert, a widening or a code row without a stamp is rejected, manual
  SQL included.
- A stamped consent write touches **one row per pair in a transaction**, as the
  provider's update by id does. A further row of the same pair, such as a second
  duplicate row of a multi-row `UPDATE`, is skipped without an error and keeps its
  old scopes.
- Cleanup of ledger, code, refresh or access rows only through
  `academy_oauth_sweep_pair`; never a bare `DELETE` on the ledger.
- Records in `academy_oauth_pair_fence` are never deleted by hand or by a cleanup
  job. They go with the account.

### Manual removal of a consent

A bare `DELETE` on `oauthConsent` is not fenced against a consent being inserted
at the same moment: the new row survives. Run any manual write to a pair's consent
as the database owner, in **one transaction** (statement by statement in
autocommit it protects nothing):

```sql
BEGIN;
SELECT academy_oauth_lock_pair(:user, :client);
DELETE FROM "oauthConsent" WHERE "userId" = :user AND "clientId" = :client;
SELECT academy_oauth_revoke_pair(:user, :client);
SELECT academy_oauth_fence_bump(:user, :client);
COMMIT;
```

It can fail with `40P01` against a concurrent account or client deletion (see the
row-lock race below); repeat whichever failed.

## Operations

### Before a release

The application role needs `EXECUTE` on `pg_control_system()`:

```sql
SELECT has_function_privilege('<application role>', 'pg_control_system()', 'execute');
```

Without it a revocation fails, and so does the deletion of an account or client
that has a consent row. The account case applies with the flag off too: the
migration's triggers act regardless of the flag.

### Activation rule

`ACADEMY_MCP_AUTH` may be `on` only while **every** pod runs an image with the
request fence. With mixed images and the flag on, an old pod's consent additions
and codes are rejected, and its revocation lacks the pair lock and the change
record, so a first-time consent written concurrently by a new pod can survive it.

### Rolling the application back

Who does what, how each step is verified and the time budget are in
[`mcp-release-runbook.md`](mcp-release-runbook.md). The order is:

1. set `ACADEMY_MCP_AUTH` off;
2. observe it off on **every** pod;
3. only then deploy the earlier image. Leave the schema. The flag stays off while
   any earlier image serves.

Every later image keeps `migrations/1755400000000_oauth-request-fence.mjs`, also
one that reverts the code. Without the file the image boots, but the next new
migration fails at boot.

Removing the schema is optional and separate: run `down` once from an image that
has the migration, with no pod of that image serving or restarting (a boot applies
it again). An earlier image cannot run it.

### Database restore

- After any restore, restart the application.
- A physical (point-in-time) recovery keeps the records and the transaction
  counter together; nothing else is needed.
- A logical copy into another cluster is recognised: its records are treated as
  history.
- A logical copy into a cluster with the **same** system identifier and a lower
  transaction counter is not recognised. With the application stopped, clear the
  records:

  ```sql
  UPDATE academy_oauth_pair_fence
     SET changed_xid = NULL, changed_by = NULL, changed_cluster = NULL;
  ```

### Major version upgrade

An upgraded cluster has a new system identifier, so every record reads as history
and a request started before a change would not be refused. Keep the application
stopped for the upgrade, or `ACADEMY_MCP_AUTH` off on every pod with no earlier
request still in flight.

## Known remaining cases

The connections route answers 204 in every case it can complete. It retries once
on `40P01` or `40001` and answers 500 if the retry fails too. The two deadlocks
below can lead there.

1. **Row-lock race in PostgreSQL** (a defect older than this change; seen on 16.16
   and 17.12). `KEY SHARE` can be granted on a `user` or `oauthClient` row while a
   deletion holds it `FOR UPDATE`. A transaction that then waits for a consent row
   deadlocks with the account or client deletion, and either side can lose: a code
   or token insert (also possible on the #656 schema); and, **newly exposed by the
   request fence** because the pair lock takes `KEY SHARE`, a revocation of a pair
   with a consent row and the manual removal above. The route's retry helps only
   when the revocation lost; an account deletion is not retried and has to be
   repeated. Nothing stale passes.
2. **Sign-out against a token sweep** (older than this change; #666). Where the
   database's internal foreign-key triggers fire in an unfavourable order, a
   sign-out can deadlock with an account deletion, a client deletion, or anything
   that deletes a pair's refresh rows and then its access rows (revocation, consent
   deletion, narrowing). Read-only check of the deployed database (2026-12-02):
   no inverted trigger order. Observed behaviour: better-auth's sign-out
   **swallows** a failed session delete and answers 200 with the cookies cleared
   while the row stays. The handler (`handleAuthRequest`) now reads the session
   first and then runs an idempotent `DELETE FROM "session"` once more, repeated
   once on `40P01`/`40001`; a second failure answers 500 `sign_out_failed`. Account
   deletion repeats its `DELETE FROM "user"` once the same way
   (`server/academy/conflict-retry.mjs`, log line `oauth_db_conflict` with `op`
   `sign-out` or `account-delete`). Tests: `tests/deadlock-retry*.test.mjs`.
3. **Bare multi-row statements** on `oauthConsent` without the pair lock, on a
   pair with duplicate rows, can deadlock with a parent deletion.
4. A client deleted and recreated under the same id during a first-time request of
   a pair that has no record (an operator action only).
5. The stamp query runs before better-auth's rate limiter, on a pool with no
   timeout, like every better-auth query on that pool.

An upgrade of better-auth or its provider must keep three behaviours: plugin schema
fields are applied to the provider's consent writes (otherwise every consent write
is rejected), the provider tolerates a skipped write, and a consent write and the
code insert that follows it stay separate transactions. The consent request runs in
autocommit today. If both ran in one transaction, a stamped consent UPDATE (consent
row, then the fence record, then the shared pair lock of the code insert) would take
the locks in the opposite order to a revocation (pair lock, then consent row), and
the revocation would be the victim of a deadlock (reproduced on PostgreSQL 16 and 17
at the database level).

## Owner decisions

Taken by the owner on 2026-12-02. Each is accepted as a documented residual risk;
none is closed in code by this change. #634 G1b-B5 closes with green tests and
these recorded answers.

- **D1.** Accepted. A consent page rendered before a revocation and submitted after
  it is a new grant, and so is every further submission of the same signed query
  until it expires (600 s after signing).
- **D2.** Accepted. The bare `DELETE` case above, covered only by the
  manual-removal rule.
- **D3.** Accepted. Submitting a first-time consent twice in parallel yields one
  code and one `error=server_error`. An authorize that overlaps a grant change of
  its pair is refused even if its scopes are still covered.
- **Stamp query before the rate limiter** (known case 5 above). Accepted as
  documented. The queries run on the shared pool, as every better-auth query does.

## For the consent UI

The consent page is `client/src/views/OAuthConsentView.vue`, served at
`/oauth/consent` only while `ACADEMY_MCP_AUTH=on` (as is `/login`,
`client/src/views/LoginView.vue`). It sends one `POST /api/auth/oauth2/consent`
with `{ accept, oauth_query }`, where `oauth_query` is the page's own query, and
no generation of its own: the fence is the server's request-start snapshot. One
page instance has at most one decision in flight; both buttons are disabled until
the answer arrives. `client/src/services/oauthConsent.ts` classifies the answer
the way `outcomeOf` in `tests/oauth-fence.test.mjs` does:

| Answer | Page |
|---|---|
| 200, redirect URI with `code` or `error=access_denied` | navigates the top window to it (http or https only) |
| 200, `/oauth/consent` on Academy's origin (stale write refused) | replaces the URL, shows "This request changed while the page was open. Review it again.", submits nothing |
| 200, redirect URI with `error=server_error` | shows that Academy could not complete the connection and a "Return to <app>" link; no Allow or Deny is offered again |
| 503, 429, 5xx, network failure | retryable error, buttons enabled, same query |
| 401 | sign-in prompt, nothing submitted |
| any other 4xx (for example an expired signed query), no usable URL | "This request is no longer valid"; no Allow or Deny |

D1 and D3 stay as accepted: the page cannot see a revocation made elsewhere.

## Tests

`npm run test:server` includes `tests/oauth-fence*.test.mjs`: behaviour, flag off,
migration, and a pairwise interleaving matrix. `tests/stress/oauth-fence-stress.mjs`
is a manual stress run; its header says how to use it.

## OAuth clients

Clients are created only by `scripts/oauth-client.mjs`. No HTTP route writes a
client, and the script adds none. It imports neither `server/auth.mjs` nor
`server/app.mjs`, so it needs only `DATABASE_URL`.

Run it inside the application container, where `DATABASE_URL` already exists.
There is no option for a connection string, secret or contact; an unknown option
is an error.

```
node scripts/oauth-client.mjs create  --client-id <id> --name <text> --redirect-uri <uri> [--redirect-uri <uri> ...] [--uri <https>] --actor <handle> [--dry-run]
node scripts/oauth-client.mjs disable --client-id <id> --actor <handle> --reason <text>
node scripts/oauth-client.mjs list
node scripts/oauth-client.mjs revoke-practice --actor <handle> [--apply]
```

- **Preflight.** Every command first checks the provider tables, the ledger and
  fence tables, the three `academy_oauth_*` functions and `EXECUTE` on
  `pg_control_system()`. On any gap it exits 4 and writes nothing, so an older
  schema (rolled-back image, restore) is refused.
- **Receipts.** `create` and `disable` print one JSON line: action, client id,
  result, actor, time and script version. It holds no credential, so it may be
  pasted into an issue. Errors print a fixed code plus SQLSTATE and constraint
  name only. Exit codes: 0 done, 1 usage or validation, 2 `not_found`,
  `conflict` or `refused_*`, 3 incomplete sweep, 4 preflight or database error.
- **create** is idempotent: the same spec gives `unchanged`. Another spec for the
  same id, a disabled id, or an id that only has fence rows (known case 4) is
  refused. `--dry-run` validates and prints the row without writing. It never
  writes `oauthResource`; that row is seeded by the provider at boot.
- **disable** marks the client disabled first, then runs the manual-removal
  transaction above for every learner with a trace of the client, and verifies
  that no consent, grant, access, refresh or code row is left (up to three
  passes). A client is never deleted, so its id cannot be reused. A consent query
  signed before the mark stays valid for 600 s (D1), so **run `disable` again
  after the `rerun_after` time in the receipt**. The bearer refuses a disabled
  client's tokens meanwhile.
- **revoke-practice** is the scope floor of issue #746: run it before any
  rollback below the release that accepts the practice scopes. It removes
  `academy:practice.read` and `academy:practice.write` from every consent row
  that holds either, one row per transaction under the pair lock, and keeps
  every other scope, so the learner still reads progress. The narrowing trigger
  (`academy_oauth_consent_narrowed`) then revokes that pair's grants and tokens;
  the pair itself is not revoked, and sessions and attempts stay. It is a dry
  run unless `--apply` is given, and prints counts only (`matched`, `narrowed`,
  `failed`, `remaining`) plus `failedCodes`, the distinct SQLSTATE codes of
  rows it could not narrow (no ids). `remaining` counts every consent row that
  still holds a practice scope in any form, including a row the command cannot
  narrow (no user, or scopes not a JSON array), so such a row keeps the run
  incomplete rather than clean. Repeat the applied run until it reports
  `remaining: 0`; it exits 3 while it does not.
- **Redirect policy.** One client takes one class of URI, at most eight, each
  exact and normalised (`new URL(u).href === u`), with no query, fragment,
  userinfo or wildcard: either `http` loopback (`127.0.0.1`, `[::1]` or
  `localhost`) with an explicit port and a path, or an `https` URI listed in
  `HTTPS_REDIRECT_ALLOWLIST` in `server/academy/oauth-client-policy.mjs`. An
  https entry is added by a reviewed PR. Scopes, auth method and PKCE come from
  `MCP_AUTH_INVARIANTS`.
- Whether the provider's consent endpoint checks `disabled` is not pinned by a
  test yet; the re-run after `rerun_after` covers it either way.

## Ledger lifecycle

Issue #669. Migration `1755600000000_oauth-ledger-lifecycle.mjs` adds
`academy_oauth_sweep_candidates` and `academy_oauth_sweep_pair`, plus indexes on
`oauthAccessToken."expiresAt"`, `oauthRefreshToken."expiresAt"` and
`academy_oauth_grant."createdAt"`. The runner is `server/academy/oauth-ledger-sweep.mjs`.
It starts only with `ACADEMY_MCP_AUTH=on` (no timer, no query otherwise).

| Class | Deletable when |
|---|---|
| access row | `expiresAt` older than `TOKEN_GRACE` |
| refresh row (rotated or not) | `expiresAt` older than `TOKEN_GRACE` and no access row references it |
| ledger row | `createdAt` older than `GRANT_MIN_AGE`, no refresh or access row names its code, no code row unexpired within `TOKEN_GRACE` |
| code row | only as a side effect of its ledger row, which locks it first |

`oauthConsent` and `academy_oauth_pair_fence` are never touched.

Constants (`SWEEP_LIMITS`): `GRANT_MIN_AGE` 1 day (never below 1 hour; the code
lives 600 s), `TOKEN_GRACE` 1 hour, 100 pairs per run, 500 rows per table per
pair, a run every 15 minutes with up to 20% jitter, 5 s statement timeout per pair.

**Never-wait rule.** A cleanup job never waits on a pair lock, a parent row or a
token row: parents `FOR KEY SHARE NOWAIT`, the pair's advisory key with
`pg_try_advisory_xact_lock` (the key `academy_oauth_lock_pair` takes), every row
`FOR UPDATE SKIP LOCKED`, in the lock order above. A busy pair is skipped and
counted. The sweep is therefore not a participant in the deadlocks of #666 or
known case 1; it does not fix them.

**Log line.** `[oauth-sweep] pairs=.. access=.. refresh=.. grants=.. busy=.. gone=.. errors=..`
(counts only). `errors` should stay 0; `busy` counts skipped pairs.

**Run lease.** One pod sweeps at a time through a session-level
`pg_try_advisory_lock(1755500000, 0)`. This is valid only on a direct connection
to PostgreSQL, not through a transaction-mode pooler. Safety does not depend on it.

**Operator script.** `scripts/oauth-ledger-sweep.mjs` is a dry run printing
counts; `--apply` runs one bounded sweep. Production use needs separate approval.

**Residual risks.** A pair whose lock is always held is skipped every run. The
ledger arm of the candidate query scans live families older than a day. Rotated
refresh rows are kept to their own expiry plus grace (about 30 days) to keep
reuse detection. Safety relies on provider 1.7.29 facts listed in the migration
header; re-verify them on an upgrade.

**Rollback.** Deploy the earlier image; it ignores the functions. Later images
must keep the migration file. Setting the flag off stops the sweep.

**Release prerequisites** (read-only, with their own owner GO): zero rows in
`oauthConsent`, `oauthAccessToken`, `oauthRefreshToken`; the application role can
execute `pg_control_system()`; migration up, down, up on PostgreSQL 17 and 16;
the `CREATE INDEX` lock on the token tables is momentary only while they are empty.
The migration must not be released before the #667 migration (1755500000000).
The tests run on PostgreSQL 17 (server job) and 16 (`oauth-pg16` job).
