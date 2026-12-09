# Tasks: minimal pull request sequence

Nothing may start without GO_IMPLEMENTATION. Gates that stay: independent review, fresh
digest-bound owner approval of the proposal as published in mctl-gitops, CI, review, merge and
release. Every control test must be shown to fail with its control removed. T15 to T22 are the
A4 proposal's tests and keep their numbers.

## Gate 0

- [ ] 0.1 Owner decisions O1 to O5.
- [ ] 0.2 Publish this as the #746 proposal (or an amendment) in mctl-gitops, independent review,
      owner approval bound to its content digest. No DevLoop run unless the owner asks for one.

## PRs

| PR | Content | Needs | Tests |
| --- | --- | --- | --- |
| 1 | Service hooks, all inert unless passed: filtered candidates for history and planner, in-transaction content gate and token re-check, purge off for MCP; record `client_id` | gate 0 | web parity suites unchanged; hook order and rollback; a revoked MCP start deletes nothing |
| 2 | `ACADEMY_PRACTICE_SCOPES`, both scopes (write only if O1 = B), authorize hook with pilot check, consent labels, Connected apps, `PRIVACY.md` (owner approval), operator revoke command | O4 | T15, T16, T17; non-pilot account cannot obtain a practice scope |
| 3 | Adapter with `get` and `results`, view 1.0.0 in `server/`, content gate with empty list, eligibility, deadlines, trimmed results, timing line, per-learner limit; `ACADEMY_MCP_SESSION_READ`, `ACADEMY_MCP_PRACTICE_APP` | O2 shape | T18, T19, T20, T22; non-eligible byte-identical in both eras; channel `mcp` asserted; mock refused; no bank text in `content` |
| 4 | Per-account web practice switch | O3 | flag-off identity; only the pilot account sees `webPracticeSessions` |
| 5 | MCP latency bench with the real verifier on the 4-connection auth pool and the consent lock | none | T21 plus submit |
| 6 | `start`, `submit`, `finish`, receipts, `answerable`; `ACADEMY_MCP_SESSION_WRITE` | O1 = B | see below |
| 7 | Content list with approved ids and disclosure digests (separate PR, CODEOWNERS approval); needed for the read phase | O2 written permission | each id eligible and digest matches; a changed explanation is refused |

PR 6 tests: direct call without Apps; missing, malformed, forged, foreign and expired receipt; lost
success response then retry; the real view recovers from `stale_item`; consent lock against a held
revocation and against disconnect then reconnect; a denied item records nothing; expired deadline
with a live token; two clients and a web
tab on one session; duplicate submit gives one attempt; stale version writes nothing; learner A
cannot read or write learner B; account deletion and clear history during a call; write flag off
removes the tools; `tests/session-app-production-unchanged.test.mjs` is rewritten to assert
"unchanged with flags off or account not eligible", never deleted.

## Release order

Release after PR 2 is the rollback floor for scopes and must run on every pod before the first
practice grant. PRs 3, 4, 5 and 7 are enough for the read phase and release with all flags off. PR 6 is built only
if O1 = B. Activation is [rollout.md](rollout.md).
