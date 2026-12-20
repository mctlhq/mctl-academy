# Session view conformance note (issue #708, slice A5a)

Evidence for #708. It does NOT close it: nothing here is registered in production, no commercial host has
been run, and the authorization steps of #746 do not exist yet.

View: `tests/session-app/session-widget.html`, URI `ui://academy/session/1.0.0`, SHA-256
`a3163b8356c4d13345a91a6e3818a0e56c8b0884fa39bf3a48c90133bf7f484c` (40,817 B raw, 10,187 B gzip; budgets 40,960 and
12,288). The pin lives in `tests/session-app-harness.test.mjs`; a changed byte is a new version of the URI.
View 1.1.0 (issue #746, served by /mcp/me in 0.1.160 and 0.1.161): `tests/session-app/session-widget-1.1.0.html`, URI
`ui://academy/session/1.1.0`, SHA-256 `7337f485c6cfeafa5f79bda8489a76a30c68ec7535ede8d7351da72370d408bc` (40,959 B raw,
10,181 B gzip; same budgets). It is 1.0.0 plus one reading: a successful result whose `snapshot` is null is "no
practice session is open", delivered or read by course. academy_get_session answers no open session of a course that
way, not as `not_found` with `isError`, because ChatGPT renders no view for an error result (seen 2026-12-12 on
chatgpt.com: a progress error and the session `not_found` both came back as bare JSON, while a progress result
rendered its view). The 1.0.0 suite runs on it unchanged (`client/src/__tests__/sessionWidget11.test.ts`), with three
1.1.0 cases. The harness and `tests/session-app-harness.test.mjs` served and pinned 1.1.0 at that point; 1.0.0 stays pinned in
`tests/session-app-view-2.test.mjs`.
View 1.2.0 (served by /mcp/me since 0.1.162): `tests/session-app/session-widget-1.2.0.html`, URI
`ui://academy/session/1.2.0`, SHA-256 `b10ca3ea9851d110ad1ed19b415150d751f9506e48dfa64c1d792b2ab8828377` (41,491 B raw, 10,069 B gzip; raw budget raised to
45,056 for the palette CSS, gzip budget unchanged). It is 1.1.0 in the MCTL palette, and the height it reports never
shrinks and stops at 700 px since view 1.10.0, 560 px before (the card scrolls past that); `e2e/session-app.spec.mjs` checks the reported heights, and
fails on 1.1.0. The 1.1.0 suite runs on it unchanged (`client/src/__tests__/sessionWidget12.test.ts`).
View 1.3.0 (served by /mcp/me since 0.1.163): `tests/session-app/session-widget-1.3.0.html`, URI
`ui://academy/session/1.3.0`, SHA-256 `27e22946fa6f621da21b2de18470e2e68dc6bb1ab592481cc04c66f2c5d28f30` (41,516 B raw,
10,137 B gzip; same budgets). It is 1.2.0 plus one reading: a delivered `not_found` error that keeps the course key
came from an unknown session id (a lookup by the pilot course with no session is a null snapshot since 1.1.0), so it
says "That practice session no longer exists." instead of "No practice session is open."; without the key it is
another course, as before, null snapshot included. While Start is in flight the card with no session says "Starting practice…" instead of falling back to "No practice session is open.". The 1.1.0 suite and three 1.3.0 cases run on it (`client/src/__tests__/sessionWidget13.test.ts`).
View 1.4.0 (served by /mcp/me from the next release after 0.1.163): `tests/session-app/session-widget-1.4.0.html`, URI
`ui://academy/session/1.4.0`, SHA-256 `f93900b0e3bff63ac0d5acada72da29f1a8aa4b5b8f7deaa707ab0ec92cd3b21` (43,234 B raw,
10,539 B gzip; same budgets). It is 1.3.0 plus Back on the results list of a finished session: it hides the list
and returns to the summary, where Show results is offered again, with no tool call; a failed page of the hidden
list leaves no Try again behind. A feedback source with an https
address is a link-styled button (no anchor, no href) that asks the host to open it (`ui/open-link`, only when the host declares `openLinks`); otherwise its address is
shown as text under its title. The 1.1.0 and 1.3.0 cases and
four 1.4.0 cases run on it (`client/src/__tests__/sessionWidget14.test.ts`).
View 1.5.0 (served by /mcp/me from the next release after 0.1.164): `tests/session-app/session-widget-1.5.0.html`, URI
`ui://academy/session/1.5.0`, SHA-256 `da48103845c8c5e799cf49a33af603e9d83012cada68fd58c78e457ae64b6c0f` (45,024 B raw,
10,916 B gzip; same budgets). It is 1.4.0 plus one read after a submit, skip or finish of unknown outcome. Seen on
2026-12-12 on chatgpt.com (#747): a submit the server refused (`stale_item`, an expired view receipt) read as "We
could not confirm that this went through". The read never replaces the card and never removes Retry, because a lost
response may hide a recorded answer that only Retry replays: a changed or finished session is said in the notice, an
unchanged one gives Retry the fresh receipt (the receipt is not part of the action hash). The read is made once per
unknown outcome and is ignored if the learner acted meanwhile; a failed read changes nothing. A text-only authorization refusal, of a write or of the read, asks to reconnect. The 1.4.0 cases and eight
1.5.0 cases run on it (`client/src/__tests__/sessionWidget15.test.ts`).
View 1.6.0 (served by /mcp/me from the next release after 0.1.166): `tests/session-app/session-widget-1.6.0.html`, URI
`ui://academy/session/1.6.0`, SHA-256 `cdbab7a343d4e9fa35b9fce27751d1e094f6bfd040bf089c8bdfcc370bbd23b6` (45,041 B raw,
10,926 B gzip; same budgets). It is 1.5.0 plus one reading: a result without `isError` whose `structuredContent`
carries `error` is the typed refusal it already read as an error (`classify`, and a delivered result in
`fromDelivered`); the error shape is still read. The server answers every refusal but authorization that way (#746
`design.md`, amendment of 2026-12-13, mctlhq/mctl-gitops#3395), because ChatGPT hands the view no `structuredContent`
of an error result. Two comments were shortened to stay inside the raw budget. The 1.5.0 cases and seven 1.6.0 cases
run on it (`client/src/__tests__/sessionWidget16.test.ts`); two cases on 1.5.0 pin the amendment's claim that a cached
1.5.0 never shows a refusal answered as a result as a recorded answer.
View 1.7.0 (served by /mcp/me from the first release that carries it): `tests/session-app/session-widget-1.7.0.html`, URI
`ui://academy/session/1.7.0`, SHA-256 `3361c2f40f5f300e038e452843a9856565865063988e10f504b5e537a5d2f271` (45,043 B raw,
10,944 B gzip; same budgets). It is 1.6.0 with one change to links: a `ui/open-link` the host does not answer within
10 s counts as refused, and the address of a refused or unanswered link goes to a line of its own, not in place of
the link; only the latest click writes it, and leaving
its screen, or a newly delivered result, clears it.
The 1.6.0 cases and five 1.7.0 cases run on it (`client/src/__tests__/sessionWidget17.test.ts`).
View 1.8.0 (served by /mcp/me from the first release that carries it): `tests/session-app/session-widget-1.8.0.html`, URI
`ui://academy/session/1.8.0`, SHA-256 `0734728cadec3d19e7c5a93b6a3c3f27e960672b25e16096f064cef4e08c2181` (45,017 B raw,
10,953 B gzip; same budgets). It is 1.7.0 with three changes: a refusal of a Retry of an unknown write says the earlier
try may or may not be recorded instead of "Nothing was recorded" (the content gate refuses an exact replay too, once
its item is withdrawn); a link answered or timed out after teardown writes no address; and a null snapshot means
"No practice session is open" only on a result with neither `isError` nor an `error` field
(of any type: a result with one is never read as a success); and a link clicked after teardown sends nothing. Six
comments were
shortened to stay inside the raw budget.
The 1.7.0 cases and seven 1.8.0 cases run on it (`client/src/__tests__/sessionWidget18.test.ts`).
View 1.9.0 (served by /mcp/me from the first release that carries it): `tests/session-app/session-widget-1.9.0.html`, URI
`ui://academy/session/1.9.0`, SHA-256 `b9dec579d21eac88683989059c20f5982ea632c794584d92bb568885441f2b16` (45,408 B raw,
11,039 B gzip; raw budget raised to 45,568 B, gzip budget unchanged). It is 1.8.0 with one change: a start refused with
`no_eligible_questions` says no new or missed questions are available, instead of the generic refusal, and offers Practice
all again, a start of the same course with `filter: "all"`. A refusal of that start is the generic one, and a session
that starts clears the offer.
The 1.8.0 cases and four 1.9.0 cases run on it (`client/src/__tests__/sessionWidget19.test.ts`).
View 1.10.0 (served by /mcp/me from the first release that carries it): `tests/session-app/session-widget-1.10.0.html`,
URI `ui://academy/session/1.10.0`, SHA-256 `e9876133bec6a82916c6bd90ab39fa683f17accef6cfb4e8bcfaf7f9a4c2b71c` (45,724 B raw,
11,107 B gzip; raw budget 46,080 B, gzip budget unchanged). It is 1.9.0 with one change: the count and Next of an
answered question are one footer stuck to the bottom of the card, and the card may report up to 700 px, not 560.
The harness and `tests/session-app-harness.test.mjs` serve and pin 1.10.0; 1.2.0 to 1.9.0 stay pinned in their files.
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

### The pilot's own submit (issue #746, PR5): LOCAL

Script: `node tests/session-app/mcp-pilot-submit-bench.mjs` (needs `DATABASE_URL`). The same request path through the
production handler, with every step the list above leaves out except the last: the bearer check on a real token row,
the consent reads, the consent lock and the token re-read inside the write transaction, the question list (30 of 312
synthetic questions), the view receipt verified and minted, and the production limits. 200,000 attempts of 700 other
learners; the pilot is one account, so the submits are sequential. Five runs of 300 measured submits after 30 warm-up
submits, p95 by nearest rank, limit 200 ms on every run.

Run of 2026-12-10 (a laptop busy with other work, load average 27 falling to 19):

| Era | submit p50 ms (range of five runs) | submit p95 ms (range) | worst run |
| --- | --- | --- | --- |
| 2025-11-25 and older | 4.98 to 5.24 | 5.73 to 6.14 | 6.14 |
| 2026-07-28 | 5.36 to 6.23 | 6.59 to 10.90 | 10.90 |

Met. The figures are not comparable with the table above, which ran 15 learners at once, and they leave out the
network (Cloudflare, Traefik) and the host.

## View 2.0.0 (issue #711, A8a tasks 2, 3 and 5): mock screens

View: `tests/session-app/session-widget-2.0.0.html`, URI `ui://academy/session/2.0.0`, SHA-256
`c282c302749c97a306844f21d81023146dec83128d5d542ac4910c87c714e318` (63,214 B raw, 15,536 B by gzip(1) -9 and 15,510 B
as the budget test measures it, zlib with no file name; budgets 65,536 raw and 16,384 gzip, A8-D5 as revised on
2026-12-08). The pin and the budget live in `tests/session-app-view-2.test.mjs` (no database); the harness test
(`tests/session-app-mock-harness.test.mjs`) pins the same digest for what `resources/read` serves.

Re-pinned in place (A8a task 5). Task 5 changed the view's bytes and kept the URI `ui://academy/session/2.0.0`. The
rule that a changed byte is a new URI version protects hosts that may hold a published view; 2.0.0 has never been
registered or served outside `tests/` (T1), so no host can hold it, and its new bytes were re-pinned under the same
URI (the digest before task 5 was `5156ead58ec31b6cea308baa99a32894d0dcbb2618339a084a5cc3d3f36825e2`, 61,439 B raw).
From its registration on, any change is a new version. View 1.0.0 is not
changed and its digest is checked again there. The practice behaviour of 2.0.0 is the whole practice suite of 1.0.0
run on it (`client/src/__tests__/sessionWidget2Practice.test.ts`), with one case that does not apply (a mock is no
longer read as a practice card) and one test fixture changed to a different unknown mode.

Notes for later tasks. (1) The raw size was 61,439 of 61,440 B after the A7-D7 repeat disclosure was added; the owner
revised A8-D5 on 2026-12-08 (raw 65,536 B, gzip unchanged), and task 5 used 1,775 B of it (review rounds 1 and 2 included). Any later change to the view
needs its own task and owner GO, and, if it does not fit, a new A8-D5 decision, never a quiet bump of the pin. (2) The view reads an expired mock in the
shape the A7 code on main emits (`status: finished`, `finishedReason: expired`, no `correct` in the counts) and does
not read `finalizationPending`; design.md's MCP read shape (`expired: true, finalizationPending: true`) must be lined
up with it when the MCP read amendment is written. (3) Closed by task 5: the entry heading shows the title that
`academy_course` returns (the id when it has none), and an unreadable delivered mock says "The mock exam could not be
read." (4) `e2e/session-app-mock.spec.mjs` needs no database, but under the main `playwright.config.ts`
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
| T2: key recovery from the service (the real service and the database, through the real personal MCP router) | PASS (database, both eras; see the harness section below) | `tests/session-app-mock-harness.test.mjs`, `client/src/__tests__/mockSessionWidgetHarness.test.ts` |
| T8: keyboard-only mock flow, arrow keys write nothing, polite announcements, focus on each new heading, 320 px, 44 px targets, no request and no CSP violation under `connect-src 'none'` | PASS (headless Chromium, sandboxed iframe, host stand-in over the in-memory stand-in; no database) | `e2e/session-app-mock.spec.mjs` |
| T10: size, digest, no external reference | PASS | `tests/session-app-view-2.test.mjs` |
| T10: official `AppBridge` of `@modelcontextprotocol/ext-apps` 2.0.4, both eras, view 2.0.0, over the harness | LOCAL (30 of 30 checks, 15 per era, 2026-12-09 on the task 5 bytes after review round 2; first run 2026-12-08 on the earlier bytes; not in CI: the package is not a dependency) | `tests/session-app/appbridge-run.mjs`; see the harness section below |
| Task 3: the weakest-domain rule is shared: `client/src/exam/weakestDomain.ts` (A7, unchanged) is what both web results screens call; the view cannot import TypeScript, so it carries a copy and 12 data fixtures plus 2 meta tests (14 tests in all) keep the copy honest (answered, unanswered, withdrawn, ties both ways, all perfect, nothing scored, unknown title) against the function and the mounted `ServerMockResultsScreen` | PASS | `client/src/__tests__/mockResultsViewParity.test.ts` |
| T3, T4, T5, T6, T7, T9 against the real service (clock, finalization, expiry, conflicts, availability, parity with the web component, call counts, the limiter) | PASS (database; the harness section below lists what each proves and the controls that were reverted) | `tests/session-app-mock-harness.test.mjs`, `client/src/__tests__/mockSessionWidgetHarness.test.ts` |
| T11 to T21 (A8a task 5): the view follow-ups (a) to (h); see "A8a task 5" below | PASS (jsdom: stand-in, and the database for T11 and T16) | `client/src/__tests__/mockSessionWidget.test.ts`, `client/src/__tests__/mockSessionWidgetHarness.test.ts` |
| Replace of an active mock by a new start, the daily cap, learner erasure and the purge through the card | NOT_RUN | covered by the A7 server tests (`tests/session-mock-*.test.mjs`) without a card; no card test drives them |

Not proven by anything above, as it stood after tasks 2 and 3 (task 4 closed the first three; see the harness section): that the real A7 service produces what the stand-in produces, the `mock_unavailable` deficits over the real start, the timer against the service clock; and any host.

### A8a task 5: view follow-ups (2026-12-09)

What changed in the view, all under `tests/`: (a) a start refused with `mock_unavailable` switches the entry screen to
its unavailable block, built from the refusal's top-level `deficits` (domains named by id, as the refusal carries
them; no bank-size line and no repeat disclosure, which came from the course read; no mock start; a refusal with an
empty list shows the sentence alone; a malformed one keeps the generic text; `reason` is never shown); (b) the entry
heading shows the course `title` as text, or the id when the title is missing, empty or not a string; (c) an unreadable
delivered snapshot with `mode: "mock_exam"` says "The mock exam could not be read."; (d) `resultsSpec.ok` refuses a
summary of another `sessionId`, mock and practice; (e) while a start's outcome is unknown both start controls are
disabled and `startMock` refuses, so only Retry (same key) and Reload remain, and a Reload that fails (lost, busy or
refused) leaves the start unknown, since a read never settles a write; (f) Reload from the mock entry reads
`{courseId, mode: "mock_exam"}`, and its not-found says "No mock exam is open for this course."; (g) the course read is
refused unless its `id` is the course asked for. (h) is tests only. `tests/session-app/appbridge-run.mjs` now checks
the entry heading as "Mock exam: Course course-m" (b).

The rule that a read never settles a write is global in 2.0.0, not limited to a mock start: `perform()` keeps
`S.unknown` across a read, and `typed()`, `busy()` and `lost()` keep the unsure wording while it holds. It applies to
every retryable write, a practice submit, skip, start and finish included. This is a deliberate difference from 1.0.0,
whose `perform()` clears the unknown write before any read (`session-widget.html:436`): there a lost practice submit
followed by a Reload that fails is forgotten, the notice of a lost read says "Nothing was changed.", and the submit
can no longer be retried with its first key. In 2.0.0 answering stays disabled, the notice stays "may or may not be
recorded", and Retry resends the first try (review round 3, R3-spec-2). The shared practice suite pins both sides.

Each test was shown to be a detector: with its control mutated it failed, and with the view restored (byte-identical,
checked by SHA-256) it passed. For T11 to T17 the control is the new behaviour reverted; for T18 to T21 an existing
view line, mutated in a scratch copy only. Task 5 also names an existing line for T13 (`:287`, `:289`, the refusals in
`readMockSnapshot`); that mutation makes the leaking snapshot readable, so it exercises the T2 no-leak refusal and not
the mode-dependent wording of (c). The control recorded for T13 is therefore (c) reverted (review round 3).

| Test | Where | Control mutated | Red with it | Green restored |
| --- | --- | --- | --- | --- |
| T11 (a) | both vitest files (harness: thin-bank start; jsdom: deficits, empty list, three malformed refusals) | the `mock_unavailable` branch of `typed()` disabled; for the empty list, the list appended with no deficits (review round 1) | yes (2 tests; 1 for the empty list) | yes |
| T12 (b) | `mockSessionWidget.test.ts` | the heading renders `S.courseId` again | yes | yes |
| T13 (c) | `mockSessionWidget.test.ts` (the T2 unreadable-mock cases expect the mock wording; a new test keeps the practice wording) | (c) reverted: the unreadable-snapshot wording of `fromDelivered` fixed to "practice session" (review round 3) | yes (4 tests: T13 and the three T2 unreadable-mock tests) | yes |
| T14 (d) | `mockSessionWidget.test.ts` | the `sessionId` check of `resultsSpec.ok` removed | yes | yes |
| T15 (e) | `mockSessionWidget.test.ts` (lost start: controls disabled, Retry keeps the key) | start controls disabled only in flight | yes | yes |
| T15 (e), failed Reload | `mockSessionWidget.test.ts` (lost start, then a lost, a busy and a refused Reload: no enabled start, Retry and Reload offered, Retry keeps the key) | `perform()` clearing `S.unknown` before a read again (review round 1) | yes | yes |
| T15 (e), failed Reload wording | `mockSessionWidget.test.ts` (the same lost, busy and refused Reload: the notice keeps "may or may not be recorded" and never says "Nothing was recorded" or "Nothing was changed") | `typed()`, `busy()` and `lost()` each with its refusal wording whatever `S.unknown` holds, one at a time (review round 2) | yes (each of the three) | yes |
| T15 (e), lost practice start | `mockSessionWidget.test.ts` (a lost practice start: "Mock exam" disabled, a forced click sends no course read, Reload reads `{courseId}` without `mode`) | "Mock exam" disabled only in flight; `openMock` without its `!S.unknown` guard; each alone and both (review round 2) | yes (each) | yes |
| T15 (e), the guard | `mockSessionWidget.test.ts` (the rendered controls are disabled, so the test re-enables "Yes, start the exam" by hand to reach `startMock`) | `startMock` without its `S.unknown` guard | yes | yes |
| T16 (f) | `mockSessionWidgetHarness.test.ts` (a practice session active; recorded and unrecorded lost start) | `reload()` without `mode`, `gone()` without the mock-entry wording | yes (2 tests) | yes |
| T17 (g) | `mockSessionWidget.test.ts` | the `id` check of `courseSpec.ok` removed | yes | yes |
| T18 (h) | `mockSessionWidget.test.ts` (answer, clear, flag, unflag, with and without a receipt) | the `viewReceipt` assignment in `submit()` removed | yes | yes |
| T19 (h) | `mockSessionWidget.test.ts` (driven without a view change: More results answered `session_finished` with another session's snapshot) | the `sessionId` comparison of `keep` in `adopt()` removed | yes | yes |
| T19 (h), the cache reuse of `adopt()` (`same`, `prev.snap.sessionId === snap.sessionId`) | NOT_RUN: it cannot be driven without a view change (review round 3, R3-spec-1) | the comparison removed: no test fails (checked, all three mock vitest files green) | n/a | n/a |
| Read never settles a write, practice (R3-spec-2) | `sessionWidget.test.ts` via `sessionWidget2Practice.test.ts` (a lost submit, then a lost, a busy and a refused Reload: answering disabled, the unsure notice, Retry resends the first try; the 1.0.0 run pins the old behaviour) | `perform()` clearing `S.unknown` before a read again (3 tests); `typed()`, `busy()` and `lost()` each with its refusal wording, one at a time (1 test each) | yes | yes |
| T20 (h) | `mockSessionWidget.test.ts` | `i.status !== "withdrawn"` removed from `itemLine` | yes | yes |
| T21 (h) | `mockSessionWidget.test.ts` | the two "No weak domain" endings swapped | yes | yes |

Why the `same` comparison cannot be driven: `same` needs `at`, which only the mock move (`getSpec`) and the mock act
(`mockActSpec`) pass, and both `ok()` refuse a snapshot whose `sessionId` is not the `sessionId` they sent. That
`sessionId` is `S.snap.sessionId` when the spec was built, and `S.snap` is not replaced before the answer: one call is in
flight at most, a host-delivered result is ignored once the card has made a call (`acted`), and every other change of
`S.snap` goes through `adopt()` or a reset that also drops the retained `S.unknown` and `S.retry`. So when `same` is
evaluated, `prev.snap.sessionId === snap.sessionId` already holds; the comparison is defence in depth. No view byte
was spent on it.

Not in task 5: `viewReceipt` on the mock start and finish (needs an amendment of the A4 deferred write schemas).

## A8a harness (issue #711, task 4): the real A7 domain on a database

Harness: `tests/session-app/mock-harness.mjs` (test only; `tests/session-app/mock-db.mjs` opens a throwaway migrated database for
the vitest side). It registers the six tools the card uses (`academy_course`, `academy_get_session`,
`academy_session_results`, `academy_start_session`, `academy_submit_answer`, `academy_finish_session`) on a router of its
own through the real `registerTools` seam of `createPersonalMcpRouter`, so both protocol eras and the request guards are the
real ones, over the REAL service of `server/academy/session/` (`createSessionService` with `mockEnabled`: the locks,
transactions, receipts, quotas and the finalization of `mock-service.mjs`, `mock-policy.mjs`, `mock-store.mjs`, `store.mjs`)
on PostgreSQL. Identity is the stub bearer of the A5 harness: no OAuth, no consent lock, no scope.

The controllable clock is injected through the seams the service already has (`mockClock`, and `now` for the purge): the
deadline, the finalization instant and `serverNow` all come from `clock.now()`, which a test moves with `advance`. `Date.now`
and the timers are not patched on the server side. On the card side the device clock is `performance.now`, which the vitest
file replaces by a spy it moves by hand (and, for the skew test, `Date` is faked a day ahead and behind). Not controlled:
`answered_at`, `created_at` and `updated_at` stay on the real database time (`clock_timestamp()`, `now()`); no test
depends on those columns, and the real database clock versus the injected one is a seam this harness replaces (NOT_RUN).

The mock additions to the deferred write schemas (design.md) exist only in this file: `mode: "mock_exam"` on start,
`action` gaining `clear`, `flag` and `unflag`, an optional `position` on get, and `mock_unavailable` carrying `deficits` and
`reason`. `filter`, `size` and `domainId` stay in the schema so that the service refuses them for a mock (`invalid_input`).
The question id pattern of the A5 schemas (`q-` and 12 characters) is relaxed in the harness only, because the fixture
questions of `tests/helpers/mock-fixture.mjs` have readable ids. Nothing is registered in production: `tests/session-app-
production-unchanged.test.mjs` proves the production transcripts carry none of the mock words, that a router built with the
`registerTools` seam and the harness DOES show them (so the probe can fail), and that nothing under `server/`, `shared/`,
`migrations/` or `scripts/` imports or names the harness.

Differences from production, both consequences of D2 and A7-D3 and both visible in the tests:

1. The real service refuses a mock on the `mcp` channel (D2). The harness tools call it on the `web` channel for a mock
   (`mockChannel`); a test with `mockChannel: "mcp"` shows the refusal still holds (`mode_not_available`, nothing written).
2. The real service finalizes an expired mock when it is read on the web. The A7-D3 rule for the future MCP read is that a
   read never finalizes. By default the harness read of a mock that is stored active and past its deadline therefore
   projects it from the stored rows without writing (the shape the policy documents: finished, expired, no outcome), which
   the real service never emits on a read; the test proves the read writes nothing, xmin included. The learner's own web read
   (`finalizeOnWeb`) is what records the result. `readFinalizes: true` makes every read go through the service as the web does.
   The server code that implements the MCP read of A8 (PR1) does not exist yet, so this is the harness standing in for it, not
   a test of it.

| Test | What runs | Status |
| --- | --- | --- |
| T2 (server) | two banks that differ only in their keys give byte-identical results over the wire (both eras), through answer, revise, clear, flag, replay, conflicts and active results; no forbidden key; no attempt while active | PASS |
| T2 (card) | the same two banks, the DOM and every message the card sees, identical; no marker of a key, explanation or source | PASS |
| T3 | the deadline is the clock's: an action at 599.999 s is recorded, at 600 s the request finalizes and is not applied, a late answer and a finish return the terminal state, nothing more is written; the card: device wall clock a day ahead and behind changes nothing, throttled timers (no tick for nine minutes, one look reads the true time), zero while a save is in flight (card shows 0:00, button off, the late answer returns the terminal snapshot), no call by itself at zero | PASS |
| T4 | remount mid-mock continues from the server (saved answers, flags, first unanswered); after expiry the unfinalized read shows no score and writes nothing; after the web read a new mount shows the real score | PASS |
| T5 | a second client of the same learner: the stale write is `version_conflict` with the server's snapshot, nothing applied, nothing resent (a stale finish too: the mock stays active, nothing is written), the card drops its cache and shows the other client's selection; an item that becomes withdrawn is marked in the snapshot, has no card, leaves the denominator, and its cached text is dropped at once | PASS |
| T6 | `deficit` (the short domain named with its numbers), `quota_mismatch` (no deficit listed), unknown (an unreadable configuration is `temporarily_unavailable`; a service without the policy sends no counts): none shows a start; a start that the bank no longer supports is refused by the real service with `mock_unavailable` and its deficits and records nothing | PASS |
| T7 | the real results page of five finished mocks (mixed, nothing answered, a tie, all answered right, a withdrawn question) read by the web client's own reader (`readResultsPage`) and rendered by `ServerMockResultsScreen`, and rendered by the card: the same score, counts, stated total (written out from the fixture), withdrawn apart and without text, domains, weakest domain and review outcome per position; unanswered recorded as incorrect attempts only when the mock has an answer | PASS |
| T9 | a full 7-question mock through the card is 17 calls (course 1, start 1, reads 6, saves 7, finish 1, results 1); a 12-question mock pages results ten at a time, one call per click; a real 429 of the limiter keeps the screen, says busy, is retried only by the learner with the same key, and records nothing | PASS |
| T10 | the official AppBridge in headless Chromium, sandboxed iframe, CSP `connect-src 'none'`, 15 checks per era: handshake, tool-input and tool-result delivery, the whole mock through the bridge to the real service (entry, start, save, flag, navigate, finish, results with the real finalization), the expired and unfinalized screen, `ui/open-link`, host-context-changed, ping, teardown, size notifications, no request left the page, no CSP violation, only methods the bridge knows | LOCAL |

Reverted controls (each was applied to the real file, the suites run, and the file restored; the harness test file, 27 tests,
and the vitest file, 31 tests, were run after each):

| Control reverted | Went red |
| --- | --- |
| active counts carry `correct` (`mock-policy.mjs`) | T2 server and card, T4, T5, the whole-mock test, T9 card |
| deadline judged `>` instead of `>=` | T3 server (both eras), T3 card (at zero, zero while a save is in flight) |
| the `expectedSessionVersion` check removed (on a stale answer and on a stale finish, each) | T5 server and card |
| every item reported available (no withdrawn) | T5 server and card, T7 withdrawn fixture |
| unanswered recorded even when nothing was answered | T7 server and card (nothing answered) |
| the view's weakest-domain tie-break reversed | T7 card (the tie, withdrawn, all-right and nothing-answered fixtures) |
| the view's timer does not advance | T3 card (five tests) |
| the view calls `academy_get_session` by itself at zero | T3 card (two tests) |
| the view keeps its cache on a conflict | T5 card |
| the view keeps the cached text of a withdrawn item | T5 card |
| a production file imports the harness, or names it | T1 (two tests) |
| the view fetches (a mutated view served to the AppBridge run) | T10, both eras (the CSP and request check) |

Two of the view mutations (tie-break, folding unanswered into incorrect) are also run inside the T7 test on an in-memory
copy of the view, so the detector is shown red on every run.

AppBridge run, 2026-12-08: `@modelcontextprotocol/ext-apps` 2.0.4 installed in a scratch directory (not in the repository),
`APPBRIDGE_DIR=<dir> DATABASE_URL=... node tests/session-app/appbridge-run.mjs`, view SHA-256
`5156ead58ec31b6cea308baa99a32894d0dcbb2618339a084a5cc3d3f36825e2`: 30 of 30 passed. Repeated on 2026-12-09 for A8a
task 5 on view SHA-256 `7816a4aac8248937b7f0d1d78c23ff7bd409671c0072d9888eaaecbe39ce5efb`, same package and method,
the entry check now reading the title heading: 30 of 30 passed (15 per era), LOCAL. Repeated again on 2026-12-09 after
review round 1 of task 5, on view SHA-256 `461670da80b5fb73029fad794b6beaa17798c39df523e4b3f21d8c2a66a998ee`: 30 of 30
passed (15 per era), LOCAL. Repeated again on 2026-12-09 after review round 2, on view SHA-256
`c282c302749c97a306844f21d81023146dec83128d5d542ac4910c87c714e318`: 30 of 30 passed (15 per era), LOCAL. The official `AppBridge` runs in the Node
process and relays to the sandboxed iframe of a headless Chromium page; in the modern era it forwards `tools/call` itself
through a v2 `Client` pinned to 2026-07-28, in the legacy era through `oncalltool` with the 2025-11-25 client of the v1 SDK.
Not covered: the double-iframe proxy of web hosts, any commercial host, the two timeouts (unit-tested only), and the browser
keyboard run (T8), which still runs on the DB-free stand-in (`e2e/session-app-mock.spec.mjs`).

Findings of the harness, for the owner and for later tasks (none changes the view):

- The view was unchanged by task 4 (61,439 of 61,440 B then). No defect that needs bytes was found.
- Over a real start of a course that is unavailable (or became so), the card showed the generic refusal, not the deficits.
  Closed by task 5 (a): the card now shows the refusal's deficits (T11).
- With an unreadable availability the entry screen stays on its first screen with "That could not be read. Nothing was changed."
  and offers the practice start and "Mock exam" again, never a mock start.
- The real service finalizes on a web read and a late write; only the harness read is "no finalize" (above). When the MCP read
  of A8 (PR1) is built, its tests must prove it against the real code, as the harness only mirrors the documented shape. The
  design text still says `expired: true, finalizationPending: true` while the A7 code (and so the card) says
  `status: finished, finishedReason: expired` with no `correct`.
- An unfinalized expired mock, read by the harness, has `status: finished`: the card therefore treats it as the end screen and
  shows "open the web", exactly as the stand-in did.

## What this note does not claim

- No scored write over MCP exists in production (D2); the harnesses (A5 `session-harness.mjs`, A8a `mock-harness.mjs`) are the only places a session tool is registered.
- No Academy question text, option or answer key was used (D3); the banks are synthetic.
- The view is not served by any production resource list: registering it is A5b and needs its own authorization.
