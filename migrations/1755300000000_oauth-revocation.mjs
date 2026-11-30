/**
 * Revocation for @better-auth/oauth-provider 1.7.29 (issue #656, W1b task 11,
 * child of #637 / epic #634). Closes G1b-B3 and G1b-B4 in the database, where
 * every path that removes a consent or a session meets them.
 *
 * Provider facts this relies on (read from the published 1.7.29 dist,
 * authorize-BNRNu0Vn.mjs and resource-challenge-C6hgNsuG.mjs; line numbers are
 * of authorize-BNRNu0Vn.mjs):
 * - an authorization code is a better-auth `verification` row stored through
 *   createVerificationValue: `identifier` is the hashed code (43 base64url
 *   characters) and `value` is JSON.stringify({ type: "authorization_code",
 *   query: { client_id, scope, ... }, userId, sessionId, ... }) (:8933-8947);
 * - createUserTokens copies that identifier into `authorizationCodeId` of every
 *   access and refresh row (:2115, :2171-2209), and it survives every
 *   rotation (:2556);
 * - handleRefreshTokenGrant and handleAuthorizationCodeGrant do not check
 *   consent (B3) (:2468, :2308);
 * - invalidateRefreshFamily carries a TODO: its two deleteMany calls are not
 *   atomic, and rotation inserts are separate adapter calls, so the fence
 *   cannot live in application code (:1784-1831).
 *
 * A "grant" ledger row per code is the fence: revocation deletes it and
 * nothing can be issued for it again. Lock order: user, client, consent,
 * ledger, refresh rows, access rows, code row.
 *
 * Fail-closed: the migration refuses to run if any consent, refresh or access
 * row exists. Rows written before it carry no grant row, so nothing is cleaned
 * up or backfilled.
 */

export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';

LOCK TABLE "oauthConsent", "oauthRefreshToken", "oauthAccessToken" IN SHARE ROW EXCLUSIVE MODE;
DO $do$ BEGIN
  IF EXISTS (SELECT 1 FROM "oauthConsent") OR EXISTS (SELECT 1 FROM "oauthRefreshToken")
     OR EXISTS (SELECT 1 FROM "oauthAccessToken") THEN
    RAISE EXCEPTION 'oauth-revocation: OAuth rows exist; refusing to migrate';
  END IF;
END $do$;

