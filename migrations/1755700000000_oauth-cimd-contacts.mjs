/**
 * CIMD: the provider stores an empty list for a document field it cleared, and
 * `oauthClient_contacts_absent` refused it, so no discovered client could be
 * saved. Contacts themselves stay unstorable: only NULL, or the empty list on a
 * discovery-owned client. A metadata document that names contacts is refused by
 * this constraint.
 */

export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
    alter table "oauthClient"
      drop constraint "oauthClient_contacts_absent",
      add constraint "oauthClient_contacts_absent" check (
        "contacts" is null or ("clientDiscoveryId" is not null and "contacts" = '[]'::jsonb)
      );
  `);
}

// Fails while a discovered client is stored: it is not removed silently.
export function down(pgm) {
  pgm.sql(`
    alter table "oauthClient"
      drop constraint "oauthClient_contacts_absent",
      add constraint "oauthClient_contacts_absent" check ("contacts" is null);
  `);
}
