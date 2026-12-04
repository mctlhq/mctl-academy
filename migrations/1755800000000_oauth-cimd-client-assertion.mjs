/**
 * Lets a discovered client authenticate with private_key_jwt (ChatGPT). Before
 * this every client was public. A shared secret stays impossible
 * (oauthClient_no_secret), an operator-created client stays public, and the keys
 * of an assertion client come only from an https jwks_uri.
 */
export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
    alter table "oauthClient"
      drop constraint "oauthClient_public_only",
      add constraint "oauthClient_public_only" check (
        coalesce("tokenEndpointAuthMethod", '') = 'none'
        or (
          coalesce("tokenEndpointAuthMethod", '') = 'private_key_jwt'
          and "clientDiscoveryId" is not null
          and coalesce("jwksUri", '') like 'https://%'
          and "jwks" is null
        )
      );
  `);
}

// Fails while a private_key_jwt client is stored, rather than deleting it.
export function down(pgm) {
  pgm.sql(`
    alter table "oauthClient"
      drop constraint "oauthClient_public_only",
      add constraint "oauthClient_public_only" check (coalesce("tokenEndpointAuthMethod", '') = 'none');
  `);
}