CREATE TABLE academy_oauth_grant (
  code_id     text PRIMARY KEY,
  "userId"    text NOT NULL REFERENCES "user" (id) ON DELETE CASCADE,
  "clientId"  text NOT NULL REFERENCES "oauthClient" ("clientId") ON DELETE CASCADE,
  "createdAt" timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX academy_oauth_grant_pair_idx ON academy_oauth_grant ("userId", "clientId");
CREATE INDEX academy_oauth_grant_client_idx ON academy_oauth_grant ("clientId");

-- Lock order: user, client, consent. Raises unless a consent covers p_scopes.
CREATE FUNCTION academy_oauth_lock_consent(p_user text, p_client text, p_scopes jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  PERFORM 1 FROM "user" WHERE id = p_user FOR KEY SHARE;
  PERFORM 1 FROM "oauthClient" WHERE "clientId" = p_client FOR KEY SHARE;
  PERFORM 1 FROM "oauthConsent"
   WHERE "userId" = p_user AND "clientId" = p_client AND scopes @> p_scopes
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'oauth grant revoked' USING ERRCODE = 'P0001';
  END IF;
END $f$;

CREATE FUNCTION academy_oauth_register_code()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
DECLARE v jsonb; u text; c text; s text;
BEGIN
  BEGIN
    v := NEW.value::jsonb;
    u := v ->> 'userId';
    c := v -> 'query' ->> 'client_id';
    s := v -> 'query' ->> 'scope';
  EXCEPTION WHEN data_exception OR program_limit_exceeded THEN
    -- replaces the parser error, whose CONTEXT quotes the value
    RAISE EXCEPTION 'oauth authorization code rejected: unreadable value' USING ERRCODE = 'P0001';
  END;
  IF u IS NULL OR c IS NULL OR s IS NULL THEN
    RAISE EXCEPTION 'oauth authorization code rejected: incomplete value' USING ERRCODE = 'P0001';
  END IF;
  PERFORM academy_oauth_lock_consent(u, c, to_jsonb(array_remove(string_to_array(s, ' '), '')));
  INSERT INTO academy_oauth_grant (code_id, "userId", "clientId") VALUES (NEW.identifier, u, c);
  RETURN NEW;
END $f$;

CREATE TRIGGER academy_oauth_register_code BEFORE INSERT ON "verification" FOR EACH ROW
WHEN (NEW.identifier ~ '^[A-Za-z0-9_-]{43}$'
      AND starts_with(NEW.value, '{"type":"authorization_code",'))
EXECUTE FUNCTION academy_oauth_register_code();

CREATE FUNCTION academy_oauth_token_requires_grant()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  PERFORM academy_oauth_lock_consent(NEW."userId", NEW."clientId", NEW.scopes);
  PERFORM 1 FROM academy_oauth_grant
   WHERE code_id = NEW."authorizationCodeId" AND "userId" = NEW."userId" AND "clientId" = NEW."clientId"
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'oauth grant revoked' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $f$;

CREATE TRIGGER academy_oauth_requires_grant BEFORE INSERT ON "oauthAccessToken" FOR EACH ROW
WHEN (NEW."userId" IS NOT NULL) EXECUTE FUNCTION academy_oauth_token_requires_grant();
CREATE TRIGGER academy_oauth_requires_grant BEFORE INSERT ON "oauthRefreshToken" FOR EACH ROW
WHEN (NEW."userId" IS NOT NULL) EXECUTE FUNCTION academy_oauth_token_requires_grant();

-- A code never outlives its ledger row, on every deletion path.
CREATE FUNCTION academy_oauth_grant_deleted()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  DELETE FROM "verification" WHERE identifier = OLD.code_id;
  RETURN NULL;
END $f$;
CREATE TRIGGER academy_oauth_grant_deleted AFTER DELETE ON academy_oauth_grant
FOR EACH ROW EXECUTE FUNCTION academy_oauth_grant_deleted();

CREATE FUNCTION academy_oauth_revoke_pair(p_user text, p_client text)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  DELETE FROM academy_oauth_grant WHERE "userId" = p_user AND "clientId" = p_client;
  DELETE FROM "oauthRefreshToken" WHERE "userId" = p_user AND "clientId" = p_client;
  DELETE FROM "oauthAccessToken"  WHERE "userId" = p_user AND "clientId" = p_client;
END $f$;

CREATE FUNCTION academy_oauth_consent_deleted()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  IF OLD."userId" IS NOT NULL THEN
    PERFORM academy_oauth_revoke_pair(OLD."userId", OLD."clientId");
  END IF;
  RETURN NULL;
END $f$;
CREATE TRIGGER academy_oauth_consent_deleted AFTER DELETE ON "oauthConsent"
FOR EACH ROW EXECUTE FUNCTION academy_oauth_consent_deleted();

CREATE FUNCTION academy_oauth_consent_narrowed()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  IF NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW."clientId" IS DISTINCT FROM OLD."clientId"
     OR NOT (NEW.scopes @> OLD.scopes) THEN
    PERFORM academy_oauth_revoke_pair(OLD."userId", OLD."clientId");
  END IF;
  RETURN NULL;
END $f$;
CREATE TRIGGER academy_oauth_consent_narrowed AFTER UPDATE ON "oauthConsent"
FOR EACH ROW EXECUTE FUNCTION academy_oauth_consent_narrowed();

-- Parent deletions take the consent locks before any cascade touches a token.
CREATE FUNCTION academy_oauth_lock_consents_of_user()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  PERFORM 1 FROM "oauthConsent" WHERE "userId" = OLD.id ORDER BY id FOR UPDATE;
  RETURN OLD;
END $f$;
CREATE TRIGGER academy_oauth_lock_consents BEFORE DELETE ON "user"
FOR EACH ROW EXECUTE FUNCTION academy_oauth_lock_consents_of_user();

CREATE FUNCTION academy_oauth_lock_consents_of_client()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  PERFORM 1 FROM "oauthConsent" WHERE "clientId" = OLD."clientId" ORDER BY id FOR UPDATE;
  RETURN OLD;
END $f$;
CREATE TRIGGER academy_oauth_lock_consents BEFORE DELETE ON "oauthClient"
FOR EACH ROW EXECUTE FUNCTION academy_oauth_lock_consents_of_client();

DO $do$
DECLARE c text;
BEGIN
  SELECT con.conname INTO STRICT c
    FROM pg_constraint con
   WHERE con.conrelid = '"oauthAccessToken"'::regclass AND con.contype = 'f'
     AND con.confrelid = '"session"'::regclass
     AND con.conkey = ARRAY[(SELECT attnum FROM pg_attribute
                              WHERE attrelid = '"oauthAccessToken"'::regclass AND attname = 'sessionId')];
  EXECUTE format('ALTER TABLE "oauthAccessToken" DROP CONSTRAINT %I', c);
  EXECUTE format('ALTER TABLE "oauthAccessToken" ADD CONSTRAINT %I FOREIGN KEY ("sessionId") REFERENCES "session" ("id") ON DELETE CASCADE', c);
END $do$;

REVOKE ALL ON academy_oauth_grant FROM public, academy_readonly;
REVOKE ALL ON FUNCTION
  academy_oauth_lock_consent(text, text, jsonb), academy_oauth_register_code(),
  academy_oauth_token_requires_grant(), academy_oauth_grant_deleted(),
  academy_oauth_revoke_pair(text, text), academy_oauth_consent_deleted(),
  academy_oauth_consent_narrowed(), academy_oauth_lock_consents_of_user(),
  academy_oauth_lock_consents_of_client()
FROM public;
  `);
}

export function down(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';
DROP TRIGGER academy_oauth_register_code ON "verification";
DROP TRIGGER academy_oauth_requires_grant ON "oauthAccessToken";
DROP TRIGGER academy_oauth_requires_grant ON "oauthRefreshToken";
DROP TRIGGER academy_oauth_consent_deleted ON "oauthConsent";
DROP TRIGGER academy_oauth_consent_narrowed ON "oauthConsent";
DROP TRIGGER academy_oauth_lock_consents ON "user";
DROP TRIGGER academy_oauth_lock_consents ON "oauthClient";
DROP TABLE academy_oauth_grant;
DROP FUNCTION academy_oauth_lock_consent(text, text, jsonb), academy_oauth_register_code(),
  academy_oauth_token_requires_grant(), academy_oauth_grant_deleted(),
  academy_oauth_revoke_pair(text, text), academy_oauth_consent_deleted(), academy_oauth_consent_narrowed(),
  academy_oauth_lock_consents_of_user(), academy_oauth_lock_consents_of_client();
DO $do$
DECLARE c text;
BEGIN
  SELECT con.conname INTO STRICT c
    FROM pg_constraint con
   WHERE con.conrelid = '"oauthAccessToken"'::regclass AND con.contype = 'f'
     AND con.confrelid = '"session"'::regclass
     AND con.conkey = ARRAY[(SELECT attnum FROM pg_attribute
                              WHERE attrelid = '"oauthAccessToken"'::regclass AND attname = 'sessionId')];
  EXECUTE format('ALTER TABLE "oauthAccessToken" DROP CONSTRAINT %I', c);
  EXECUTE format('ALTER TABLE "oauthAccessToken" ADD CONSTRAINT %I FOREIGN KEY ("sessionId") REFERENCES "session" ("id") ON DELETE SET NULL', c);
END $do$;
  `);
}
