/**
 * Bounded lifecycle of the OAuth grant ledger and token tables (issue #669,
 * child of #637 / epic #634 G1b-B6). Adds a sweep that deletes dead ledger,
 * code, refresh and access rows without ever waiting on a lock. Operator rules:
 * docs/mcp-oauth-request-fence.md, "Ledger lifecycle".
 *
 * Provider facts this relies on (@better-auth/oauth-provider 1.7.29,
 * dist/authorize-BNRNu0Vn.mjs unless named otherwise; re-verify on an upgrade):
 * - a refresh token is rejected as expired (:2501) before the reuse check (:2524),
 *   so a refresh row expired past the grace has nothing left to detect;
 * - invalidateRefreshFamily (:1795-1826) deletes a pair's refresh rows and their
 *   access rows; called at :2538;
 * - rotation marks the old row revoked and inserts a new one in separate calls
 *   (:1872-1894); the new row's expiresAt is iat + refreshTokenExpiresIn (:1845-1847);
 * - codeExpiresIn defaults to 600 s (:7367, :8932); refreshTokenReuseInterval to 0 (:7371);
 * - the code is consumed at :2398, apart from the token inserts;
 * - better-auth dist/db/internal-adapter.mjs: the throttled sweep of expired
 *   verification rows (:19, :835-850); consumeVerificationValue (:881+) treats
 *   an expired row as invalid.
 *
 * The sweep never waits: parent rows NOWAIT, the pair's advisory key (the one
 * academy_oauth_lock_pair takes) with pg_try_advisory_xact_lock, every row
 * FOR UPDATE SKIP LOCKED, in the documented order (user, client, pair lock,
 * ledger, refresh, access, code). It deletes only rows it has locked, and the
 * NOT EXISTS guards keep every row that something still names. No function of
 * the fence or the revocation is changed.
 *
 * The functions are created whatever ACADEMY_MCP_AUTH says. The three
 * CREATE INDEX statements take a SHARE lock on the token tables and the ledger;
 * lock_timeout (5 s) makes the migration fail rather than queue writers. SET
 * LOCAL lasts to the end of the transaction (which with singleTransaction spans
 * every pending migration), so it is reset at the end. No row is read, changed
 * or rewritten. down() drops exactly these objects; later images must keep this
 * file (docs/mcp-oauth-request-fence.md, rollback).
 */
export const shorthands = undefined;

