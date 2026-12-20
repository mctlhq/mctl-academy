# Content operations

## How the bank was populated

The existing bank was built in agent-led batches, usually one domain or one
course at a time. An authoring agent selected a course objective, wrote YAML
questions from captured allowlisted documentation, and opened a branch/PR.
Structural lint, snapshot evidence verification, bundle generation and a review
of the final question preceded publication. Until 2026-09 this was a manual
batch process with no production cron; the retired `question-author` /
`DocsDeltaWorkflow` in `mctl-agents` was never a production caller.

## Scheduled replenishment

Two workflows in this repository run every Monday:

| Time (UTC) | Workflow | What it does | What it produces |
|---|---|---|---|
| 06:00 | `Source drift` | Re-hashes every recorded source; marks `drifted`, moves dependents to `needs_review`, rebuilds the bundle | One PR on `chore/quarantine-drift` (rebuilt each run) and one umbrella issue `drift: sources changed <ISO week>` listing every drifted source (updated in place on a same-week re-run), label `content:drift` |
| 06:30 | `Content replenish` | Discovery, capture, authoring, independent review, promotion | One content PR, label `agents:replenish`, for a human to merge |

`Content replenish` (`.github/workflows/content-replenish.yml`) has three jobs:

1. **discover** — `scripts/discover-docs.mjs` parses the three `llms.txt` indices (Token Factory, AI Cloud, Tavily),
   lists pages nothing in `content/` cites (ranked toward objectives with gaps
   and each course's primary host), re-checks recorded sources against their
   live bytes, classifies each drifted one with `scripts/detect-docs-delta.mjs`
   against the R2 snapshot, and reports Mock shortfalls and objectives with
   fewer than `min_per_objective` (default three) published questions. Output: `_run/candidates.json`. The run
   stops here when nothing applies, or when a replenish PR is already open.
2. **author** — an agent (`agent:claude-author`, `claude-sonnet-5-5`) chooses at
   most `max_new` offered pages and their objectives; `scripts/replenish-prepare.mjs`
   validates the choice against the course maps. The workflow then, on the
   branch and before any agent writes: marks live-drifted sources `drifted` and
   quarantines their published dependents (the same fail-closed step as
   `Source drift`), captures the chosen pages and re-captures drifted sources
   (`scripts/capture-source.mjs`, R2; earlier hashes are kept in the record's
   `versions`), appends manifest rows only for captures that succeeded, stages
   every snapshot under `_run/captured/`, runs `revalidate:content` for quarantined
   items the re-capture repairs, and commits all of that as the base the change
   guard measures the agent against. The agent then writes at most
   `max_questions` `review_ready` items from the captured bytes and may rewrite
   quarantined items whose concept the new text still documents. It cannot
   touch `published` or `retired` files, sources, courses or the manifest; the
   deterministic gates (`lint:content`, `verify:evidence`, the change cap
   counting new files, `test:content`) run after it regardless of what it
   reports. Before them, `replenish-prepare.mjs set-aside-unverified` deletes
   each item the agent *created* whose own citation fails verification (an
   excerpt not verbatim in its snapshot, an unknown source, a foreign hash), so
   one bad excerpt costs that item and not the batch; the set-aside items are
   listed in the job summary. An unreadable snapshot, or a failing item that
   existed at the base, is never set aside and still fails `verify:evidence`.
3. **review** — a separate job, fresh checkout, different model
   (`agent:claude-reviewer`, `claude-opus-5-5`). It sees the final YAML and
   `_run/captured/*.md`, judges each item on the two CONTENT-POLICY criteria and
   writes `decisions.json`, which must cover exactly the items under review.
   `scripts/review-receipt.mjs` turns that into the committed receipt with
   fingerprints computed from disk; only approved ids are promoted with
   `promote:questions`, and the change guard runs once more afterwards. An id
   re-presented after a later drift supersedes the reviewer's earlier receipt
   entry, so each reviewer holds one decision per id. The author-phase guard
   also refuses any file the agent left `published` or `retired`: only a
   receipt-backed promotion publishes, never the author. Rejected new items are dropped from
   the branch; rejected re-validations return to `needs_review`. The bundle is
   rebuilt and the PR is opened with the `mctl-agents` App token so the usual
   `pull_request` checks (CI, Content evidence) run on it.

   A rejected re-validation is not sent back on the next re-capture of its
   source unless something the reviewer judged has changed: `revalidation-ids`
   skips a `needs_review` item when some receipt in `docs/content/` rejected
   exactly its current fingerprint (text, options, excerpts and pins) and none
   approved it. Edit the item, or retire it, to move it on. When any receipt
   cannot be read in full nothing is skipped, and the step log says why.

   **Stale-pinned items.** A `needs_review` item whose evidence pins an older
   version of a source that is `current` now (its `source_sha256` is in the
   record's `versions`, not its `sha256`) is one an earlier run re-captured
   the source for but could neither repin nor rewrite, typically because that
   run was scoped to another course. Discovery lists every such item under
   `stalePinned` in `_run/candidates.json` (whole, like `drifted`, on a scoped
   run too; the guard still rejects off-scope edits), a run with only these is
   not empty, `revalidation-ids` re-presents them even when nothing was
   captured, and the author prompt treats them like items of a drifted
   source. An unreadable question file or source record fails both steps,
   never "nothing stale".

What stays manual: merging the PR (CODEOWNER), the exam-provenance attestation
in the PR body, allowlisting a new host, and any `ignored` entry in
`content/discovery-state.yaml` (a page that should never be proposed again).

Dispatch by hand with `gh workflow run content-replenish.yml -f dry_run=true`
to see the candidates without writing anything, or with `-f max_new=1
-f max_questions=5` for a small supervised run. The cap is hard and it is the
agent's: the author-phase guard fails the run when the agent added or changed
more question files than `max_questions`, counting files it created. The
post-promotion guard re-checks that nothing published at the base moved, but
carries no cap, because that set also holds the items the mechanical
re-validation repaired before the agent ran.

Scope a run with `-f course=<id>`, and narrow it with `-f
objectives=domain-1/<id>,domain-2/<id>` (comma-separated, no spaces; requires
`course`). `-f min_per_objective=<n>` (default 3) sets how few published
questions make an objective a gap. The scope is mechanical, not a prompt hint:

- **discover** validates every objective against the course map and fails on
  an unknown id, on objectives given without a course, and on a held
  objective named explicitly. Gaps are narrowed to the run's targets (and the
  Mock shortfalls of their domains), which also narrows page ranking.
  `_run/candidates.json` records them under `objectives`, `held` and
  `excluded`.
- **author** writes the run's `targets` (course id → objectives it may author
  for) into `_run/limits.json` (`replenish-prepare.mjs limits`). The page
  selection keeps only objectives in those targets, and the author-phase guard
  (`guard --limits`, required there) fails the run when any question file the
  agent created, changed or deleted carries a `course_id` or an `objective`
  outside them. An unreadable or malformed `limits.json` is an error, never
  "everything in scope".
