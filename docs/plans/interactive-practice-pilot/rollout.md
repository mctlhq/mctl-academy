# Activation and rollback

Each step is its own owner approval and its own gitops change. Smoke test and `/mcp`, `/mcp/me`
checks after each, as in `docs/mcp-release-runbook.md`.

### Read phase (needs O2, O4; not D2)

| Step | Change | Check | Rollback |
| --- | --- | --- | --- |
| 0 | release with PRs 1 to 5, all new flags off | `/mcp` and `/mcp/me` transcripts unchanged | previous image |
| 1 | pilot user and client (secrets), disclosure deadline | nothing visible yet | remove |
| 2 | `ACADEMY_PRACTICE_SCOPES=on` | metadata and 401 challenge unchanged; non-pilot refused a practice scope | see "scope floor" |
| 3 | web practice switch for the pilot account | other accounts unchanged | switch off |
| 4 | content list (PR 7) merged and released, only after the written D3 approval naming it | list loads | empty list |
| 5 | `ACADEMY_MCP_SESSION_READ`, `ACADEMY_MCP_PRACTICE_APP` | phase R | flags off |

### Write phase (optional; needs the written D2 amendment)

| Step | Change | Check | Rollback |
| --- | --- | --- | --- |
| 6 | release with PR 6, write flag off | read phase unchanged | previous image |
| 7 | write deadline, `ACADEMY_MCP_SESSION_WRITE` | phase W | flag off |

### End of window

Write flag, read flag and view flag off, content list emptied, app disconnected, results recorded.
The server deadlines apply even if this is missed.

## Emergency disable, fastest first

A wrong or unwanted write: steps 1 and 2. Bank text where it should not be: steps 1, 2 **and 3**.

1. The owner disconnects the app (Connected apps): next request refused.
2. `ACADEMY_MCP_SESSION_WRITE` off: write tools gone, website unaffected.
3. `ACADEMY_MCP_SESSION_READ` off: no session payload over MCP.
4. `ACADEMY_MCP_CIMD` off: cuts every CIMD client, progress reading included. Last resort.

Flag changes go through gitops and a pod restart, so step 1 is the immediate one.

## Scope floor

Turning session flags off keeps the latch on. Going below the release of PR 2, or turning
`ACADEMY_PRACTICE_SCOPES` off, first needs every grant with a practice scope revoked (operator
command from PR 2). Otherwise those refresh tokens fail `invalid_scope` and progress reading is
lost until reconnect.

## What cannot be rolled back

Attempts recorded over MCP stay (clear history removes all attempts, not only these). Text
delivered to a host stays with the host. There is no migration to reverse.