export function up(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';

CREATE INDEX "oauthAccessToken_expiresAt_idx"  ON "oauthAccessToken"  ("expiresAt");
CREATE INDEX "oauthRefreshToken_expiresAt_idx" ON "oauthRefreshToken" ("expiresAt");
CREATE INDEX academy_oauth_grant_createdAt_idx ON academy_oauth_grant ("createdAt");

-- Candidate pairs, bounded; takes no lock. Every arm is grouped by pair BEFORE its
-- LIMIT, so p_limit counts pairs: one pair with a deep backlog cannot fill an arm
-- and hide the others. Oldest first; the scan is bounded in time by the caller's
-- statement_timeout.
CREATE FUNCTION academy_oauth_sweep_candidates(p_grant_min_age interval, p_token_grace interval, p_limit int)
RETURNS TABLE (user_id text, client_id text)
LANGUAGE sql STABLE SET search_path = public, pg_temp AS $f$
  SELECT c.u, c.c FROM (
    (SELECT "userId" AS u, "clientId" AS c, min("expiresAt") AS k FROM "oauthAccessToken"
      WHERE "userId" IS NOT NULL AND "expiresAt" < now() - p_token_grace
      GROUP BY "userId", "clientId" ORDER BY min("expiresAt") LIMIT p_limit)
    UNION ALL
    (SELECT "userId", "clientId", min("expiresAt") FROM "oauthRefreshToken"
      WHERE "userId" IS NOT NULL AND "expiresAt" < now() - p_token_grace
      GROUP BY "userId", "clientId" ORDER BY min("expiresAt") LIMIT p_limit)
    UNION ALL
    (SELECT g."userId", g."clientId", min(g."createdAt") FROM academy_oauth_grant g
      WHERE g."createdAt" < now() - p_grant_min_age
        AND NOT EXISTS (SELECT 1 FROM "oauthRefreshToken" r
                         WHERE r."authorizationCodeId" = g.code_id AND r."expiresAt" >= now() - p_token_grace)
        AND NOT EXISTS (SELECT 1 FROM "oauthAccessToken" a
                         WHERE a."authorizationCodeId" = g.code_id AND a."expiresAt" >= now() - p_token_grace)
        AND NOT EXISTS (SELECT 1 FROM "verification" v
                         WHERE v.identifier = g.code_id AND v."expiresAt" >= now() - p_token_grace)
      GROUP BY g."userId", g."clientId" ORDER BY min(g."createdAt") LIMIT p_limit)
  ) c
  GROUP BY c.u, c.c ORDER BY min(c.k) LIMIT p_limit
$f$;

-- One pair; the caller runs it in its own transaction.
CREATE FUNCTION academy_oauth_sweep_pair(p_user text, p_client text,
  p_grant_min_age interval, p_token_grace interval, p_row_limit int)
RETURNS TABLE (outcome text, access_deleted int, refresh_deleted int, grants_deleted int)
LANGUAGE plpgsql SET search_path = public, pg_temp AS $f$
DECLARE
  v_grants text[]; v_refresh text[]; v_access text[]; v_code_ids text[];
  n_access int := 0; n_refresh int := 0; n_grants int := 0;
BEGIN
  IF p_grant_min_age IS NULL OR p_grant_min_age < interval '1 hour'
     OR p_token_grace IS NULL OR p_token_grace < interval '0'
     OR p_row_limit IS NULL OR p_row_limit < 1 OR p_row_limit > 10000 THEN
    RAISE EXCEPTION 'academy_oauth_sweep_pair: argument out of range' USING ERRCODE = '22023';
  END IF;

  -- 1-2. Parents, without waiting (55P03 propagates; the caller counts it busy).
  PERFORM 1 FROM "user" WHERE id = p_user FOR KEY SHARE NOWAIT;
  IF NOT FOUND THEN RETURN QUERY SELECT 'gone'::text, 0, 0, 0; RETURN; END IF;
  PERFORM 1 FROM "oauthClient" WHERE "clientId" = p_client FOR KEY SHARE NOWAIT;
  IF NOT FOUND THEN RETURN QUERY SELECT 'gone'::text, 0, 0, 0; RETURN; END IF;

  -- 3. The pair's advisory key, exactly as academy_oauth_lock_pair derives it.
  IF NOT pg_try_advisory_xact_lock(1755400000, hashtext(p_user || chr(1) || p_client)) THEN
    RETURN QUERY SELECT 'busy'::text, 0, 0, 0; RETURN;
  END IF;

  -- 4. Ledger rows past the minimum age with no live token naming them.
  SELECT array_agg(s.code_id) INTO v_grants FROM (
    SELECT g.code_id FROM academy_oauth_grant g
     WHERE g."userId" = p_user AND g."clientId" = p_client
       AND g."createdAt" < now() - p_grant_min_age
       AND NOT EXISTS (SELECT 1 FROM "oauthRefreshToken" r
                        WHERE r."authorizationCodeId" = g.code_id AND r."expiresAt" >= now() - p_token_grace)
       AND NOT EXISTS (SELECT 1 FROM "oauthAccessToken" a
                        WHERE a."authorizationCodeId" = g.code_id AND a."expiresAt" >= now() - p_token_grace)
     ORDER BY g."createdAt" LIMIT p_row_limit
       FOR UPDATE OF g SKIP LOCKED) s;

  -- 5. Refresh rows expired past the grace.
  SELECT array_agg(s.id) INTO v_refresh FROM (
    SELECT r.id FROM "oauthRefreshToken" r
     WHERE r."userId" = p_user AND r."clientId" = p_client
       AND r."expiresAt" < now() - p_token_grace
     ORDER BY r."expiresAt" LIMIT p_row_limit
       FOR UPDATE OF r SKIP LOCKED) s;

  -- 6. Access rows expired past the grace.
  SELECT array_agg(s.id) INTO v_access FROM (
    SELECT a.id FROM "oauthAccessToken" a
     WHERE a."userId" = p_user AND a."clientId" = p_client
       AND a."expiresAt" < now() - p_token_grace
     ORDER BY a."expiresAt" LIMIT p_row_limit
       FOR UPDATE OF a SKIP LOCKED) s;

  -- 7. Expired code rows of the locked ledger rows.
  IF v_grants IS NOT NULL THEN
    SELECT array_agg(s.id) INTO v_code_ids FROM (
      SELECT v.id FROM "verification" v
       WHERE v.identifier = ANY (v_grants) AND v."expiresAt" < now() - p_token_grace
       ORDER BY v.id LIMIT p_row_limit
         FOR UPDATE OF v SKIP LOCKED) s;
  END IF;

  -- 8. Access rows (no refresh cascade has to wait for them later).
  IF v_access IS NOT NULL THEN
    DELETE FROM "oauthAccessToken" WHERE id = ANY (v_access);
    GET DIAGNOSTICS n_access = ROW_COUNT;
  END IF;

  -- 9. Refresh rows that no access row references any more.
  IF v_refresh IS NOT NULL THEN
    DELETE FROM "oauthRefreshToken" r WHERE r.id = ANY (v_refresh)
       AND NOT EXISTS (SELECT 1 FROM "oauthAccessToken" a WHERE a."refreshId" = r.id);
    GET DIAGNOSTICS n_refresh = ROW_COUNT;
  END IF;

  -- 10. Ledger rows nothing names; the AFTER DELETE trigger removes the code
  --     row, which this function has locked itself.
  IF v_grants IS NOT NULL THEN
    DELETE FROM academy_oauth_grant g WHERE g.code_id = ANY (v_grants)
       AND NOT EXISTS (SELECT 1 FROM "oauthRefreshToken" r WHERE r."authorizationCodeId" = g.code_id)
       AND NOT EXISTS (SELECT 1 FROM "oauthAccessToken" a WHERE a."authorizationCodeId" = g.code_id)
       AND NOT EXISTS (SELECT 1 FROM "verification" v
                        WHERE v.identifier = g.code_id
                          AND (v."expiresAt" >= now() - p_token_grace
                               OR v.id <> ALL (COALESCE(v_code_ids, ARRAY[]::text[]))));
    GET DIAGNOSTICS n_grants = ROW_COUNT;
  END IF;

  RETURN QUERY SELECT 'swept'::text, n_access, n_refresh, n_grants;
END $f$;

REVOKE ALL ON FUNCTION academy_oauth_sweep_candidates(interval, interval, int) FROM public;
REVOKE ALL ON FUNCTION academy_oauth_sweep_pair(text, text, interval, interval, int) FROM public;

RESET lock_timeout;
`);
}

export function down(pgm) {
  pgm.sql(`
SET LOCAL lock_timeout = '5s';
DROP FUNCTION IF EXISTS academy_oauth_sweep_pair(text, text, interval, interval, int);
DROP FUNCTION IF EXISTS academy_oauth_sweep_candidates(interval, interval, int);
DROP INDEX IF EXISTS academy_oauth_grant_createdAt_idx;
DROP INDEX IF EXISTS "oauthRefreshToken_expiresAt_idx";
DROP INDEX IF EXISTS "oauthAccessToken_expiresAt_idx";
RESET lock_timeout;
`);
}
