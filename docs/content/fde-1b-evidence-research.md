# FDE-1b: evidence research record (domain-1, domain-5, domain-8)

Research only. This record admits no source, changes no allowlist, captures
nothing, authors no question and deploys nothing. Held objectives stay held and
`content/coverage/forward-deployed-ai-engineer.yaml` is unchanged. FDE-2 stays
incomplete while a domain is held. Probes were run on 2026-12-30 (earlier
observations: 2026-12-06 in `forward-deployed-ai-engineer-coverage.md`).
Issue: #893.

## Held objective set

Held objectives in D1/D5/D8 per the YAML (matches it):

- domain-1: `fde-success-criteria`, `fde-approach-selection`, `fde-discovery-constraints`
- domain-5: `fde-eval-regression`, `fde-human-review`
- domain-8: `fde-adoption-measurement`

Discrepancy: `fde-permission-aware-retrieval` is held in **domain-3**, and the
issue names it. It is researched below as a cross-cutting topic only; its
domain mapping is not edited. The other held objectives outside D1/D5/D8 are
`fde-mcp-authorization` (domain-4), `fde-prompt-injection` (domain-6) and
`fde-progressive-rollout` (domain-7). The owner should confirm the intended set.

## Candidate probes (2026-12-30)

| # | URL probed | HTTP | `.md` twin | `llms.txt` |
|---|---|---|---|---|
| C1 | modelcontextprotocol.io `/specification/2026-07-28/basic/authorization/index.md`, `/server/tools.md` | 200 text/markdown | yes (the probed URLs) | yes, 200 |
| C2 | genai.owasp.org `/llm-top-10/`, `/llmrisk/llm01-prompt-injection/` | 200 text/html | not probed | no (404) |
| C3 | opentelemetry.io `/docs/specs/semconv/gen-ai/` | 200 text/html | yes: `.../gen-ai/index.md` 200 text/markdown | yes, 200 |
| C4 | airc.nist.gov `/airmf-resources/airmf/` | 200 text/html | no | no (404) |
| C5 | sre.google `/sre-book/table-of-contents/` | 200 text/html | no (`.md` 404) | no (404) |
| C6 | www.finops.org `/framework/` | 200 text/html | not found | no (404) |

## Licence, retention and review

Retention fit is judged against `SOURCES.md` snapshot rules; "unverified"
means no primary page confirmed it in this run. Every item here needs a
separate allowlist PR with owner approval.

| # | Owner | Licence (primary page) | Retention fit | Capture-fit risk | Review |
|---|---|---|---|---|---|
| C1 | Model Context Protocol project | Repository LICENSE (raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/main/LICENSE): transition from MIT to Apache-2.0; documentation outside specifications CC-BY-4.0; mixed state, so per-page licence is unverified | Likely fine with attribution; unverified for specification pages during the transition | Low: markdown twins and `llms.txt`; scope to one dated version | Owner and independent review pending |
| C2 | OWASP GenAI Security Project | Not confirmed this run: the page fetched did not expose a licence line. Earlier note says footer CC BY-SA 4.0. Unverified | ShareAlike obligations unresolved | High: HTML only, hash covers navigation chrome | Owner decision pending |
| C3 | OpenTelemetry (CNCF) | Site repo README: documentation CC-BY-4.0 (LICENSE file is CC BY 4.0). Licence of the semconv spec pages themselves is unverified | Likely fine with attribution | Low-medium: `index.md` twin exists | Owner and independent review pending |
| C4 | NIST | NIST "Copyrights & Disclaimers" page exists (nist.gov/copyrights-disclaimers); terms for AI RMF content not read in full: unverified | Unverified | High: HTML only; PDFs not capturable with the current accept header | Owner decision pending |
| C5 | Google (SRE book) | Book page states CC BY-NC-ND 4.0 (sre.google/sre-book/preface/) | Poor: NoDerivatives and NonCommercial conflict with derived questions and excerpts; recommend not admitting | High: HTML only | Owner decision pending |
| C6 | FinOps Foundation | Framework page states "CC BY 4.0" and structured data points to creativecommons.org/licenses/by/4.0/ | Likely fine with attribution | High: HTML only, no twin | Owner decision pending |

## Coverage table

| Held objective | Source | Note |
|---|---|---|
| domain-1/fde-success-criteria | C4 (partial, NIST AI RMF measure/govern framing) | Terms unverified; HTML-only |
| domain-1/fde-approach-selection | none | No eligible source found |
| domain-1/fde-discovery-constraints | none | No eligible source found |
| domain-5/fde-eval-regression | C4 (partial) | Terms unverified; C3 gen-ai semconv covers telemetry, not regression evaluation |
| domain-5/fde-human-review | C2 (partial) | Licence unverified, ShareAlike |
| domain-8/fde-adoption-measurement | none | C6 is cost framing, not adoption measurement |
| domain-3/fde-permission-aware-retrieval (cross-cutting) | none | No allowlist-eligible source found |

Other held objectives, for reference: `fde-mcp-authorization` and
`fde-mcp-integration` map to C1; `fde-prompt-injection` to C1 (partial) and C2;
`fde-serving-observability` to C3; `fde-progressive-rollout` to C5 (not
recommended) with no alternative found; `fde-cost-value-estimate` to C6.

## Themes requested by the issue

- Applied workflow evidence: no allowlist-eligible source identified beyond the
  candidates above; maps to no held D1/D5/D8 objective.
- Document OCR, routing, provenance, confidence: no allowlist-eligible source
  identified in this run; maps to no held objective. Further search would need
  a separate pass; none is claimed.
- Permission-aware retrieval: see the coverage table; none found.

## Recommended allowlist-PR order

1. C1 (best capture fit; unblocks domain-4 objectives, not D1/D5/D8).
2. C3 (markdown twin; domain-2/observability).
3. C6 (CC BY 4.0, but HTML-only).
4. C2 or C4 only after licence and retention questions are settled.
5. C5: do not admit under its stated licence.

None of C1-C6 fully unblocks a D1/D5/D8 objective, so FDE-2 batches 4-5 must not
be padded; D1/D5/D8 stay held.

## Review and open questions

- Reviewer: not yet named. Requested: owner and an independent reviewer.
- Open: C1 per-page licence during the MIT to Apache-2.0 transition; C2 licence
  text and ShareAlike fit; C3 spec-page licence; C4 NIST terms and PDF
  capture; who is the owner approver for licence determinations (assumed the
  repo maintainer).