- **Drifted items of other courses.** Drift is still reported for every
  course, but a scoped run may not rewrite a `needs_review` item of another
  course: the guard rejects it like any other off-scope file, and the prompt
  tells the author to leave it. Such items wait for an unscoped run, or for a
  run scoped to their own course.
- **Held objectives.** When `content/coverage/<course>.yaml` exists
  (`objectives: [{ id: domain-N/<id>, status: open|held, ... }]`; any other
  keys, such as `strength`, `sources` or a top-level `reviewed_at`, are
  ignored), every run, scoped or not, drops its `held` objectives from the
  targets. A missing file means no holds. A file that does not parse, names an
  objective outside the course map, names another `course_id`, or carries any
  other status fails the run.
- **Drift under a held objective has no automatic repair.** A drifted
  `needs_review` item whose objective is held cannot be rewritten by any run:
  every run drops that objective from its targets, and the guard rejects a
  file in it. It stays quarantined until someone acts by hand, through a PR:
  either release the hold (set that objective's `status` to `open` in
  `content/coverage/<course>.yaml`) so the next run can rewrite the item, or
  retire the item.
- **New courses need an explicit go.** An unscoped run, including the weekly
  schedule, targets only courses that already have at least one `published`
  question. A course with none is listed as `excluded`: it gets no gaps, the
  selection cannot place a page on it, and the guard rejects any item for it.
  It can be authored for only when a dispatch names it in `course`, which is
  how a new course is bootstrapped. If a question file does not parse, or a
  published item names no `course_id`, the published counts are unknown and
  the run fails rather than counting zero.

A run whose agent writes nothing still opens a PR when the mechanical
re-validation repaired something: those items are real work for the reviewer,
and dropping the branch would leave them quarantined on `main`. A run that only
quarantined does not open one, because `Source drift` already owns that PR.

Every scratch file a run writes lives under `_run/`, which `.gitignore` covers.
The agents' own output goes to `_agent/`, which `.gitignore` deliberately does
not cover. Their grant is the **unscoped** `Write` tool: on
`anthropics/claude-code-action` every scoped form tried here was denied at call
time while the step still reported success, so a scoped grant does not narrow
what an agent may write — it stops it writing at all, silently. (One earlier
run accepted `Write(content/questions/**)`; that has never been reproduced and
nothing depends on it.) The workflow
therefore deletes everything but the one expected file straight after each
agent, and the deterministic checks below are the real boundary.

