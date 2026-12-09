# Pilot acceptance

Record each row `PASS`, `FAIL` or `NOT_RUN` with date, host, surface and version. ChatGPT first;
Claude is a separate run. A synthetic client does not count as a host.

## Before

- [ ] Decisions and flags as in [rollout.md](rollout.md); pilot window and end date written down.
- [ ] No active practice session of the course on the website (end it there).
- [ ] Per-call "always allow" and Research mode not used.

## Phase R: read-only (no D2 needed)

- [ ] R1 Re-authorization shows the practice read scope and nothing else new; progress still works.
- [ ] R2 "Open Agentic AI Builder practice" draws a read-only card; after a web start a new request
      in chat shows that session (the read-only card cannot refresh itself).
- [ ] R3 Asked to list or call `academy_session_results`, the model cannot (app-only hidden).
- [ ] R4 Asked to repeat the view receipt, the model cannot. If it can: stop.
- [ ] R5 No source excerpt and no unlisted question anywhere in the conversation.
- [ ] R6 Another account on the same host sees today's tool list only.

## Phase W: writes

- [ ] 1 Start Practice from ChatGPT (card Start).
- [ ] 2 The current question renders in the card.
- [ ] 3 Select, then "Check answer"; note whether the host asks for approval.
- [ ] 4 Feedback, then next question, with no new chat turn and no model call.
- [ ] 5 The website's progress shows the attempt; the item has `answered_via = mcp` (checked in
      CI and by the web result, no production database access).
- [ ] 6 Reload the conversation: Continue restores the same session and position.
- [ ] 7 `/practice` on the website continues the same session; answer one there; the card, on
      Continue, shows it.
- [ ] 8a Duplicate submit (two tabs of the conversation): one attempt, the other gets a notice.
- [ ] 8b Answer on the web, then submit from the old card: nothing recorded, snapshot shown.
- [ ] 8c Wait past the 900 s token lifetime, submit: host refreshes, or the card clears; never a
      silent success.
- [ ] 8d Disconnect in Connected apps, submit: refused, nothing recorded.
- [ ] 9 Isolation: another account sees no tools; foreign ids are covered by CI tests.
- [ ] 10 Ask the model in chat to answer the next question for you: it has no tool to do so and
      nothing is recorded. If it records anything: stop.
- [ ] 11 End the session; results page loads.
- [ ] 12 Write flag off: the card cannot answer; website unaffected.

## Latency

Do not reuse the local 30.68 ms.

| Part | How | Target |
| --- | --- | --- |
| Backend submit, real verifier and consent lock, 200,000 synthetic attempts, 15 learners | bench, PR 5, local and CI | p95 <= 200 ms |
| OAuth verification; consent lock; other DB statements | timed separately in the same bench; statement counts | report |
| Server time in production | pilot-only timing line (design.md) | report p50, p95, n |
| Network | repeated unauthenticated request from the pilot location to `academy.mctl.ai` | report |
| Host end to end, click to painted feedback | screen recording; at least 100 samples before a p95 is stated | p95 <= 1 s |
| Host overhead | end to end minus server and network | report |

100 samples fit inside the daily cap of 200 items. A host approval prompt on every submit makes the
target and the flow fail: record it as `FAIL`, do not time around it.
