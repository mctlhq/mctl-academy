# Requirements

## Goal

One allowed account practises the course Agentic AI Builder inside ChatGPT, later Claude, in one
MCP App card. Answers, results and progress are stored by Academy, and the same session continues
on the website. No model call is required per answer.

## In scope

Practice mode only; one account; one host at a time; a permitted question set; the five existing
tool names; view 1.0.0.

## Out of scope

Mock exam over MCP (#711); any change to view 2.0.0 or its budget; V1 Personal publication (#824);
other learners; marketplace listing; new service, database, session engine or tool family; model
generated questions or answers.

## Criteria (EARS)

Authorization

- THE SYSTEM SHALL take the learner id only from the verified token row.
- IF the account and exact client id are not on the pilot list THEN the tool list, resource list and
  results of `/mcp/me` SHALL be byte-identical to those of the current release.
- IF a token or its consent lacks the scope a tool needs THEN THE SYSTEM SHALL refuse the call,
  whatever the tool visibility says.
- WHEN a write commits THE SYSTEM SHALL hold the consent lock and re-check the presented token in
  the same transaction, so a revocation that finished first refuses the write.
- THE SYSTEM SHALL grant no practice scope without a consent screen that names it.

Sessions

- THE SYSTEM SHALL pass channel `mcp` to every service operation of the MCP adapter.
- IF a session is not a practice session THEN the MCP adapter SHALL return nothing of it and write
  nothing.
- WHEN a submit repeats the same key and payload THE SYSTEM SHALL record one attempt.
- IF the session version or question revision is stale THEN THE SYSTEM SHALL write nothing and
  return the current authorized snapshot.
- WHEN an answer is recorded over MCP THE SYSTEM SHALL store `answered_via = mcp` and the client id.

Learner authority (applies only if D2 is amended)

- THE SYSTEM SHALL mark start, submit and finish `visibility: ["app"]`.
- IF a submit lacks a valid view receipt for this learner, client, session, version and question
  THEN THE SYSTEM SHALL record nothing.
- THE SYSTEM SHALL NOT describe app visibility or a receipt as proof of a human action.

Content (D3)

- THE SYSTEM SHALL send bank text only for questions on the reviewed pilot list whose disclosure
  digest still matches; an absent, empty or unreadable list SHALL send none.
- IF a session holds an item outside the list THEN an MCP write SHALL change nothing.
- WHEN an approval deadline has passed THE SYSTEM SHALL refuse, whatever the flags say.
- THE SYSTEM SHALL send no answer key or explanation before the learner's answer is recorded.
- THE SYSTEM SHALL send no source excerpt over MCP.
- THE SYSTEM SHALL put no bank text in the `content` text of a tool result.

Operations

- Every new flag SHALL be off unless exactly `on`.
- Turning the write flag off SHALL remove the write tools on the next request.
- No log line added by the pilot SHALL carry a learner id, argument, question, answer or token.

Compatibility

- `/mcp` (anonymous) SHALL be unchanged.
- AS metadata, protected resource metadata and the 401 challenge SHALL stay as they are, so #824
  sees the same read-only surface.

Performance

- Backend p95 of submit at most 200 ms with the real bearer check and consent lock.
- Host end-to-end p95 at most 1 s, measured separately.
