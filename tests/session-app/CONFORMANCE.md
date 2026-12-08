# Session view conformance note (issue #708, slice A5a)

Evidence for #708. It does NOT close it: nothing here is registered in production, no commercial host has
been run, and the authorization steps of #746 do not exist yet.

View: `tests/session-app/session-widget.html`, URI `ui://academy/session/1.0.0`, SHA-256
`a3163b8356c4d13345a91a6e3818a0e56c8b0884fa39bf3a48c90133bf7f484c` (40,817 B raw, 10,187 B gzip; budgets 40,960 and
12,288). The pin lives in `tests/session-app-harness.test.mjs`; a changed byte is a new version of the URI.
Harness: `tests/session-app/session-harness.mjs`, synthetic fixtures only (D3), submit marked
`_meta.ui.visibility: ["app"]`, never imported by production code (static check in
`tests/session-app-production-unchanged.test.mjs`).

## Rows

Status values: `PASS` (run in CI once the PR is pushed; until then run locally by the author), `LOCAL` (run on one machine, not in CI), `NOT_RUN`.

| Surface | Era | Status | Where / how |
| --- | --- | --- | --- |
| Reference host stand-in (hand-written, in `e2e/session-app.spec.mjs`), headless Chromium, sandboxed iframe, CSP from `_meta.ui.csp` | legacy 2025-11-25 and modern 2026-07-28 | PASS | `npm run test:e2e` (T9, T3 browser side, T2, T6) |
| Official `AppBridge` of `@modelcontextprotocol/ext-apps` 2.0.4 (initialize, tools/call, open-link, teardown, tool-input and tool-result), same Chromium | legacy and modern | LOCAL | one-off script, 18 of 18 checks passed on 2026-12-07 against the view with SHA-256 `a3163b8356c4d13345a91a6e3818a0e56c8b0884fa39bf3a48c90133bf7f484c` (re-run on exactly those bytes; the script is not kept in the repo, so a change to the view needs a re-run); the package is not a repo dependency, so it is not in CI |
| Keyboard-only run, focus on each new heading, polite live region, 320 px, 44 px targets | both | PASS | `e2e/session-app.spec.mjs` |
| No network request and no CSP violation from the iframe (detector proven: a fetching view is refused under the CSP and is seen reaching the server without it) | both | PASS | `e2e/session-app.spec.mjs` |
| Claude (claude.ai web / desktop / mobile) | n/a | NOT_RUN | |
| ChatGPT | n/a | NOT_RUN | |
| Cursor | n/a | NOT_RUN | |
| VS Code (Copilot) | n/a | NOT_RUN | |
| Goose | n/a | NOT_RUN | |
| Android hosts | n/a | NOT_RUN | |
| Host-observed latency (click to painted feedback) | n/a | NOT_RUN | the bench below is server time only |
| 401/403 and revoked-token behaviour in a host (the view clears or marks unknown on a tool error that looks like an authorization failure; the heuristic is generic) | n/a | NOT_RUN | the view side is covered by T7 in `client/src/__tests__/sessionWidget.test.ts`; no host mapping was observed |
| A limiter 429 in a host (the view shows "service busy", nothing recorded, one manual Try again with the same key, never an automatic retry; a retry of a lost send that gets a 429 stays "unknown", with Retry and Reload; recognised from a JSON-RPC error code, status or message, or a failed result with only text) | n/a | NOT_RUN | the view side is covered by the load tests in `client/src/__tests__/sessionWidget.test.ts`; no host's 429 shape was observed |
| Host asks the user to approve each non-read call (start, submit, finish), and host caching of tool metadata or the view by URI | n/a | NOT_RUN | a matrix row per host, not an assumption (design, "Host constraints carried from A1"); none was observed, so every commercial row above stays NOT_RUN |

## MCP submit latency (task 3): LOCAL

