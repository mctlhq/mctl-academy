# Privacy

mctl Academy is a free study tool. It stores what it needs to remember your
progress, and it counts page views. This page lists both.

## What is stored

| Data | Why | Source | Retention |
|---|---|---|---|
| Your email address | Required by the account system (better-auth); this application itself never emails you or displays it | GitHub or Google OAuth, or MCTL's ZITADEL sign-in where offered | Until account deletion |
| GitHub login (username), if you sign in with GitHub | Shown in the interface so you know who you are signed in as | GitHub OAuth | Until account deletion |
| Your name and profile image, as provided by the sign-in provider | Shown in the interface | GitHub or Google OAuth | Until account deletion |
| Your name, if you sign in with ZITADEL (no profile image; a name that is an e-mail address is replaced by "Learner") | Shown in the interface | MCTL's ZITADEL sign-in, where offered | Until account deletion |
| Your ZITADEL user id, if you sign in with ZITADEL | Identifies your account; the e-mail address is never used for that | ZITADEL (OpenID Connect) | Until account deletion |
| Directory reviewer account only: a synthetic email and display name, a password hash, and sample attempts | To let directory reviewers test a separate Academy account | Provisioned by the Academy operator | Until reviewer account deletion |
| Which MCP apps you authorized or removed access for, with an internal marker of the last change (only where connecting apps is enabled) | So a request already in progress cannot restore access you removed | Your use of the app | Until account deletion |
| Connected MCP apps (only where connecting apps is enabled): the app's registered name, the scopes you allowed, the resource, the time you consented, and hashes of its access and refresh tokens (never the tokens themselves) | So the app you allowed can read your progress and, with practice access, read your practice sessions and, if you also allowed it, record answers in them, and so you can disconnect it | Your consent, given per app | Until you disconnect the app, its refresh token expires (30 days without use; token hashes are kept for at most one hour more), or you delete your account. Database backups keep it for about 14 days |
| The registration of a connected MCP app that registered itself (only where self-registration is enabled): the name and links the app sent, and its callback addresses, where Academy sends the answer to your consent. The callback addresses of a Google custom connector contain an identifier that Google assigned to you | So the answer goes only to the address the app registered | The app, when it registers | Until every learner who allowed the app has disconnected it or deleted their account. This does not end by itself: the registration is kept even if the app has not been used and its tokens have expired. After that, or if no one allowed the app, a periodic job deletes the registration, normally within 20 minutes, or once the registration is 24 hours old if it is younger. Database backups keep it for about 14 days |
| Your attempts and answers | Progress tracking, Review-mistakes, and the dashboard | Your use of the app | Until account deletion |
| Practice sessions, where the server-side session feature is enabled: the course, the optional domain and the filter you chose; the ordered list of questions of the session with the order of the options shown; for each question the option you selected, whether it was correct, and when you answered or skipped it; whether you answered on the website or in a connected app (and which app); and a receipt of each start, so that a repeated request is answered the same way | So a session can be resumed on another device and a repeated request does not count twice | Your use of the app | A session expires after 30 days without an answer or a skip. The server deletes a finished or expired session 90 days after it finished or expired; it does this opportunistically when any learner starts a session, so there is no guaranteed deletion deadline. |
| Mock exams, where the mock exam feature is enabled: the course; the questions drawn for you grouped by domain, with the order of the options shown; for each question the option you selected (you can change or clear it until the end), when you last changed that selection and that you made it on the website, whether you flagged it, and whether the option you selected was correct (stored when you answer, and shown to you only once the exam is finished); the deadline of the exam; and a receipt of each action, so that a repeated request is answered the same way | So you can take a timed practice exam, resume it on another device, and see your result by domain | Your use of the app | The exam ends when you end it, when you start a new one for the same course, or at its deadline. When it ends, your answers are recorded as attempts, and so are the questions you left unanswered if you answered at least one (an exam ended with no answer records no attempt), except an unanswered question that was withdrawn from the course in the meantime. An exam that was never finished is deleted without being finished, and without recording any attempt, 90 days after its deadline; the server does this opportunistically when any learner starts a session, so there is no guaranteed deletion deadline. A finished exam is deleted 90 days after it finished, by the same opportunistic deletion. |
| A daily counter row for practice sessions, where the feature is enabled: your account, the UTC day, the channel (website or connected app), and two counts (sessions started and questions served) | To enforce a daily limit per learner | Your use of the app | Deleted with your account. Otherwise it becomes eligible for deletion once it is older than two days and is deleted opportunistically when any learner starts a session, so there is no guaranteed deletion deadline. Clearing your history does not remove it |
| Question reports you file | So a reported question can be fixed | Your use of the app | Until account deletion (anonymous reports are kept) |
| Your +1/-1 vote on a question, if you cast one | Surfacing a per-question quality signal to other learners as a net score | Your use of the app | Until account deletion |
| Page view telemetry: page address (without the query string), referrer, browser, operating system, device type, screen size, language, and country, region and city derived from the IP address | Counting visits via platform-hosted Umami at `stats.mctl.ai` (cookieless; the visitor identifier is computed from the IP address and browser details with a salt that rotates monthly; the IP address itself is not stored) | Browser page loads | 2 years |

That is the complete list of data this application and its analytics store.

## Analytics & Tracking

