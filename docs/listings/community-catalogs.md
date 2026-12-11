# Community catalog submissions

**Status on 2026-12-11:**

- mcp.so: submitted, https://github.com/chatmcp/mcpso/issues/9423
- Docker MCP Catalog: submitted, https://github.com/docker/mcp-registry/pull/8569
- awesome-remote-mcp-servers: submitted, https://github.com/punkpeye/awesome-remote-mcp-servers/pull/7952
- GitHub MCP Registry: draft

Each one is a public post in someone else's repository, so the owner approves it
before it is sent.

The first three list the anonymous `https://academy.mctl.ai/mcp`: a reviewer can
call it without an account, and any MCP client can use it. `/mcp/me` signs in
only the clients listed in `docs/mcp-cimd.md`, so most readers of an open
catalog could not connect to it. `LEGAL.md` applies: no certification vendor is
named in any of these texts.

## 1. awesome-remote-mcp-servers

Pull request to `punkpeye/awesome-remote-mcp-servers`, file `README.md`, section
Education, between "Laplace's Mini World" and "Moshid".

Before opening it (both are conditions in its `CONTRIBUTING.md`):

- our website links to the Glama connector page; `/mcp-guide` does since 0.1.156;
- the account that opens the pull request has starred the repository.

Title: `Add MCTL Academy to Education`

Entry:

