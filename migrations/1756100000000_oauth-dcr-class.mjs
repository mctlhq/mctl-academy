/**
 * Dynamic client registration (ACADEMY_MCP_DCR): a client whose id carries the
 * `dcr_` prefix is always a public client without discovery, keys, secret or
 * owner. The server decides the class by that prefix alone (bearer check, the
 * flag-off guard), so the database holds the prefix to what it promises. The
 * existing constraints already forbid a secret and every non-public method on a
 * non-discovered client; this one also keeps a dcr_ id out of the CIMD and
 * operator shapes and ties it to an index the sweep can use.
 *
 * The note in 1755200000000 that name, uri and icon are operator-set does not
 * hold for this class: there they are whatever the caller sent, length-capped.
 */
export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
    alter table "oauthClient"
      add constraint "oauthClient_dcr_public" check (
        left("clientId", 4) <> 'dcr_'
        or (
          "clientDiscoveryId" is null
          and coalesce("tokenEndpointAuthMethod", '') = 'none'
          and "jwks" is null
          and "jwksUri" is null
          and "userId" is null
          and "referenceId" is null
          and "skipConsent" is not true
        )
      );
    create index "oauthClient_dcr_created_idx" on "oauthClient" ("createdAt")
      where left("clientId", 4) = 'dcr_';
  `);
}

export function down(pgm) {
  pgm.sql(`
    drop index "oauthClient_dcr_created_idx";
    alter table "oauthClient" drop constraint "oauthClient_dcr_public";
  `);
}
