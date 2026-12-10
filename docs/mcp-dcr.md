# Dynamic client registration for /mcp/me

With `ACADEMY_MCP_DCR=on` (and `ACADEMY_MCP_AUTH=on`), a host that can only
register dynamically (RFC 7591) can connect to the personal endpoint. These
hosts are the mcp.mctl.ai portal, the Cursor desktop app and Google custom
connectors. The owner limited the list to them on 2026-12-10. Hosts that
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
- Only these fields reach the provider: `redirect_uris`,
  `token_endpoint_auth_method`, `grant_types`, `response_types`, `scope`,
  `application_type` (`web` or `native`) and the text fields below. Any other
  field is dropped, as RFC 7591 section 2 asks.
- A field that would change what the client is gets a refusal instead:
  `client_secret`, `jwks`, `jwks_uri`, `contacts`, `software_statement`,
  `resources`, `subject_type`, `require_pkce`, `skip_consent`,
  `dpop_bound_access_tokens` and the logout fields.
- `grant_types` is a subset of `authorization_code` and `refresh_token`.
  `response_types` may only be `code`. `scope` is a subset of the server's
  baseline scopes; a practice scope is refused here and at authorize.
- The request may list 1 to `MAX_REDIRECT_URIS` redirect URIs. Each one must
  be on the allowlist below; one that is not refuses the whole registration.
- The text fields (`client_name`, `client_uri` and the like) have a length cap.
  `client_uri`, `logo_uri`, `tos_uri` and `policy_uri` must be `https:` URLs.

The client is linked to the one resource, `/mcp/me`. Its id is `dcr_` followed
by 32 random base64url characters. Operator ids cannot contain `_`, and CIMD
ids are URLs, so this id names the class. Migration `1756100000000` holds the
class to a public client with no discovery, keys, owner or consent skip.

## Redirect allowlist

| Host | Redirect URIs |
| --- | --- |
| mcp.mctl.ai portal | `https://mcp.mctl.ai/servers-callback`, plus its dashboard callback from the environment (below) |
| Cursor desktop | `http://localhost:8787/callback`, `https://www.cursor.com/agents/mcp/oauth/callback`, `cursor://anysphere.cursor-mcp/oauth/callback` |
| Google custom connectors | `https://oauth-redirect{,-sandbox,-test}.googleusercontent.com/{r,a}/user_bound_custom-mcp-<id>` |

A URI is compared as an exact string. The one variable part is Google's `<id>`:
Google assigns it per user, so it cannot be listed, and it must be a single
path segment of at most 128 letters, digits, `_` or `-`. There is no entry for a
whole host, and no other loopback URI is accepted. Cursor and Google send all
their callbacks in one registration, so every one of them has to be listed.

A client with a loopback or private-use callback registers as `native`. For
such a client the provider ignores the loopback port at authorize (RFC 8252
section 7.3), so Cursor's callback may come back on another port of `localhost`.

The consent page follows `http:` and `https:` callbacks and, of every other
scheme, only Cursor's exact `cursor://` callback. A new host with its own
scheme has to be added there too (`client/src/services/oauthConsent.ts`).

### The portal's dashboard callback

In automatic mode the portal's admin sign-in registers two callbacks:
`servers-callback` and one on the Cloudflare dashboard. The second contains the
Cloudflare account id, and this repository is public, so it is read from the
environment:

```
ACADEMY_MCP_DCR_REDIRECT_URIS=https://dash.cloudflare.com/<account-id>/one/access-controls/ai-controls/mcp-server/oauth-callback/<server-id>
```

The value is a comma-separated list of at most `MAX_REDIRECT_URIS` exact
redirect URIs. It is unset by default, and read only with `ACADEMY_MCP_DCR=on`.
Each entry must be an `https:` URL in its normalised form, with a path and
without userinfo, query, fragment or wildcard, and not on Academy's own origin,
whose URLs the consent page never follows. Any other value stops the boot;
the message names the entry by its position and does not print it. Without this
variable the portal's registration is refused with `invalid_redirect_uri`.

Each accepted registration logs `dcr_register_accepted` with the allowlist
entries it matched. A Google id and a URI from the environment are not logged.

### The Google id is stored

The provider compares the redirect URI at authorize and at the token endpoint,
so the registered URIs are stored as sent, Google's per-user `<id>` included.
A consent links that client to the learner. The id is kept in the client row
and, for a short time, in the stored authorization code, which expires after
10 minutes. Redeeming the code deletes its row, and so does a disconnect or an
account deletion. The sweep removes a code that was never redeemed once its
ledger row is a day old.

A learner who signs in from the authorize link adds a third place: the sign-in
state in the `verification` table holds the full callback. It expires after
10 minutes, and better-auth's own cleanup removes expired rows later.

A consent does not expire, and the sweep never deletes one. The client row, and
the id in it, therefore stays until every learner who allowed the client has
disconnected it or deleted their account, even if the client has not been used
and its tokens have expired. Then the sweep deletes the row (see below).
`PRIVACY.md` discloses this. Do not turn the flag on before the deployed
`/privacy` page carries that text.

## What the learner sees

A dynamic client chooses its own name, so anyone can register one called
"Claude" on an allowlisted portal or Google callback. For a `dcr_` client the
consent page therefore says that Academy has not checked the name, and shows
where the answer goes: the host of the callback, or Cursor's whole callback
URI. A web callback shows only its host: the one part of an allowlisted path
that a registrant can choose is the opaque Google id, and a learner has nothing
to compare it with. The exact allowlist and PKCE do not stop someone from
sending a learner an authorize link, so this line is what the learner has to
judge it by.

## Abuse controls

- **Rate limit.** Each client address may register `registerRateMax` times
  (10) per one-minute window. All addresses together may register
  `registerTotalRateMax` times (60) per window, because addresses are cheap.
  That is less than the sweep removes, so a flood cannot grow the table without
  end. A flood can use up the shared limit and so block new registrations while
  it lasts; apps already registered are not affected. The limiter is the same
  in-process one the token endpoint uses, so both limits are per replica.
- **Size caps.** A registration body over 8 KB is refused with 413.
  Registrations also have caps on the number of redirect URIs, on
  URI length and on text field length.
- **Sweep.** The ledger sweep deletes a dynamic client once it is older than
  24 hours and has no consent, access token, refresh token or grant. It
  deletes at most 2000 per run and skips rows that are locked. A client that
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
- every stored `dcr_` client is refused at authorize, token, revoke, consent
  and continue;
- the bearer check refuses tokens already issued to dynamic clients, so users
  connected through them are cut off immediately.

The rows stay in place until the sweep removes the idle ones. Turning the flag
on again restores clients that are still stored.

The migration does not need to be reverted. Its `down` drops only the check
constraint and the partial index.
