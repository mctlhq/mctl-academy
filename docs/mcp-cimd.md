# CIMD: connect to `/mcp/me` with the URL alone

With `ACADEMY_MCP_CIMD=on` (and `ACADEMY_MCP_AUTH=on`), a client of a trusted
vendor identifies itself by the https URL of its Client ID Metadata Document.
The user adds `https://academy.mctl.ai/mcp/me`, signs in and consents; no client
id is typed and no operator registers anything. Off by default.

## Who may register

- **Users:** anyone. There is no allow-list of learners.
- **Clients:** only these `client_id` URLs, on an origin in
  `MCP_AUTH_INVARIANTS.cimdTrustedOrigins`:
  - `https://claude.ai/oauth/<name>-client-metadata` (Claude, Claude Code):
    public clients, PKCE only;
  - `https://chatgpt.com/oauth/client.json` (ChatGPT): `private_key_jwt`.
    ChatGPT uses this stable URL because the server returns `iss` on
    authorization responses (RFC 9207);
  - `https://chatgpt.com/oauth/codex/client.json` (Codex desktop app and CLI):
    a native public client, PKCE only, with loopback callbacks on any port
    (RFC 8252). Its sign-ins of 2026-12-12 stopped at `invalid_client`
    ("client_id URL is not permitted by the server's fetch policy") until this
    entry;
  - The OpenAI Platform directory scanner uses the one callback-specific
    document named by `OPENAI_REVIEW_CLIENT_ID` in `server/academy/mcp-auth.mjs`.
    When the scanner omits OAuth parameters, its connection defaults to
    Academy's personal MCP resource and read-only progress scope with refresh
    access. An explicitly different resource is rejected; the provider still
    requires consent, PKCE, the registered redirect, and client authentication;
  - `https://grok.com/oauth/mcp-client.json` (Grok on grok.com and
    console.x.ai): a public client, PKCE only;
  - `https://cursor.com/oauth/mcp-client.json` (Cursor agents and bot, callbacks
    on www.cursor.com): a public client, PKCE only. Its sign-ins of 2026-12-06
    stopped at `invalid_client` ("client_id URL is not permitted by the
    server's fetch policy") until this entry; the first of them was taken for
    Grok's and led to the Grok entry above.
  - `https://vscode.dev/oauth/client-metadata.json` (VS Code),
    `https://antigravity.google/oauth/client-metadata.json` (Google
    Antigravity) and `https://www.town.com/.well-known/oauth-client-id` (Town):
    public clients, PKCE only;
  - `https://agentspodium.com/oauth/mcp/clients/<pod>/<server>.json` (Hermes
    Agent): one document per pod, public client. Any pod may connect: the
    redirect URIs sit on agentspodium.com, which AgentsPodium owns.
  - `https://glama.ai/api/app/mcp/oauth/client-metadata.json` (Glama): a public
    client, PKCE only, with its one callback on glama.ai. Glama's directory
    health-checks a listed connector hourly with a test profile the owner signs
    into; until this entry the profile stopped at `invalid_client` ("client_id
    URL is not permitted by the server's fetch policy") and the `/mcp/me`
    listing showed as unhealthy.

## Client authentication

The metadata advertises `none` and `private_key_jwt` and nothing else. For an
assertion client the provider fetches `jwks_uri` (same origin as the document,
same guarded transport), requires an asymmetric signature, `iss`=`sub`=client id,
the token endpoint or issuer as audience, `exp` at most 300 s ahead and a
single-use `jti`. Migration `1755800000000` allows `private_key_jwt` only on a
discovery-owned client with an https `jwks_uri`; shared secrets stay impossible.
Expired `jti` records are removed by the ledger sweep.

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
discovery registered, resolves them for neither authorize nor refresh. Migrations `1755700000000` and `1755800000000` only widen a CHECK constraint
each and fail their `down` while a client that needs them is stored.
