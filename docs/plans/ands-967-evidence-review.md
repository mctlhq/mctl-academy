# AI-Native System Design · Evidence review worksheet

Research follow-up for Academy #967. No content, publication, approval, or changes to source policy.

- [GitOps proposal](https://github.com/mctlhq/mctl-gitops/tree/3a624eab8788968a1ec97e957dbbc17c029fae0a/platform-gitops/agents-state/mctl-academy/proposals/issue-967-epic-ai-native-system-design-independent) at `3a624eab8788968a1ec97e957dbbc17c029fae0a`. Recomputed proposal digest `sha256:df150709ed817c1d97b5a0751689382c367e53698e4de14a8642d051c494839b`.
- Academy `fe03096db22f843ff9165c954dc7e721cd52e325`. [Evidence CI](https://github.com/mctlhq/mctl-academy/actions/runs/53110629331) verified 407 citations across the existing catalog and skipped 49 drafts. This checks normalized excerpt occurrence, not transfer to a new learning objective.
- All 20 referenced source records are current with snapshot keys equal to their declared hashes. A search of existing question YAML returned 79 files. Filtering to published questions, exact current hashes and excerpts of at most 25 words yielded 92 references (81 distinct source/excerpt pairs) across 73 questions and 18 source IDs. This is a sample, not an exhaustive snapshot search. No matching citation was located for `src-nb-iam-service-accounts-manage` or `src-tv-bp-research`.

## Nine provisional objectives

Pointers refer to the evidence array in the pinned question YAML. “Narrow” means a specific supporting fact exists, not that the objective can be opened. “Hold” means the reviewed excerpts do not establish the decision. All nine remain closed pending independent snapshot review.

| Objective                          | Evidence pointer                                                                                | Supported fact and missing decision                                                                                                |
| ---------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| ands-queue-sizing-backpressure     | src-ld-capacity-and-scaling / q-5d3b8a1f6c94                                                    | Hold. Burst capacity is conditional. No sizing rule or backpressure policy follows.                                                |
| ands-retry-budget                  | src-tv-rate-limits / q-f2c9b5e7a239 and src-rate-limits / q-de09d0e1f2a3                        | Narrow. 429 and Retry-After handling are supported. Verify bounded attempts, deadlines and coordination across callers separately. |
| ands-slo-recovery-verification     | src-nb-serverless-reliability-auto-restarts / q-2a8f4c91e637 and src-co-alerts / q-co45cdfe9d9a | Hold. Restart behavior and alert duration do not establish end-user recovery.                                                      |
| ands-retrieval-provenance          | src-tv-api-extract / q-c930e6b8d340                                                             | Hold. Per-URL failures are observable. The excerpt does not establish a claim-to-source trail.                                     |
| ands-tenant-isolation              | src-org-projects / q-ta01d2e3f4a5                                                               | Narrow. Project isolation is documented. Check tenant-specific cached retrieval and revocation independently.                      |
| ands-context-freshness             | src-tv-bp-search / q-c3f5e0b2d784                                                               | Hold. Relevance does not establish freshness. Seek timestamps, expiry or revalidation rules.                                       |
| ands-least-privilege-tool-contract | src-function-calling / q-fc03c4d5e6f7                                                           | Narrow. A schema describes arguments. It cannot enforce a caller's cumulative authority. Verify server-side authorization.         |
| ands-cost-per-successful-task      | src-tv-api-credits / q-10d7a4c2e958                                                             | Hold. A billed extraction is not a verified task outcome. Establish retry costs and the success denominator.                       |
| ands-tail-latency-quality          | src-recovery-best-practice / q-6f1a8c4e9b32                                                     | Hold. Concurrency and request latency differ. No p99 release threshold or quality criterion is established.                        |

## Decision sequence

1. Record independent section verdicts against the digest. For every provisional objective, read all mapped R2 records, verify the raw SHA and record source ID, hash, excerpt pointer (at most 25 words), scope and partial/held verdict. Keep snapshots private. Do not substitute current web pages.
2. Preserve the 12 existing holds. Academy #1002 admits two URL patterns only. Temporal capture still stops before storage. Preserve the full MIT notice with each immutable copy, verify association on read, and review that change before capture. DSPy/GEPA stays held.
3. Keep the 12 practice slots separate from the two scored transfer cases. For a missing acknowledgement, require an authoritative lookup by operation reference or a documented reconciliation result. A timeout, an empty eventually consistent search or a local log cannot prove absence. Keep the outcome unknown and escalate if unresolved.
4. For 10 screened engineers require 7 unaided completions, 5 paired gains of at least two points and 4 voluntary returns within seven days. Count dropouts. Report contrary evidence and delete identifiers. Do not infer results from rehearsals.
5. Only after source admission, owner decisions and pilot success consider the zero-question independent scaffold. Keep it hidden. First publication requires a coverage decision. All six mock quotas (3/6/6/6/6/3) are unmet. The 90-item bank is a target.
