# Dynamic client registration for /mcp/me

With `ACADEMY_MCP_DCR=on` (and `ACADEMY_MCP_AUTH=on`), a host that can only
register dynamically (RFC 7591) can connect to the personal endpoint. These
hosts are Cursor, Gemini and other Google custom connectors, Notion, Rayrun
and the mcp.mctl.ai portal. The owner chose them on 2026-12-06. Hosts that
publish a client metadata document keep using CIMD (`docs/mcp-cimd.md`).

The flag is off by default. With it off, `registration_endpoint` is absent from
the authorization-server metadata, and `POST /api/auth/oauth2/register` answers
like every other blocked auth path.

## What a registration may ask for

Registration is unauthenticated, so the server fixes everything a client gets
(`server/academy/dcr.mjs`, `checkDcrRegistration`):

- `token_endpoint_auth_method` must be `none`. An absent value is refused,
  because RFC 7591 defaults it to `client_secret_basic`. No secret is ever
  issued, and PKCE S256 is required as for every client.
- The request may not carry `client_secret`, `jwks`, `jwks_uri`, `contacts`,
  `software_statement`, `resources`, `require_pkce`, `skip_consent` or the
  logout fields.
- `grant_types` is a subset of `authorization_code` and `refresh_token`.
  `response_types` may only be `code`. `scope` is a subset of the server's
  scopes.
- The request may list 1 to `MAX_REDIRECT_URIS` redirect URIs. Each one must
  match `DCR_REDIRECT_ALLOWLIST` or be a loopback URI. A loopback URI is
  `http://127.0.0.1`, `[::1]` or `localhost`, with an explicit port and a
  path. Loopback and private-use schemes register as `native` clients.
- The text fields (`client_name`, `client_uri` and the like) have a length cap.

The client is linked to the one resource, `/mcp/me`. Its id is `dcr_` followed
by 32 random base64url characters. Operator ids cannot contain `_`, and CIMD
ids are URLs, so this id names the class. Migration `1755900000000` holds the
class to a public client with no discovery, keys, owner or consent skip.

## Redirect allowlist

| Host | Entry |
| --- | --- |
| Cursor | `https://www.cursor.com/agents/mcp/oauth/callback`, `cursor://anysphere.cursor-mcp/oauth/callback` |
| Google custom connectors | `https://oauth-redirect{,-sandbox,-test}.googleusercontent.com/{r,a}/user_bound_custom-mcp-*` |
| Notion | `https://app.notion.com/*` |
| Rayrun | `https://ray.run/*` |
| mcp.mctl.ai portal | `https://mcp.mctl.ai/servers-callback` |

An entry that ends in `*` is a prefix, as in mctl-api's
`OAUTH_ALLOWED_REDIRECT_URIS`. A URI matches a prefix only if it is already in
normalised form and contains no `/..` segment. Fragments, userinfo, whitespace
and URIs longer than `MAX_URI_LENGTH` are refused.

The Notion and Rayrun entries cover their whole host, because nobody has
recorded their exact callbacks. Each accepted registration logs
`dcr_register_accepted` with its redirect URIs. Narrow these two entries to the
observed paths once they appear.

One entry is deliberately missing: the Cloudflare dashboard MCP portal
callback. It contains the Cloudflare account id, and this repository is public.
Adding it needs an owner decision.

## Abuse controls

- **Rate limit.** Each client address may register `registerRateMax` times
  (10) per rate window. The limiter is the same in-process one the token
  endpoint uses.
- **Size caps.** Registrations have caps on the number of redirect URIs, on
  URI length and on text field length.
- **Sweep.** The ledger sweep deletes a dynamic client once it is older than
  24 hours and has no consent, access token, refresh token or grant. It
  deletes at most 500 per run and skips rows that are locked. A client that
  was registered and then abandoned therefore disappears.

## Revocation

A dynamic client appears under Connected apps like any other client.
Revoking it there deletes that user's grant and tokens. An operator can turn
off the whole client:

```
node scripts/oauth-client.mjs disable --client-id dcr_... --actor <handle> --reason <text>
```

The bearer check refuses tokens of a disabled client at once.

## Rollback

To roll back, unset `ACADEMY_MCP_DCR` or set it to anything other than `on`,
then redeploy. That has these effects:

- registration closes and the metadata stops advertising it;
- every stored `dcr_` client is refused at authorize, token, revoke and
  consent;
- the bearer check refuses tokens already issued to dynamic clients, so users
  connected through them are cut off immediately.

The rows stay in place until the sweep removes the idle ones. Turning the flag
on again restores clients that are still stored.

The migration does not need to be reverted. Its `down` drops only the check
constraint and the partial index.
