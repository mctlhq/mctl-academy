# MCP metrics, gates and directory readiness (issue #714)

Documentation only, for tier A of decision A11-D4: what existing data could say
about the connector, what it cannot, which gates are recorded, and what a
directory listing would still need. This file adds no collection, identifier,
event, log line, grant or `PRIVACY.md` change. One log line was added later and
is documented here: `mcp_request` (Q12), a diagnostic line per JSON-RPC message
on `/mcp` and `/mcp/me`, off by default behind `ACADEMY_MCP_REQUEST_LOG`. It is a
time-boxed exception to A11-D4 (see "Tier B: not approved").

No query in this file was run against the deployment, and no reading is recorded
here. A value that was not read is `unknown`. The repository is public: no
reading of these queries, no personal data and no count of real accounts is
committed to it.

Repository facts were read at `a062e5b`, deployment configuration in
mctl-gitops at `6ec05c6` (the observability files cited below were unchanged at
`f17aa9b30`), external pages on 2026-12-06.

`tests/mcp-metrics-doc.test.mjs` holds the gate tables to the stage records of
the capability record and the log line filters to the lines the application
writes. It checks the shape of the other tables, the query and source
references and the query ranges against what each source keeps. It cannot check
that a description is true, or that a reading of production or of an external
page is still current.

## Rules for any report built from this file

- A metric that cannot be observed, or whose source read fails, is partial or is
  malformed, is `unknown`. It is never zero, empty or clean. Zero is reported
  only when the source was read successfully and its documented answer is zero.
- Cross-host resume is `unavailable`, never zero.
- Server latency and host end-to-end latency are reported separately.
- Render success comes only from observed runs.
- Anonymous traffic mixes probes, smoke runs and scans. A report says so; they
  cannot be separated without data this design refuses to log.
- Windows are whole UTC days. A query with a range is run as an instant query at
  the midnight that ends the window. The ranges below are examples: set them to
  the window of the report.
- Comparisons use the like-for-like 28-day windows of mctlhq/.github#349. A
  window that reaches back further than its source keeps data is `unknown`, in
  whole, and so is a comparison with an earlier window that is no longer kept.

## What each source keeps

| Source | Keeps | Stated in | Queries |
| --- | --- | --- | --- |
| Umami | 2 years | `PRIVACY.md`: a platform retention job deletes older telemetry | Q1 |
| PostgreSQL | until the rows are deleted | `PRIVACY.md`: until account deletion; a learner can clear history earlier | Q2, Q3 |
| Loki | 14 days | mctl-gitops `loki.yaml`: `retention_period: 336h` | Q4, Q5, Q6, Q12 |
| Metric store (VictoriaMetrics) | 28 days | mctl-gitops `monitoring.yaml`: `retentionPeriod: "28d"` | Q5, Q7, Q8, Q9, Q10, Q11 |

A window is complete only if its first midnight is younger than the source keeps
data when the query runs. Read within a day of its end, that is at most 13 whole
days from Loki and 27 from the metric store. A 28-day figure from either, and
the earlier window of a 28-day comparison, is therefore `unknown`. Loki accepts
a longer range without an error, because its look-back limit
(`max_look_back_period: 720h`) is longer than its retention, and answers from
what is left: a successful result says nothing about the window.

## Metrics

Tiers: A is existing data; B is a new aggregate counter, not approved; C is
per-learner linkage, not chosen.

The column "Value here" holds one of: `unknown` (a source exists and was not
read for this file), `unavailable` (nothing in this release can produce the
metric), `not measured` (decided not to measure it), `see record` (observations
recorded cell by cell in the repository), `CI check` (decided by a test on each
commit).

