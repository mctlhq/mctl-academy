# Source drift triage, 2026-12-23

Scope: the 85 sources quarantined by PR #936 (drift issue #973): 79 drifted and
6 reported gone. Prepared by `agent:claude-editor`.

## Method

Each old snapshot was read from the private R2 bucket and its sha256 verified
against the source record. Each live page was fetched with the capture code path
(`fetchSource`) and compared with the old snapshot. Every evidence excerpt of
every dependent question was checked against the live page with the verifier's
`normalize()`.

## Result

No source has to be retired. All 85 pages are readable.

| Group | Sources | Action |
|---|---|---|
| Changed, dependent excerpts still verbatim or no dependents | 76 | Re-capture, repin, review |
| Moved to a new URL (reported gone) | 6 | Re-point the manifest row, re-capture |
| Changed, one dependent excerpt no longer present | 3 | Re-capture, rewrite the item, review |

Most differences are documentation furniture: added SDK import lines, new
prerequisite steps, restructured tabs, renamed quota labels, and a version
string in the Token Factory API reference.

### Moved pages

| Source | New URL |
|---|---|
| `src-nb-3p-integrations-multi-cloud-skypilot` | `https://docs.nebius.com/skypilot/integrations/3p-platforms.md` |
| `src-nb-3p-integrations-skypilot` | `https://docs.nebius.com/skypilot/integrations/compute-vms.md` |
| `src-nb-3p-integrations-skypilot-mk8s` | `https://docs.nebius.com/skypilot/integrations/kubernetes.md` |
| `src-nb-3p-integrations-skypilot-vllm-inference` | `https://docs.nebius.com/skypilot/integrations/vllm-inference.md` |
| `src-pa-serverless-deploy-model` | `https://docs.nebius.com/use-cases/inference/deploy-model.md` |
| `src-pa-serverless-fine-tuning` | `https://docs.nebius.com/use-cases/training-and-fine-tuning/fine-tuning.md` |

Their records are set to `drifted` before the re-capture so that the previous
hash is kept in `versions`.

### Items that need a rewrite

| Item | Source | Change |
|---|---|---|
| `q-1b6f4a9c8e53` | `src-nb-compute-virtual-machines-types` | Preemptible VMs are no longer offered on every GPU platform: `gpu-b300-sxm-a` is excluded. The keyed answer is now false. |
| `q-d49a1e7f3c82` | `src-recovery-chat` | The `max_tokens` default changed from 8192 to 131072 (less when the prompt leaves less room). The keyed answer is now false. |
| `q-73e88f2aac99` | `src-pa-lerobot-il-robots` | Trackio is now on by default, and the `trackio.space_id` sentence survives only for Hugging Face Jobs. The stem premise is stale. |

### Substantive changes that leave the items intact

These pages changed facts, not only wording. The dependent items were read
against the change and rest on statements that did not move; the independent
review is still the decision.

| Source | What changed |
|---|---|
| `src-co-compute-quotas` | All numeric default quota values and per-region tables removed |
| `src-co-storage-types` | A bandwidth figure and the worked throughput example changed |
| `src-co-iam-roles`, `src-co-iam-overview` | New services, roles and resources added |
| `src-nb-compute-virtual-machines-preemptible` | B300 NVLink SM exception added |
| `src-nb-kubernetes-gpu-set-up` | Large rewrite around GPU driver presets |

## Batches

At most 20 items per pull request, priority courses first.

| PR | Contents | Items |
|---|---|---|
| 1 | This plan, the re-capture of all 85 sources, `ai-solutions-architect` | 13 |
| 2 | `ai-infrastructure-engineer` | 17 |
| 3 | `agentic-ai-builder` | 13 |
| 4 | `physical-ai`, one `ai-cloudops-engineer` item | 20 |
| 5 | `ai-cloudops-engineer` | 20 |

Later pull requests are stacked on the first, which carries the source records.

## Per-item steps

1. Capture through `capture-sources.yml` only.
2. Repin an item only if every excerpt is verbatim in the captured snapshot.
3. A separate reviewing agent judges two things: the evidence supports the
   statement, and exactly one option is best. The editor does not approve.
4. Promote with `promote:questions` against a committed review receipt.

## Related

PR #939 (draft) covers five other Builder items; none of them is in this set.
