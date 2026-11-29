export const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Whether a browser Origin may call the adapter. With a configured base URL
 * only its origin is accepted (normalised, so a trailing slash or path in
 * PUBLIC_BASE_URL does not reject same-origin POSTs). Without one the request
 * URL is NOT a usable reference: it is built from the Host header, which a
 * DNS-rebinding page controls together with Origin. Local use therefore
 * accepts loopback origins only.
 *
 * @param {string} origin
 * @param {string | undefined} configured
 */
export function originAllowed(origin, configured) {
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.origin !== origin) return false;
  if (configured) {
    try {
      return origin === new URL(configured).origin;
    } catch {
      return false;
    }
  }
  return (parsed.protocol === "http:" || parsed.protocol === "https:") && LOOPBACK_HOSTS.has(parsed.hostname);
}
