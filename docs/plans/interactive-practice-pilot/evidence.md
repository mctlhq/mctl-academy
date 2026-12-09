# Current state

Code: mctl-academy `9a1b135dcdfd` (0.1.146), `origin/main` on 2026-12-08. Deployment: mctl-gitops
`platform-gitops/services/labs/mctl-academy/values.yaml` read at `3d4bc3e`. "Code" means read, not
run: no test suite was run for this proposal.

Update 2026-12-09: `origin/main` is 0.1.147 (`9259ca5`). `server/`, view 1.0.0 and the harness are unchanged since `9a1b135`; view 2.0.0 changed under the revised A8-D5 budget (63,214 B raw). Nothing in this proposal depends on 2.0.0.

## Production

| Fact | Evidence |
| --- | --- |
| Image 0.1.146 | values.yaml |
| `ACADEMY_MCP`, `_AUTH`, `_CIMD`, `_APPS`, `_DASHBOARD`, `_MOCK_AVAILABILITY`, `_STUDY_PLAN`, `ACADEMY_STUDY_PLAN_WEB`, `ACADEMY_SESSIONS` on | values.yaml; `ACADEMY_SESSIONS` since gitops `fa1d3d701`, 2026-12-08 |
| `ACADEMY_WEB_PRACTICE_SESSIONS`, `ACADEMY_MOCK_SESSIONS` not set | values.yaml |
| Session routes mounted | anonymous `POST /api/practice-sessions/start` answers 401, 2026-12-08 |
| Scopes advertised: `academy:progress.read offline_access` | both well-known documents and the 401 challenge, 2026-12-08 |

## Code

| Fact | Where |
| --- | --- |
| Only two scopes; one required | `server/academy/mcp-auth.mjs:49-51` |
| Verifier checks token, expiry, revocation, audience, client, consent for the one required scope | `server/academy/bearer.mjs:56-75`, `:101-104` |
| Consent page knows only two scopes | `client/src/services/oauthConsent.ts:10-11` |
| `/mcp/me` limits 600 per address, 60 per token, no per-learner bucket | `server/academy/mcp-me.mjs:134-145`, `mcp-auth.mjs:57-62` |
| No session tool or session view registered | `server/academy/mcp-me.mjs:276-294` |
| `registerTools` gets no identity | `server/academy/mcp-me.mjs:124-132` |
| Personal MCP mounted before the session runtime is built | `server/app.mjs:157`, `:212` |
| Service defaults channel to `web` | `server/academy/session/service.mjs:290`, `:495`, `:548`, `:653`, `:711` |
| The shared service refuses `mcp` only for mocks; for practice, D2 is held solely by not registering tools | `service.mjs:123-131`, `:334-337` |
| Daily caps web 40/1000, mcp 20/200 | `server/academy/session/policy.mjs:68-72` |
| Question selection: history lookup, then the planner reads the bank again | `service.mjs:412-427`, `policy.mjs:1622-1629` |
| `questionRevision` covers neither key, explanations nor sources | `session/question-bank.mjs:17-24` |
| Purge runs in a second transaction after every start | `service.mjs:258-316` |
| `client_id` column never written | `migrations/1755900000000_practice-sessions.mjs:111`, `session/store.mjs:717-726` |
| Deleting attempts deletes that learner's sessions | same migration, trigger at `:143-150` |
| Web practice switch is global | `server/app.mjs:234-239` |
| Auth pool 4, app pool 6 | `server/db-pool.mjs:16` |

## Harness and view

| Fact | Where |
| --- | --- |
| Five tools, strict schemas | `tests/session-app/session-harness.mjs:39-93` |
| `get`, `results`, `finish` without channel | `session-harness.mjs:191`, `:202`, `:230` |
| Only `get` links the view; only `submit` is app-only | `session-harness.mjs:189`, `:218` |
| Stub bearer, no scopes | `session-harness.mjs:244-259` |
| View sends the receipt on submit only | `tests/session-app/session-widget.html:634` |
| View needs explanations and `sources[].title`; excerpt optional | `session-widget.html`, `readFeedback` |
| View 1.0.0 40,817 of 40,960 B | `tests/session-app/CONFORMANCE.md:6-8` |
| AppBridge 18/18 (practice), 30/30 (mock): local, not CI | `CONFORMANCE.md:20`, `:115` |
| Submit p95 30.68 ms: stub bearer, no consent lock, no receipt, no network | `CONFORMANCE.md:34-76` |
| Every commercial host row `NOT_RUN` | `CONFORMANCE.md:23-32` |

## Decisions already recorded

| Decision | Where |
| --- | --- |
| D2, D3 (with the licensed pilot exception) | #707, 2026-12-05 |
| A4 D1, D4, D5, D7, D10, D11 on scopes, caps, disconnect, rollback floor | A4 proposal, "Owner decisions" |
| A5-D1 to D6; D5: host pilot on the owner's account, ChatGPT and Claude, separately approved | A5 proposal |
| A8-D5 budget of view 2.0.0 raised to 65,536 / 16,384 B, not yet applied | #711, 2026-12-08 |
| No #746 proposal exists in mctl-gitops | directory listing at `3d4bc3e` |

## Content

`content/LICENSE`: all rights reserved; redistribution needs prior written permission. `LEGAL.md`
says it is operating policy, not reviewed by a lawyer.

## Not checked

Content digests of the A4 and A5 proposals were not recomputed (the command was refused in this
environment). Retention terms of ChatGPT and Claude were not reviewed.