- **Cookieless visit telemetry.** Page views are measured using the platform's self-hosted Umami deployment at `https://stats.mctl.ai`. Umami computes a visitor identifier from the IP address and browser details with a salt that rotates monthly, and stores that identifier with the fields listed above. It does not store the IP address itself. A platform retention job deletes telemetry older than 2 years.
- **No third-party trackers, pixels, or ad networks.** No commercial analytics (Google Analytics, Meta, etc.) are used, and no data is sold.
- **Services your browser and this application do reach.** Traffic to the site passes through Cloudflare. Pages load fonts from Google Fonts, so Google receives your IP address when it serves them. A profile image is loaded from GitHub or Google, whichever you signed in with. Sign-in goes through the provider you choose. Database backups go to Cloudflare R2.
- **Learner sign-in.** GitHub, Google or MCTL's ZITADEL sign-in handles your
  password. A separately provisioned account for directory review uses a
  password whose hash Academy stores.
- **OAuth access and refresh tokens are encrypted at rest** and are never used
  to call the GitHub or Google API again after sign-in completes.
- **No account IP address or User-Agent persisted by application.** The account system this application runs on
  (better-auth) captures both by default on every sign-in; this application
  explicitly discards them before they are written to the database, since it
  has no feature (no security dashboard, no "sign out other devices") that
  needs them.

## A note on email

Earlier versions of this document said no email address was collected. That
was true only while sign-in was hand-rolled and requested the minimal `read:user`
GitHub scope. The account system this application now runs on (better-auth)
requires an email address as part of its own data model regardless of
provider, and both GitHub and Google return one during sign-in. This
application does not send you email and does not display your address to
other users — it exists in the database as an account field, nothing more.

## Connected apps (MCP)

You can connect an app to `https://academy.mctl.ai/mcp/me`. This section
describes how that works, and the same sentences appear on the page where you
approve an app.

When an app that supports the Model Context Protocol asks to read your progress,
Academy shows you a page naming the app and what it asks for, and you allow or
deny it. Consent is given per app, is explicit, and you can revoke it at any
time. For an app you allow:

- Of your progress, it can read counts only: how many questions you attempted, got right and have not seen, overall and per domain, for one course at a time. Only attempts saved to your account are counted.
- Except with practice access, it cannot read your answers or the questions. It can never read your e-mail address, your name or any account id.
- What it reads leaves Academy. The app's own terms then apply, and it may pass the data to its AI model provider.
- It stays connected after you sign out of this website, for up to 30 days without use. Signing out does not disconnect it.
- You can disconnect it at any time under Connected apps in your account menu. Deleting your account disconnects every app.

Disconnecting takes effect on the app's next request. Deleting your account
removes every connection immediately. Academy sends no e-mail address, name,
answer (except with practice access) or token to an app, stores only hashes of
the tokens it issues, writes no token, consent request or answer to its logs,
and never uses an app's token to call any other service.

### Practice access

An app can also ask for practice access. Any signed-in learner can allow it from ChatGPT, Claude, Cursor or Grok. The approval page lists it separately. Allow and Deny apply to the whole request, so denying practice access also denies everything else the app asked for. If you allow it:

- It can read your practice sessions: the question you are on and its options, and in the results the text of each question and whether your answer was correct.
- If you also allow the write part, it can start and end practice sessions and record answers in your name. After each recorded answer it receives the option chosen, the correct option, the explanations and the source titles and links. Academy cannot tell whether you or the app chose an answer, and a recorded answer counts in your progress.
- Text the app receives stays with the app and its AI model provider, and Academy cannot delete it there, not even when you delete your account.
- Answers recorded through an app cannot be removed separately. They stay until you clear your history or delete your account; backups keep them for about 14 days more. Disconnecting the app does not remove them.

## Practice sessions and clearing your history

Where the server-side session feature is enabled, a practice
session is stored on the server so you can resume it. A session holds the
questions chosen for you and your own answers to them; it never holds anyone
else's data and is visible only to you and, with practice access, to the app you
allowed. A session that has seen no answer and no skip for 30 days expires. The
server deletes sessions 90 days after they finished or expired, when it next
handles a session start; because that is opportunistic there is no guaranteed
deadline, and a session may be kept longer.

A mock exam is stored the same way. While it runs, the server does not tell you
which of your answers are correct; that is shown once the exam is finished. A mock exam that was never
finished is deleted 90 days after its deadline, without being finished and without
recording any attempt; there is no guaranteed deadline for that deletion either.

"Clear history" in the application deletes your attempts and your practice
sessions together, in one step. If the step cannot complete, for example because
another request of yours holds the data, it answers "temporarily unavailable"
and deletes nothing, and you can try again.

## Sessions

Sessions are held in a secure, `HttpOnly`, `SameSite` cookie. The cookie carries
a signed session identifier, not your data. Each sign-in creates a new session;
sessions expire automatically and are revoked immediately on sign-out or
account deletion.

## Deleting your account

Account deletion is available in the application and takes effect immediately.
It removes your user record, every attempt and answer, every practice session and mock exam
with its answers and receipts, your daily session counter rows, any reports, any
question votes, and every connected app's access, stored in the Academy database, by cascade. Database backups keep
that data until they expire, after about 14 days.

Question feedback that you choose to publish as a GitHub issue is managed by
your GitHub account, not by your Academy account. Deleting your Academy account
does not delete those GitHub issues. You can edit or close them through GitHub;
to request permanent deletion, comment on the issue and ask the repository
maintainers to remove it.

Deleting your account does not delete the published questions themselves — those
are project content, not personal data.

## Where the data lives

PostgreSQL on the mctl platform, hosted in Germany (Hetzner). Backups go to
Cloudflare R2 and are kept for about 14 days.

## Public repository

The application's source code and its entire question bank are public in this
repository. Your attempts are not — those live only in the application database
and are visible only to you and, within the limits described under
Connected apps (MCP), to an app you allowed.

## Contact

Open an issue in this repository. If your request concerns an existing issue,
comment there so the maintainers can verify its context.
