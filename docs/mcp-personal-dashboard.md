# Personal learning dashboard on `/mcp/me` (issue #706)

Status: implemented behind `ACADEMY_MCP_DASHBOARD` (default off). Activated in
production on 2026-12-05: merged in #738, released in 0.1.127, flag set on by
mctlhq/mctl-gitops#3255. Host results are in the [live matrix](#live-matrix).

## Flag

Write the value quoted in YAML (`"on"`); anything else is off.

| `ACADEMY_MCP_DASHBOARD` | `ACADEMY_MCP_AUTH` | Behaviour | Boot line |
| --- | --- | --- | --- |
| not `on` | any | Both endpoints answer as before, byte for byte | none |
| `on` | `on` | Dashboard view served and linked | `[mcp] dashboard view: on` |
| `on` | not `on` | Inert: the pod boots, `/mcp/me` is 404 | `[boot] ACADEMY_MCP_DASHBOARD=on ignored: /mcp/me is not mounted` |

Unlike `ACADEMY_MCP_APPS`, the flag without its endpoint does not refuse to
boot: switching AUTH off is step 1 of the emergency rollback
([`mcp-release-runbook.md`](mcp-release-runbook.md)) and must not crash-loop the
new pod while the old one keeps serving. The `academy_runtime` heartbeat is
unchanged, so the boot line is the evidence of the flag in a deployed pod; a
smoke without a token cannot see `/mcp/me`.

## What changes with the flag on

- `academy_get_progress` links `ui://academy/dashboard/1.0.2`. The three tools,
  their input schemas and annotations are the same.