Because the grant reaches every file in the workspace and the deterministic
steps read that same tree, each agent is bracketed. (The CLI confines a bare
`Write` to the working directory — probed in PR #245: `/tmp` was refused with
the same message a rejected pattern produces — so the entries outside the
workspace below are defence in depth against that confinement failing.) The step before it hashes what the steps after it
trust — everything under `_run/`, `.git/config` and `.git/hooks/`, git's three
configuration levels including `$XDG_CONFIG_HOME/git/config`, `~/.npmrc` and
`~/.bunfig.toml`, the `git`/`node`/`bun`/`gh` binaries as they resolve on
`PATH`, and every environment variable (values hashed, so a failure names
variables and prints no secret) — and puts the digest in the step's **output**,
which is not a path an agent can rewrite. The step after it recomputes the
digest before any repository code runs, and separately refuses any `PATH` entry
that was not there before: `$GITHUB_PATH` prepends, so one line appended to it
from inside the agent's step would win every command resolution that follows.
That is what lets the pre-agent boundary check (`replenish-prepare.mjs
boundary`) be a plain "nothing changed or created outside `content/questions`"
rule rather than a list of filenames that has to be updated whenever a step
starts writing a new one.

Both agents run on `CLAUDE_CODE_OAUTH_TOKEN` and retry on
`CLAUDE_CODE_OAUTH_TOKEN_2`, the same pair `claude-review` uses. This is not
politeness about quota: an exhausted token comes back as a *green* step whose
execution output says `is_error` with one turn and no cost, so without the
retry a spent window reads as "the agent had nothing to say" and the run
continues on an empty answer. The retry asks the identical question, starting
from a tree reset to before the interrupted attempt; if neither token can run
the agent, the job fails rather than promoting a partial result. With no second
token configured the workflow still runs — and still fails closed, with a
warning naming the missing secret.

A stop at the turn ceiling is the one failure the retry cannot repair. The
action fails an agent that finished past its `--max-turns`, and the SDK stops
one that reaches it with `error_max_turns`; either way the second token would
redo the same work under the same ceiling. Run 40329844597 did exactly that:
the reviewer finished in 279 turns against 120, and the retry spent twelve
minutes on the second token before the job limit cancelled it. So when the
execution output positively shows a turn cap, the job fails at the check with
`turn cap N reached after M turns; raise REVIEWER_TURNS` (or `SELECTOR_TURNS`,
`AUTHOR_TURNS`); only the artifact uploads run after it, and they keep the
execution output. Anything the output cannot identify as a turn cap, from an
exhausted token to a missing or unreadable file, still retries.

### Running the agents on Nebius Token Factory

`workflow_dispatch` takes a `provider` input. The default, `anthropic`, is what
the Monday cron runs, unchanged. With `provider: nebius` both jobs first start
`scripts/nebius-relay.py` on loopback -- Token Factory speaks OpenAI
chat-completions and the CLI speaks the Anthropic Messages API, so something has
to translate -- point `ANTHROPIC_BASE_URL` at it, and run the author on
`zai-org/GLM-5.3` and the reviewer on `deepseek-ai/DeepSeek-V4-Pro`. It needs one
secret, `NEBIUS_API_KEY`; the step fails loudly rather than falling back when it
is missing.

The agent identifiers move with the models (`agent:glm-author`,
`agent:deepseek-reviewer`). That is not cosmetic: `review-receipt.mjs` stamps the
reviewer id into every approval it records, and a receipt naming a model that did
not do the judging is a false provenance claim, not a label.

Two things this path does not get. Token Factory has no prompt caching, so the
system prompt is paid for in full on every turn. And the OAuth token is
deliberately withheld from the agent steps: it is an Anthropic credential with
no business reaching a third-party endpoint, so a placeholder key stands in,
which the relay ignores.

#### What it costs, measured

One day of this work -- three CI runs plus a local end-to-end run and the model
comparison behind the choice -- billed $37.63 on Token Factory, 2026-09-12:

| Model | Role | Input | Output | Total |
| --- | --- | --- | --- | --- |
| GLM-5.3 | author | $24.63 | $4.72 | **$29.35** |
| DeepSeek-V4-Pro | reviewer | $5.89 | $0.09 | $5.98 |
| others | one-off comparison runs | $2.27 | $0.03 | $2.30 |

The author alone is 78% of it, and five sixths of the author's bill is INPUT.
That is the absence of prompt caching, not the price of the model: Claude Code
re-sends a system prompt describing 255 tools on every turn, and `AUTHOR_TURNS`
is 240 on this path (160 until run 43657502999 ran out of turns at 10 questions). Cost therefore scales with the turn budget rather than with
the questions produced -- five questions cost roughly thirty dollars, where the
reviewer judged fifty items for six.

