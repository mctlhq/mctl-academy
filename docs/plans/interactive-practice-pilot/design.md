# Design

References are in [evidence.md](evidence.md).

## Shape

```
host (ChatGPT or Claude) -- /mcp/me -- bearer check -- eligibility(user, client id, deadline)
   not eligible: today's server, unchanged
   eligible:     today's tools + session adapter + view 1.0.0
session adapter -- channel "mcp" -- A4 service -- PostgreSQL -- same rows the web reads
```

No new engine, service, database or migration. Two eligible-or-not server builders are chosen per
request; the modern (2026-07-28) handler is created once for each, since its factory receives no
identity (`server/academy/mcp-protocol.mjs`, `createModernMcp`).

## Adapter

New `server/academy/session/mcp-tools.mjs`, taken from `tests/session-app/session-harness.mjs`.
The harness is **not** production-ready and must not be copied as is:

| Harness behaviour | Production requirement |
| --- | --- |
| `get`, `results`, `finish` call the service with no channel, so it defaults to `web` | pass `mcp` on all five; with web mocks on, the default would let MCP finalize a mock |
| only `userId` is checked | check token scope and consent scope per tool |
| accepts `mode: "mock_exam"` | `mode` is `practice` only |
| `viewReceipt` optional and ignored by the server | required on submit, verified |
| the full payload is repeated in `content` text | short summary without bank text |
| synthetic bank | production bank behind the content gate |
| limits set to infinity | existing limits plus a per-learner bucket |
| stub bearer | the existing verifier |

The view moves byte for byte to `server/academy/session/session-widget.{html,mjs}` (the place the
A5 proposal names). URI and SHA-256 pin stay; the harness reads the same file. Any byte change is a
new URI. Its raw size is 40,817 of a 40,960 B budget, so a 1.1.0 would need an owner budget
decision; the pilot does not need one.

## Tools

Input schemas are those of the harness (`SESSION_SCHEMAS`), all strict, with `mode` narrowed to
`practice`. No schema has a user field.

| Tool | Visibility | readOnly | destructive | idempotent | openWorld | Scopes | View link |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `academy_get_session` | model, app | true | false | true | false | practice.read | 1.0.0 |
| `academy_session_results` | app | true | false | true | false | practice.read | none |
| `academy_start_session` | app | false | false | true | false | read + write | none |
| `academy_submit_answer` | app | false | false | true | false | read + write | none |
| `academy_finish_session` | app | false | true | true | false | read + write | none |

`results` becomes app-only (the harness leaves it model-visible): the model has no need for keys and
explanations. Only `get` is model-visible, so "start practice" in chat is one model call to `get`;
the card then offers Start, or Continue, and every later step is a direct app call.

### Wire contract the unchanged view needs

- Empty card with Start: an error result `not_found` with
  `_meta["ai.mctl.academy/course"].id` and `_meta["ai.mctl.academy/answerable"] = true`.
- Read-only card: no `answerable`. It has **no in-card refresh** (Continue needs `answerable`, the
  same bit that enables answering). In the read-only phase a refresh is a new model call to `get`.
- No permitted content: a typed error `content_not_permitted` with no snapshot. An active snapshot
  cannot simply drop the stem and options; the view treats that as unreadable.
- Write upgrade: when writes are enabled and the pilot learner holds only `practice.read`, the
  model-visible `get` asks for the union of read and write before it returns an answerable card.
  Test: read-only consent, upgrade, decline, then Start.
- Results: only the summary and, per item, position, status, correctness, `contentChanged` and the
  stem, which is all the view draws. The service projection also carries options, keys, explanations
  and sources; the adapter removes them from results.

Each tool also declares `securitySchemes` (`oauth2` with its scopes), which ChatGPT uses to offer
re-authorization.

## Scopes and consent

Reuse the A4 design "Scopes, step-up, CIMD and rollback" as written: scopes
`academy:practice.read` and `academy:practice.write`, latch `ACADEMY_PRACTICE_SCOPES`, baseline-only
metadata, union challenge so a step-up never narrows consent, effective scopes = token scopes
intersected with consent, rollback floor, operator revoke command.

Amendments to it (owner decision O4):

1. `practice.write` is created, and CIMD rows may request both (A4 D5 allowed read only).
2. A practice scope is refused unless the signed-in user and the exact client id are the pilot pair,
   at authorize, at consent continuation, at code issue and at refresh. Client rows cannot be
   limited per user, so these checks are the gate. The provider accepts the practice scopes while
   public metadata and default scopes stay at the baseline.
3. ChatGPT is reported to open its linking UI from a tool result carrying
   `_meta["mcp/www_authenticate"]` rather than from HTTP 403. The adapter returns that form from
   `get` for an eligible learner who lacks a scope. Neither host's behaviour is verified.
4. Fallback if a host cannot step up: for the pilot pair only, the authorize hook adds practice
   scopes to the request **before the provider signs the consent query** (the consent page returns
   that query byte for byte, so it cannot be changed later). It adds read only; it adds write only
   once D2 is amended and writes are enabled. Nothing is granted without the consent screen.

The consent page disables Allow for an unknown scope today, so its labels and the Connected apps
dialog change in the same pull request, together with `PRIVACY.md`, which now says a connected app
cannot read answers or questions.

## Write path

The service gains an optional hook run inside the write transaction after the user row lock. It
(a) takes `academy_oauth_lock_consent(user, client, scopes)` in the lock order of the A4 design and
(b) **re-reads the very token row** that passed the bearer check (revocation, expiry, audience,
client status, scopes) on the same connection. The lock alone checks only the pair's current
consent: after disconnect and reconnect an old bearer would pass it. Test with a request paused
between bearer check and transaction.

