# Authorization and compatibility

## Per operation

All rows also require: valid unexpired token for `/mcp/me`, client not disabled, eligible account
and exact client id, the disclosure deadline not passed (and the write deadline for writes),
sessions runtime on.

| Operation | Token and consent scopes | Flag | Extra |
| --- | --- | --- | --- |
| `academy_get_session` | progress.read, practice.read | `ACADEMY_MCP_SESSION_READ` | content gate |
| `academy_session_results` | progress.read, practice.read | same | content gate, trimmed items |
| `academy_start_session` | plus practice.write | `ACADEMY_MCP_SESSION_WRITE` | consent lock and token re-check, `mcp` daily cap on creation |
| `academy_submit_answer` | plus practice.write | same | consent lock and token re-check, content gate, view receipt, version, revision, key |
| `academy_finish_session` | plus practice.write | same | consent lock and token re-check, content gate, version |
| view `ui://academy/session/1.0.0` | progress.read | `ACADEMY_MCP_PRACTICE_APP` | static document, no data |
| web `/api/practice-sessions` | cookie and same origin | `ACADEMY_SESSIONS` | unchanged |

`ACADEMY_MCP_SESSION_READ` requires `ACADEMY_PRACTICE_SCOPES`, `ACADEMY_SESSIONS` and
`ACADEMY_MCP_AUTH`. `_WRITE` requires `_READ`. A flag whose requirement is missing is ignored with
a boot warning.

## Consent lifecycle

| Event | Effect |
| --- | --- |
| connect | baseline only |
| first practice call by the pilot pair | re-authorization naming consented scopes plus practice.read (plus write only when writes are enabled) |
| decline | progress tools keep working; no practice |
| authorize with fewer scopes and `prompt=consent` | the whole client pair is revoked (existing trigger); said on the consent page |
| disconnect | next request refused; sessions kept |
| account deletion | everything cascades |
| latch rollback | first revoke every grant carrying a practice scope |

## Existing clients

| Client | Effect |
| --- | --- |
| anonymous `/mcp` | none |
| `/mcp/me`, not eligible (including #824 review accounts) | none: byte-identical |
| operator-registered clients | none: scopes frozen unless updated one by one |
| pilot account, any other client id | none |

## Hosts

| Capability | ChatGPT web | Claude web | Other hosts |
| --- | --- | --- | --- |
| CIMD sign-in to `/mcp/me` | origin trusted | origin trusted (A3 observed) | out of pilot |
| Read-only in-card call | observed 2026-12-05, other views | observed 2026-12-05, other views | `NOT_RUN` |
| Write in-card call | `NOT_RUN` | `NOT_RUN` | `NOT_RUN` |
| Scope step-up | `NOT_RUN`; third parties report it needs `securitySchemes` and `mcp/www_authenticate` | `NOT_RUN`; not documented | `NOT_RUN` |
| App-only hidden from model | `NOT_RUN` | `NOT_RUN` | `NOT_RUN` |
| `_meta` hidden from model | documented, `NOT_RUN` | `NOT_RUN` | `NOT_RUN` |
| `structuredContent` seen by model | documented as yes | not documented | n/a |
| Desktop and mobile apps | `NOT_RUN` | `NOT_RUN` | `NOT_RUN` |

Use a developer-mode (unpublished) app in ChatGPT for the pilot, separate from any V1 submission.
Refresh the app after each flag change: hosts cache tool metadata.
