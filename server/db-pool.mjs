/**
 * Connection budget of one process. server/db.mjs and server/auth.mjs each own
 * a pg.Pool on the same database role, and that role has a connection limit
 * (CNPG `connectionLimit` in mctl-gitops). Left at pg's default of 10 each,
 * a burst of parallel requests opens more connections than the role allows and
 * Postgres refuses them ("too many connections for role"), which surfaced as
 * 500 and progress_unavailable on /mcp/me.
 *
 * Bounded pools queue instead. The role limit has to leave room above
 * `app + auth` for the second pod of a rolling update, the boot-time migration
 * client and the operator Jobs.
 *
 * The connection timeout turns an exhausted pool into an error rather than a
 * request that waits forever.
 */
export const DB_POOL = Object.freeze({ app: 6, auth: 4, connectionTimeoutMillis: 5000 });
