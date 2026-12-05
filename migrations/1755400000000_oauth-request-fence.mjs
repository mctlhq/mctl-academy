/**
 * Request fence for OAuth consent writes and authorization code inserts
 * (issue #661, child of #637 / epic #634). It closes the race #656 left open: a
 * request already in flight across a revocation, a narrowing or a re-consent
 * restoring consent or storing a code. Operator rules and the remaining cases:
 * docs/mcp-oauth-request-fence.md.
 *
 * Every request that can write a consent or a code carries a stamp
 * "<request nonce>/<pg_current_snapshot() taken at request entry>"
 * (server/auth.mjs). Every change of a (user, client) pair's grants records, in
 * academy_oauth_pair_fence, the changing transaction, this cluster's system
 * identifier and the nonce of the request that made it. A stamped consent write
 * is applied only if that record is empty, was written by another cluster, or is
 * visible in the request's snapshot; a code insert also accepts a record its own
 * request wrote. A stale write is skipped (the trigger returns NULL).
 *
 * Constraint: a stamped write touches one consent row per pair in a transaction.
 * After the first changed row the record names this transaction, which the
 * stamp's snapshot cannot see, so a further row of the pair is skipped without
 * an error. The provider writes one row by id.
 *
 * Provider facts this relies on (@better-auth/oauth-provider 1.7.29,
 * dist/authorize-BNRNu0Vn.mjs unless named otherwise):
 * - consentEndpoint (:205-299) reads the consent (:254), then updates it by id
 *   (:267) or creates it (:279), both through ctx.context.adapter, so no
 *   database hook sees them; the written row is not used afterwards;
 * - the other consent update (:6756) admits only scopes in its body (:6787); it
 *   and delete-consent are blocked (server/academy/mcp-auth.mjs). No provider
 *   write sets userId or clientId;
 * - every code is written by redirectWithAuthorizationCode (:8929) through
 *   internalAdapter.createVerificationValue (:8947); a falsy result becomes the
 *   error=server_error redirect. Callers are :8890 and :8899 in
 *   authorizeEndpoint (:8707), also entered from consent, continue and the
 *   sign-in after hook (:7561, :7666);
 * - the stored value is parsed with verificationValueSchema (:555, :2263), which
 *   tolerates the extra member academy_fence;
 * - better-auth: a before hook returning false stores nothing
 *   (better-auth dist/db/with-hooks.mjs:18); plugin schema fields are merged per
 *   model (@better-auth/core dist/db/get-tables.mjs:19) and their defaultValue
 *   and onUpdate applied by the adapter factory (dist/db/adapter/factory.mjs:125,
 *   utils.mjs:2-8).
 *
 * Lock order: user, client, pair advisory lock, consent, pair record, ledger,
 * refresh rows, access rows, code row. Code and token inserts hold the pair lock
 * shared before they lock consent rows, a revocation and a consent insert hold
 * it exclusive, so the order in which a statement visits several consent rows of
 * a pair does not matter. The foreign-key cascades of an account or client
 * deletion do not follow this order after the consent rows.
 */

export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';

-- Same order as the application takes them: parents first, then consent.
LOCK TABLE "user", "oauthClient" IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE "oauthConsent" IN ACCESS EXCLUSIVE MODE;

-- Transient carrier: the BEFORE trigger reads it and always stores NULL.
ALTER TABLE "oauthConsent" ADD COLUMN "academyFence" text;

CREATE TABLE academy_oauth_pair_fence (
  "userId"    text NOT NULL,
  "clientId"  text NOT NULL,
  changed_xid xid8,          -- null: unchanged since this migration
  changed_by  text,          -- request nonce of that change; null: not a fenced request
  changed_cluster bigint,    -- system identifier of the cluster that assigned changed_xid
  PRIMARY KEY ("userId", "clientId"),
  CHECK ((changed_xid IS NULL) = (changed_cluster IS NULL))
);

INSERT INTO academy_oauth_pair_fence ("userId", "clientId")
SELECT DISTINCT "userId", "clientId" FROM "oauthConsent" WHERE "userId" IS NOT NULL;

