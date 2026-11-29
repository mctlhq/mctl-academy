/**
 * Tables for @better-auth/oauth-provider 1.7.29 (issue #647, child of #637 /
 * epic #634). Active: applied by initDb() at pod boot like every other file in
 * this directory. It was staged dormant by #644 and moved here by the
 * activation slice.
 *
 * Written by hand from the installed model (oauthProvider(...).schema), using
 * the 1.7.29 generator's type, nullability and index-naming rules. FK actions
 * are stated explicitly: CASCADE on every userId (PRIVACY.md account deletion
 * relies on cascades), CASCADE on clientId/refreshId (as the generator does),
 * SET NULL on sessionId (as the model declares).
 *
 * The `token` columns hold the plugin's SHA-256 base64url hash
 * (storeTokens: "hashed"), never a bearer value.
 *
 * Client metadata: `name`, `uri` and `icon` describe the client application
 * (product name, product URL, logo URL). They are operator-set, non-personal
 * client metadata: dynamic registration is off and HTTP client creation is
 * blocked. `contacts` is the one personal-data column and is refused by a
 * CHECK constraint, as are secrets and non-public auth methods.
 */

export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
    create table "oauthClient" (
      "id" text not null primary key,
      "clientId" text not null unique,
      "clientSecret" text,
      "clientDiscoveryId" text,
      "disabled" boolean,
      "skipConsent" boolean,
      "enableEndSession" boolean,
      "subjectType" text,
      "scopes" jsonb,
      "clientCredentialsScopes" jsonb,
      "userId" text references "user" ("id") on delete cascade,
      "createdAt" timestamptz,
      "updatedAt" timestamptz,
      "name" text,
      "uri" text,
      "icon" text,
      "contacts" jsonb,
      "tos" text,
      "policy" text,
      "softwareId" text,
      "softwareVersion" text,
      "softwareStatement" text,
      "redirectUris" jsonb not null,
      "postLogoutRedirectUris" jsonb,
      "backchannelLogoutUri" text,
      "backchannelLogoutSessionRequired" boolean,
      "tokenEndpointAuthMethod" text,
      "applicationType" text,
      "jwks" text,
      "jwksUri" text,
      "grantTypes" jsonb,
      "responseTypes" jsonb,
      "requirePKCE" boolean,
      "dpopBoundAccessTokens" boolean,
      "referenceId" text,
      "metadata" jsonb
    );
  `);

  pgm.sql(`
    create table "oauthResource" (
      "id" text not null primary key,
      "identifier" text not null unique,
      "name" text not null,
      "accessTokenTtl" integer,
      "refreshTokenTtl" integer,
      "signingAlgorithm" text,
      "signingKeyId" text,
      "allowedScopes" jsonb,
      "customClaims" jsonb,
      "dpopBoundAccessTokensRequired" boolean,
      "disabled" boolean,
      "createdAt" timestamptz,
      "updatedAt" timestamptz,
      "policyVersion" integer,
      "metadata" jsonb
    );
  `);

  pgm.sql(`
    create table "oauthClientResource" (
      "id" text not null primary key,
      "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
      "resourceId" text not null references "oauthResource" ("identifier") on delete cascade,
      "metadata" jsonb,
      "createdAt" timestamptz
    );
  `);

  pgm.sql(`
    create table "oauthRefreshToken" (
      "id" text not null primary key,
      "token" text not null unique,
      "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
      "sessionId" text references "session" ("id") on delete set null,
      "userId" text not null references "user" ("id") on delete cascade,
      "referenceId" text,
      "authorizationCodeId" text,
      "resources" jsonb,
      "requestedUserInfoClaims" jsonb,
      "expiresAt" timestamptz not null,
      "createdAt" timestamptz not null,
      "revoked" timestamptz,
      "rotatedAt" timestamptz,
      "rotationReplayResponse" text,
      "rotationReplayExpiresAt" timestamptz,
      "authTime" timestamptz,
      "confirmation" jsonb,
      "scopes" jsonb not null
    );
  `);

  pgm.sql(`
    create table "oauthAccessToken" (
      "id" text not null primary key,
      "token" text not null unique,
      "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
      "sessionId" text references "session" ("id") on delete set null,
      "userId" text references "user" ("id") on delete cascade,
      "referenceId" text,
      "authorizationCodeId" text,
      "resources" jsonb,
      "requestedUserInfoClaims" jsonb,
      "refreshId" text references "oauthRefreshToken" ("id") on delete cascade,
      "expiresAt" timestamptz not null,
      "createdAt" timestamptz not null,
      "revoked" timestamptz,
      "confirmation" jsonb,
      "scopes" jsonb not null
    );
  `);

  pgm.sql(`
    create table "oauthConsent" (
      "id" text not null primary key,
      "clientId" text not null references "oauthClient" ("clientId") on delete cascade,
      "userId" text references "user" ("id") on delete cascade,
      "referenceId" text,
      "resources" jsonb,
      "requestedUserInfoClaims" jsonb,
      "scopes" jsonb not null,
      "createdAt" timestamptz not null,
      "updatedAt" timestamptz not null
    );
  `);

  pgm.sql(`
    create table "oauthClientAssertion" (
      "id" text not null primary key,
      "expiresAt" timestamptz not null
    );
  `);

  pgm.sql(`
    create index "oauthClient_userId_idx" on "oauthClient" ("userId");
    create index "oauthClientResource_clientId_idx" on "oauthClientResource" ("clientId");
    create index "oauthClientResource_resourceId_idx" on "oauthClientResource" ("resourceId");
    create unique index "oauthClientResource_clientId_resourceId_uidx" on "oauthClientResource" ("clientId", "resourceId");
    create index "oauthRefreshToken_clientId_idx" on "oauthRefreshToken" ("clientId");
    create index "oauthRefreshToken_sessionId_idx" on "oauthRefreshToken" ("sessionId");
    create index "oauthRefreshToken_userId_idx" on "oauthRefreshToken" ("userId");
    create index "oauthRefreshToken_authorizationCodeId_idx" on "oauthRefreshToken" ("authorizationCodeId");
    create index "oauthAccessToken_clientId_idx" on "oauthAccessToken" ("clientId");
    create index "oauthAccessToken_sessionId_idx" on "oauthAccessToken" ("sessionId");
    create index "oauthAccessToken_userId_idx" on "oauthAccessToken" ("userId");
    create index "oauthAccessToken_authorizationCodeId_idx" on "oauthAccessToken" ("authorizationCodeId");
    create index "oauthAccessToken_refreshId_idx" on "oauthAccessToken" ("refreshId");
    create index "oauthConsent_clientId_idx" on "oauthConsent" ("clientId");
    create index "oauthConsent_userId_idx" on "oauthConsent" ("userId");
  `);

  pgm.sql(`
    alter table "oauthClient"
      add constraint "oauthClient_contacts_absent" check ("contacts" is null),
      add constraint "oauthClient_public_only" check (coalesce("tokenEndpointAuthMethod", '') = 'none'),
      add constraint "oauthClient_no_secret" check ("clientSecret" is null);
    revoke all on "oauthClient", "oauthResource", "oauthClientResource",
      "oauthRefreshToken", "oauthAccessToken", "oauthConsent", "oauthClientAssertion"
      from public, academy_readonly;
  `);
}

// Drops exactly the seven tables, in reverse FK order, without CASCADE: an
// unexpected dependent object fails loudly instead of being removed silently.
// Dropping a table drops its own indexes and constraints.
export function down(pgm) {
  pgm.sql(`
    drop table "oauthClientAssertion";
    drop table "oauthConsent";
    drop table "oauthAccessToken";
    drop table "oauthRefreshToken";
    drop table "oauthClientResource";
    drop table "oauthResource";
    drop table "oauthClient";
  `);
}
