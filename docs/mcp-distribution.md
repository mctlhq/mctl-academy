# Distributing the MCP endpoints: directories and marketplaces

Where `https://academy.mctl.ai/mcp` (anonymous catalogue) and
`https://academy.mctl.ai/mcp/me` (personal progress, OAuth) can be listed, what
each listing requires, and what the server still lacks. Requirements were read
from each vendor's own documentation on 2026-12-08; they change often, so
re-read the linked page before a submission rather than trusting this copy.

This page plans. It records no host observation: what a host was seen to do
lives in `docs/mcp-public-launch.md` and `docs/mcp-personal-dashboard.md`.

## The one constraint that shapes every listing

Every directory below lists **one server URL per entry**. The Academy has two,
with different tools and different authentication. The plan:

- Directory listings that a vendor reviews point at **`/mcp/me`**. It carries
  all three tools (`academy_catalog`, `academy_course`,
  `academy_get_progress`), so a listing loses nothing by choosing it.
- `/mcp` stays the zero-friction path: one-click install links, the Gemini CLI
  extension and the MCP Registry entry for the catalogue, where no review gate
  exists and a client without OAuth support still works.

Listing text is a new public surface, so `LEGAL.md` applies to it: no
certification vendor's name in a listing name, slug, title or description, and
the "not affiliated" disclaimer wherever the vendor's own surface allows a
description. Slugs are permanent on Claude; use `mctl-academy`.

## Summary

| Destination | Where to submit | Review | Gaps on our side |
|---|---|---|---|
| Official MCP Registry | `mcp-publisher` from CI (GitHub OIDC) | none (namespace proof only) | none; done by this change |
| Cursor one-click install | link on `/mcp-guide` | none | none; done by this change |
| Gemini CLI extension gallery | public repo + `gemini-cli-extension` topic | none (daily crawl) | repository topic (owner action) |
| Claude Connectors Directory | `claude.ai/directory/manage` → MCP connector | automatic scan; Verified is Anthropic's escalation | icon, 3-5 card screenshots |
| ChatGPT plugin directory | `platform.openai.com/plugins` (ZIP) | manual review | `/terms` page, domain challenge route, verified org, demo account, video, test cases |
| Cursor / Grok marketplace | `cursor.com/marketplace/publish` or the `grok.com` submit form | manual review | plugin repo; desktop Cursor OAuth on `/mcp/me` unproven |
| Gemini app (Connected Apps) | Connected Console, preview access by application | Google review | client registration, refresh-token rotation, metadata discovery (below) |

## Cross-cutting: the official MCP Registry

- `registry.modelcontextprotocol.io`, still labelled preview. Aggregators and
  sub-registries read its public API; publishing is not a pull request.
- Namespace `io.github.mctlhq/*`, proven by GitHub Actions OIDC from a workflow
  in an `mctlhq` repository: no key and no secret to store. A domain namespace
  (`ai.mctl/*`) would need an Ed25519 key, a DNS TXT record on the apex or a
  `/.well-known/mcp-registry-auth` file, and the private key in CI; not worth it
  for a name.
- Two entries, because the two URLs are two servers, not two transports of one:
  `io.github.mctlhq/mctl-academy` (`/mcp/me`) and
  `io.github.mctlhq/mctl-academy-catalog` (`/mcp`). The files live in
  `mcp-registry/`; `.github/workflows/mcp-registry.yml` publishes them, by hand
  (`workflow_dispatch`) on `main` only, so a public listing never changes as a
  side effect of a merge.
- Versions are immutable in the registry. Release Please keeps each file's
  `version` equal to the app release, so a dispatch publishes the deployed
  release. An entry already published at its version is skipped, so a run that
  failed part way is finished by dispatching again. Only the registry's 404
  counts as "not published"; any other answer stops the run.
- Docs: https://github.com/modelcontextprotocol/registry/tree/main/docs

## Claude: Connectors Directory