- `ui://academy/dashboard/1.0.0` and `1.0.1`, the versions linked before
  [1.0.1](#version-101-hosts-that-do-not-answer) and
  [1.0.2](#version-102-hosts-that-cut-the-card-off), stay listed and readable
  with unchanged bytes, for hosts that cached their URI.
- Its success result gains view-facing `_meta["ai.mctl.academy/recommendation"]`
  = `{ domainId }` (`null` when every domain is solved). `content` and
  `structuredContent` do not change.
- `ui://mctl-academy/progress` stays listed and readable with unchanged bytes,
  for hosts that cached its URI.
- `/mcp` does not change.

No new tool, scope, route, consent or PRIVACY text, migration or limit. The card
shows counts only: per course and per domain, for one course at a time, no
question, answer or explanation, and no total over courses. The learner is
whoever the bearer of the call belongs to; no argument selects one.

## The view

| Item | Value |
| --- | --- |
| Resource | `ui://academy/dashboard/1.0.2` (linked), `1.0.1` and `1.0.0`, `text/html;profile=mcp-app`; immutable, every byte change gets a new version |
| Source | `server/academy/dashboard-compact-widget.html` (1.0.2), `dashboard-fallback-widget.html` (1.0.1) and `dashboard-widget.html` (1.0.0), hand-written, shipped as is; SHA-256 pinned per URI in the server tests |
| CSP metadata | empty `connectDomains`, `resourceDomains`, `frameDomains`, `baseUriDomains`; `prefersBorder` |
| Size | 1.0.2: 30.2 KB raw, 8.2 KB gzip -9 (1.0.1: 30.0 KB, 8.2 KB; 1.0.0: 28.1 KB, 7.7 KB; 1 KB = 1,000 B); test budget 40,960 B / 12,288 B |
| Tools it may call | `academy_catalog`, `academy_get_progress`, only on a learner's click, one at a time, no automatic retry |
| Links (with `openLinks`) | `https://academy.mctl.ai/dashboard?course=<id>`, `/mistakes?course=<id>`, `/practice?course=<id>&domain=<domainId>` |

- Mounting calls nothing. Without a delivered result for 10 s it offers only
  "All courses".
- "Read progress for all N available courses" (above 10: "for the first 10 of
  N") clears every row read before, reads the courses in catalogue order and
  stops at the first failure.
- A course already read in the card opens without a call; "Refresh" drops its
  numbers before asking again. Every row says when the card received it.
- An error, a declined or timed-out call (10 s; 30 s in 1.0.0), an unreadable
  or inconsistent result or one about another course shows no number.
  `not_found` marks that course only; any other failure drops every row read
  before.
- Without `serverTools` the card shows the delivered course and no navigation.
  A host that strips result `_meta` gets no recommendation; without a tool input
  too, no course name, Refresh or links.

### Version 1.0.1: hosts that do not answer

A host can declare `serverTools` and `openLinks` in its `ui/initialize` result
and then answer neither request. Grok did so on 2026-12-06: the card showed its
buttons, and a tap reached the server as no `tools/call` and opened no page.
1.0.0 then leaves a link button dead (`ui/open-link` has no timeout) and shows
the generic failure after 30 s. 1.0.1 differs from 1.0.0 only in this:

- `ui/open-link` unanswered after 3 s (`LINK_TIMEOUT_MS`), refused with a
  JSON-RPC error or answered with `isError`: the address appears under the
  button as selectable text, "Open https://academy.mctl.ai/...". The button
  stays, since a slow host may still open the page; a late answer changes
  nothing. (1.0.0 replaces the button label on a refusal.)
- `tools/call` unanswered after 10 s (`CALL_TIMEOUT_MS`): "The assistant has not
  answered. Ask it to show your progress in <course title>." (for the
  catalogue: "... Ask it to list the courses."), and "No answer from the assistant"
  in the course list. A refused, failed or unreadable call keeps the generic
  failure text.
- `appInfo.version` is `1.0.1`.

For a host that answers, 1.0.1 renders and sends what 1.0.0 does
(`client/src/__tests__/dashboardFallbackWidget.test.ts`). The study plan view
`1.1.0` is a fork of 1.0.0 without this change; `1.1.1` has it.

Later the same day the Grok symptom turned out to have a second cause: Grok had
cached the tool list from before the release and kept rendering `1.0.0`. After
the connector was reconnected, the buttons of `1.0.1` reached the server
(`tools/call` from the client `connectors-manager`) and the links opened.

### Version 1.0.2: hosts that cut the card off

Grok on Android (app 1.29.0, 2026-12-06) shows the card at a fixed height,
cuts off its end and does not let it scroll; the `ui/notifications/size-changed`
the view sends has no effect there. The actions of a course were the last row of
the card, so a learner on the phone never saw Refresh, All courses or the links.
1.0.2 differs from 1.0.1 only in this:

- On a course, the row of actions (Refresh, All courses, Open progress, Review
  mistakes) comes right under the headline, before the figures, the domains,
  the recommendation and the two footnotes. Every other screen is unchanged.
- `appInfo.version` is `1.0.2`.

It sends what 1.0.1 sends and shows the same nodes in every scenario of
`client/src/__tests__/dashboardFallbackWidget.test.ts`, where the 1.0.1
timeout cases run against both versions. The study plan view `1.1.0` keeps its
actions at the end; `1.1.1` puts them first.

## Load budget

Requests per card, per access token (limit 60 a minute, unchanged):

| Click | Tool calls | If the host opens a legacy session per call (x3) |
| --- | --- | --- |
| Mount or remount | 0 (1 `resources/read`) | up to 3 |
| Open one course, or Refresh | 1 (0 for a course already read) | 3 |
| All courses | 1 catalogue (0 if held) | 3 |
| Load progress, 7 courses | 7 | 21 |
| Load progress, cap | 10 | 30 |

Per IP (600 a minute, shared by a vendor's egress): about 28 seven-course loads
a minute in the x3 case, about 85 otherwise. Each call is one verify statement
on the auth pool and one bounded read on the app pool.

## Parity with the web

Counts are `calculateProgressStats` and the recommendation is `recommendDomain`
(`shared/progress.mjs`), both also used by the web Progress page;
`tests/fixtures/progress-parity.json` is asserted on both sides. Parity means:
equal to the web on a fresh browser profile after one successful sync, with the
same bundle. A used device may differ: history cleared elsewhere, unsent or
refused local rows, rows from before #208, clock skew, a stale cached SPA.

## Study plan on the web Progress page (issue #712)

Implemented behind `ACADEMY_STUDY_PLAN_WEB` (default off). The flag is
independent of every MCP flag and changes nothing over MCP.

| `ACADEMY_STUDY_PLAN_WEB` | `GET /api/sign-in-options` | Progress page of a signed-in learner |
| --- | --- | --- |
| not `on` | Body and headers as before: no `studyPlan` key | No plan, no plan read |
| `on` | `studyPlan: true` appended, `Cache-Control: no-store` | The list, headed "From attempts saved to your account" |

Write the value quoted in YAML (`"on"`); it is read at boot. No new route,
table, scope, consent or PRIVACY text, stored data or inference.

Requests. A guest makes none that is new. A signed-in Progress view asks for
the sign-in options even with the flag off: that is how it learns the flag, it
answers 200 and writes no `api_response` line. With the flag on the view also
reads `GET /api/attempts`, and reads it again when a sync completes and after a
clear, so there can be two reads right after sign-in.

The list. One step per domain of the course, from `studyPlan`
(`shared/progress.mjs`) over the body of `GET /api/attempts` and public course
data, never over the device log. Domains with unsolved questions come first,
ordered by the rule behind "Recommended next"; then solved domains and then
domains with no published question, each group by domain id. A step to work on
links to "Practise this domain" and, with an open mistake, to "Review mistakes",
which lists the mistakes of the course as this device records them. The page's
other numbers, including "Recommended next", still come from the device log, so
on a used device they can differ from the plan. The plan orders a question bank;
it says nothing about exam readiness, a pass or any official status.

What is shown when something is not known:

- A guest sees no plan. Options that cannot be read, or that do not say exactly
  `true`, show none either.
- A failed read, a body without an attempts array, or one with even a single row
  that lacks a question id, a boolean correctness or a valid attempt time, says
  "Plan unavailable", with no step and no number.
- A change of account, a sign-out or a clear removes a shown plan and discards
  a read that is still open. After a clear the next read starts only once the
  `DELETE` has completed.
- If the `DELETE` was refused or threw, later plans of that account say that
  clearing could not be confirmed on the server. The mark lives in memory until
  a clear succeeds or the page is reloaded. When clears overlap, only the
  newest one of an account sets or removes it.

Known limit: an account switch or a clear made in another tab or on another
device is not fully observable. The stored clear marker catches a clear started
in another tab during a read, not its unfinished `DELETE`, and the response names
no owner. The sync has the same limit.

| Layer | Where |
| --- | --- |
| Options with the flag off, byte for byte as pinned before the flag existed | `tests/study-plan-flag-off.test.mjs` |
| Options with the flag on, no `api_response` line, the attempt row rule | `tests/study-plan-web.test.mjs` |
| Guards of the read, clear ordering, the unconfirmed clear | `client/src/services/__tests__/accountRead.test.ts` |
| The list: expected plans of `tests/fixtures/progress-parity.json`, device rows ignored, failures, requests with the flag off | `client/src/dashboard/__tests__/StudyPlanSection.test.ts` |
| Keyboard order and a 320 px screen | `e2e/study-plan.spec.ts` |

Turning the flag on is a separate, separately approved configuration change,
after the privacy review of this read and of the `studyPlan` field is recorded.
Rollback: the flag off; the list is gone on the next view, with no new build and
no data change.

## Verification

| Layer | Where |
| --- | --- |
| Flag off byte for byte (pinned before the change), flag on, both eras, isolation, revoke, erasure, boot | `tests/academy-mcp-dashboard.test.mjs` |
| Web and MCP parity | `tests/academy-mcp-progress.test.mjs` T14, `client/src/services/__tests__/progressParity.test.ts` |
| View bridge and states against a simulated host | `client/src/__tests__/dashboardWidget.test.ts` |
| Reference host in a headless browser | [`mcp-apps-conformance.md`](mcp-apps-conformance.md) |
| Shipped image | `scripts/ci-image-smoke.sh` boots E and F |

## Rollout

1. A2 evidence recorded (#705). Merge, release, deploy with the flag unset; run
   `node scripts/mcp-public-smoke.mjs https://academy.mctl.ai --apps <on|off as deployed> --personal on`.
2. mctl-gitops PR: `ACADEMY_MCP_DASHBOARD: "on"`; confirm the boot line in every
   pod.
3. Read-only check in Claude and ChatGPT: render, open another course, load all,
   compare with the web Progress page of the same account in a fresh browser
   profile after its sync. Record the rows below and in
   [`mcp-public-launch.md`](mcp-public-launch.md), without personal data.

## Live matrix

Only an observed run counts. "Text answer with the flag on" is `NOT_RUN` for
every host: the observations below record card data and in-card calls, not a
text answer.

| Host / surface | Renders card | Open another course | Load progress | Matches the web | Text answer with the flag on | Old view or fallback after flag off |
| --- | --- | --- | --- | --- | --- | --- |
| Claude (claude.ai) | PASS | PASS (Physical AI opened from the course list) | PASS (7 of 7 courses) | PASS (one course in detail) | NOT_RUN | NOT_RUN |
| ChatGPT | PASS | PASS | PASS (7 of 7 courses) | PASS (two courses) | NOT_RUN | NOT_RUN |
| Claude Code CLI | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Codex CLI | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Cursor | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |
| Grok | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN | NOT_RUN |

Each observed line has one marker below with its day and server release, and a
cell observed on another run has one that also names its column.
`tests/mcp-capabilities.test.mjs` compares the markers with the capability
record (`client/src/seo/mcpCapabilities.mjs`).

- `observed: Claude (claude.ai). 2026-12-05, release 0.1.127`
- `observed: Claude (claude.ai) / Open another course. 2026-12-09, release 0.1.147`
- `observed: ChatGPT. 2026-12-05, release 0.1.128`

### Observations of 2026-12-09 (release 0.1.147)

Read-only, in the owner's browser, driven by the agent, on the personal
connector `/mcp/me` in claude.ai: the card for `ai-cloudops-engineer` rendered;
"All courses" listed the 7 courses inside the card; "View progress" on Physical
AI opened that course in the same card, with counts equal to a direct
`academy_get_progress` call for the same account. A catalogue question in the
same chat was answered through `academy_course`. This closes the `PARTIAL` of
2026-12-05 for "Open another course".

### Observations of 2026-12-05 (release 0.1.127, flag on)

Observed read-only in the owner's browser, driven by the agent, on the personal
connector `/mcp/me`; client versions are not shown by either product.

- Production smoke `--apps on --personal on`: 28 checks passed, none failed,
  both before and after the flag. The capability record cited this run for a
  criterion of the anonymous stage of the guide until the run of 2026-12-06 on
  release 0.1.131 (`docs/mcp-personal-pilot.md`) replaced it.
- claude.ai: the first chat after the flag still drew the old progress view; a
  chat a few minutes later drew the dashboard. For `ai-cloudops-engineer` the
  card matched the web Progress page of the same account: 0 of 37 solved, 30 not
  answered, 7 open mistakes, accuracy 0 of 7, per-domain solved counts and the
  recommended domain. "All courses" and "Read progress for all 7 available
  courses" ran from inside the card without a model turn, and the per-course
  totals matched the published question counts. No permission prompt appeared.
- ChatGPT web: still drew the old progress view, with the same counts; likely it
  holds tool metadata from before the flag. Refreshing the app is an account
  setting and was left to the owner.
- Flag-off behaviour in a host, "Refresh", the outgoing links and the other
  hosts were not run.

Later the same day, after the owner added a personal plugin in ChatGPT (web,
Chat mode, release 0.1.128, `/mcp/me`): the dashboard drew for
`ai-cloudops-engineer` with the same counts and recommended domain as the web
Progress page; "All courses", "Read progress for all 7 available courses",
"View progress" for `agentic-ai-builder` (0 of 91 and the recommended domain, as
on the web) and "Refresh" (new read time) ran inside the card. This replaces the
earlier ChatGPT observation above.

## Rollback

mctl-gitops PR setting `ACADEMY_MCP_DASHBOARD: "off"` if: the card shows an
error for a successful tool call, numbers differ from the web beyond the
exceptions above, a text answer breaks, or new 429 or `progress_unavailable`
appear. An isolation violation: roll back this flag and `ACADEMY_MCP_AUTH` and
hold. A host that cached the new URI is expected to get resource-not-found and
fall back to the text answer until its connector is refreshed (not observed in
any host). There is no migration, so an image rollback is free; older images
ignore the variable.

## Study plan on the card (issue #712)

Status: implemented behind `ACADEMY_MCP_STUDY_PLAN` (default off) and turned on
nowhere. The [latency gate](#latency-gate) is recorded as met below, and the
privacy review of the plan on the card is posted on pull request #771. Turning
the flag on is a separately approved change.

### Study plan flag

Quoted like the flag above; anything but `"on"` is off.

| `ACADEMY_MCP_STUDY_PLAN` | `ACADEMY_MCP_DASHBOARD` | `/mcp/me` mounted | Behaviour | Boot line |
| --- | --- | --- | --- | --- |
| not `on` | any | any | Both endpoints answer as without the variable, byte for byte | none |
| `on` | `on` | yes | Views `1.1.0` and `1.1.1` served, `1.1.1` linked, plan sent | `[mcp] dashboard study plan: on` |
| `on` | not `on` | yes | Inert: the pod boots and answers as without the variable | `[boot] ACADEMY_MCP_STUDY_PLAN=on ignored: ACADEMY_MCP_DASHBOARD is not on` |
| `on` | any | no | Inert: the pod boots, `/mcp/me` is 404 | `[boot] ACADEMY_MCP_STUDY_PLAN=on ignored: /mcp/me is not mounted` |

Neither case stops a boot, so switching `ACADEMY_MCP_AUTH` or
`ACADEMY_MCP_DASHBOARD` off stays a rollback with this variable left set.

### What changes with the plan in effect

- `academy_get_progress` links `ui://academy/dashboard/1.1.1`.
  `ui://academy/dashboard/1.0.0`, `1.0.1`, `1.0.2`, `1.1.0` and
  `ui://mctl-academy/progress` stay listed and readable with unchanged bytes.
- Its success result gains view-facing `_meta["ai.mctl.academy/plan"]` =
  `{ steps }`, one step per domain of the course. `content` and
  `structuredContent` do not change.
- No new tool, input argument, scope, route, consent or PRIVACY text, migration,
  dependency, limit or database statement. `/mcp` does not change.

A step has exactly these keys. It names no question or objective and holds no
text of the course.

| Key | Value | Source |
| --- | --- | --- |
| `domainId` | domain id of the course | course catalogue |
| `weight` | mock weight of the domain | course catalogue |
| `published` | published questions of the domain | eligible bundle |
| `solved`, `openMistakes`, `unseen` | counts of that learner's questions | latest server-recorded attempt per published question, the read the numbers already use |
| `state` | `work`, `solved` or `no_published_questions` | derived from the counts |
| `next` | `review_mistakes`, `practice_unseen` or `null` | derived from the counts; set on a `work` step only |

Order: the `work` steps as `recommendDomain` ranks them, so the first is the
recommended domain; then the solved ones; then those without a published
question. The key and its value serialize to at most 2 KiB for every course of
`content/` and for a synthetic eight-domain course with 64-character ids.

### The card with the plan

| Item | Value |
| --- | --- |
| Resource | `ui://academy/dashboard/1.1.1` (linked) and `1.1.0`, `text/html;profile=mcp-app`; immutable |
| Source | `server/academy/dashboard-plan-compact-widget.html` (1.1.1) and `dashboard-plan-widget.html` (1.1.0); SHA-256 pinned per URI in `tests/academy-mcp-study-plan.test.mjs` |
| CSP metadata | as `1.0.0` |
| Size | 1.1.1: 35.1 KB raw, 9.4 KB gzip -9 (1.1.0: 33.2 KB, 8.9 KB); same budget as `1.0.0` |
| Tools it may call | as `1.0.0`; the plan adds no call |
| Links it adds (with `openLinks`) | per `work` step, one of `/mistakes?course=<id>` (the page has no domain filter) or `/practice?course=<id>&domain=<domainId>` |

- "Study plan" sits under the recommendation and says what it is based on: "From
  attempts saved to your account. It can differ from the numbers on your
  device." A step shows its title (its id where the domain has no published
  question), its counts and what to do next.
- A plan that does not agree with the numbers of the same result is not drawn at
  all: the card says "The study plan could not be read." and is otherwise
  unchanged.
- For a result without a plan, `1.1.0` renders and sends what `1.0.0` does, and
  `1.1.1` what `1.0.2` does.
- `1.1.1` is `1.0.2` with the plan section of `1.1.0`: it has the timeouts of
  [1.0.1](#version-101-hosts-that-do-not-answer) and the actions-first order of
  [1.0.2](#version-102-hosts-that-cut-the-card-off). A step link the host does
  not open shows the address next to the button, as the other links do,
  instead of replacing the button label.
- The plan makes no readiness or certification claim; the card keeps its "This
  is not exam readiness." line.

**Text-only gap.** A host that renders no view, or declares no `openLinks`, gets
no link to Academy from this change: the plan is only in `_meta`, and the text
result is unchanged. The model has the per-domain counts as before, but neither
the plan's order nor a new web link. Closing that gap would change `content` and
needs its own decision.

### Latency gate

Fixed before measuring: server p95 of `academy_get_progress` with the plan on at
most 200 ms, and at most 10 ms above p95 with it off. The method is in the
header of `scripts/bench/progress-plan-latency.mjs`, which follows it: the
in-process personal app against a local PostgreSQL, 100 synthetic learners with
three attempts on every published question of every course, the course with
most published questions, concurrency 1, five runs per state of 2000 calls each
after 200 discarded ones, nearest-rank p95, median of the five. More than 10 ms
between the five p95 values with the plan off makes the result inconclusive,
which counts as not met.

```
DATABASE_URL=postgresql://... BETTER_AUTH_SECRET=... bun scripts/bench/progress-plan-latency.mjs
```

<!-- latency-result: begin (replace the whole block after a new run) -->

**Met**, from a quiet run on 2026-12-06 against `main` at `af16dd2`, whose
server code is that of release 0.1.131. No build, test or review run of this
work was active during it; other processes of the machine were left alone. The
runs with the plan off spread over less than 0.4 ms in each protocol era,
against a limit of 10 ms. This is the in-process app against a local database:
it bounds what the plan adds and is not a reading of production latency.
PostgreSQL 16 was not measured.

| Quiet run, commit `af16dd2` | `legacy` calls | `modern` calls |
| --- | --- | --- |
| Runtime | Bun 1.3.14 | Bun 1.3.14 |
| PostgreSQL | 17.12 | 17.12 |
| Data | 100 learners, 93,600 attempts; 7 courses, 312 published questions | the same |
| Measured course | `agentic-ai-builder`, 90 published questions | the same |
| p95 with the plan off, runs 1 to 5, ms | 4.238, 3.886, 3.852, 3.906, 4.052 | 4.109, 3.920, 4.003, 3.937, 3.802 |
| p95 with the plan on, runs 1 to 5, ms | 3.968, 3.908, 3.908, 3.816, 3.872 | 4.068, 5.177, 3.896, 3.866, 3.863 |
| Median with the plan off / on, ms | 3.906 / 3.908 | 3.937 / 3.896 |
| Added by the plan, ms (limit 10) | 0.002 | -0.041 |
| p95 with the plan, ms (limit 200) | 3.908 | 3.896 |
| Spread of the runs with the plan off, ms (limit 10) | 0.386 | 0.306 |
| Verdict of the script | `met` | `met` |

<!-- latency-result: end -->

### Study plan verification

| Layer | Where |
| --- | --- |
| Flag off byte for byte against the pins taken before any plan code, with and without `/mcp/me` | `tests/study-plan-flag-off.test.mjs` |
| Flag on against the same pins, view digest and budget, payload keys and size, parity with the web fixture, isolation, failed reads, boot, latency arithmetic and cleanup | `tests/academy-mcp-study-plan.test.mjs` |
| Order and counts of the plan | `tests/progress-shared.test.mjs` |
| View against a simulated host, with and without a plan | `client/src/__tests__/dashboardPlanWidget.test.ts` |
| Reference host | `NOT_RUN`, see [`mcp-apps-conformance.md`](mcp-apps-conformance.md) |
| Commercial hosts | `NOT_RUN` |
| Shipped image | `scripts/ci-image-smoke.sh` boots G and H |

### Study plan rollback

mctl-gitops PR setting `ACADEMY_MCP_STUDY_PLAN: "off"` if the card reports an
unreadable plan, the plan disagrees with the web beyond the
[parity exceptions](#parity-with-the-web), or errors or latency of
`academy_get_progress` rise. A host that cached
`ui://academy/dashboard/1.1.0` or `1.1.1` is expected to get resource-not-found and fall
back to the text answer until its connector is refreshed (not observed in any
host). Nothing is stored, so there is nothing to undo, and older images ignore
the variable.
