# Approved sources

Content may only be derived from sources on this allowlist. A source that is not
listed here cannot be cited, and an objective with no approved source stays
unpublished rather than being covered from general knowledge.

## Allowlist

| Source Host | Scope | Retention | Approved Date |
|---|---|---|---|
| `raw.githubusercontent.com/temporalio/documentation/` | Only the two ANDS pages at the exact revision below | Private R2 with MIT notice alongside every copy | Pending independent review and merge |
| `docs.tokenfactory.nebius.com` | Public Token Factory documentation — inference, function calling, structured output, post-training, sandboxes, dedicated endpoints, inference observability, team access and single sign-on, billing and consumption | Snapshot to private R2 | 2026-08-06 |
| `docs.nebius.com` | Public AI Cloud documentation — GPU compute and clusters, Managed Service for Kubernetes, block/shared/object storage, VPC networking and security groups, IAM, projects and federations, Observability (metrics, dashboards, alerts, logs), quotas and limits, node lifecycle and troubleshooting | Snapshot to private R2 | 2026-08-06 |
| `huggingface.co/docs/lerobot/` (this path prefix only) | Public LeRobot documentation — dataset format and recording, teleoperation, training and fine-tuning robot policies (including VLA policies and PEFT), simulation environments, policy evaluation and deployment. The rest of `huggingface.co` (other libraries' docs, model and dataset cards, the blog, forums) is out of scope | Snapshot to private R2 | 2026-10-18 |
| `raw.githubusercontent.com/nebius/nebius-physical-ai/<commit>/docs/` (pinned commit; listed pages only) | Nebius-published Physical AI workbench guides and cookbooks — simulation assets and digital twins, scan-to-simulation and neural reconstruction, synthetic and augmented robot data, robot policy training and serving, composing AI Cloud with Token Factory. In scope: `docs/quickstart.md`, `docs/workbench/guides/*.md`, `docs/workbench/cookbooks/*.md` (one level) and `docs/workbench/composing-cloud-and-token-factory.md`. Out of scope: everything else in the repository, including `evidence/` trees, dated results and validation reports, architecture plans and the CLI reference | Snapshot to private R2 | 2026-10-18 |
| `docs.tavily.com` (scoped paths only) | Public Tavily documentation — Search, Extract, Crawl, Map and Research API reference, headers and authentication, credits and pricing, rate limits, keyless use, API key management and enterprise key endpoints, best practices, MCP server, CLI and agent skills, Python and JavaScript SDK references, examples and tutorials, FAQ. Out of scope: third-party integration and partnership pages, machine payments, the changelog and the OpenAPI JSON | Snapshot to private R2 | 2026-10-31 |

The LeRobot row was added 2026-10-18 for robotics and robot-learning
workflows that no Nebius page documents. Its retention review: the
documentation is generated from the `docs/` tree of `huggingface/lerobot`,
which is licensed Apache-2.0, so storing a private snapshot and quoting
excerpts of at most 25 words with attribution is within the license. The site
serves a `.md` twin of every page and an index at
`https://huggingface.co/docs/lerobot/llms.txt`, so it is captured the same way
as the Nebius sites. The allowlist is enforced as host plus path prefix
(`ALLOWED_SOURCES` in `scripts/lib/content-model.mjs`), so a page elsewhere on
`huggingface.co` fails the lint even though the host is listed.

The nebius-physical-ai row was added 2026-10-18 for the Physical AI topics
(simulation, synthetic data, scan-to-simulation, policy training on Nebius)
that neither the Nebius docs sites nor LeRobot document. Its retention review:
the repository `nebius/nebius-physical-ai` is published by Nebius under
Apache-2.0, so a private snapshot and excerpts of at most 25 words with
attribution are within the license. It has no documentation site and no
releases, and it changes several times a week, so it is read only through
`raw.githubusercontent.com` at a **full 40-character commit SHA**: the
recorded hash then names bytes that cannot move, and the lint rejects a branch
name, a short SHA, or any path outside the scoped pages (`pathPattern` in
`ALLOWED_SOURCES`). A SHA in the URL alone does not prove the parent
published it: GitHub serves every commit of the fork network under the
parent's path, including commits that exist only in a fork. So capturing a
pinned page, and the Capture sources dry run, first ask the GitHub compare API
whether the commit is an ancestor of `nebius/nebius-physical-ai` `main`
(`ahead` or `identical`). Otherwise they refuse, including when the question
cannot be answered. The drift job skips that call, because the provenance was
settled when the record was minted and bytes at a fixed commit cannot change,
so a pinned page always compares clean and is never refreshed. Moving to a
newer commit is a deliberate re-capture under new URLs. If the pinned URL
stops resolving (the repository is renamed, made private or deleted), the
drift job marks the source `deprecated` when the host answers 404 or 410, and
reports any other failure as unreachable. Either calls for a deliberate
re-capture at a current commit, not for waiting. Questions from these pages test the workflows and platform choices they
describe, not flags of the repository's `npa` CLI, which is unversioned and
changes without notice.

The `docs.tavily.com` row was added 2026-10-31 for the Agentic Web Search
course, whose certification is built on the Tavily API. **Its retention review
did not pass on the terms alone; the row is an owner risk acceptance.** The
Tavily Website Terms of Use (updated 2025-11-24) cover the site's subdomains,
which includes `docs.tavily.com`, and they forbid copying site content without
prior written consent; a private snapshot is a copy. The owner accepted that
residual risk on 2026-10-31, on the reasoning `LEGAL.md` already applies to
Nebius: excerpts are at most 25 words with attribution, snapshots are private
and never served, Tavily publishes an `llms.txt` index addressed to agents and
describes itself there as part of the Nebius product portfolio, and the Nebius
certification page lists this documentation as recommended learning. If Tavily
objects, every `docs.tavily.com` source is marked `deprecated`, which withdraws
its questions on the next deploy. The site serves a `.md` twin of every page
and its `llms.txt` is polled by discovery like the two Nebius indices. Scope is
enforced by `pathPattern` in `ALLOWED_SOURCES`, so an out-of-scope page fails
the lint and is never offered by discovery.

Scope widened 2026-08-16 (no new hosts) to cover the page families the CloudOps
and Leader banks are authored from. Retention terms were re-confirmed for both
hosts at that time; the pages captured are the same public documentation already
covered by the original 2026-08-06 review.

Scope widened 2026-11-14 (no new hosts) for the AI Infrastructure Engineer and
AI Solutions Architect course maps. On `docs.nebius.com` the scope now also
covers Soperator (managed Slurm), Serverless AI, Applications, third-party
integrations (Run:ai, dstack, SkyPilot, mpirun), signup and billing (budgets,
FOCUS cost export, pricing policy), Key Management Service, SecretStash
(`mysterybox`), Audit Logs, security and encryption, the platform overview
(regions, data portability and deletion, support), Container Registry,
Tunnels, data transfer, and the Terraform provider. Pricing tables stay out of
scope: prices change without notice, so a question that depends on one would
drift. The pages are the same public documentation already covered by the
original 2026-08-06 retention review.

### AI-Native System Design retention scope

Only these upstream paths at `2e888d25e0fb671248708659e5b8cfa31ca94918` are in scope for #967.

- `docs/encyclopedia/activities/activity-definition.mdx` for activity retry and duplicate effects.
- `docs/encyclopedia/workflow/workflow-execution/workflow-execution.mdx` for history replay and resumption.

Verify upstream main ancestry on capture. Treat MDX as inert source text. Do not render, execute imports or fetch embedded assets. No discovery expansion. A new revision needs a new review. The runtime URL gate limits pages and revision. Course scope is an editorial constraint.

[Upstream license](https://github.com/temporalio/documentation/blob/2e888d25e0fb671248708659e5b8cfa31ca94918/LICENSE.md) permits copying with the notice below. Keep the complete notice with each retained copy and any substantial excerpt. Block capture until the private snapshot workflow can preserve this notice alongside the original bytes and verify the association on retrieval. No source record, coverage, or publishing approval follows from this entry.

```text
Temporal documentation

MIT License

Copyright (c) 2022 Temporal Technologies Inc. All rights reserved.

Copyright (c) 2017 Uber Technologies, Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### Candidates under review
- `docs.nvidia.com` (Cosmos, OSMO) and `docs.isaacsim.omniverse.nvidia.com` / `isaac-sim.github.io/IsaacLab` (Isaac Sim, Isaac Lab): simulation, synthetic data and robot training tooling. Currently **pending retention review**: the pages are marked "All rights reserved" rather than openly licensed, and the Isaac sites serve no `.md` twin, so a snapshot would hash navigation chrome as well as content.

## Course-specific source priority matrix

Source priorities are scoped per course, reflecting the public exam bounds:

| Course | Primary Source | Secondary Source | Excluded by default |
|---|---|---|---|
| **Agentic AI Builder** (`agentic-ai-builder`) | `docs.tokenfactory.nebius.com` | `docs.tavily.com` | `docs.nebius.com` infrastructure details |
| **AI CloudOps Engineer** (`ai-cloudops-engineer`) | `docs.nebius.com` | `docs.tokenfactory.nebius.com` | Non-cloud developer SDKs |
| **AI Leader** (`ai-leader`) | `docs.tokenfactory.nebius.com` | `docs.nebius.com` (high-level only) | AI Cloud deployment details |
| **Agentic Web Search** (`agentic-web-search`) | `docs.tavily.com` | `docs.tokenfactory.nebius.com` | `docs.nebius.com` infrastructure details |
| **AI Infrastructure Engineer** (`ai-infrastructure-engineer`) | `docs.nebius.com` | `docs.tokenfactory.nebius.com` | Pricing tables |
| **AI Solutions Architect** (`ai-solutions-architect`) | `docs.nebius.com` | `docs.tokenfactory.nebius.com` | Pricing tables |
| **Physical AI** (`physical-ai`) | `docs.nebius.com` | `huggingface.co/docs/lerobot/`, `nebius/nebius-physical-ai` (pinned guides), `docs.tokenfactory.nebius.com` | Other `huggingface.co` docs; the rest of `nebius/nebius-physical-ai` |
| **Forward-Deployed AI Engineer** (`forward-deployed-ai-engineer`, independent track) | `docs.tokenfactory.nebius.com` | `docs.nebius.com`, `docs.tavily.com` | Pricing tables; exam guides; the screenshots referenced in #757 |

`huggingface.co/docs/lerobot/` and `nebius/nebius-physical-ai` are sources for the Physical AI course only.
`docs.tavily.com` is primary for Agentic Web Search and secondary for Agentic AI Builder.

## Discovery & Change Sync (`Nebius Docs Sync`)

Discovery of canonical documentation is driven directly by official Nebius endpoints, not by third-party indices or GitHub release tags:

1. **`https://docs.tokenfactory.nebius.com/llms.txt`**: Canonical index for Token Factory documentation.
2. **`https://docs.nebius.com/llms.txt`**: Canonical index for AI Cloud documentation.
3. **`https://docs.tavily.com/llms.txt`**: Canonical index for Tavily documentation (pages outside the allowlisted scope are dropped).
4. **`https://docs.nebius.com/changelog`**: High-signal secondary trigger for major feature additions, deprecations, and breaking changes (read by people; not polled).

`scripts/discover-docs.mjs` (run weekly by the **Content replenish** workflow, see
`docs/content-operations.md`) parses the three indices, fetches each page in its raw
Markdown representation (`.md`) only when it is captured, and proposes pages that no
source record, manifest row or `ignored` entry in `content/discovery-state.yaml`
names. A proposed page becomes a source only through the capture path below; the
discovery report never writes a source record. The LeRobot index is not polled:
its pages are added by hand to `content/capture-manifest.yaml`, and once
captured they are drift-checked like every other source. Context7 and external GitHub
repositories (e.g. `nebius/api`, `nebius/token-factory-cookbook`) may be used as
secondary research tools by agents, but **never** as canonical evidence sources or
authoritative change triggers. Only the scoped, commit-pinned pages for Physical AI and Temporal listed above are exceptions. All other repository material remains research-only.

## Explicitly not sources

| Excluded | Reason |
|---|---|
| Certification exam guide PDF | Course-map input only (domains, weights, format); never evidence for a question, see `LEGAL.md` |
| Any exam simulator, braindump, or question bank | Provenance cannot be established |
| Recollection of a real sitting | Prohibited by `CONTENT-POLICY.md` |
| Community forum posts, blogs, videos | Not authoritative; no retention terms |
| Context7 index | Secondary search layer only; not canonical evidence |

## Adding a source

A new source requires all of the following before any content cites it:

1. **Explicit allowlisting** — a pull request adding a row to the allowlist table.
2. **Retention-terms review** — confirmation that storing a snapshot in R2 is compatible with the source's terms. Recorded in the PR description.
3. **A stated scope** — which parts of the source are in bounds.

Once allowlisted, a page is captured by adding it to `content/capture-manifest.yaml`
and dispatching the **Capture sources** workflow on the branch. That workflow is
the only sanctioned way to mint a source record: `sha256` and `snapshot.key` must
come out of `scripts/capture-source.mjs` actually fetching and hashing the bytes.
A hand-written hash is the exact failure that produced the fabricated CloudOps and
Leader banks — see issues #140 and #141.

To check recorded sources against their live documents without credentials, run
`npm run snapshot:capture -- --check` (exit 0 clean, 2 drifted, 3 unreachable,
1 the check failed). A page the host answers with 404 or 410 is gone, not
unreachable: the check marks it `deprecated` and reports it as drift. The
check skips deprecated sources, so a page that comes back after a transient
404 is restored to `current` by hand, never automatically.

A docs host may prepend a front matter block for AI agents (only an `agent:`
key, with instructions for searching the site). Capture, the drift check and
discovery drop that block before hashing: it is not part of the document, it is
not stored in new snapshots, and adding or editing it is not drift. Any other
change to the page, including other front matter, still is. The rule depends on
what the block parses to as YAML and on its lines, not on the host, and takes at
most one blank line with it. The block must be a bare `agent:` line followed only by
the fields the hosts send (`instructions`, `endpoint`, `method`,
`documentation`), each on one line two spaces deep, with no blank or comment
line. So a block that lost its closing `---` cannot carry headings or prose out
of the hash; a host that changes the block's shape shows up as drift.

## Evidence records

Each source record committed under `content/` holds:

- canonical URL
- title
- retrieval timestamp (UTC, ISO 8601)
- SHA-256 of the retrieved document
- objective mappings
- an evidence excerpt of **at most 25 words**

Question evidence items pin the exact immutable `source_sha256` snapshot hash supporting the claim.

## Snapshots

Full retrieved documents are stored privately in Cloudflare R2 (`academy-source-snapshots`), keyed by SHA-256 hash. Snapshots are never committed to this repository and never served to learners.

CI fetches the snapshot by hash and asserts that each evidence excerpt occurs verbatim within it. **Certification PDFs are never snapshotted.**

## Drift & Fail-Closed Quarantine

When the weekly **Source drift** workflow detects a hash mismatch for an approved source:
1. `source.yaml` status is updated to `drifted`.
2. Dependent published questions transition `published -> needs_review`.
3. Quarantined questions are excluded from new Practice and Mock selection once the
   quarantine PR (`chore/quarantine-drift`) is merged and deployed.
4. Existing completed attempts remain untouched.
   One umbrella issue per run (`drift: sources changed <ISO week>`) lists every drifted
   source with its URL and links the quarantine PR; a re-run in the same week updates it.
5. The next **Content replenish** run re-captures the page, re-validates the items the
   new text still supports, and hands the rest to the authoring agent.

