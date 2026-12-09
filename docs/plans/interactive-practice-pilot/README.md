# Interactive Practice in ChatGPT and Claude: personal pilot proposal

Issue #746 (parent #634). Related #707, #708, #709, #747, #710, #711, #824.

Status: **proposed. GO_RESEARCH only.** Nothing here is implemented, approved or activated.
D2 (no scored writes over MCP) and D3 (no question-bank payload to AI hosts without written
permission) stay in force until the owner changes them in writing. This directory is not a
DevLoop proposal and carries no approval digest.

Written against mctl-academy `9a1b135` (0.1.146), 2026-12-09. It extends, and does not replace,
the section "Tracked by #746" of the A4 proposal and the A5 proposal in mctl-gitops
(`platform-gitops/agents-state/mctl-academy/proposals/issue-707-*` and `issue-708-*`).

| File | Content |
| --- | --- |
| [requirements.md](requirements.md) | Goal, scope, acceptance criteria |
| [design.md](design.md) | Adapter, tools, scopes, content gate, web resume |
| [tasks.md](tasks.md) | Minimal pull request sequence and tests |
| [implementation-plan.md](implementation-plan.md) | Per-PR files, order, parallelism, gates |
| [pilot-question-candidates.md](pilot-question-candidates.md) | Candidate question ids for PR 7 |
| [evidence.md](evidence.md) | Current state with file and line references |
| [decisions.md](decisions.md) | D2 and D3 amendments, owner decision matrix |
| [threat-model.md](threat-model.md) | Threats, controls, residual risk |
| [auth-matrix.md](auth-matrix.md) | Authorization per tool, host compatibility |
| [acceptance.md](acceptance.md) | Pilot checklist and latency measurement |
| [rollout.md](rollout.md) | Activation, rollback, emergency disable |
| [dependencies.md](dependencies.md) | #746, #708, #747 and what they do not block |

## The short answer

The pilot needs no new engine, backend, database, migration or tool family, and the practice view
`ui://academy/session/1.0.0` can be used **unchanged**. It does need a production adapter, two
OAuth scopes, a content gate, server-enforced end dates, a per-account web switch and two written owner decisions.

Neither ChatGPT nor Claude documents any signal by which the server could verify that a person,
and not a model or a script, caused a tool call. A pilot with in-card answering is therefore only
possible if the owner **accepts that residual risk for the owner's own account**. No control in
this proposal removes it.

## What is already done

- Server session runtime (A4) with ownership, versions, idempotency receipts, daily caps per
  channel, erasure. `ACADEMY_SESSIONS` is **on** in production; web session routes answer.
- Web client session controller (A6 PR1), merged, flag off, tested locally.
- Practice view 1.0.0 and a test harness registering the five tools over the real service.
- OAuth server with CIMD for `claude.ai` and `chatgpt.com`, revocation, consent fence.
- Read-only in-card tool calls observed in claude.ai and ChatGPT web on 2026-12-05 (catalogue
  and dashboard views, not this one).

## What can be built without changing D2

All of these still need GO_IMPLEMENTATION, and anything that sends bank text to a host needs D3.

- Service hooks, recording of the MCP client id, the channel fix (PR1).
- Practice scopes, consent copy, operator revoke command (PR2).
- Read-only session card: `academy_get_session` and `academy_session_results` (PR3). With an
  empty content list it serves no bank text, so it can merge and release before D3.
- The approved content list (PR7), once D3 permission is written.
- Per-account web practice switch (PR4).
- Latency bench with the real bearer check (PR5).

Only PR6 (start, submit, finish) needs D2.

## Minimal critical path

1. Owner decisions O1 to O5 in [decisions.md](decisions.md).
2. PR1, PR2, PR3, PR4, PR5, PR7. Release with every flag off.
3. Read-only host phase in ChatGPT: scope step-up, rendering, `_meta` hidden from the model,
   app-only tool hidden from the model. Stop here if any fails.
4. PR6, only with the D2 amendment. Release with the write flag off.
5. Enable writes for one account and one host. Run [acceptance.md](acceptance.md).
6. Repeat the host steps in Claude.

## What only a real host can answer

Scope step-up behaviour; whether app-only tools are really hidden from the model; whether `_meta`
reaches the model; whether results of in-card calls enter the conversation; per-call approval
prompts; caching of tool metadata and view; 401, 403 and 429 shapes; end-to-end latency. Every one
of these is `NOT_RUN` today.
