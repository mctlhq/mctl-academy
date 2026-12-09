# Decisions

Status 2026-12-09: the coordinator relays that the owner accepted D2-P, D3-P and O3 to O5 as recommended. That is not yet recorded in writing on #746; see [implementation-plan.md](implementation-plan.md), "Decisions as relayed". The text below is the draft the acceptance refers to.

## D2: scored writes over MCP

### What the hosts give (documentation read 2026-12-09)

| Question | ChatGPT | Claude | MCP Apps 2026-01-26 |
| --- | --- | --- | --- |
| App-only tools hidden from the model | `_meta.ui.visibility` supported; effect not described in detail | not documented in the pages read | host MUST hide them |
| Confirmation of an in-card write | annotations influence confirmation; behaviour for widget calls not documented | approval prompts with "Allow always"; widget calls not documented | host MAY ask |
| Server-verifiable human action | none documented (its client certificate identifies ChatGPT, not a click) | none documented | none |
| Calls without approval | not documented | Research mode may call connector tools without further approval | not covered |

Sources: developers.openai.com/plugins/reference, /plugins/build/mcp-server, /plugins/build/auth;
support.claude.com article 11175166; claude.com/docs/connectors/building;
github.com/modelcontextprotocol/ext-apps, specification 2026-01-26. A missing statement is not
proof of absent behaviour.

Conclusion: **trusted learner interaction cannot be verified.** The #634 gate (server-verifiable
confirmation bound to user, session, question, option and version) is not met by any design here.

### Options

| | A: keep D2 | B: pilot exception (recommended if in-card answering is the goal) | C: web confirmation |
| --- | --- | --- | --- |
| In-card answering | no | yes | choose in card, confirm on web |
| Single-card goal | not met | met | not met |
| New risk | none | a model, host or token holder could record a scored answer | little |
| Cost | PRs 1 to 5 | plus PR 6 | new unscored-proposal storage and page, not designed |

### Draft amendment D2-P (option B)

> As an exception to D2, and as a waiver of the #634 confirmation gate for this pilot only, Academy
> may accept start, submit and finish of **practice** sessions over MCP for one named account (the
> owner's) and one named host at a time, until `<date, at most 30 days after activation>`. Conditions:
> separate write scope granted on a consent screen; app-only visibility; server checks of scope,
> consent and eligibility on every call; view receipt on submit; consent lock in the write
> transaction; `answered_via` and client id recorded; write flag that removes the tools. The owner
> accepts that these do not prove a human chose the answer, and that such answers count in the
> owner's progress and cannot be removed selectively. D2 stays in force for every other account,
> host and mode.

The exception ends by switching the flag off. Extending it needs a new decision.

## D3: question text to AI hosts

| Option | For | Against |
| --- | --- | --- |
| a. Synthetic questions | no rights question | needs a second bank; the website cannot resume it; progress is meaningless. Fit for local tests only |
| b. Listed original Academy questions (recommended) | smallest disclosure; full round trip | selection restricted for the pilot account; list upkeep when a question changes |
| c. Whole course | no selection restriction | about 90 questions disclosed |
| d. Third-party content with verified redistribution rights | none needed here | no such set identified |

Every option other than a needs written permission. A sandboxed iframe does not keep text from the
host: the server's result passes through the host, which can read and retain it, and erasure in
Academy does not reach that copy.

### Draft permission D3-P (option b)

> I, as the rights holder of the Academy content, permit sending to `<ChatGPT, later Claude>`, for
> one account (mine), until `<date>`, the questions listed in `content/mcp-pilot-allowlist.yaml`
> (`<N>` questions of agentic-ai-builder): stem and options of the current question, and after my
> answer the correct option, explanations, source titles and links, and in the results page the stems
> of the session's questions. No source excerpts. A change to any of these fields ends the permission
> for that question. I accept that
> the host, including its model, may see and retain this text. They pass the same eligibility and
> evidence checks as the website. D3 stays in force for everything else.

Suggested N: 30 (three default sessions). The A4 text also asks for fresh consent for any further
learner data: the practice consent screen provides it.

## Owner decision matrix for GO_IMPLEMENTATION

| Id | Decision | Recommendation | If refused |
| --- | --- | --- | --- |
| O1 | D2: A, B or C | B, as D2-P, at most 30 days | read-only card; #746 write criteria stay open |
| O2 | D3: set, size, hosts, term (becomes the server deadline) | option b, 30 questions, D3-P, 30 days | no bank text; only synthetic local tests |
| O3 | Web resume: per-account switch or global flag | per-account | no web continuation in the pilot |
| O4 | Create `academy:practice.read` (and `.write` only with O1 = B); amend A4 D5; allow the fallback that adds practice scopes to the consent request for the pilot pair | yes | no personal session tools |
| O5 | Governance: publish this as the #746 proposal in mctl-gitops; add `a4-mcp` to the dependencies of `a5` in the manifest | yes | graph keeps allowing `a5` before `a4-mcp` |

Needed later, not now: `PRIVACY.md` wording; approval of the content list; each flag activation;
the real host pilot (A5-D5); whether a successful read-and-write pilot changes any criterion.
