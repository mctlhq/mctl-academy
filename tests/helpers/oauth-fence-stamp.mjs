// SQL expression for a current request stamp, for raw fixture writes that stand
// in for the provider's own fenced consent writes.
export const FENCE_SQL = `'fixture-' || gen_random_uuid() || '/' || pg_current_snapshot()::text`;
