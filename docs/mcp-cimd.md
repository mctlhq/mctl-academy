# CIMD: connect to `/mcp/me` with the URL alone

With `ACADEMY_MCP_CIMD=on` (and `ACADEMY_MCP_AUTH=on`), a client of a trusted
vendor identifies itself by the https URL of its Client ID Metadata Document.
The user adds `https://academy.mctl.ai/mcp/me`, signs in and consents; no client
id is typed and no operator registers anything. Off by default.

## Who may register

- **Users:** anyone. There is no allow-list of learners.
- **Clients:** only `client_id` URLs of the form `/oauth/<name>-client-metadata`
  on an origin in `MCP_AUTH_INVARIANTS.cimdTrustedOrigins`. Today: `https://claude.ai` (Claude,
  Claude Code). Any other URL is refused before it is fetched.
- `chatgpt.com` is chosen but not enabled: its document authenticates with
  `private_key_jwt`, and the schema allows public clients only. Separate change.

## The fetch

The library's Node transport resolves once, refuses non-public addresses, pins
the approved address and follows no redirect. Checked under Bun 1.3.14 and
`oven/bun:1-alpine` (1.4.5): the pin is honoured and the certificate is verified
against the host name. Repeat that check before moving to another runtime.

## Revocation and disable

- A learner revokes a discovered client in Connected apps like any other.
- The operator script `disable --client-id <the URL>` works, and a later fetch of
  the document does not re-enable the client.

## Rollback

Set `ACADEMY_MCP_CIMD` off. Discovered clients stay stored but are refused: the
bearer check rejects their access tokens at once, and the provider, with no
discovery registered, resolves them for neither authorize nor refresh. Migration `1755700000000` only widens one CHECK constraint and fails
its `down` while a discovered client is stored.
