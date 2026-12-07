# Web mock exam routes (issue #710, A7, PR2a: server half; PR2b: client half, below)

Behind `ACADEMY_MOCK_SESSIONS` (exactly `on`, needs `ACADEMY_SESSIONS`, default off). The server half has no
client screen; the client half is described under "The client half (PR2b)". No flag was enabled anywhere and no
production system was touched.

## What the flag does

- Builds the session service with the mock policy (`mockEnabled`, PR1). With it off every mock request is
  `mode_not_available` and the purge skips unfinished mock rows, as on main.
- Adds no route to the five of `/api/practice-sessions`, which now carry a mock: `POST /start` with
  `mode: "mock_exam"`, `POST /submit` with `answer`, `clear`, `flag` or `unflag` (any item; answers `action` and a
  snapshot, never a feedback), `POST /finish`, `GET /session` with an optional `position` (the item whose card is
  returned), `GET /results`. The A4 machinery is unchanged: per-address and per-learner limits, same-origin check on
  writes, web session, 8 KiB body, idempotency, `Cache-Control: no-store`.
- Mounts one read, `GET /api/practice-sessions/mock-availability?courseId=...`: the counts of the one availability
  function (`available`, `reason`, `questionCount`, `timeLimitMinutes`, `discloseBankSize`, `bankSize`, per-domain
  `need` and `eligible`, `deficits`). Counts only. `bankSize` and the per-domain `eligible` are always returned;
  `discloseBankSize` is the course's request that the client show them (A7-D7), the server does not withhold them,
  and the expected overlap is derived by the client from `need` and `eligible`. A bank or a configuration that
  cannot be read is `503 temporarily_unavailable`, never a deficit or an empty answer. A start that cannot be offered answers `409 mock_unavailable`
  with `reason` and `deficits` and writes nothing; practice is unaffected.
- Adds `webMockSessions: true` to `GET /api/sign-in-options` (uncached) when the flag is on and the session routes
  are mounted. Absent otherwise; then the answer is main's, byte for byte.

## What it does not do

The mock is served on the web channel only: the routes never pass a channel, and the MCP channel cannot reach a
mock row. No MCP session tool, scope or mutation is added (A4 D2); the MCP mock read shape is A8. The public
`academy_course` tool has its own flag, `ACADEMY_MCP_MOCK_AVAILABILITY` (see `mcp-local-adapter.md`).

## The client half (PR2b)

- Capability: a signed-in learner reads `webMockSessions` from `GET /api/sign-in-options` (the one read per page
  load that the nav already makes). An explicit `true` shows the server-backed mock; absent shows the client mock
  as before. A read that fails or is malformed is an error with a retry, never "off"; the one exception is a
  browser whose last good answer (`academy.web-mock-capability.v1`) was `off`. A remembered `on` is never used.
  A guest never reads it and never has a server mock.
- The client keeps one thing for a server mock: its session id, per owner and course, under
  `academy.mock-session.v1.<[owner, course]>`, so that the results of a finished exam survive a reload. The exam
  itself (questions, answers, flags, deadline) is the server's and is read from it.
- An in-progress client mock (`academy.mock.session.v1.<owner>.<course>` in sessionStorage) at the time the
  capability turns on finishes on the old path; nothing is started on the server over it.
- The countdown uses `serverNow` and `expiresAt` of each response and the monotonic clock; the estimate of the
  latest request replaces the older one, and the tab coming back (visibility, focus, page show) re-reads the exam
  once. When the countdown ends the client asks the server and shows what it says; it finalizes nothing.
- Start screen copy (A7-D7): the bank size (only when the course's `discloseBankSize` asks for it), that most
  questions repeat (when two mocks are expected to share more than half of a mock), and that the mock is not
  proctored, not an official exam and not a prediction.
- Results are the server's summary; the weakest domain is the one shared rule `client/src/exam/weakestDomain.ts`.

## Evidence

`tests/practice-sessions-mock-routes.test.mjs` (contract, T12 IDOR and CSRF, T14, channel),
`tests/practice-sessions-mock-parity.test.mjs` (T13), `tests/web-mock-sessions-flag.test.mjs` (T16: flag off equals
main, recorded in `tests/fixtures/mock-flag-off-capture.json` from main a2a953c),
`tests/academy-mcp-mock-availability.test.mjs` and `tests/academy-mcp-mock-availability-boot.test.mjs` (A7-D6: the
counts, and the boot that an unreadable mock block stops).

## Rollback

Turn `ACADEMY_MOCK_SESSIONS` and `ACADEMY_MCP_MOCK_AVAILABILITY` off and wait for all pods; keep the tables. Never
roll below the A4 PR1 release while mock rows exist.
