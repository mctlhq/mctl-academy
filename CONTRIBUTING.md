# Contributing

## Writing evidence-backed practice

Start with a course objective, one claim to test, and a captured documentation
excerpt supporting that claim. Write the scenario and four plausible options
from that material. Keep options comparable in specificity and length; use
documented misconceptions rather than obviously unrelated or absurd distractors.
Prefer a different decision or failure scenario over paraphrasing an existing fact.

Before human approval, have an independent reader inspect the claim, correct
answer, and explanations against the cited passage in context. Record unresolved
support gaps for the human reviewer. An independent agent may approve under CONTENT-POLICY.md with a revision-bound
review receipt; the author/editor cannot approve their own revision.
The existing human checklist in CONTENT-POLICY.md remains authoritative.

Run `npm run report:content-quality` (or append `-- --json`) to inspect coverage,
repeated citations, similar questions, source/objective mappings, answer-length
bias, and mock shortfalls. These are review signals, not evidence of correctness.
Verbatim citation CI cannot prove that a real quotation supports an unrelated claim.
Do not edit a source's objective mappings merely to silence a report.

Unsupported published items move to `needs_review`, without altering historical
attempts. Re-author from captured evidence, return as `review_ready`, and obtain
human or independent agent approval before publication. See the [Builder audit](docs/content/builder-evidence-audit.md).

Thanks for looking. Here is what is open, what is closed, and why.

## Open to everyone

- **Issues and bug reports.**
- **Question reports** — if a published question is wrong, ambiguous, or its
  citation does not support it, report it. This is the most useful thing an
  outside contributor can do.
- **Code pull requests** — application code, schemas, CI, tooling.

## Closed at MVP: content pull requests from forks

This is a technical limitation, not a judgment about contributors.

Every question must cite a source, and CI verifies that the citation occurs
**verbatim** in a privately stored snapshot of that source. That check needs
credentials for the snapshot store, and **GitHub does not expose repository
secrets to workflows triggered from a fork.** A content PR from a fork would
therefore skip the one check that makes the citation meaningful.

An unenforceable gate is worse than an honest policy, so content changes come
from maintainer and agent branches inside this repository. If you have a
correction to a question, open an issue — that path works and it gets fixed.

## Clean-room rules

If you contribute anything under `content/`, read
[`CONTENT-POLICY.md`](CONTENT-POLICY.md) first. It is binding.

The short version: content is written from allowlisted public documentation
only. Nothing may originate from anyone's memory of a real exam. Every content
pull request carries an attestation to that effect, and an unchecked attestation
blocks the merge.

## Workflow

Standard for this organization:

- Conventional commits: `feat:`, `fix:`, `content:`, `chore:`, `docs:`, `ci:`,
  `refactor:`, `test:`. Subject under 72 characters; the body explains *why*.
- Use `content:` for any change to questions, sources or the content bundle.
  Like `feat:` and `fix:` it cuts a release, which is what ships the bundle;
  a `chore:` or `docs:` commit does not, so content typed that way never
  reaches production.
- A change to `PRIVACY.md` changes the site as well: `/privacy` is rendered
  from `client/src/seo/privacyPolicy.mjs`, which is generated from it. Run
  `node scripts/build-privacy-page.mjs`, commit both files together, and use
  `fix(privacy):`, not `docs:`. Until a release ships, the site keeps showing
  the previous policy.
- Never commit to `main`. Branch, open a pull request, merge with a **merge
  commit** — never a squash.
- Branch names: `feat/…`, `fix/…`, `ci/…`, `docs/…`, `chore/…`. Do not start a
  branch name with an underscore; the review tooling rejects it.
- Semantic version tags, **no `v` prefix**: `1.2.0`, not `v1.2.0`.
- English everywhere. No emoji in code or commit messages.

## Review gates

| Change | Gate |
|---|---|
| Application code, schemas, CI, deployment config | Automated review, no unaddressed P1/P2, plus green CI |
| Content | Schema lint, verbatim citation verification, and question approval by a human or independent agent; PR merge approval remains with `CODEOWNERS` |

Content pull requests are capped at **20 questions**. With a single human
reviewer this is a ceiling on review load rather than an ideal batch size, and
content throughput is the expected bottleneck — small batches keep it moving.
The cap was 10 until 2026-08-16; it was raised so a full course bank lands in a
handful of reviewable batches rather than nine. It is a ceiling, not a target —
prefer a smaller PR when the items are unrelated.

## Local development

The application is live at `academy.mctl.ai` — a Hono API (`server/`) backed
by PostgreSQL, and a Vite + Vue + TypeScript client (`client/`) driven by a
build-time JSON bundle generated from `content/`.

```bash
bun install
npm run migrate
npm start

cd client
bun install
npm run dev
```

See the README's "Local development" section for the full command set.