Script: `node tests/session-app/mcp-submit-bench.mjs` (needs `DATABASE_URL`, `BETTER_AUTH_SECRET`). It reuses the
T14 method of `scripts/bench/practice-session-latency.mjs`, which is imported and not changed. The course differs:
the web bench measures the largest real course (90 published questions), this one measures a course that holds all
312 synthetic questions (a larger one, so not a flattering choice). The real content bundle is parsed in the bench
process to read counts only; no text is kept or sent anywhere:
200,000 synthetic attempts, 15 workers, 300 warm-up and 3,000 measured submits per run, five runs, p95 by nearest
rank, verdict on the median of the five (limit 200 ms, spread 50 ms).

Path measured: in-process request to the real personal router (`createPersonalMcpRouter`), JSON-RPC `tools/call`
over the legacy stateless transport, schema validation, the harness tool, the real A4 service on the app pool of
`server/db.mjs`, PostgreSQL 17.12 on 127.0.0.1, Node 26.12.1.

Run of 2026-12-07 (one machine, a laptop that was not idle):

| Run | submit p50 ms | submit p95 ms | load before -> after |
| --- | --- | --- | --- |
| 1 | 22.47 | 30.68 | 3.81 -> 3.66 |
| 2 | 22.39 | 30.37 | 3.66 -> 3.69 |
| 3 | 27.75 | 50.28 | 3.69 -> 4.99 |
| 4 | 23.24 | 32.83 | 4.99 -> 5.71 |
| 5 | 22.59 | 30.48 | 5.71 -> 6.14 |
| median | 22.59 | 30.68 | |

Spread of the five p95 values 19.91 ms. Verdict printed by the bench: met (limit 200 ms, spread 50 ms). Statements
per operation on the service connection: start 22, get 5, submit 13.

Machine load: the first run began at load average 3.81 (below 4, as asked) but the load rose during the five
runs and ended at 6.14, because other work was running on the machine. Runs 3 to 5 therefore ran at or above 4,
and run 3 is visibly slower. The figure is LOCAL and noisy; it is not a production number.