| Metric | Tier | Value here | Source | Definition | Unit | Cannot show | If it cannot be read | Query |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Activation: guide page views | A: existing data | unknown | Umami page-view telemetry, loaded by `client/index.html` and disclosed in `PRIVACY.md` | Page views of the path `/mcp-guide` in a window | page views per window | That anyone connected an assistant or called a tool; who viewed; readers without JavaScript, including crawlers and agents; browsers that block the counter; views under any other host name that serves the app | A failed or refused read is `unknown`. So is a window with a UTC day on which the site as a whole shows no page view (the second request of Q1): the counter may not have run. Zero for the guide counts only in a window without such a day | Q1 |
| Activation: sign-ups per day | A: existing data | unknown | `"user"."createdAt"` read by the column-level role `academy_readonly` (migration `1755100000000_academy_readonly_role.mjs`); the maintainer usage dashboard in mctl-gitops draws the same figure | Accounts created on a UTC day that still exist when read | accounts per UTC day | That a new account connected an assistant or came from the guide; deleted accounts, which leave past days; a count of connected learners, which needs a new aggregate grant; a funnel per learner (tier C) | A failed or refused query is `unknown`. In a successful result a day without a row is zero surviving accounts, not proof that nobody signed up | Q2 |
| Completion: attempts per day | A: existing data | unknown | `attempts.attempted_at` read by the same role; the same dashboard | Attempt rows stamped on a UTC day that still exist when read | attempts per UTC day | A finished practice or mock session: this release stores none (finished sessions by mode and reason would be tier B once the A4 tables exist, with a column grant without `user_id`); completion per learner; practice without sign-in, which never reaches the server; the day of practice, because practice done before sign-in is stamped on the day it is synced; history cleared or accounts deleted later, which shrinks past days | A failed or refused query is `unknown`. In a successful result a day without a row is zero surviving rows | Q3 |
| Return | C: per-learner linkage (not chosen, A11-D5) | not measured | none: it needs `user_id` linkage over time, which the read-only role is not granted | A learner coming back on a later day | learners | Anything, since it is not measured | Stays `not measured`. It is never zero and is not estimated from page views or attempt counts | none |
| Cross-host resume | none | unavailable | none: no MCP answer write exists in this release, and the three MCP tools are read-only | A learning session answered both on the web and through an MCP host | sessions | Anything: a count would be zero by construction and say nothing. A web confirmation path would record `web` and still not show the host leg. A host round trip observed in a run (#747) is an observation, not a count | Shown as `unavailable`, never as zero. It becomes measurable only in a release that registers an MCP answer write: that needs a changed decision D2 of #707, the write built under #746 and enabled, and the A4 tables with a column grant. Closing #746 alone is not enough | none |
| Render | A: existing data | see record | The rows of `client/src/seo/mcpCapabilities.mjs`, held to the matrices in `docs/mcp-public-launch.md` and `docs/mcp-personal-dashboard.md` by `tests/mcp-capabilities.test.mjs` | What was observed when a named client surface used a card, per endpoint, capability, day and release | one result per cell: pass, partial, fail or not run | A success rate; any host, surface or version that was not run; remount in a host, which no matrix has a column for. The server cannot observe that a host drew a card, and no view beacon exists. A count of `resources/read` of a view (Q12) shows fetches, not rendering | A cell that was not run, or has no row, reads as not run; a row more than 90 days old reads as not rechecked. Neither means unsupported or working | none |
| Errors: failure lines | A: existing data | unknown | `api_response` lines in the pod logs (`server/middleware/request-log.mjs`), read from Loki | Responses with status 400 or above under `/api/`, `/mcp` and `/mcp/me` | lines per path, status and error code in a window | Successful requests, which are not logged here; a JSON-RPC or tool error inside a 200 answer, which is in Q12; who called; people apart from probes, smoke runs and scans: while `/mcp/me` is on, its probe expects a 401 and writes a line each time; a line lost between a pod and Loki while its heartbeats arrived | A failed query, a window older than Loki keeps, or one that Q5 does not show as covered, is `unknown`. An empty result counts as no failures only in a covered window | Q4, Q5 |
| Host usage: MCP request lines | A: existing data | unknown | `mcp_request` lines in the pod logs (`server/academy/mcp-request-log.mjs`), read from Loki | JSON-RPC messages that passed every guard of `/mcp` or `/mcp/me` and reached an SDK, one line each, only while `ACADEMY_MCP_REQUEST_LOG` is `on`: endpoint; client (the trusted CIMD client_id URL of the token, `registered` for any other client, `anonymous` on `/mcp`); method; tool name of a `tools/call`; URI of a `resources/read` only for a `ui://` view; outcome (`ok`, `tool_error` (an error result, or a practice session refusal answered as a result with `structuredContent.error`), `rpc_error` with its code, `accepted`, `http_<status>`, `unknown`, `exception`); server time in ms. On `initialize`, and `server/discover` of 2026-07-28, also the protocol version, client name and version as the host states them, the keys of its declared extensions and whether it declares MCP Apps views (`ui_extension`) | lines per endpoint, client, method, tool and outcome in a window | Who called: no user id, e-mail, token, IP or user agent is logged; arguments, answers and results; requests refused before the SDK, the sign-in challenge of the `/mcp/me` probe among them, which are in Q4 only; which pre-registered client called; whether a host drew the card or showed its buttons, which happens in the host (a view that calls no tool writes nothing); a client name or version a host did not state truthfully; more than 16 messages of one batch, which are counted on one line; probes apart from people on `/mcp`, where `academy-mcp` writes a `tools/list` line each minute; a line lost between a pod and Loki while its heartbeats arrived | A failed query, a window older than Loki keeps, or one that Q5 does not show as covered, is `unknown`, and so is a window in which the flag was not on in every pod (its boot line, Q12): zero lines then mean the flag was off, not that nobody called. An answer that could not be read is the outcome `unknown`, never `ok`. An empty result counts as no requests only in a covered window | Q5, Q12 |
| Errors: event lines | A: existing data | unknown | Pod log lines in Loki, matched by the expressions of the four Academy counters in mctl-gitops `loki.yaml`: rate limiting, the progress tool, the OAuth request fence and database conflicts | Matching log lines in a window | lines per window | Exact numbers of refused requests: by default the rate limiter writes at most one rejection line a minute per pod, limiter and kind, so that count is only a lower bound; the fence line is written for any 5xx or `server_error` answer on a fenced path, so unless lines are lost that count is an upper bound on refused requests; a stale write that is skipped without an error writes no line; sign-in refusals on `/mcp/me`, which are not among the four and show in Q4 by status; a line lost between a pod and Loki while its heartbeats arrived | A failed query, a window older than Loki keeps, or one that Q5 does not show as covered, is `unknown`. An empty result counts as no lines only in a covered window | Q5, Q6 |
| Errors: probe success | A: existing data | unknown | Blackbox probes `academy-mcp`, `academy-mcp-me` and `academy-mcp-prm` in mctl-gitops `vmprobes.yaml` | Share of probes that got the expected answer: `tools/list` on `/mcp`, the sign-in challenge on `/mcp/me`, and its metadata document | ratio from 0 to 1 per probe and window | Errors that users see; the website itself; whether a failure is at the edge, the ingress or in the application, since the probes go through Cloudflare; anything between two probes a minute apart. While the personal surface is off, `academy-mcp-me` and `academy-mcp-prm` record failure by design | A missing series is `unknown`. A window with fewer samples than one a minute is partly unobserved and is reported as such | Q7 |
| Server latency: mean | A: existing data | unknown | Traefik `traefik_service_request_duration_seconds_sum` and `_count`; the per-service histogram buckets are dropped at scrape (mctl-gitops `traefik-podscrape.yaml`) | Mean duration Traefik measured over all requests to the Academy backend service | seconds | p95 or any percentile; MCP alone, because pages, static files, the API, MCP and probes are mixed; requests answered by Cloudflare without reaching Traefik; time spent beyond Traefik or inside a host; the 200 ms p95 target, which needs buckets (tier B) | Whether the series exists for this service was never queried. If the series or the service label is not found, or Q11 counts the window short, `unknown`. With no request in the window the mean is `unknown`, not zero | Q8, Q9, Q11 |
| Server latency: request volume | A: existing data | unknown | Traefik `traefik_service_request_duration_seconds_count` | Requests Traefik sent to the Academy backend service | requests per window | MCP alone or any route, because the series has no path; who asked, with probes, smoke runs and scans included; requests answered by Cloudflare | A missing series or service label is `unknown`, not zero. So is a window that Q11 counts short. Zero counts only when Q11 counts the whole window and the series did not increase | Q8, Q10, Q11 |
| Host latency | A: existing data (manual pilot timing) | unknown | A timed, observed run by an operator; none is recorded in this repository | Time from a request typed in a host to the shown answer or card, in one run; the target is 1 s | seconds per observed run | A distribution or percentile; other hosts, versions and days; how the time splits between the model, the host and the server. The p95 of the personal soak is the latency its script measured calling `/mcp/me`, not host latency | Without a timed run it is `unknown` | none |
| Duplicate attempts | B: new aggregate counter (not approved) | unavailable | none: this release records no idempotency replay or conflict | Attempt submissions answered as a replay or refused as a conflict by an idempotency key, once the A4 runtime has one | events per window | Anything today. Telling duplicates apart per learner would need `user_id` | Shown as `unavailable`, never as zero, until A4 idempotency exists and a counter is approved | none |
| Mandatory model calls | A: existing data (CI) | CI check | `tests/no-model-call.test.mjs`, part of `npm run test:server` in CI | A model call that Academy's server, web client or MCP views need in order to serve a learner | pass or fail per commit | What a host's own model does or costs; content authoring in CI; whatever the static scans listed at the top of the test do not find | A run that did not happen, or skipped the file, is `unknown` for that commit, not a pass | none |

## Tier A queries

Text to run later with the access each source already requires. None was run
against the deployment for this file. Capital-letter words and `<umami>` are
placeholders; no token, password or account identifier belongs in this file.

### Q1. Guide page views (Umami)

mctl-gitops deploys Umami 3.4.0. The request shape follows the Umami API
documentation [U1] and has not been tried against the deployment.
`SITE_ID` is the `data-website-id` attribute in `client/index.html`; `FROM_MS`
and `TO_MS` are epoch milliseconds. Read `pageviews` only. Visitor and visit
figures are not part of any metric here.

```text
GET <umami>/api/websites/SITE_ID/stats?startAt=FROM_MS&endAt=TO_MS&path=/mcp-guide
GET <umami>/api/websites/SITE_ID/stats?startAt=FROM_MS&endAt=TO_MS
```

The second request is the site as a whole. Run it once for each UTC day of the
window: a day without a page view makes the window `unknown`.

### Q2. Sign-ups per UTC day (PostgreSQL, role `academy_readonly`)

```sql
-- psql: \set from '<first day>T00:00:00Z'   \set to '<day after the last>T00:00:00Z'
SELECT date_trunc('day', "createdAt" AT TIME ZONE 'UTC') AS utc_day, count(*) AS signups
  FROM "user"
 WHERE "createdAt" >= :'from' AND "createdAt" < :'to'
 GROUP BY 1
 ORDER BY 1;
```

### Q3. Attempts per UTC day (PostgreSQL, role `academy_readonly`)

The two variables are set as in Q2.

```sql
SELECT date_trunc('day', attempted_at AT TIME ZONE 'UTC') AS utc_day, count(*) AS attempts
  FROM attempts
 WHERE attempted_at >= :'from' AND attempted_at < :'to'
 GROUP BY 1
 ORDER BY 1;
```

### Q4. Failure lines (LogQL)

The first query is the two MCP endpoints, the second the web API. The second is
not grouped by path because some API paths carry an identifier.

```text
sum by (path, status, code) (count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |= "\"msg\":\"api_response\"" | json | path=~"/mcp(/me)?/?" [24h]))

sum by (status, code) (count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |= "\"msg\":\"api_response\"" | json | path=~"/api/.*" [24h]))
```

### Q5. Is the window covered (PromQL, then LogQL)

Q4, Q6 and Q12 count lines, and an empty count means nothing if the lines could not
arrive. Run these over the same window, ending at the same time.

```promql
count_over_time(count(kube_pod_status_phase{namespace="labs", pod=~"labs-mctl-academy-.*", phase="Running"} == 1)[24h:1m])

sum_over_time((max by (pod) (kube_pod_status_phase{namespace="labs", pod=~"labs-mctl-academy-.*", phase="Running"}))[24h:1m])
```

```text
sum by (pod) (count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |= "\"msg\":\"academy_runtime\"" [24h]))
```

The first counts the minutes in which the metric store saw any Academy pod
running, the second the running minutes of each pod, and the third the heartbeat
lines of each pod in Loki: a pod writes `academy_runtime` when it starts and then
once a minute. The pod list comes from kube-state-metrics, which does not pass
through the log pipeline; mctl-gitops `mctl-academy-mcp-alerts.yaml` compares the
same series with the heartbeats. A pod that came and went between two scrapes is
in neither of the first two answers.

The pod selector also matches the operator-run `labs-mctl-academy-oauth-ops-*`
Job pods of mctl-gitops, which write no heartbeat. A window in which a scrape saw
one running therefore reads `unknown` under the third condition below. That is
not a reading of zero, and it is not by itself a lost log line of the service.

A window is covered only when all of these hold. Otherwise it is `unknown`:

- all three queries succeed;
- the first returns at least 1440 for each day of the window;
- every pod to which the second gives a running minute has at least one line in
  the third, and no fewer lines than its running minutes less two, for its first
  and last minute. A pod that is missing from the third has no line.

### Q6. Event lines (LogQL)

The line filters are the expressions of the four Academy counters in mctl-gitops
`loki.yaml`. The counters themselves are not read. They set no
`max_idle_duration`, so Promtail drops an idle one after its default of 5 minutes
[L1] and the next line starts it again at 1: `increase()` over such a series can
return 1, or 0, for several lines.

```text
sum(count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |~ `\[rate-limit\] rejected [A-Z]+ /mcp` [24h]))

sum(count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |= `[mcp] academy_get_progress: progress_unavailable` [24h]))

sum(count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |~ `"msg":"oauth_fence_outcome".*"outcome":"refused"` [24h]))

sum(count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |~ `"msg":"oauth_db_conflict".*"outcome":"failed"` [24h]))
```

In order: rate-limit refusals on the two MCP paths, `progress_unavailable`
answers, refusals on a fenced OAuth path, and database conflicts that survived
their retry. An empty result is zero lines only in a window that Q5 shows as
covered.

### Q7. Probe success and its sample count (PromQL)

```promql
avg_over_time(probe_success{job=~"academy-mcp|academy-mcp-me|academy-mcp-prm"}[27d])

count_over_time(probe_success{job=~"academy-mcp|academy-mcp-me|academy-mcp-prm"}[27d])
```

The second is 1440 for each day of the window when every probe was recorded.

### Q8. Is the Traefik series there, and under which service label (PromQL)

Run this before Q9, Q10 and Q11. An empty first result means Traefik's series are
missing: `unknown`. An empty second result with a non-empty first one means the
label was not found by this pattern: list every value with
`group by (service)` before concluding anything. No Traefik series was collected
before 2026-10-06 (the comment in `traefik-podscrape.yaml`), so an earlier
window is `unknown`.

```promql
count(traefik_service_request_duration_seconds_count)

group by (service) (traefik_service_request_duration_seconds_count{service=~".*academy.*"})
```

### Q9. Mean server latency of the whole Academy backend (PromQL)

`SERVICE` is the exact label found by Q8 for the production backend.

```promql
sum(increase(traefik_service_request_duration_seconds_sum{service="SERVICE"}[27d]))
/
sum(increase(traefik_service_request_duration_seconds_count{service="SERVICE"}[27d]))
```

### Q10. Server request volume of the whole Academy backend (PromQL)

```promql
sum(increase(traefik_service_request_duration_seconds_count{service="SERVICE"}[27d]))
```

### Q11. Was the Traefik series there for the whole window (PromQL)

Q9 and Q10 answer from whatever samples exist. This counts the minutes of the
window in which at least one series of the service was there; `SERVICE` is as in
Q9.

```promql
count_over_time(count(traefik_service_request_duration_seconds_count{service="SERVICE"})[27d:1m])
```

It is 1440 for each day of the window when the series was there throughout. A
smaller figure, or an empty result, makes Q9 and Q10 `unknown` for that window.
A gap of a few minutes can be filled by the store's look-back and not show.

### Q12. MCP requests by host (LogQL)

The first query is every message by endpoint, client, method, tool and outcome;
the second the handshakes, by client, the name the host gave and whether it
declared MCP Apps views; the third the pods that booted with the flag on. A host
whose card shows buttons but whose client writes no `tools/call` line while a
learner presses them is what this was added to see. The lines exist only while
`ACADEMY_MCP_REQUEST_LOG` is on: a pod of the window that is missing from the
third answer (a pod writes the boot line once, so a window that does not reach
back to its start cannot show it) makes the first two `unknown` for that pod.

```text
sum by (endpoint, client, method, tool, status) (count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |= "\"msg\":\"mcp_request\"" | json [24h]))

sum by (client, client_name, ui_extension) (count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |= "\"msg\":\"mcp_request\"" | json | method=~"initialize|server/discover" [24h]))

sum by (pod) (count_over_time({namespace="labs", pod=~"labs-mctl-academy-.*"} |= "[mcp] request log: on" [24h]))
```

## Tier B: not approved

Decision A11-D4 is tier A now and tier B later; a log line per request was not
chosen. Nothing of tier B exists. A later yes would be for the periodic
in-process aggregate in the design of issue #714: successful tool calls and
error codes per endpoint and tool, fixed duration buckets with a boundary at
200 ms, `resources/read` counts, and, after A4, finished sessions and
idempotency replays and conflicts. It has fixed low-cardinality keys and no
user, session, token, client id, argument, answer, address or user agent. It
needs an owner approval, a privacy review, a `PRIVACY.md` sentence, a rule that
shows a window with a silent pod as `unknown`, and first a decision between
Promtail, which is end of life, and its successor.

A11-D4 stays the default: no log line per request. The one exception is the
`mcp_request` line (Q12), which the owner approved on 2026-12-06 as a
time-boxed diagnostic, to tell how ChatGPT and Grok use the MCP Apps card of
`/mcp/me` apart. It departs from the decision above in two respects: it is a
line per request, and it names the OAuth client of a trusted CIMD vendor.

- It is written only while `ACADEMY_MCP_REQUEST_LOG` is exactly `"on"`; unset or
  any other value writes nothing, and the pod boots either way. A pod with it on
  writes `[mcp] request log: on` at boot.
- It is switched on in mctl-gitops only for the diagnosis window and switched
  off afterwards. The lines stay in Loki for its retention (14 days) after that.
- It carries no user, token, argument, answer, address or user agent, and a
  pre-registered client is logged only as `registered`.
- Residual risk: the lines can still point to a person. A client and a
  timestamp narrow a request to whoever used that host at that time; where only
  one learner uses a host (one Grok user, say), its lines are that learner's
  activity. `client_name` and `client_version` are text the host chooses.
- `PRIVACY.md` is unchanged by this exception.

## Gates

A stage is met only when every one of its verified criteria is recorded as met,
with its day and release. A criterion that is unrecorded or `unknown` is not
met. An alert counts as not firing only when its rule was observed loaded and
the series it evaluates were present in the observed window. A host may be named
verified only under a met stage of its endpoint and with a capability row, per
host, surface and endpoint, no more than 90 days old.

The records are `MCP_STAGES` in `client/src/seo/mcpCapabilities.mjs`; the two
tables below copy them, and the test fails when they differ. Recording a run
changes the record, the `criterion` marker in the docs section it cites, and
these tables, in one change.

`/mcp-guide` renders its host statements from the same record and applies this
rule (A11-D9).

### Stage states

| Stage | Endpoint | Criteria met | Stage state | A host may be named verified |
| --- | --- | --- | --- | --- |
| anonymous | `/mcp` | 4 of 4 | met | only with a fresh capability row |
| personal | `/mcp/me` | 13 of 13 | met | only with a fresh capability row |

### Verified criteria

| Stage | Criterion id | Criterion | State | Day | Release | Record |
| --- | --- | --- | --- | --- | --- | --- |
| anonymous | `public_smoke` | `node scripts/mcp-public-smoke.mjs https://academy.mctl.ai --apps <as deployed> --personal <as deployed>` exits 0 | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| anonymous | `mcp_status_catalog` | `GET /api/mcp-status` reports `catalog: true` | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| anonymous | `runtime_mcp_on_every_pod` | every running pod writes `academy_runtime` with `mcp_on:1` (rollout check, `docs/mcp-release-runbook.md`) | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| anonymous | `alert_mcp_unavailable_quiet` | `AcademyMcpUnavailable` not firing, with its rule observed loaded and the series it evaluates present in the observed window (otherwise unknown) | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `pods_run_registry_digest` | every pod runs the registry digest | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `attempts_index_valid` | database, read-only: `attempts_user_question_latest_idx` is valid | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `ledger_migration_applied` | database, read-only: migration `1755600000000` is applied | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `no_waiting_locks` | database, read-only: no waiting locks | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `runtime_series_every_pod` | `academy_runtime_*` series exist for every running pod | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `personal_smoke_expect_on` | `mcp-personal-smoke.mjs --expect on` exits 0 | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `personal_smoke_authed` | with a synthetic learner, `mcp-personal-smoke.mjs --expect on --authed` passes | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `soak_40_minutes` | with a synthetic learner, the 40-minute soak meets its criteria: no failed call or refresh, at least one refresh, p95 at most 1500 ms | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `revoke_gives_401` | revoking the synthetic learner's grant gives 401 on the next call | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `synthetic_account_deleted_zero_rows` | deleting the synthetic account leaves zero rows of that account | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `alert_me_challenge_broken_quiet` | `AcademyMcpMeChallengeBroken` not firing, with its rule observed loaded and the series it evaluates present in the observed window (otherwise unknown) | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `alert_runtime_report_missing_quiet` | `AcademyRuntimeReportMissing` not firing, with its rule observed loaded and the series it evaluates present in the observed window (otherwise unknown) | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |
| personal | `disclosure_equals_privacy` | the disclosure text equals `PRIVACY.md` (existing test) | met | 2026-12-06 | 0.1.131 | `docs/mcp-personal-pilot.md#verification-run-of-2026-12-06-release-01131` |

"Not recorded" means no dated record with a release is in `docs/`. It does not
mean that a check was run and failed. The public smoke is also recorded as
passing on releases 0.1.126 and 0.1.127 (`docs/mcp-public-launch.md` and
`docs/mcp-personal-dashboard.md`, the observations of 2026-12-05); the record
holds the latest run, of 2026-12-06 on release 0.1.131.

### Other gates

| Gate | What it needs | State |
| --- | --- | --- |
| Practice or mock exams in a host | Decisions D1-D3 of #707 and the a4-mcp, A5 and A8 gates | not met: not offered |
| A listing in any directory | A separate owner approval for that channel, and every row of its column in the readiness record met, or `n/a` with a recorded reason | not met: no approval is recorded (A11-D1: submit nowhere now) |

Activation gates are a different list and are not verified criteria: the
preflight of `docs/mcp-personal-pilot.md` as written, including the
`--expect off` baseline and zero rows in the OAuth tables, a clean review, green
CI and a rollback path. They belong to turning a surface on. Production already
has the personal surface on, so the two baseline items cannot be met again and
are not required of it.

## Directory readiness (research only)

Nothing was registered, submitted or accepted. Adding the server by URL needs no
listing and stays the primary path. The owner's decisions on #714: submit
nowhere now, and revisit later with the anonymous `/mcp` first, each channel
approved separately (A11-D1); the official Registry is deferred while it is in
preview (A11-D3); privacy and support pages, and terms only if a chosen
directory needs them and the owner approves the text (A11-D2); the vendor
permission request is decided and, if wanted, sent before any listing (A11-D7).

States: `met`; `gap`; `n/v`, not verified, which includes a requirement that was
not read for a channel until it is recorded as not applicable; `n/a` with its
reason. Anything but `met` or `n/a` keeps a channel from being proposed. The
labels in brackets are the sources below.

| Requirement | ChatGPT plugin directory | Claude connectors directory | Official MCP Registry (preview) | Academy evidence | Owner action |
| --- | --- | --- | --- | --- | --- |
| Submitter identity | n/v [O1, O2] | n/v [C4] | gap [R2] | ChatGPT asks for a verified individual or business; Claude for a paid plan and, on Team and Enterprise, an Owner role (on Enterprise an Owner can also grant the Directory permission to other members); the Registry for authentication of the namespace in the server `name`. The owner's accounts were not checked, and no namespace is proven | Only for a chosen channel: confirm the identity, the plan and role or permission, or the namespace method. Any DNS change goes through mctl-gitops |
| Published privacy policy URL | met [O1, O2] | met [C1, C5] | n/v [R1, R2, R3, R4, R5] | Release 0.1.130, published on 2026-12-06, is the first with `/privacy` (#753); the production site answered 200 for it at 01:12 UTC that day. The served page was read against both texts: it states the data stored, why, who else receives it, how long it is kept and what a learner can delete or disconnect, which covers the minimum list of ChatGPT [O1] and the collection, usage and retention the Claude policy names [C5]. No directory has reviewed it | Give the URL in a submission and read the page again then. Its contact line names the repository without a link |
| Terms of service URL | gap [O2] | n/v [C1, C5] | n/v [R1, R2, R3, R4, R5] | No terms page exists in the tree | None unless a chosen directory needs it; then approve the text (A11-D2) |
| Website URL | n/v [O2] | n/v [C1] | n/v [R1, R2, R3, R4, R5] | ChatGPT requires one for an app under public review, and Claude's portal asks for a company name and website. The Academy site was not assessed against either | Assess before a listing |
| Support contact or page | n/v [O1, O2] | n/v [C1, C5] | n/v [R1, R2, R3, R4, R5] | `/support` (#766) is also in release 0.1.130; the production site answered 200 for it at 01:12 UTC on 2026-12-06. The served page points to the public issue tracker, which needs a GitHub account, and for vulnerabilities to private advisories; it gives no e-mail address and promises no response time. ChatGPT asks for support contact details where end users can reach the developer [O1]; the Claude policy for verified contact information and support channels [C5]. Neither text read says whether an issue tracker is enough | Decide whether the tracker is enough or a contact address is wanted before a listing |
| User documentation | n/v [O1, O2] | n/v [C1, C5] | n/v [R1, R2, R3, R4, R5] | `/mcp-guide` gives setup steps and `/support` covers connection errors; the production site answered 200 for both at 01:12 UTC on 2026-12-06. The Claude policy asks how the software works, its purpose and how users troubleshoot [C5]. As served without scripts the guide shows the purpose, the server addresses and the tools; the steps per host are drawn by script and were not read on the live site | Assess the rendered guide and the support page against the channel's text |
| Test account with sample data (authenticated server) | gap [O1, O2] | gap [C1, C5] | n/v [R1, R2, R3, R4, R5] | Sign-in is through third-party providers only, and the repository records no reviewer account with sample data. ChatGPT rejects a login behind a second factor the reviewer cannot reach; the Claude policy asks for a testing account with sample data, and a Verified review asks for access by email | Decide whether an authenticated listing is wanted at all |
| Review test cases or example prompts | gap [O2] | gap [C5] | n/v [R1, R2, R3, R4, R5] | ChatGPT asks for exactly five positive and three negative cases and a video walkthrough; Claude for at least three examples. The guide gives one example prompt per host | Write them |
| Screenshots | n/v [O2] | gap [C1] | n/v [R1, R2, R3, R4, R5] | None is in the repository. For an MCP App Claude asks for 3 to 5 PNG images at least 1000 px wide, and for an icon | Capture them on synthetic data |
| Directory terms and policy acknowledgments | n/v [O2] | gap [C1, C6] | gap [R4] | Nothing was accepted. ChatGPT asks for policy attestations whose wording was not publicly read. Claude: the Software Directory Terms, seven acknowledgments whose exact wording is in the portal, and a confirmation that every tool was run. Registry: its terms of service | The owner reads and accepts, or does not |
| No trial or demo submission | n/v [O1] | n/v [C1, C5] | n/v [R1, R2, R3, R4, R5] | A risk to assess: ChatGPT states that trial or demo plugins will not be accepted | Assess what would be listed |
| Authentication of an authenticated listing | n/v [O2] | n/v [C1, C3] | n/v [R1, R2, R3, R4, R5] | In code and tests: client metadata documents (`tests/oauth-cimd.test.mjs`), the token endpoint methods and S256 (`server/academy/mcp-auth.mjs`), the 401 challenge naming `resource_metadata` (`server/academy/mcp-me.mjs`). Neither list was checked as a whole; Claude's response time limits and network reachability were not checked | Check against the channel's list before an authenticated listing; an anonymous listing would record this as not applicable |
| Tool annotations and titles | met [O1] | met [C2, C5] | n/v [R1, R2, R3, R4, R5] | Every tool has a title, and `server/academy/mcp-result.mjs` sets the read-only, destructive and open-world hints explicitly | Check `tools/list` again before a listing |
| Own domains and APIs | gap [O2] | met [C5] | n/a: the Registry verifies the namespace in `name` only, not the remote URL [R3] | The tree serves no `/.well-known/openai-apps-challenge` token. Claude asks for ownership or control of the connected endpoints; met as far as read, since the connector is served from the project's own domain | A challenge token is a registration step and none is taken (A11-D1) |
| IP, trademark, no implied endorsement | n/v [O1] | n/v [C5, C6] | n/v [R4] | A risk: course titles are close to certification names, and the permission request described in `LEGAL.md` has not been sent | Decide on the request and, if wanted, send it before any listing (A11-D7) |
| Audience and content rules (ages 13-17) | n/v [O1] | n/v [C5] | n/v [R4] | ChatGPT requires suitability for ages 13 to 17. Not assessed | Assess before a listing |
| One MCP server per listing | n/v [O2] | n/v [C4] | met [R1, R3] | A ChatGPT plugin connects one MCP server, and a Claude connector is one remote server. The Registry asks for a publicly reachable remote server; `/mcp` passed the public smoke against the production URL on 2026-12-05 (release 0.1.127) | Choose the anonymous or the personal server |
| Country availability | n/v [O2] | n/v [C5] | n/v [R1, R2, R3, R4, R5] | Not assessed | Choose when listing |
| Cost and review time | n/v [O1, O2] | n/v [C4] | n/v [R1, R2, R3, R4, R5] | No cost was established. Claude states that review time is not fixed; no fee was mentioned in the Registry pages read | Establish before a listing |

| Channel | May a listing be proposed? |
| --- | --- |
| ChatGPT plugin directory | no |
| Claude connectors directory | no |
| Official MCP Registry (preview) | no |

Facts that weigh on a later decision:

- Claude: a submission is scanned and, by default, listed as a Community
  connector with no further action (listings that use per-customer URL options
  are the exception), so submitting is in effect publishing. The URL slug is
  permanent once published [C1]. The Software Directory Terms hold warranties,
  an indemnity, a royalty-free worldwide licence over the descriptions,
  documentation, name and logos, removal at any time, and changes without notice
  [C6].
- Registry: submitted metadata is dedicated to the public domain (CC0 1.0),
  perpetually and irrevocably [R4], and is never permanently removed; deleting
  only hides it [R5]. Namespace proof does not cover the remote URL, and another
  publisher can list the same URL under a namespace of their own [R3].
- Registry namespaces: GitHub authentication gives a personal namespace, or an
  organization's to its Owner, which the interactive device login cannot
  currently use [R2]; a DNS record on a domain's apex grants the domain and its
  subdomains, while an HTTPS file under `/.well-known/` grants that exact host
  only and needs no DNS change [R2, R6].
- Cursor: `cursor.com/docs/plugins` redirects to the Grok Build pages [G1]. That
  marketplace lists plugins, not bare MCP URLs: a plugin is pushed to a public
  Git repository, every plugin and update is reviewed by hand, and all
  marketplace plugins must be open source [G2, G3]. Academy content is all
  rights reserved (`content/LICENSE`), so a plugin repository could carry none
  of it. Other requirements were not assessed.

Still not verified: the wording of the ChatGPT attestations; listing costs and
review times; whether the owner's existing plan and role would suffice; a
Registry fee; the trademark assessment; whether a public issue tracker counts as
a support contact; the rendered guide on the live site; the Traefik series of
this service.

### Sources

Public pages read without signing in; the screens of the developer portals were
not seen. [U1] serves Q1. [L1] serves Q6 and was read at the tag of the Loki
image that mctl-gitops pins; the version of the deployed Promtail image was not
read.

| Source | Page | Read |
| --- | --- | --- |
| O1 | https://developers.openai.com/plugins/plugin-guidelines | 2026-12-06 |
| O2 | https://developers.openai.com/plugins/deploy/submission | 2026-12-06 |
| C1 | https://claude.com/docs/connectors/building/submission | 2026-12-06 |
| C2 | https://claude.com/docs/connectors/building/review-criteria | 2026-12-06 |
| C3 | https://claude.com/docs/connectors/building/authentication | 2026-12-06 |
| C4 | https://claude.com/docs/directory/publish | 2026-12-06 |
| C5 | https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy | 2026-12-06 |
| C6 | https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms | 2026-12-06 |
| R1 | https://modelcontextprotocol.io/registry/about | 2026-12-06 |
| R2 | https://modelcontextprotocol.io/registry/authentication | 2026-12-06 |
| R3 | https://modelcontextprotocol.io/registry/remote-servers | 2026-12-06 |
| R4 | https://modelcontextprotocol.io/registry/terms-of-service | 2026-12-06 |
| R5 | https://modelcontextprotocol.io/registry/faq | 2026-12-06 |
| R6 | https://github.com/modelcontextprotocol/registry/tree/0a04a16/internal/api/handlers/v0/auth | 2026-12-06 |
| G1 | https://cursor.com/docs/plugins | 2026-12-06 |
| G2 | https://docs.grok.com/build/agents-window/reference/plugins | 2026-12-06 |
| G3 | https://docs.grok.com/build/agents-window/help/security-and-privacy/marketplace-security | 2026-12-06 |
| U1 | https://docs.umami.is/docs/api-reference/get-website-stats | 2026-12-06 |
| L1 | https://github.com/grafana/loki/blob/v2.9.17/clients/pkg/logentry/stages/metrics.go | 2026-12-06 |
