// A pooled client held across statements (issue #707, proposal A4, slice 1f follow-up).
//
// pg-pool removes its own 'error' listener from a client when it is checked out, and pg emits 'error' on a
// client whose backend ends while no query is in flight (a database restart or failover, pg_terminate_backend,
// an idle-in-transaction timeout). A lent client with no listener turns that into an uncaught exception: the
// pod dies instead of failing one request. Every code path that holds a client across statements goes through
// this helper, which keeps the first client error, so that the next statement fails on the dead connection and
// is rejected like any lost connection.

/**
 * Runs `fn(client)` on a client lent by `pool` and gives the client back.
 *
 * - An 'error' listener is attached for the whole of `fn` (when the client is an emitter) and keeps the first
 *   error the client raises.
 * - The listener is removed BEFORE the release: pg-pool puts its own idle listener back on release, and two
 *   listeners would hide a real idle error from the pool's own handling.
 * - The release carries `failure ?? clientError`: a client that `fn` failed on, or that raised an error, is
 *   destroyed, not reused. A successful `fn` on a client that never raised an error releases it normally.
 *
 * The result of `fn` is returned and its exception is rethrown unchanged.
 *
 * @template T
 * @param {{ connect: () => Promise<any> }} pool
 * @param {(client: any) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withPoolClient(pool, fn) {
  const client = await pool.connect();
  /** @type {unknown} */
  let failure;
  /** @type {unknown} */
  let clientError;
  const onClientError = (/** @type {unknown} */ e) => {
    clientError ??= e;
  };
  const listening = typeof client.on === "function";
  if (listening) client.on("error", onClientError);
  try {
    return await fn(client);
  } catch (err) {
    failure = err;
    throw err;
  } finally {
    // Before the release: pg-pool puts its own idle listener back on release.
    if (listening) client.removeListener("error", onClientError);
    client.release(/** @type {any} */ (failure ?? clientError));
  }
}