-- Parents first, then the pair's advisory lock: shared by code and token
-- inserts, exclusive for whoever creates or removes consent rows of the pair.
CREATE FUNCTION academy_oauth_lock_pair(p_user text, p_client text, p_shared boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  PERFORM 1 FROM "user" WHERE id = p_user FOR KEY SHARE;
  PERFORM 1 FROM "oauthClient" WHERE "clientId" = p_client FOR KEY SHARE;
  IF p_shared THEN
    PERFORM pg_advisory_xact_lock_shared(1755400000, hashtext(p_user || chr(1) || p_client));
  ELSE
    PERFORM pg_advisory_xact_lock(1755400000, hashtext(p_user || chr(1) || p_client));
  END IF;
END $f$;

-- Was the recorded change seen by this snapshot? A transaction id assigned by
-- another cluster (a logical restore) says nothing here: that record is history.
CREATE FUNCTION academy_oauth_change_seen(p_xid xid8, p_cluster bigint, p_snap pg_snapshot)
RETURNS boolean LANGUAGE sql STABLE SET search_path = public, pg_temp AS $f$
  SELECT p_xid IS NULL
      OR p_cluster IS DISTINCT FROM (SELECT system_identifier FROM pg_control_system())
      OR pg_visible_in_snapshot(p_xid, p_snap)
$f$;

-- Replaces the #656 body: the shared pair lock comes before the consent rows.
CREATE OR REPLACE FUNCTION academy_oauth_lock_consent(p_user text, p_client text, p_scopes jsonb)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  PERFORM academy_oauth_lock_pair(p_user, p_client, true);
  PERFORM 1 FROM "oauthConsent"
   WHERE "userId" = p_user AND "clientId" = p_client AND scopes @> p_scopes
   FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'oauth grant revoked' USING ERRCODE = 'P0001';
  END IF;
END $f$;

CREATE FUNCTION academy_oauth_fence_bump(p_user text, p_client text, p_by text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
DECLARE cluster bigint := (SELECT system_identifier FROM pg_control_system());
BEGIN
  UPDATE academy_oauth_pair_fence
     SET changed_xid = pg_current_xact_id(), changed_by = p_by, changed_cluster = cluster
   WHERE "userId" = p_user AND "clientId" = p_client;
  IF NOT FOUND THEN
    INSERT INTO academy_oauth_pair_fence ("userId", "clientId", changed_xid, changed_by, changed_cluster)
    SELECT p_user, p_client, pg_current_xact_id(), p_by, cluster
     WHERE EXISTS (SELECT 1 FROM "user" WHERE id = p_user)
       AND EXISTS (SELECT 1 FROM "oauthClient" WHERE "clientId" = p_client)
    ON CONFLICT ("userId", "clientId")
    DO UPDATE SET changed_xid = excluded.changed_xid, changed_by = excluded.changed_by,
                  changed_cluster = excluded.changed_cluster;
  END IF;
END $f$;

CREATE FUNCTION academy_oauth_consent_fence()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
DECLARE
  stamp text := NEW."academyFence";
  nonce text; snap pg_snapshot; f academy_oauth_pair_fence%ROWTYPE;
  changed boolean := true;
BEGIN
  NEW."academyFence" := NULL;
  IF TG_OP = 'UPDATE' THEN
    -- Nothing moves a consent to another pair; one row, one pair, one record.
    IF NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW."clientId" IS DISTINCT FROM OLD."clientId" THEN
      RAISE EXCEPTION 'oauth consent rejected: the pair cannot change' USING ERRCODE = 'P0001';
    END IF;
    changed := NEW."referenceId" IS DISTINCT FROM OLD."referenceId"
      OR NEW.scopes IS DISTINCT FROM OLD.scopes
      OR NEW.resources IS DISTINCT FROM OLD.resources
      OR NEW."requestedUserInfoClaims" IS DISTINCT FROM OLD."requestedUserInfoClaims";
  END IF;
  IF NEW."userId" IS NULL THEN
    RETURN NEW;
  END IF;

  IF stamp IS NULL THEN
    -- Outside a fenced request only a removal of access may happen.
    IF TG_OP = 'INSERT' OR NOT (
        NEW."referenceId" IS NOT DISTINCT FROM OLD."referenceId"
        -- jsonb lets an array "contain" a bare scalar: require arrays.
        AND jsonb_typeof(NEW.scopes) = 'array'
        AND coalesce(jsonb_typeof(NEW.resources), 'array') = 'array'
        AND coalesce(jsonb_typeof(NEW."requestedUserInfoClaims"), 'array') = 'array'
        AND OLD.scopes @> NEW.scopes
        AND coalesce(OLD.resources, '[]') @> coalesce(NEW.resources, '[]')
        AND coalesce(OLD."requestedUserInfoClaims", '[]') @> coalesce(NEW."requestedUserInfoClaims", '[]')) THEN
      RAISE EXCEPTION 'oauth consent rejected: no request fence' USING ERRCODE = 'P0001';
    END IF;
    -- Recorded by academy_oauth_consent_changed, after every row of the
    -- statement is locked: the record is never held while a consent row is
    -- still to be locked.
    RETURN NEW;
  END IF;

  BEGIN
    nonce := nullif(split_part(stamp, '/', 1), '');
    snap := split_part(stamp, '/', 2)::pg_snapshot;
  EXCEPTION WHEN data_exception THEN
    RAISE EXCEPTION 'oauth consent rejected: unreadable request fence' USING ERRCODE = 'P0001';
  END;
  IF nonce IS NULL OR snap IS NULL THEN
    RAISE EXCEPTION 'oauth consent rejected: unreadable request fence' USING ERRCODE = 'P0001';
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- No consent row is locked yet: serialize with a revocation of the pair.
    PERFORM academy_oauth_lock_pair(NEW."userId", NEW."clientId");
  END IF;
  INSERT INTO academy_oauth_pair_fence ("userId", "clientId")
  VALUES (NEW."userId", NEW."clientId") ON CONFLICT DO NOTHING;
  SELECT * INTO f FROM academy_oauth_pair_fence
   WHERE "userId" = NEW."userId" AND "clientId" = NEW."clientId" FOR NO KEY UPDATE;
  -- No own-change exemption here: a request writes the consent at most once.
  IF NOT FOUND OR NOT academy_oauth_change_seen(f.changed_xid, f.changed_cluster, snap) THEN
    RETURN NULL; -- stale request: the write does not happen
  END IF;
  IF changed THEN
    PERFORM academy_oauth_fence_bump(NEW."userId", NEW."clientId", nonce);
  END IF;
  RETURN NEW;
END $f$;
CREATE TRIGGER academy_oauth_consent_fence BEFORE INSERT OR UPDATE ON "oauthConsent"
FOR EACH ROW EXECUTE FUNCTION academy_oauth_consent_fence();

-- Records a change made by a writer without a stamp (a stamped write has
-- recorded its own already). Its name sorts before academy_oauth_consent_narrowed,
-- so the record is locked before the ledger.
CREATE FUNCTION academy_oauth_consent_changed()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM academy_oauth_pair_fence
                  WHERE "userId" = NEW."userId" AND "clientId" = NEW."clientId"
                    AND changed_xid = pg_current_xact_id()
                    -- another cluster's id may repeat this one: not our record
                    AND changed_cluster = (SELECT system_identifier FROM pg_control_system())) THEN
    PERFORM academy_oauth_fence_bump(NEW."userId", NEW."clientId");
  END IF;
  RETURN NULL;
END $f$;
CREATE TRIGGER academy_oauth_consent_changed AFTER UPDATE ON "oauthConsent"
FOR EACH ROW WHEN (NEW."userId" IS NOT NULL AND (
  NEW."referenceId" IS DISTINCT FROM OLD."referenceId"
  OR NEW.scopes IS DISTINCT FROM OLD.scopes
  OR NEW.resources IS DISTINCT FROM OLD.resources
  OR NEW."requestedUserInfoClaims" IS DISTINCT FROM OLD."requestedUserInfoClaims"))
EXECUTE FUNCTION academy_oauth_consent_changed();

CREATE OR REPLACE FUNCTION academy_oauth_consent_deleted()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  IF OLD."userId" IS NOT NULL THEN
    PERFORM academy_oauth_fence_bump(OLD."userId", OLD."clientId");
    PERFORM academy_oauth_revoke_pair(OLD."userId", OLD."clientId");
  END IF;
  RETURN NULL;
END $f$;

CREATE OR REPLACE FUNCTION academy_oauth_register_code()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
DECLARE v jsonb; u text; c text; s text; nonce text; snap pg_snapshot; f academy_oauth_pair_fence%ROWTYPE;
  fenced boolean;
BEGIN
  BEGIN
    v := NEW.value::jsonb;
    u := v ->> 'userId';
    c := v -> 'query' ->> 'client_id';
    s := v -> 'query' ->> 'scope';
    nonce := nullif(split_part(v ->> 'academy_fence', '/', 1), '');
    snap := split_part(v ->> 'academy_fence', '/', 2)::pg_snapshot;
  EXCEPTION WHEN data_exception OR program_limit_exceeded THEN
    -- replaces the parser error, whose CONTEXT quotes the value
    RAISE EXCEPTION 'oauth authorization code rejected: unreadable value' USING ERRCODE = 'P0001';
  END;
  IF u IS NULL OR c IS NULL OR s IS NULL OR nonce IS NULL OR snap IS NULL THEN
    RAISE EXCEPTION 'oauth authorization code rejected: incomplete value' USING ERRCODE = 'P0001';
  END IF;
  PERFORM academy_oauth_lock_pair(u, c, true);
  PERFORM 1 FROM "oauthConsent" WHERE "userId" = u AND "clientId" = c FOR SHARE;
  SELECT * INTO f FROM academy_oauth_pair_fence
   WHERE "userId" = u AND "clientId" = c FOR SHARE;
  fenced := FOUND;
  IF fenced AND NOT (coalesce(f.changed_by = nonce, false)
                     OR academy_oauth_change_seen(f.changed_xid, f.changed_cluster, snap)) THEN
    -- Stale: no row is stored; the provider answers its own server_error redirect.
    RETURN NULL;
  END IF;
  PERFORM academy_oauth_lock_consent(u, c, to_jsonb(array_remove(string_to_array(s, ' '), '')));
  IF NOT fenced THEN
    -- Every consented pair has a fence row; without one nothing can be proven.
    RAISE EXCEPTION 'oauth grant revoked' USING ERRCODE = 'P0001';
  END IF;
  INSERT INTO academy_oauth_grant (code_id, "userId", "clientId") VALUES (NEW.identifier, u, c);
  RETURN NEW;
END $f$;

-- Account deletion removes the learner's fence rows. Rows of a deleted client
-- stay: a client re-created under the same id inherits the history of every
-- pair that had a record.
CREATE FUNCTION academy_oauth_fence_user_deleted()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  DELETE FROM academy_oauth_pair_fence WHERE "userId" = OLD.id;
  RETURN NULL;
END $f$;
CREATE TRIGGER academy_oauth_fence_user_deleted AFTER DELETE ON "user"
FOR EACH ROW EXECUTE FUNCTION academy_oauth_fence_user_deleted();

REVOKE ALL ON academy_oauth_pair_fence FROM public, academy_readonly;
REVOKE ALL ON FUNCTION
  academy_oauth_lock_pair(text, text, boolean), academy_oauth_fence_bump(text, text, text),
  academy_oauth_change_seen(xid8, bigint, pg_snapshot), academy_oauth_consent_changed(),
  academy_oauth_consent_fence(), academy_oauth_fence_user_deleted()
FROM public;
  `);
}

export function down(pgm) {
  // Restores the three replaced #656 function bodies and drops everything new.
  pgm.sql(`
SET LOCAL lock_timeout = '5s';
-- DROP TRIGGER needs ACCESS EXCLUSIVE: taken at once, never upgraded to.
LOCK TABLE "user" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE "oauthConsent" IN ACCESS EXCLUSIVE MODE;
DROP TRIGGER academy_oauth_consent_fence ON "oauthConsent";
DROP TRIGGER academy_oauth_consent_changed ON "oauthConsent";
DROP TRIGGER academy_oauth_fence_user_deleted ON "user";

CREATE OR REPLACE FUNCTION academy_oauth_lock_consent(p_user text, p_client text, p_scopes jsonb)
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

CREATE OR REPLACE FUNCTION academy_oauth_register_code()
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

CREATE OR REPLACE FUNCTION academy_oauth_consent_deleted()
RETURNS trigger LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
BEGIN
  IF OLD."userId" IS NOT NULL THEN
    PERFORM academy_oauth_revoke_pair(OLD."userId", OLD."clientId");
  END IF;
  RETURN NULL;
END $f$;

DROP FUNCTION academy_oauth_consent_fence(), academy_oauth_consent_changed(),
  academy_oauth_fence_user_deleted(), academy_oauth_lock_pair(text, text, boolean),
  academy_oauth_change_seen(xid8, bigint, pg_snapshot), academy_oauth_fence_bump(text, text, text);
DROP TABLE academy_oauth_pair_fence;
ALTER TABLE "oauthConsent" DROP COLUMN "academyFence";
  `);
}
