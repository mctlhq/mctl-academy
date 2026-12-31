# Forward-Deployed AI Engineer: source coverage

Reviewed 2026-12-12. The machine-readable plan is
`content/coverage/forward-deployed-ai-engineer.yaml`; `lint:content` checks it
against the course map, the allowlist and the source records.

This is an independent mctl Academy track (`track: independent` in
`content/courses/forward-deployed-ai-engineer.yaml`). It prepares for no
certification and has no `prepares_for`. It is a capture and authoring plan,
not evidence. FDE-1 adds no question, no source capture, no allowlist entry and
no deployment.

## Public visibility

The bundle build leaves an independent course with no published question out of
every public artefact (catalog, sitemap, `/llms.txt`, course page). The course
appears with its first published question. An unscoped replenish run never
targets an independent track; a run must name the course.

## Counts

| | Objectives |
|---|---|
| Strong | 13 |
| Partial | 16 |
| Missing (held) | 10 |
| **Total** | **39** |

29 objectives are open. Every URL in the plan is an existing, `current` source
record named with `existing:`. Two pages the design considered
(`src-nb-mysterybox-kubernetes`, `src-pa-serverless-monitoring`) are
`deprecated` today and are not used.

## Quota feasibility on today's allowlist

| Domain | Open objectives | MVP target | Risk |
|---|---:|---:|---|
| domain-1 | 2 | 12 | at risk: few pages (billing, rate limits) |
| domain-2 | 6 | 16 | ok |
| domain-3 | 5 | 12 | ok |
| domain-4 | 4 | 12 | tight |
| domain-5 | 2 | 8 | at risk |
| domain-6 | 4 | 8 | ok |
| domain-7 | 4 | 8 | ok |
| domain-8 | 2 | 4 | weak |

Without the mock's domain-1 (6) and domain-5 (4) quotas filled,
`selectMockQuestions` reports a shortfall. That is correct behaviour.

## Bank targets

| Domain | Weight | Mock | MVP bank | Full bank |
|---|---:|---:|---:|---:|
| domain-1 | 15 | 6 | 12 | 45 |
| domain-2 | 20 | 8 | 16 | 60 |
| domain-3 | 15 | 6 | 12 | 45 |
| domain-4 | 15 | 6 | 12 | 45 |
| domain-5 | 10 | 4 | 8 | 30 |
| domain-6 | 10 | 4 | 8 | 30 |
| domain-7 | 10 | 4 | 8 | 30 |
| domain-8 | 5 | 2 | 4 | 15 |
| **Total** | **100** | **40** | **80** | **300** |

The course schema has no field for these targets; they are authoring plans.

## FDE-2 batch plan

At most 20 questions per PR: 16 + 20 + 20 + 20 + 4 = 80.

1. Domain-2 (16).
2. Domain-3 and domain-6 (20).
3. Domain-4 and domain-7 (20).
4. Domain-1, domain-5 and domain-8, evidence-gated (20).
5. Domain-1, domain-5 and domain-8, evidence-gated (4).

The last 24 depend on FDE-1b evidence for the held objectives; balance each
objective and domain on actual reviewed evidence, with no quota padding.
FDE-2 is not complete while a domain is held. Each batch follows
`docs/content-operations.md`: `review_ready`, `verify:evidence`, an independent
reviewer receipt pinned to `content_sha256`, `promote:questions`. Stored answer
positions must be balanced and verified; coordinate with #749, and allow
manually verified balanced option positions if the safety checks are
independently satisfied.

## FDE-1b: evidence for domain-1, domain-5 and domain-8 (separate work item)

A separately reviewed research item, not part of FDE-1 and not authorized by
it. For D1/D5/D8 it records owner, licence, retention, review and coverage, and
looks at applied workflow evidence, document OCR/routing/provenance/confidence
and permission-aware retrieval. Held objectives stay unavailable until
verified. No automatic capture, allowlist change or publication follows.

### Candidate hosts (not allowlisted; HTTP observed 2026-12-06)

Each needs its own allowlist PR with a retention review under `SOURCES.md`,
owner approval, an `ALLOWED_SOURCES` entry with `pathPattern`, and a decision
on whether discovery polls it. None of these URLs appears under `content/`.

| # | Host / example URL | Would unblock | Licence / terms | Capture fit |
|---|---|---|---|---|
| C1 | `modelcontextprotocol.io`: `/specification/2026-07-28/basic/authorization/index.md` (200, markdown), `/specification/2026-07-28/server/tools.md` (200) | fde-mcp-authorization, fde-mcp-integration, fde-prompt-injection (partly) | Specs Apache-2.0, docs CC-BY-4.0 (repo LICENSE); to verify | Good: `.md` twins and `llms.txt`. Scope to one dated spec version. |
| C2 | `genai.owasp.org`: `/llm-top-10/`, `/llmrisk/llm01-prompt-injection/` (200, html) | fde-prompt-injection, part of fde-human-review | Footer states CC BY-SA 4.0; verify ShareAlike obligations | Weak: HTML only, hash would cover navigation chrome |
| C3 | `opentelemetry.io`: `/docs/specs/semconv/gen-ai/` (200, html), `/llms.txt` (200) | fde-serving-observability | To verify | Medium: no `.md` twin found for the probed page |
| C4 | `airc.nist.gov`: `/airmf-resources/airmf/` (200, html); NIST AI RMF PDFs | fde-eval-regression, fde-success-criteria | To verify (US government work) | PDFs are not capturable with today's accept header; HTML only |
| C5 | `sre.google`: `/sre-book/table-of-contents/` (200, html) | fde-progressive-rollout, fde-operational-handoff | To verify (believed CC BY-NC-ND) | Weak: HTML only |
| C6 | `www.finops.org`: `/framework/` (200, html) | fde-cost-value-estimate (neutral framing) | To verify | Weak: HTML only |

The research record is `docs/content/fde-1b-evidence-research.md` (research only;
held statuses unchanged).

No candidate was found for `fde-approach-selection`,
`fde-discovery-constraints`, `fde-permission-aware-retrieval` or
`fde-adoption-measurement`. They stay held; no evidence is invented for them.
Suggested order for the owner: C1 first, then C2 or C3.

## Later work

- FDE-3: verify mock availability and the catalog on web and MCP, reusing the
  #710 runtime. No new session code.
- FDE-4: `lesson.schema.json` v2 with `course_id` and an unbounded domain
  pattern; the current schema is limited to `domain-1`..`domain-4`.