Docs: https://claude.com/docs/connectors/building/submission,
https://claude.com/docs/connectors/building/review-criteria,
https://claude.com/docs/connectors/building/authentication

- Who: a paid plan (Pro, Max, Ultra, Team, Enterprise); on Team and Enterprise
  an Owner.
- After an automatic policy scan the entry is listed as **Community**.
  **Verified** is Anthropic's own escalation with a functional test of each
  tool; there is no application. MCP App entry points are Verified-only.
- Auth: CIMD is chosen when the authorization server metadata advertises
  `client_id_metadata_document_supported: true` and `none` among
  `token_endpoint_auth_methods_supported`. Ours does both (checked live), so no
  DCR is needed. PKCE S256, a `401` with `WWW-Authenticate: Bearer
  resource_metadata=...`, and refresh rotation for public clients: all present.
- Tools: every tool needs a `title` and the applicable hint. All three have
  `title` and `READ_ONLY` (`server/academy/mcp-result.mjs`).
- Listing: name, one-liner (200), description (2000), 1-5 categories,
  documentation URL (`/mcp-guide`), privacy policy (`/privacy`), support
  contact (`/support`), icon; for an MCP App 3-5 PNG screenshots at least
  1000 px wide showing only the app's response.
- Claude Code plugins are a separate submission (public GitHub repository,
  human review) that pairs with the connector through the same URL.

## ChatGPT: plugin directory

Docs: https://developers.openai.com/apps-sdk/deploy/submission,
https://developers.openai.com/apps-sdk/app-submission-guidelines,
https://developers.openai.com/apps-sdk/build/auth

- Who: an organization owner (or a member with Apps Management Write) of a
  verified individual or business identity. Choosing that identity is an owner
  decision.
- Package: a ZIP with `plugin.json` and `mcp.json`; one MCP server per plugin.
  `auth.type` `oauth` with `client.mode` `cimd` for `/mcp/me`.
- Auth already works: CIMD `https://chatgpt.com/oauth/client.json` with
  `private_key_jwt`, `iss` on authorization responses (RFC 9207) and the stable
  redirect `https://chatgpt.com/connector_platform_oauth_redirect`.
- Gaps:
  - `termsOfServiceURL` is required and `https://academy.mctl.ai/terms` is a 404.
  - Domain verification: the exact token from the portal as plain text at
    `/.well-known/openai-apps-challenge` on the MCP host or a parent domain.
  - Review needs exactly five positive and three negative test cases and a demo
    video.
  - The reviewer account must work without MFA, e-mail or SMS codes, magic
    links or a new sign-up, and carry sample data. A GitHub sign-in is likely
    to trip GitHub's new-device e-mail check; use a password account on the
    Zitadel sign-in with seeded attempts.
- Policy points that apply: no "MCP" or "Plugin" in the name; content must be
  ours (the item bank is); no selling or promotion; audience 13 and over.
  "Trial or demo plugins will not be accepted", so the listing must stand on
  three read-only tools.
- Updates: the hosted server is rescanned daily and tool changes go live after
  automatic checks; listing text needs a new package and review.

## Cursor (now Grok Build) marketplace

Docs: https://docs.grok.com/build/agents-window/plugins,
https://docs.grok.com/build/agents-window/mcp,
https://docs.grok.com/build/agents-window/mcp/install-links
(`cursor.com/docs/...` redirects there).

- Two submission routes: a repository link at `cursor.com/marketplace/publish`,
  or the form at `grok.com/marketplace/submit-a-plugin` (an MCP server URL or a
  public repository; destinations Grok Bot, Cursor and, later, Grok). Every
  plugin and every update is reviewed by hand; plugins must be open source.
- Plugin layout: `.cursor-plugin/plugin.json` plus `mcp.json` with
  `{"mcpServers": {"mctl-academy": {"url": "https://academy.mctl.ai/mcp/me"}}}`.
