import { originAllowed } from "./origin.mjs";

/**
 * Reject state-changing browser requests from a different origin.
 *
 * The API is same-origin and does not enable CORS. SameSite cookies are the
 * primary protection; this check supplies defence in depth for browsers that
 * send Origin or Fetch Metadata headers. Non-browser clients without either
 * header remain supported for scripted API testing.
 *
 * The reference is PUBLIC_BASE_URL (normalised). When it is unset only
 * loopback origins are accepted: the Host header is attacker-controllable
 * (DNS rebinding) and is never used. Set PUBLIC_BASE_URL on non-loopback hosts.
 */
export function requireSameOrigin(c, next) {
  const origin = c.req.header("origin");
  const fetchSite = c.req.header("sec-fetch-site");

  if (
    fetchSite === "cross-site" ||
    (origin !== undefined && !originAllowed(origin, process.env.PUBLIC_BASE_URL))
  ) {
    return c.json({ error: "Cross-origin request rejected." }, 403);
  }

  return next();
}
