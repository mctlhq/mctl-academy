# Voice answers in practice (issue #971, decision D2-V)

## Owner decision D2-V, 2026-12-20

Approved by the owner in chat on 2026-12-20 ("Утверждаю"), as an amendment to
the practice-for-everyone decision of 2026-12-19 (D2 and D3-O, recorded with
mctlhq/mctl-academy#954).

On 2026-12-19 answers from chat were opened to every learner, on the condition
carried over from D2-P that the write tools are visible only to the practice
card. D2-V lifts that condition for one tool and one action:

- **Allowed.** `academy_submit_answer` is visible to the model as well as to
  the card, in practice mode only, so that the model can record the option the
  learner said aloud or typed in that conversation. The answer is for the
  current question only, with the session version and a receipt from the
  latest `academy_get_session` or `academy_submit_answer` result. A retry with
  the same idempotency key records nothing a second time; a stale version is
  refused and records nothing.
- **When the choice is unclear,** the model asks the learner again and sends
  nothing. The tool description says so; the server cannot check it.
- **Marked separately.** A submit that brings the model's receipt is logged
  with `via: "voice"` in its timing line, so those answers can be counted.
- **Off by default, per learner.** Only learners listed in
  `ACADEMY_MCP_VOICE_SUBMIT_USERS` get it. Missing or invalid list: no one.
  Turning it on is a separate owner decision.
- **Still forbidden.** The model cannot start or end a session or skip a
  question: those stay in the card. Mock exams and session results stay
  closed to the model. No new scope: the existing `academy:practice.write`.
- **Accepted risk.** The server cannot prove that a person, not the model,
  chose the option. This is the risk already accepted in D2-P and D2 for
  everyone; here it is larger, because the model calls the write itself.

### D3 check

D2-V fits permission D3-O (`LEGAL.md`) and adds no field. Before an answer the
model sees only the stem and options of the current question, never the key.
After an answer it gets the correct option, the explanations, and the source
titles and links; never a source excerpt, and the `content` line of every
result stays one fixed sentence. The decision adds one clarification to D3-O:
the model may read that text aloud to the learner in the same conversation.

## How it works

- `ACADEMY_MCP_VOICE_SUBMIT_USERS` (Vault, like
  `ACADEMY_WEB_PRACTICE_SESSIONS_USERS`): Academy user ids joined by `,`, no
  spaces. One bad element makes the whole list `invalid`. When the value is
  set, the boot line is `[boot] ACADEMY_MCP_VOICE_SUBMIT_USERS: ok | invalid`;
  unset, there is no line, so a boot without the list logs what it always did.
  It takes effect only inside the write phase (`ACADEMY_MCP_SESSION_WRITE` on).
- A retried voice answer (an exact replay) records nothing and is not checked
  for a receipt, so its timing line has no `via`. Count voice answers from the
  lines with outcome `ok` and `via: "voice"`; replays are not new answers.
- For a listed learner, `/mcp/me` is built with a fourth tool set: the write
  tools, with `academy_submit_answer` at `visibility: ["model", "app"]` and a
  description that tells the model the rules above. For every other learner,
  including the account OpenAI reviews with, `tools/list` and every result are
  byte for byte what they were.
- The model holds no `_meta`, so for a listed learner get, start and submit
  results also carry `answerReceipt` in `structuredContent`. It is minted with
  its own key (`view-receipt.mjs`, purpose `voice`), so it never passes as the
  card's receipt, and a submit that brings it may only answer (`action`
  `answer` with an `optionId`); a skip is `invalid_input`.

## Adding a learner

1. Find the learner's Academy user id (the `user.id` row; it is the id the
   pilot used for `ACADEMY_MCP_PILOT_USER`).
2. Put it in Vault under the academy secret as
   `ACADEMY_MCP_VOICE_SUBMIT_USERS` (several ids: joined by `,`).
3. Map it in mctl-gitops like `ACADEMY_WEB_PRACTICE_SESSIONS_USERS`
   (`secretKey` and `property`), then roll the pod and check the boot line.
4. Reconnect the app, so the host reads the new tool list.

## Acceptance (from #971)

Per host (Claude Duet voice, ChatGPT Voice, Dots, Grok and others with MCP
Apps): open a course's practice, say an option, check it is recorded exactly
once with feedback and the next question, finish the session, and compare
progress with the web and the card. Also: an unclear answer gets a question
back and no write; a stale card; a retry; another session or course; a revoked
grant; concurrent web and voice answers. Record for each host whether the card
stays reachable during a long call.
