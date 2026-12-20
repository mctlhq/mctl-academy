# Claude Connectors Directory: listing for `/mcp/me`

**Status:** published on 2026-12-09 as `mctl-academy`: submitted, approved
the same day without reviewer comments, then published. Public listing:
`https://claude.ai/directory/connectors/mctl-academy`; manage it at
`claude.ai/directory/manage/mctl-academy`. Edits to a published listing go
through review before they replace it; questions go to
directory@anthropic.com.

**Update for practice in chat (2026-12-20, release 0.1.182):** the listing
below is rewritten for practice in chat (practice for
every signed-in learner, `ACADEMY_MCP_PRACTICE_OPEN`, PRs #954-#956). The
owner pastes it into the published listing's edit page; the edit goes through
review before it replaces the 2026-12-09 text. The text follows the ChatGPT
plugin 1.1.0 packet (`chatgpt-plugin-directory/`).

The portal had no field for carousel screenshots at any point; the PNGs below
are kept for when it asks.

Ready-to-paste answers for the submission portal
(`claude.ai/directory/manage` → Submit new → MCP connector), field by field in
the portal's order. Requirements and the reasons for each choice are in
`docs/mcp-distribution.md`. Who submits: a paid Claude plan; on Team and
Enterprise, an Owner.

The name is written "MCTL Academy", as in the guide and the MCP Registry
entries (owner's choice, 2026-12-09). Listing text is a public surface, so
`LEGAL.md` applies: no certification
vendor or certification name anywhere below, no claim of official standing or
of an exam outcome. Course titles are the vendor-neutral ones the site shows.

## 1. Connection

- Server URL: `https://academy.mctl.ai/mcp/me`
- Users connect to different URLs: no (one URL for everyone).

## 2. Tools (synced by the portal)

Eight tools, each with a top-level `title`. Five are annotated read-only and
idempotent. The three practice writes are not read-only, are visible to the
practice card only (`_meta.ui.visibility: ["app"]`), need the
`academy:practice.write` scope, which Academy's consent page lists as its own
permission, and
`academy_submit_answer` also needs a receipt from the card's view. Neither
proves that a person chose the answer: visibility is a request to the host, and
Academy cannot tell whether the learner or the app answered.
`academy_finish_session` carries
`destructiveHint: true` (it ends the session). The portal still suggests
`annotations.title` on each; that is a suggestion, not a blocker.

The portal's tool list shows only the four tools the model can call:
`academy_catalog`, `academy_course`, `academy_get_progress` and
`academy_get_session` (Refresh from server on 2026-12-20 added
`academy_get_session` and nothing else). `academy_session_results` and the three
writes are `visibility: ["app"]`, so it leaves them out; that is expected.

| Tool | Title | Kind |
|---|---|---|
| `academy_catalog` | List courses | read |
| `academy_course` | Describe a course | read |
| `academy_get_progress` | Your progress in a course | read |
| `academy_get_session` | Your practice session | read |
| `academy_session_results` | Practice session results | read |
| `academy_start_session` | Start practice | write, card only |
| `academy_submit_answer` | Submit an answer | write, card only |
| `academy_finish_session` | End practice | write, card only |

## 3. Listing

**Server name** (max 100):

> MCTL Academy

**One-liner** (max 200):

> Practice MCTL Academy questions in chat and see your progress: solved questions, open mistakes and a study plan per exam domain.

**Description** (max 2,000; this text is 1,947 characters):

> MCTL Academy is a free, English-first practice site for agentic AI and AI infrastructure certification exams. Its question banks are written from public product documentation, each question cites its source, and courses with enough questions offer timed mock exams.
>
> This connector brings your Academy practice into Claude. Ask how you are doing in a course and Claude reads the counts behind your account: questions solved correctly, open mistakes and questions not yet answered, overall and for each exam domain. The answer comes with an interactive card: a bar per domain, the domain to work on next, a study plan ordered by what needs attention, and a list of all courses you can switch between without leaving the chat.
>
> You can also practice in chat, in any course. Ask for a practice session and Claude opens a session card: Start practice shows a question, you choose an option and check it, and the card shows whether you were right, with the explanation and its sources. Each answer you choose in the card is recorded in your Academy progress, as on the website. The card records answers; Academy cannot tell whether you or the app chose one. Mock exams stay on academy.mctl.ai.
>
> It also lists the courses and describes any of them: exam domains with their weights, published question counts, and the mock exam's size and time limit.
>
> What it never does: it cannot read your e-mail address, your name or any account id, and it cannot see or change another learner's data. Academy's consent page lists reading progress and recording practice answers as separate permissions.
>
> Signing in uses OAuth: you sign in to MCTL Academy (GitHub or an MCTL account) and approve the connection on Academy's own consent page. You can disconnect at any time under Connected apps in your Academy account menu, which also ends access at once.
>
> MCTL Academy is independent and is not affiliated with, endorsed by or sponsored by any certification vendor.

**Categories** (1-5, pick the closest the portal offers): Education; Productivity.

**Documentation URL:** `https://academy.mctl.ai/mcp-guide`

**Privacy policy URL:** `https://academy.mctl.ai/privacy`

**Support contact:** `https://academy.mctl.ai/support` (issues at
`https://github.com/mctlhq/mctl-academy/issues`; there is no support e-mail)

**Icon:** custom icon URL `https://academy.mctl.ai/icons/icon-512.png`
(512 x 512 PNG, the Academy "A" hexagon). Without it the portal shows the
favicon Google returns for `mctl.ai`, the MCTL platform mark, not the
Academy's. The portal says a custom icon replaces the favicon in the directory
listing only; Claude's own connector UI keeps the domain favicon.

**URL slug** (permanent once published): `mctl-academy`

## 4. Use cases

The portal takes up to three, each with an example prompt; reviewers see them,
the public listing does not.

| Use case | Example prompt |
|---|---|
| See your progress in a course, overall and per exam domain | How am I doing in AI CloudOps Engineer? |
| Decide what to study next from a study plan built on your own answers | What should I study next in AI CloudOps Engineer? |
| Practice course questions in chat; each answer you choose in the card counts in your progress | Start a practice session in Agentic AI Builder. |

- **Prerequisites:**

  > A free MCTL Academy account (sign in with GitHub at academy.mctl.ai). No paid plan is needed. Progress counts answers saved on the site or in the practice card, so a new account starts at zero.

- **Reads or writes:**

  > Reads and writes: the writes start, answer and end practice sessions. They are offered to the session card, not to the model.

  Mock exams stay on the website.

## 5. Company

- Company name: MCTL
- Website: `https://academy.mctl.ai`
- Primary contact: the submitter's own name and e-mail, entered in the portal.

## 6. Authentication

- Authentication requirement: **Always required.**
- Method: OAuth. Leave the OAuth client fields empty: Claude registers itself
  with a Client ID Metadata Document, which the server advertises
  (`client_id_metadata_document_supported: true`, public client with PKCE
  S256). No Anthropic-held client is needed.
- Callback: `https://claude.ai/api/mcp/auth_callback` is already accepted
  through Claude's metadata document; Claude Code uses a loopback redirect,
  also accepted.

## 7. Data handling

- API ownership: our own first-party API (the Academy server itself).
- Personal health data: no. Sponsored content: no.

## 8. Test & launch

- Self-tested: every tool was run as a custom connector in claude.ai on
  2026-12-09, release 0.1.147 (`docs/mcp-personal-dashboard.md`, live matrix):
  the progress card, the course list inside it, opening another course from
  it, and a catalogue question answered through `academy_course`.
- How a reviewer signs in: no credentials go into the portal. Any GitHub
  account can sign in at academy.mctl.ai; a new account shows zero progress
  until it answers a few questions, on the site or in the practice card. Entered under Additional notes:

  > Sign-in: Claude registers through a Client ID Metadata Document; no pre-registered client or credentials are needed. A reviewer can sign in with their own GitHub account at academy.mctl.ai. To give the progress card data, ask "Start a practice session in Agentic AI Builder." and answer a few questions in the card; the consent page lists recording answers as its own permission. Mock exams are taken only on the website. MCTL Academy is independent and not affiliated with any certification vendor; course titles are vendor-neutral.

- Practice in chat was accepted in claude.ai during the pilot (2026-12-12);
  after it opened to every learner (0.1.179+) it was run end to end in ChatGPT,
  not yet again in claude.ai.

## 9. Compliance

Seven acknowledgments. Nothing here touches financial transactions, AI media
generation or conversation-data collection; the tools read no conversation
data. The tool descriptions tell Claude only that mock exams stay on the
website and which course id to pass; nothing else directs it.

## Screenshots (MCP App carousel)

Four PNGs, 1524 px wide, showing the card only, in
`docs/listings/claude-connectors-directory/`. The data is the owner's real
account: `academy_get_progress` on `/mcp/me` for each course on 2026-12-09.
The card is the production view (`server/academy/dashboard-plan-compact-widget.html`)
rendered at 2x by a minimal MCP Apps host, because the browser pane captures
the card in claude.ai at only about 500 px wide. `_meta` (recommendation and
study plan) is derived with the same `shared/progress.mjs` functions as
`server/academy/progress-tool.mjs`. The same card was checked live in
claude.ai on the same day.

| File | Paired prompt |
|---|---|
| `1-progress-overview.png` | How am I doing in Agentic AI Builder? |
| `2-study-plan.png` | What should I study next in Agentic AI Builder? |
| `3-all-courses.png` | Show my progress in all my Academy courses. |
| `4-another-course.png` | Show my progress in Physical AI. |
