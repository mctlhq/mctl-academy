# Candidate list for the D3 pilot (PR 7)

Proposal only: ids, no question text. The owner approves the final list by approving PR 7
(CODEOWNERS covers `content/`), which is also the written permission of D3-P.

Criteria, accepted 2026-12-09: course `agentic-ai-builder`; `status: published`; `reviewed` present;
every cited source `status: current`; no cited source among the five moved in the 2026-W50 drift
batch C; spread by domain weight (6, 10, 6, 8 of the course's mock quotas); within a domain, the
first n by SHA-256 of the id, so the choice is neither mine nor by topic.

Pool read from `content/` at `9259ca5`: 90 questions (19, 22, 23, 26 by domain). This reads the YAML
only. The bundle build and lint were not run (no Node toolchain in the lab session), and the pending
quarantine of 2026-12-05 may change what is eligible, so PR 7 re-checks every id against the built
eligible bundle and CI, and computes the disclosure digest.

| Domain | Questions |
| --- | --- |
| domain-1 (6) | q-8b2e5f1a9c34, q-a83c5e2f9b17, q-pf02c0d1e2f3, q-pf07b5c6d7e8, q-pf11f0a1b2c3, q-pf12a1b2c3d4 |
| domain-2 (10) | q-5e8a2c91f06d, q-7b2d9f4a1c63, q-b7d2a9f3e861, q-c71b4f9a3d85, q-c9e5a2f8d164, q-cc01a1b2c3d4, q-cc02b2c3d4e5, q-fc04a8b9c0d1, q-fi01c7d8e9f0, q-so02e6f7a8b9 |
| domain-3 (6) | q-3f7e821d6b04, q-df04b6c7d8e9, q-dl01a3b4c5d6, q-f3a8d1c6e924, q-fj01a9b0c1d2, q-la02d2e3f4a5 |
| domain-4 (8) | q-b4de81f9a062, q-cs02a5b6c7d8, q-de02b2c3d4e5, q-el02b1c2d3e4, q-rl01d7e8f9a0, q-rl04b6c7d8e9, q-ta01d2e3f4a5, q-ta03b4c5d6e7 |
