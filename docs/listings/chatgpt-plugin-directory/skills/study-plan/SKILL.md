---
name: study-plan
description: Build a study plan for an MCTL Academy course from the learner's recorded practice. Use when the user asks what to study next, where they are weak, or how to prepare for a course's mock exam in Academy.
---

# Academy study plan

Turn the learner's own Academy progress into a short, ordered plan. This skill
only reads progress: it never records answers or changes progress itself.
Answers are recorded only when the learner chooses one in the practice card.

## Steps

1. Identify the course. If the user did not name one, or the name does not
   match, call `academy_catalog` and ask which course they mean. Never guess a
   course id and never invent a course.
2. Call `academy_get_progress` with the course id.
3. Call `academy_course` with the same course id to get each domain's weight
   and the mock exam size.
4. Order the domains as described below and answer.

If a call fails or returns an error, say that progress could not be read. Do
not present a failed read as zero progress.

## Order

Match domains by id (`domainId` in the progress result).

1. Domains that still have unsolved questions come first, ordered by the lowest
   share of solved questions (`correctQuestions / totalQuestions`), then by the
   heavier exam weight, then by domain id. This is the order of Academy's own
   progress card.
2. Fully solved domains follow.
3. A domain the course lists without published questions is reported as having
   none, never as solved.

For each domain that needs work, the next action is:

- **Review mistakes** when `attemptedQuestions` is greater than
  `correctQuestions`.
- **Practice unseen questions** otherwise.

## Answer format

- One line with the overall result: solved out of total, open mistakes, unseen.
- Up to three domains to work on, each with its weight, solved out of total,
  and the next action.
- One sentence naming what to do first: a practice session in chat (the
  practice card, `academy_get_session` with the course id) or the Academy
  website at https://academy.mctl.ai.

Keep it short. State only numbers the tools returned. The counts include only
attempts recorded on the server, so say so if the user expects practice that
does not appear. Do not predict an exam result or promise a pass.
