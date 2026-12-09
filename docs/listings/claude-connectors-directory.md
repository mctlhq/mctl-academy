# Claude Connectors Directory: listing for `/mcp/me`

Ready-to-paste answers for the submission portal
(`claude.ai/directory/manage` → Submit new → MCP connector), field by field in
the portal's order. Requirements and the reasons for each choice are in
`docs/mcp-distribution.md`. Who submits: a paid Claude plan; on Team and
Enterprise, an Owner.

Listing text is a public surface, so `LEGAL.md` applies: no certification
vendor or certification name anywhere below, no claim of official standing or
of an exam outcome. Course titles are the vendor-neutral ones the site shows.

## 1. Connection

- Server URL: `https://academy.mctl.ai/mcp/me`
- Users connect to different URLs: no (one URL for everyone).

## 2. Tools (synced by the portal)

All three carry a `title` and `readOnlyHint: true`, `destructiveHint: false`
(`server/academy/mcp-result.mjs`), so none should be flagged:

| Tool | Title |
|---|---|
| `academy_catalog` | List courses |
| `academy_course` | Describe a course |
| `academy_get_progress` | Your progress in a course |

## 3. Listing

**Server name** (max 100):

> mctl Academy

**One-liner** (max 200):

> Your progress in mctl Academy's free certification practice courses: solved questions, open mistakes and a study plan per exam domain, read-only.

**Description** (max 2,000):

> mctl Academy is a free, English-first practice site for agentic AI and AI infrastructure certification exams. Its question banks are written from public product documentation, each question cites its source, and courses with enough questions offer timed mock exams.
>
> This connector brings your own Academy progress into Claude. Ask how you are doing in a course and Claude reads the counts behind your account: questions solved correctly, open mistakes and questions not yet answered, overall and for each exam domain. In Claude the answer comes with an interactive card: a bar per domain, the domain to work on next, a study plan ordered by what needs attention, and a list of all courses you can switch between without leaving the chat.
>
> It also lists the courses and describes any of them: exam domains with their weights, published question counts, and the mock exam's size and time limit.
>
> What it never does: it cannot read the questions, your answers, your e-mail address, your name or any account id, and it cannot change anything. All three tools are read-only. Practice itself happens on academy.mctl.ai; links in the card open it.
>
> Signing in uses OAuth: you sign in to mctl Academy (GitHub or an MCTL account) and approve the connection on Academy's own consent page. You can disconnect at any time under Connected apps in your Academy account menu, which also ends access at once.
>
> mctl Academy is independent and is not affiliated with, endorsed by or sponsored by any certification vendor.

**Categories** (1-5, pick the closest the portal offers): Education; Productivity.

**Documentation URL:** `https://academy.mctl.ai/mcp-guide`

**Privacy policy URL:** `https://academy.mctl.ai/privacy`

**Support contact:** `https://academy.mctl.ai/support` (issues at
`https://github.com/mctlhq/mctl-academy/issues`; there is no support e-mail)

**Icon:** `client/public/icons/icon-512.png` (512 x 512 PNG), served at
`https://academy.mctl.ai/icons/icon-512.png`

**URL slug** (permanent once published): `mctl-academy`

## 4. Use cases

- **Primary use cases:**
  1. "How am I doing in AI CloudOps Engineer?" — progress overall and per exam domain.
  2. "What should I study next?" — the domain to work on and a study plan.
  3. "How am I doing across all my courses?" — one line per course, in the card.
  4. "What does the AI Leader course cover?" — domains, weights, mock exam format.
- **Prerequisites:** a free mctl Academy account (sign in with GitHub or an
  MCTL account). Progress counts only answers saved while signed in on
  academy.mctl.ai. No paid plan on either side.
- **Reads or writes:** reads only.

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

- Confirm: every tool was run as a custom connector in Claude. Recorded in
  `docs/mcp-public-launch.md` (personal endpoint in claude.ai, release
  0.1.127: catalogue questions answered in text, the progress card rendered,
  "Read progress for all 7 available courses" ran from inside it). Opening
  another course from the card is recorded there as `PARTIAL`; re-check it in
  claude.ai before ticking the box.
- Do not put credentials in the portal. A reviewer can create a free account
  with their own GitHub sign-in; answering a few questions on the site gives
  the card something to show.

## 9. Compliance

Seven acknowledgments. Nothing here touches financial transactions, AI media
generation or conversation-data collection; the tools read no conversation
data and descriptions instruct Claude to do nothing.

## Screenshots (MCP App carousel)

Four PNGs, 1524 px wide, showing the card only, in
`docs/listings/claude-connectors-directory/`. Each is the production card
(`server/academy/dashboard-plan-compact-widget.html`, the one `/mcp/me` links
today) rendered by a minimal MCP Apps host, with the live course catalogue and
a **sample learner's** counts computed by the app's own
`shared/progress.mjs`. Replace them with captures from a real account in
claude.ai if the reviewer asks for those.

| File | Paired prompt |
|---|---|
| `1-progress-overview.png` | How am I doing in AI CloudOps Engineer? |
| `2-study-plan.png` | What should I study next in AI CloudOps Engineer? |
| `3-all-courses.png` | Show my progress in all my Academy courses. |
| `4-another-course.png` | Show my progress in Agentic AI Builder. |
