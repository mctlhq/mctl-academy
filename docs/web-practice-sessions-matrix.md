# Web practice sessions: leg L1 matrix (issue #709, A6, PR1)

Status: written with the PR1 implementation, behind `ACADEMY_WEB_PRACTICE_SESSIONS`
(exactly `on`, needs `ACADEMY_SESSIONS`, default off). No flag was enabled anywhere
and no production system was touched: every result below is local and synthetic.

Verdicts are PASS, FAIL or NOT_RUN. A row that was not run says NOT_RUN, never PASS.
Legs L2a to L5 are not in this PR (they are #747, A5a and #746 work) and are not listed.

## How L1 was exercised

- Server: the real `server/app.mjs`, imported and reached in process through `app.request`, over a
  throwaway PostgreSQL database migrated from `migrations/`, with `ACADEMY_SESSIONS=on` and
  `ACADEMY_WEB_PRACTICE_SESSIONS=on`. Questions are a synthetic bank of 60 items; no real question
  text is used and nothing leaves the machine (A6 D3).
- Client: the real session controller `useServerPracticeSession` and the real device log
  `progressStore`, driven the way the screen drives them. A tab is one controller. Tabs of one browser
  share the device log, as in a browser.
- Failures are injected in front of the server (dropped response, network failure, 5xx, unreadable
  body), never faked behind it. A response that is dropped has still been committed by the server.
- Run on PostgreSQL 17 (127.0.0.1:55517) and PostgreSQL 16 (127.0.0.1:55516).

## Results

| Row | Test | Verdict | Notes |
| --- | --- | --- | --- |
| Two tabs, same item: one attempt row, the loser adopts the snapshot | T1 `webSessions.integration.test.ts` | PASS | PostgreSQL 17 and 16; also the two tabs answering at the same moment |
| Old card after the session advanced: nothing written, the new question is not answered | T2 | PASS | the stale choice is dropped; only a new choice is applied, to the question it is made on |
| Lost response then retry: same feedback, one row, one local log row, no POST to `/api/attempts` | T3 | PASS | the retry carries the same key and payload |
| Reload instead of retry: nothing is sent, the sync brings the row once | T3 | PASS | the "reload" is a controller remounted in the same process, which keeps the in-memory device log; it is not a browser page reload (see the T10 rows) |
| Two tabs and a remount read the same session, version, counts, position, question revision and option order, equal to the API's | T1 / exact progress | PASS | compared field by field against `GET /api/practice-sessions/session` |
| A committed answer whose response arrives after "clear history" in this browser | T6 / in flight | PASS | the late response is not logged on the device; the screen restarts on a new session |
| A finished session is reopened by its stored id after a reload | session reference | PASS | no new session is started behind the end screen |
| No answer key, explanation or source before an answer, whatever a response carries | `noKeyBeforeAnswer.test.ts` | PASS | polluted read, start and conflict bodies; the card is copied field by field |
| Device clock hours ahead and hours behind, with older synced rows from the old path: progress equals the server's after answer, replay and resume | T3 | PASS | one row per (questionId, attemptedAt); an unsynced local row still backfills once |
| Answer against a finish, double finish, retries out of order | T4 | PASS | exactly one of answer and finish wins; the second finish changes nothing |
| Expiry, replace from another tab, changed and withdrawn content | T5 | PASS | terminal `expired` and `replaced`; `question_changed`; `blocked` with end or replace |
| Clear history and account deletion from another device: `not_found`, no recreated row | T6 | PASS | nothing is started silently; a new session is the learner's choice |
| Sign-out and account switch show nothing of the other owner | T6 | PASS | an answer in flight at the switch is neither shown nor logged for the new owner |
| Unreadable store and network failure never render finished or zero; error with retry; no local queue; no post to `/api/attempts` (A6-D5) | T7 | PASS | five failure shapes, first read and answer; also at component level |
| Domain and course isolation; remaining sessions of 50 and "start next"; daily ceiling; replace notice (A6-D2, A6-D8) | T9 | PASS | sessions of 50 then 10 then the empty state; no solved question reappears |
| Flag off equals main: screen HTML and network calls | T8 `practiceFlagOff.test.ts` | PASS | snapshots written from main (4ea76b1); a guest makes no extra call. A signed-in learner's screen needs the options of the page load: the request is shared with the nav's own read (no request of its own once the nav has read them; a body the nav already read is used on the first render). Differences from main that remain, all listed as open owner decisions in the report: (1) until that read has returned the screen shows a "Loading your practice" frame instead of the local practice, so that no answer can be given before the server has said which practice it is (flag on after a flag change); the wait is bounded: a read that has not answered within 8 s (`CAPABILITY_READ_TIMEOUT_MS`) counts as failed, so the frame ends in the local practice (remembered "off") or the error with a retry, and a retry makes a new request even when the first never settled; (2) a successful read writes the browser key `academy.web-practice-capability.v1` ("on" or "off"), which main never wrote; (3) a browser whose last good answer was "off" shows the local practice after a read that FAILED, so a flag-off deployment does not depend on that request, but a browser that never read "off" (or last read "on") shows the error state instead |
| A remembered answer is never the first screen (A6-D5): remembered "off" with the server now "on", remembered "on" with the server now "off" | `practiceWebSessions.test.ts` | PASS | with the read held back: no local practice, no session route, no post to `/api/attempts`; after the read the screen follows the server. Not covered: a failed read with a remembered "off" while the server has the flag on shows the local practice (an answer given there is posted to `/api/attempts`); see the report. Also not covered: a long-lived tab reuses the body the nav read at page load for every later visit to `/practice` (no new read), so a tab opened before a flag change keeps the old answer until the page is reloaded (open owner decision; old bundles behave the same) |
| Capability read: network failure, 5xx, non-object body, not JSON, non-boolean value | `practiceWebSessions.test.ts`, `signInOptions` | PASS | an error with a retry, never "off" (a failed read is not cached: the next read asks again); an absent field is "off" (see the report: a stale or old-pod answer reads as off) |
| Built client, keyboard and phone width (360 and 375 px) | T10 `e2e/web-practice-sessions.spec.ts` | PASS | the browser talks to a stateful stand-in for the session API, not to the real server |
| Browser page reload in the middle of a session: same question, position and option order; nothing started or answered by it | T10 | PASS | the stand-in serves a different option order per question, so an equal order is the server's, not a default |
| A second browser context (own storage) resumes the same session and option order; a reload of the first catches up with the second's answer | T10 | PASS | one shared stand-in; it is a second device context, but the stand-in is not the real server |
| Browser pages against the real server and database | none | NOT_RUN | no spec boots the server with the flags on and a synthetic bank behind a browser |
| A second real device | none | NOT_RUN | a second browser context is run against the stand-in only; in the integration tests the "other device" is a direct API call and the device log is a process singleton, so two separate logs are not modelled there |
| Phone width 320 px | none | NOT_RUN | the unchanged card header (Info, votes, Report) already overflows at 320 px for a signed-in learner; not an A6 change |

## Limits of "progress equals the server's"

- The clock-skew repair runs on the practice screen's resume sync and on a fresh answer. The dashboard
  and the mistakes view keep the app-wide sync (the old path, unchanged on purpose: a test pins it), so
  they can still show an answer hidden by a skewed row until the practice screen has been opened.
- An absent `webPracticeSessions` field is read as "off" (the byte-identical flag-off answer): a stale
  cached answer or an old pod during a mixed rollout would read as off. Enable the flag only after every
  pod runs the new code.

## Overall

L1 (web to web): PASS for two tabs and reload on a real server and database, on PostgreSQL 16 and 17.
NOT_RUN for a second physical device and for a browser against the real server. The leg is not
claimed as fully proven.