Authorization steps NOT included (none exists yet, #746):

- bearer verification: the token is a stub (`harness-<learner>`); no token row read, no revocation or expiry
  check, no auth-pool query (the web bench reads a better-auth session on the auth pool for every request);
- the `academy_oauth_lock_consent` step and any consent or scope check (the practice scopes do not exist);
- the view receipt, minted or verified;
- the D3 filter (the questions are synthetic, so no allowlist lookup);
- production limiter values (the limiters are in the path with limits that cannot be reached);
- the request log, and the real network (Cloudflare, Traefik); the app is called in process.

Each of these will add to every figure above.

## View 2.0.0 (issue #711, A8a tasks 2 and 3): mock screens

View: `tests/session-app/session-widget-2.0.0.html`, URI `ui://academy/session/2.0.0`, SHA-256
`5156ead58ec31b6cea308baa99a32894d0dcbb2618339a084a5cc3d3f36825e2` (61,439 B raw, 15,076 B gzip -9; budgets 61,440
and 16,384, A8-D5). The pin and the budget live in `tests/session-app-view-2.test.mjs` (no database). View 1.0.0 is not
changed and its digest is checked again there. The practice behaviour of 2.0.0 is the whole practice suite of 1.0.0
run on it (`client/src/__tests__/sessionWidget2Practice.test.ts`), with one case that does not apply (a mock is no
longer read as a practice card) and one test fixture changed to a different unknown mode.

Notes for later tasks. (1) The raw size is 61,439 of 61,440 B after the A7-D7 repeat disclosure was added (it was 192 B
short of fitting; comments were trimmed to make room): any further change to the view needs the A8-D5 budget revision
("revisit after the first build") from the owner, not a quiet bump of the pin. (2) The view reads an expired mock in the
shape the A7 code on main emits (`status: finished`, `finishedReason: expired`, no `correct` in the counts) and does
not read `finalizationPending`; design.md's MCP read shape (`expired: true, finalizationPending: true`) must be lined
up with it when the MCP read amendment is written. (3) The entry heading shows the course id, not the title that
`academy_course` returns, and an unreadable delivered mock says "The practice session could not be read": presentation
gaps, not safety ones. (4) `e2e/session-app-mock.spec.mjs` needs no database, but under the main `playwright.config.ts`
its `webServer` starts the app, which needs `DATABASE_URL`: it runs in CI, and locally only with a config that has no
`webServer`. `client/vite.config.ts` (test-only `server.deps.external`) is the one non-test file this work touches and
does not affect the build.

What stands in for the A7 service: `tests/session-app/mock-memory.mjs`, a DB-free store that runs the real pure
policy of the server (`planNewMockSession`, `decideMockSubmit`, `decideMockFinish`, `planMockFinalization`,
`projectMockSnapshot`, `projectMockSummary`, `pageMockResults`, `mockAvailability`). Its snapshots, summaries and
typed refusals therefore have the shapes the real service builds. It is NOT the A8a harness (task 4): it has no
database, no transaction or lock, no database clock (the clock is `setNow`), no daily cap, no replace of an active
session, no MCP route and no era. Two differences from production: a mock starts on the `web` channel (the real
service refuses a mock over MCP, D2), and a read of an expired mock does not finalize (the A7-D3 rule for the future
MCP read).

| Test | Status | Where |
| --- | --- | --- |
| T1: production byte-identical, no view and no write tool registered, 2.0.0 and the stand-in unreachable from `server/`, `shared/`, `migrations/`, `scripts/` | PASS (no database) | `tests/session-app-production-unchanged.test.mjs`, `tests/session-app-view-2.test.mjs` |
| T2: key recovery, view side: a right and a wrong answer give the same DOM, announcements and messages until finalization; no key, explanation or source text in the DOM or any message; a snapshot that leaks `correct` or `skipped` while active is refused; a delivered item verdict is never drawn | PASS (jsdom, stand-in) | `client/src/__tests__/mockSessionWidget.test.ts` |
| T2: key recovery from the service (the real route, the database and the real finalization) | NOT_RUN, needs task 4 | |
| T8: keyboard-only mock flow, arrow keys write nothing, polite announcements, focus on each new heading, 320 px, 44 px targets, no request and no CSP violation under `connect-src 'none'` | PASS (headless Chromium, sandboxed iframe, host stand-in over the in-memory stand-in; no database) | `e2e/session-app-mock.spec.mjs` |
| T10: size, digest, no external reference | PASS | `tests/session-app-view-2.test.mjs` |
| T10: official `AppBridge` of `@modelcontextprotocol/ext-apps`, either era | NOT_RUN | the package is not a repo dependency and the earlier one-off script was not kept; the stand-in has no MCP route, so an era is not meaningful for it |
| Task 3: the weakest-domain rule is shared: `client/src/exam/weakestDomain.ts` (A7, unchanged) is what both web results screens call; the view cannot import TypeScript, so it carries a copy and 12 data fixtures plus 2 meta tests (14 tests in all) keep the copy honest (answered, unanswered, withdrawn, ties both ways, all perfect, nothing scored, unknown title) against the function and the mounted `ServerMockResultsScreen` | PASS | `client/src/__tests__/mockResultsViewParity.test.ts` |
| T3 to T7 and T9 (clock, finalization, expiry, replace, concurrency, cap, erasure, the real refusals, the web component half of T7) | NOT_RUN, need task 4 (the harness with the A7 domain, test-only write tools and a controllable database clock) | |

Not proven by anything above: that the real A7 service produces what the stand-in produces (the policy is shared,
the persistence is not); the `mock_unavailable` deficits (the existing harness does not surface them, so over the real
start the view shows a generic typed refusal); the timer against the real database clock; any host.

## What this note does not claim

- No scored write over MCP exists in production (D2); the harness is the only place a session tool is registered.
- No Academy question text, option or answer key was used (D3); the banks are synthetic.
- The view is not served by any production resource list: registering it is A5b and needs its own authorization.
