/**
 * The one read of GET /api/sign-in-options for the whole page load (issue #709, A6).
 *
 * The nav asks for it on every page load (the optional ZITADEL button, connected apps), and the signed-in
 * practice screen needs the same answer to learn whether the web practice sessions are on. Both go through
 * here, so the practice screen adds no request of its own: a read already in flight is joined, and a body
 * already received during this page load is reused. A failed read is never remembered, so a retry asks again.
 * A manual retry (`replace`) does not join a read that is still in flight: that read may be the one that hangs.
 *
 * The request is exactly the one the nav always sent (`fetch("/api/sign-in-options")`, no options).
 */
export type SignInOptionsRead = { ok: true; body: Record<string, unknown> } | { ok: false };

let inflight: Promise<SignInOptionsRead> | null = null;
/** The last body received during this page load. */
let received: Record<string, unknown> | null = null;

async function fetchOptions(): Promise<SignInOptionsRead> {
  try {
    const res = await fetch("/api/sign-in-options");
    if (!res.ok) return { ok: false };
    const body: unknown = await res.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) return { ok: false };
    received = body as Record<string, unknown>;
    return { ok: true, body: received };
  } catch {
    return { ok: false };
  }
}

/**
 * Reads the options. A read already in flight is joined. With `reuse`, a body received earlier in this page
 * load answers without a request; without it a fresh request is made (the nav, a manual retry). With `replace`
 * a read in flight is left to finish on its own and a new request is made.
 */
export function readSignInOptions({
  reuse = false,
  replace = false,
}: { reuse?: boolean; replace?: boolean } = {}): Promise<SignInOptionsRead> {
  if (inflight && !replace) return inflight;
  if (reuse && received) return Promise.resolve({ ok: true, body: received });
  const read = fetchOptions();
  inflight = read;
  void read.finally(() => {
    if (inflight === read) inflight = null;
  });
  return read;
}

/**
 * The body received earlier in this page load, or null. A synchronous look for a first paint that must not
 * flash a loading state when the nav has already read the options; it never starts a request.
 */
export function peekSignInOptions(): Record<string, unknown> | null {
  return received;
}

/** Forgets what this page load has read. Tests own this. */
export function resetSignInOptions(): void {
  inflight = null;
  received = null;
}