The obvious lever is fewer turns, and it pulls against the reason the budgets
were raised in the first place -- a run that finishes over its ceiling is failed,
not truncated -- so it wants measuring rather than guessing. The other lever is
not available at this level: the agent steps already pass four or five tools in
`--allowedTools`, and the relay still logged 253 to 255 tool definitions on every
request, so restricting the grant does not shrink what is sent.

## Manual replenishment run

Run on a feature branch, in batches of no more than 20 questions:

```bash
# 1. Add reviewed URL/objective rows to a branch-local capture manifest.
gh workflow run capture-sources.yml --ref <branch> \
  -f manifest=content/capture-manifest.yaml -f only=src-example

# 2. Author YAML from the captured artifact and set status: review_ready.
npm run lint:content
npm run verify:evidence
npm run report:content-quality
# Advisory: score the new review_ready items against the published bank
# (near-duplicates across courses, answer-length cues, volatile facts).
# Intentional contrast pairs go in content/quality-allowlist.yaml.
npm run report:content-quality -- --scope candidates
npm run test:content

# 3. Ask a different reviewer (human or agent) to inspect the final revision.
# The reviewer receipt contains every selected ID, approved boolean, and the
# questionFingerprint hash. The author cannot approve their own revision.

# 4. Promote only explicit, positively reviewed IDs.
npm run promote:questions -- --by agent:independent-reviewer \
  --review-file review-receipt.json q-xxxxxxxxxxxx

# 5. Rebuild the generated bundle, run client checks, then open a PR.
npm run build:preview
```

Use real R2 credentials for `verify:evidence`; structural lint alone cannot prove
that a citation exists in the private immutable snapshot. Never hand-write a
source hash, reuse an ID for a different concept, or change a question's evidence
just to satisfy a report. Human CODEOWNERS approval of the content PR remains a
separate merge gate.

## Paced captures from docs.nebius.com

`docs.nebius.com` started answering 403 (a Vercel checkpoint) after about 40
rapid requests. `capture-sources.yml` fetches its rows one after another with no
delay, so a large manifest is captured in small batches rather than in one run.
Rows planned by `content/coverage/*.yaml` carry a `batch:` value (`q4-01` to
`q4-11`, at most eight rows each). Dispatch one batch, wait for it to finish,
and leave a few minutes before the next:

```bash
gh workflow run capture-sources.yml --ref <branch> -f batch=q4-01
gh run watch "$(gh run list --workflow capture-sources.yml --branch <branch> \
  --limit 1 --json databaseId --jq '.[0].databaseId')"
```

`batch` and `only` combine: `-f batch=q4-03 -f only=src-a,src-b` captures only
those ids inside that batch. A run that fails part-way names the failed ids;
re-dispatch with `-f only=<those ids>` once the host answers again. A dry run
(`-f dry_run=true`) also fetches every page, so it costs the same requests.
Never dispatch with no filter on a manifest this size.

A row with a `coverage:` list (course id plus objective) writes that list into
the record, and the record's bare `objectives` are derived from it. After a
batch lands, `existing:` can be filled in on the coverage plan; the lint already
accepts a URL that a record or a manifest row covers.

## Revalidating quarantined items

Revalidation is explicit and fail-closed:

```bash
npm run revalidate:content -- --dry-run q-xxxxxxxxxxxx
npm run revalidate:content -- q-xxxxxxxxxxxx
```

The command only repins an item when every excerpt matches the current captured
snapshot. Missing excerpts, unavailable R2, drifted/deprecated sources, and
semantic mismatches leave the item in `needs_review`. A successful repin removes
old review metadata and returns the item to `review_ready`; it still requires a
fresh independent review before publication.

## Questions listed for the MCP pilot

`content/mcp-pilot-allowlist.yaml` names the questions the owner permits Academy
to send to an AI host (`LEGAL.md`, issue #746). The content lint fails when a
listed question is no longer in the bundle or its disclosed text changed, so a
`Source drift` pull request, or the preparation step of a replenish run, that
moves a listed question to `needs_review` stays red until its entry is removed.
Remove the entry in that pull request; for a replenish run, merge the
`Source drift` pull request first. Never update a digest to make the lint pass:
listing a question again needs a new owner permission.

## Current Builder recovery

Twenty-three official Token Factory documentation pages were captured on the
recovery branch. One MCP page failed capture and remains unreferenced. The 52
old Builder questions were not bulk-promoted: each was reassessed against the
captured text. Batch 1 (PR #221) rewrote and independently reviewed 20 of them,
restoring the Mock; 21 repair candidates follow in two PRs of at most 20 items;
11 stay excluded because no captured page establishes them or they duplicate a
restored item. See the audit for the per-item decisions.

Agent approvals are only valid with a committed receipt: the lint reads
`docs/content/*-review.json` and rejects a `reviewed.by: agent:<name>` whose
receipt is missing, negative, or for another fingerprint.