```markdown
- [MCTL Academy](https://academy.mctl.ai/mcp-guide) `https://academy.mctl.ai/mcp`
  [![MCTL Academy MCP connector](https://glama.ai/mcp/connectors/io.github.mctlhq/mctl-academy-catalog/badges/score.svg)](https://glama.ai/mcp/connectors/io.github.mctlhq/mctl-academy-catalog)
  🔓 - Browse free AI engineering practice courses: exam domains, weights, question counts and mock exam format.
```

Body:

```markdown
Adds MCTL Academy to Education.

MCTL Academy is a free, open-source practice site for AI engineering courses. The endpoint has two read-only tools and needs no account:

- `academy_catalog`: lists the courses with their published question counts.
- `academy_course`: describes one course: its domains, their weights and question counts, and the mock exam size.

- Endpoint: `https://academy.mctl.ai/mcp` (Streamable HTTP, no authentication)
- Glama connector: https://glama.ai/mcp/connectors/io.github.mctlhq/mctl-academy-catalog
- Page on our site that links to the Glama connector: https://academy.mctl.ai/mcp-guide
- Repository: https://github.com/mctlhq/mctl-academy (Apache-2.0)

I maintain this server.
```

## 2. mcp.so

Issue in `chatmcp/mcpso`. The free route; do not also use the web form, since
duplicates are closed.

Title: `Submit Remote MCP Server: MCTL Academy (io.github.mctlhq/mctl-academy-catalog)`

Body:

````markdown
**Name:** MCTL Academy
**Type:** Remote MCP Server (Streamable HTTP)
**Server URL:** https://academy.mctl.ai/mcp
**Auth:** None
**Homepage:** https://academy.mctl.ai
**Docs:** https://academy.mctl.ai/mcp-guide
**Repository:** https://github.com/mctlhq/mctl-academy (Apache-2.0)
**Official MCP Registry:** io.github.mctlhq/mctl-academy-catalog
**Privacy:** https://academy.mctl.ai/privacy
**Support:** https://academy.mctl.ai/support
**Category:** Education
**Tags:** education, courses, practice questions, mock exam, ai engineering, ai agents

**Tagline:** Free practice courses for AI engineering, from your AI assistant

**Description:**
Read-only access to the MCTL Academy course catalog. Ask which practice courses exist, what a course covers, how its domains are weighted, how many practice questions each domain has, and how long the mock exam is. Courses include building AI agents, agentic web search, AI infrastructure and physical AI. MCTL Academy is free, open source and independent: it is not affiliated with any certification vendor.

**Tools:**
- `academy_catalog`: list the practice courses with their published question counts
- `academy_course`: describe one course: domains, weights, question counts and mock exam size

**Config:**
```json
{"mcpServers":{"mctl-academy":{"type":"http","url":"https://academy.mctl.ai/mcp"}}}
```

**Example prompts:**
- Which MCTL Academy courses can I practise?
- Which domains carry the most weight in the Agentic AI Builder course?

**Logo:** https://academy.mctl.ai/icons/icon-512.png

A second endpoint, `https://academy.mctl.ai/mcp/me`, adds the signed-in learner's own progress over OAuth in supported clients. This submission is for the public endpoint only.
````

## 3. Docker MCP Catalog

Pull request to `docker/mcp-registry` that adds `servers/mctl-academy-catalog/`
with the three files in `docs/listings/docker-mcp-catalog/`. The queue there is
long, so a merge may take a long time. Their `validate` and `build --tools`
commands passed on these files on 2026-12-10 (`build` skips remote servers).

Title: `Add MCTL Academy Catalog remote server`

Body (their template; tick a box only once it is true):

```markdown
## MCP Server Information

**Server Name:** mctl-academy-catalog
**Repository URL:** https://github.com/mctlhq/mctl-academy
**Brief Description:** Remote server (Streamable HTTP, no authentication) with two read-only tools over a free catalog of AI engineering practice courses: exam domains, weights, question counts and mock exam format.

## Basic Requirements

- [x] **Open Source**: Apache-2.0
- [x] **MCP Compliant**: Implements MCP API specification
- [x] **Active Development**: Recent commits and maintained
- [ ] **Docker Artifact**: not applicable, this is a remote server
- [x] **Documentation**: https://academy.mctl.ai/mcp-guide
- [x] **Security Contact**: https://github.com/mctlhq/mctl-academy/blob/main/SECURITY.md

## Submitter Checklist

- [x] This server meets the basic requirements listed above
- [x] I understand this will undergo automated and manual review.
- [x] I have tested the MCP Server using `task validate -- --name mctl-academy-catalog`
- [x] I have built the MCP Server using `task build -- --tools mctl-academy-catalog`
- [ ] Test credentials: not needed, the server has no authentication
```

## 4. GitHub MCP Registry

The gallery at `github.com/mcp`, which VS Code also shows. There is no form:
GitHub adds servers by hand, and requests go into a comment on
`github/github-mcp-server` discussion 1257. That discussion is closed but still
takes comments. The owner posts it from their own account. No answer is
promised.

```markdown
### Onboarding request: MCTL Academy (`io.github.mctlhq/mctl-academy-catalog`, `io.github.mctlhq/mctl-academy`)

Both servers are published in the official MCP Registry (status `active`, `isLatest: true`). Requesting the manual onboarding step to github.com/mcp.

| | Course catalog | Personal progress |
|---|---|---|
| Registry name | [`io.github.mctlhq/mctl-academy-catalog`](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.mctlhq%2Fmctl-academy-catalog/versions/latest) | [`io.github.mctlhq/mctl-academy`](https://registry.modelcontextprotocol.io/v0.1/servers/io.github.mctlhq%2Fmctl-academy/versions/latest) |
| Remote (Streamable HTTP) | `https://academy.mctl.ai/mcp` | `https://academy.mctl.ai/mcp/me` |
| Authentication | None | OAuth with PKCE (S256) and Client ID Metadata Documents; no dynamic client registration |
| Tools, all read-only | `academy_catalog`, `academy_course` | the same two and `academy_get_progress` |

- **Repository:** https://github.com/mctlhq/mctl-academy (Apache-2.0)
- **Docs:** https://academy.mctl.ai/mcp-guide
- **What it does:** MCTL Academy is a free, open-source practice site for AI engineering courses. An assistant can list the courses, explain what each one covers and how it is weighted, and, after sign-in, show the learner's own progress and weak domains.

If only one can be onboarded, please take `io.github.mctlhq/mctl-academy-catalog`: it can be tested without an account.
```
