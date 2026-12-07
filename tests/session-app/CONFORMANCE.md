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

## What this note does not claim

- No scored write over MCP exists in production (D2); the harness is the only place a session tool is registered.
- No Academy question text, option or answer key was used (D3); the banks are synthetic.
- The view is not served by any production resource list: registering it is A5b and needs its own authorization.
