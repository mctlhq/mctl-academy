# Security and threat model

Extends the A4 threat rows. Residual risks are not removed by the design.

| Threat | Control | Residual |
| --- | --- | --- |
| Model submits an answer by itself | app-only visibility; write scope; receipt only in `_meta` | **host that ignores visibility and exposes `_meta`; cannot be detected by the server** |
| Script or host with a stolen token answers | 900 s access token, rotation, disconnect, per-token and per-learner limits | **possible until revoked** |
| Auto-approval ("Allow always", Research mode) | none server-side; operator instruction not to use them in the pilot | **yes** |
| Prompt injection from question or other tool text | text nodes only in the view; no tool takes free text | model may still be influenced in chat |
| Another learner's session (IDOR) | learner id from the token row; `user_id` predicate on every query | none known |
| Non-pilot account reaches the tools | eligibility at listing and at call, and at scope grant | configuration error; byte-identity test |
| Scope creep or lockout | baseline metadata, authorize hook, union challenge, rollback floor | every CIMD row may name the scope; forced narrow consent signs out that client |
| Write after disconnect, or old token after reconnect | consent lock and re-check of the same token row inside the write transaction | none known after PR 1 and 6 |
| Permission outlives its term | server-checked deadlines | wrong date configured |
| Content edited after approval | disclosure digest over all disclosed fields | none known |
| Replay, double click, retry | idempotency key and payload hash; version | none known |
| Stale card or second tab | version and revision check, snapshot, no replay | none known |
| Mock reached through session tools | channel `mcp`, `mode` practice only, test | none known |
| Key before answer | A4 projection; key recovery tests (T19) | keys are public in the repository: spoiler protection only |
| Bank redistribution | D3 gate in the transaction, fail closed, trimmed results, no excerpts, no text in `content` | **host retention, outside our erasure** |
| Pilot attempts pollute progress | own account; origin recorded | **no selective delete: deleting attempts also deletes the learner's sessions; origin is lost once a session is purged (90 days)** |
| Logs leak learner data | fixed key set, no arguments | none known |
| Flood through the shared vendor address | existing 600/min | shared with other users of the same host; the pilot adds little |
| #824 reviewers see write tools | listing only for the pilot pair; metadata unchanged | scanning with the pilot account would show them: use another account |

## Erasure and revocation

Disconnect revokes the grant and keeps sessions (A4 D10). Account deletion cascades attempts,
sessions, quotas and connections. Clear history deletes attempts and sessions. None reaches text
already delivered to a host; the consent copy and `PRIVACY.md` must say so.

## Stop conditions

Switch writes off at once on an answer the owner did not choose or an app-only tool visible to the
model. Switch reads **and** writes off on bank text outside the list or any cross-account result.