`start` also runs a purge in a second transaction after its own, even when the first refused
(`service.mjs:258-316`). The MCP adapter turns that purge off; web starts keep purging.

The same change passes `client_id` into `answerItem`; the column exists and is never written today,
although `PRIVACY.md` says the app is recorded.

## View receipt

`_meta["ai.mctl.academy/viewReceipt"]` on `get`, `start` and `submit` results: HMAC (key derived
from the server secret) over user, client, session, version, position, question revision and a 15
minute expiry, at most 256 characters. `viewReceipt` stays optional in the schema and is enforced by
the handler, so a missing one reaches the recovery path. View 1.0.0 returns it on submit and takes a
fresh one from the submit result.

Order on submit: live authorization, content gate, then **exact replay** (same idempotency key and
payload hash returns the recorded result even with an expired receipt, as the service already
replays before checking the version, `policy.mjs:970-976`), then the receipt, then the write.

A missing, invalid or expired receipt on a new write answers `isError: true`,
`structuredContent.error.code = "stale_item"` with a valid `snapshot`, and `answerable` plus a fresh
receipt in `_meta`, which the unchanged view adopts.

What it does: stops a model that sees tool results but not `_meta` from submitting, if app-only
visibility ever failed. What it does not do: prove a gesture, or stop a host or script holding the
token. View 1.0.0 sends no receipt on start or finish; those write no attempt.

## Content gate

A reviewed file `content/mcp-pilot-allowlist.yaml` (under CODEOWNERS, so the owner's approval is in
git): course id and, per question, its id and a **disclosure digest** over every field a host may
receive: stem, options, correct option, explanations, source titles and links. `questionRevision`
is not enough: it covers neither the key nor explanations nor sources
(`question-bank.mjs:17-24`). The server computes the digest from the loaded bank and refuses a
mismatch, so any such edit needs a new owner approval.

1. **Gate inside the transaction.** Before any MCP write and before any MCP read, conflict or replay
   projection, every stored item of the session is checked. A refusal is
   `content_not_permitted` and changes no attempt, item or version. Filtering only the response
   would be too late: submit records the attempt before it projects.
2. **Selection.** For the pilot account and course, `start` on both web and MCP draws from the list.
   The same filtered candidates must feed both the history lookup (`service.mjs:412`) and the pure
   planner, which reads the bank again (`policy.mjs:1622-1629`). Resumed and replayed sessions do
   not select, so check 1 covers them. With the pilot off, web behaviour is unchanged.

A session opened before the pilot may hold unlisted items; end it on the web first. Source
`excerpt` fields are removed (the view treats them as optional); titles and links stay.

The stem and options of the current question are in `structuredContent`, which ChatGPT documents as
visible to the model. Moving them to `_meta` would hide them from the model, not from the host, and
needs view 1.1.0. Not in the pilot.

## Web resume

`/practice` uses server sessions only with `ACADEMY_WEB_PRACTICE_SESSIONS=on`, which is global and
off. Without it the website cannot resume a session made in the card. Recommended: a per-account
switch, so that `/api/sign-in-options` reports `webPracticeSessions` only for the signed-in pilot
account, and the other learners see no change. The alternative is the global flag with its own A6
decision (open items are listed in `docs/web-practice-sessions-matrix.md`).

## Eligibility, deadlines, limits, telemetry

- `ACADEMY_MCP_PRACTICE_PILOT_LOGIN` and `ACADEMY_MCP_PRACTICE_PILOT_CLIENT`. The login is the
  GitHub login of the pilot account, the same pattern as `MCTL_ACADEMY_STATS_ADMINS`; the server
  resolves it to a `user.id` and compares ids from then on. The client is a keyword, `chatgpt` or
  `claude`, which code maps to the exact CIMD client id (`https://chatgpt.com/oauth/client.json`,
  see `docs/mcp-cimd.md`), one at a time. So no id has to be handed over, and no value containing
  `:` goes into a plain env var. If the login does not resolve to the owner's account, fall back to
  a user id given as a secret value.
- `ACADEMY_MCP_PRACTICE_DISCLOSE_UNTIL` and `_WRITE_UNTIL`: dates (`YYYY-MM-DD`, end of day UTC)
  from the D3 and D2 approvals. The server checks them on every call; missing, unreadable or past
  means off, also for an existing token and a cached tool list. A forgotten flag cannot extend a
  permission.
- Limits: existing 600/min per address and 60/min per token, plus 60/min per learner on session
  tools. The `mcp` daily caps (20 sessions, 200 items) are charged when a session is **created**
  over MCP; answers given over MCP in a web-created session do not count against them. Accepted for
  one account.
- Audit: `answered_via` and `client_id` on the item.
- Timing: one new line for pilot traffic only, with server-chosen tool label, outcome and duration.
  The existing `ACADEMY_MCP_REQUEST_LOG` is service-wide and copies some caller-chosen strings; the
  pilot does not rely on it.

## Failure behaviour

| Case | Result |
| --- | --- |
| expired or revoked token | 401; the card clears |
| missing scope | refusal with challenge; no write |
| stale version, other tab answered | typed conflict with snapshot; nothing resent |
| lost response | Retry with the same key; one attempt |
| content list or revision mismatch | no bank text |
| write flag off | write tools absent; card read-only |
| host without MCP Apps | short text and `structuredContent`; practise on the web |