- Gap: Cursor's documented OAuth registration is DCR or a static `CLIENT_ID`
  in `mcp.json`; CIMD is not documented. `cimd.mjs` trusts
  `https://cursor.com/oauth/mcp-client.json` (cloud agents, callbacks on
  `www.cursor.com`), but a desktop Cursor sign-in on `/mcp/me` has not been
  seen. If it uses DCR, ship a pre-registered public client id in the plugin's
  `mcp.json` (loopback redirect `http://localhost:8787/callback` is already
  allowed by policy; `https://www.cursor.com/agents/mcp/oauth/callback` would
  have to join `HTTPS_REDIRECT_ALLOWLIST`).
- One-click install for `/mcp` needs no review: the "Add to Cursor" link on
  `/mcp-guide` (this change), in the documented
  `cursor://anysphere.cursor-deeplink/mcp/install?name=...&config=...` form.

## Gemini

Three different surfaces.

### Gemini app: Connected Apps

Docs: https://developers.google.com/connected-apps,
https://developers.google.com/connected-apps/mcp/dev-mode/usage

- Test in Developer Mode (`gemini.google.com/devmode`); publish through
  Connected Console after applying for preview access, then Google's review.
  Users find a connected app by `@` mention and under Connected apps; no public
  catalogue is described. One endpoint per connected app.
- Listing: ToS and privacy URLs, 512 x 512 icon, a one-sentence description
  under 30 words, at least 3 capabilities and 3 example prompts, a JSON file at
  `/.well-known/google-connected-apps`, a test account without 2FA.
- Three OAuth questions to settle in Developer Mode before applying:
  1. **Client registration.** Google tries CIMD, then DCR, or takes a
     pre-registered client id. Its CIMD client id URL is not documented, so
     our allowlist cannot name it, and one page says a `registration_endpoint`
     is required regardless. The likely path is a pre-registered public client
     with Google's `https://oauth-redirect.googleusercontent.com/r/<id>`
     redirect, which would have to join `HTTPS_REDIRECT_ALLOWLIST`.
  2. **Refresh-token rotation.** Google asks the token endpoint to return the
     same refresh token; ours rotates on every use (`refreshRotation:
     "every-use"`, `server/academy/mcp-auth.mjs`). If Google keeps the old
     token, the grant would fail at the first refresh, 15 minutes in.
  3. **Metadata discovery.** Gemini requests `/.well-known/oauth-authorization-server`
     and `/.well-known/openid-configuration` and is documented to use the first
     response, an error included. Ours is at
     `/.well-known/oauth-authorization-server/api/auth`; both root paths are 404.

### Gemini CLI extension gallery

Docs: https://geminicli.com/docs/extensions/releasing/

- No submission: the gallery crawls public repositories with the
  `gemini-cli-extension` topic and a `gemini-extension.json` at the root, daily.
- `gemini-extension.json` at the repository root (this change) points at the
  anonymous `/mcp` via `httpUrl`: Gemini CLI registers OAuth clients by DCR or a
  configured `clientId`, neither of which `/mcp/me` offers. No `GEMINI.md`
  exists, so installing the extension loads no repository context.
- Adding the topic is a repository setting, left to the owner.
- Gemini CLI was replaced by Antigravity CLI for unpaid and Google One users on
  2026-06-18, so the audience is paid and API users.

### Gemini Enterprise

Admin-added custom MCP servers need a confidential client (client id and
secret). The provider allows no shared secrets, so this surface is out of scope.

## Order

1. No review gate: MCP Registry, "Add to Cursor" link, Gemini CLI extension.
2. Claude Connectors Directory for `/mcp/me`: published on 2026-12-09
   (`docs/listings/claude-connectors-directory.md`).
3. ChatGPT: `/terms`, the challenge route, the demo account, video, test cases.
4. Cursor / Grok: plugin repository; prove or fix desktop Cursor OAuth.
5. Gemini app: settle the three OAuth questions in Developer Mode first.
