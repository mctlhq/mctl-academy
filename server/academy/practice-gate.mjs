/**
 * The check that keeps a practice scope away from an account or client that is not the pilot's (issue #746). It runs in
 * front of the OAuth provider, on the two requests that can put such a scope into a grant:
 *
 *   GET  /oauth2/authorize   `scope` and `client_id` in the query
 *   POST /oauth2/consent     `oauth_query` in the JSON body: the signed query of the authorize request
 *
 * A request that names no practice scope is not looked at. A refusal to ALLOW is a 400 `invalid_scope`, like the
 * `invalid_target` of the resource plugin; a DENY always goes through (declining must never fail). An authorize with
 * no signed-in session goes on to the sign-in page and is judged when it returns. Anything that cannot be read is a
 * refusal, not a pass. Without the latch the provider itself refuses these scopes, so this is built only with it.
 */
import { MCP_AUTH_INVARIANTS } from "./mcp-auth.mjs";

const PRACTICE = new Set(MCP_AUTH_INVARIANTS.practiceScopes);
const WRITE = "academy:practice.write";

const refusal = () =>
  Response.json(
    {
      error: "invalid_scope",
      error_description: "Practice access is not available for this account or app.",
    },
    { status: 400, headers: { "Cache-Control": "no-store" } },
  );

/**
 * @param {object} deps
 * @param {(headers: Headers) => Promise<{ id?: string, githubLogin?: string | null } | null>} deps.getUser the signed-in user
 * @param {ReturnType<typeof import("./practice-eligibility.mjs").readPracticeEligibility>} deps.eligibility
 * @param {() => Date} [deps.now]
 * @returns {(request: Request, rel: string) => Promise<Response | null>} a refusal, or null to go on
 */
export function createPracticeScopeGate({ getUser, eligibility, now = () => new Date() }) {
  return async (request, rel) => {
    const authorize = request.method === "GET" && rel === "/oauth2/authorize";
    const consent = request.method === "POST" && rel === "/oauth2/consent";
    if (!authorize && !consent) return null;

    /** @type {URLSearchParams} */
    let params;
    if (authorize) {
      params = new URL(request.url).searchParams;
    } else {
      /** @type {any} */
      let body;
      try {
        body = await request.clone().json();
      } catch {
        return null; // not a decision the provider can read either: it refuses it itself, with nothing granted
      }
      if (body?.accept === false) return null;
      if (typeof body?.oauth_query !== "string") return null;
      params = new URLSearchParams(body.oauth_query);
    }
    const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
    const practice = scopes.filter((s) => PRACTICE.has(s));
    if (practice.length === 0) return null;

    const user = await getUser(request.headers).catch(() => null);
    if (!user) return authorize ? null : refusal();
    const t = now();
    const ok =
      eligibility.pairEligible(user, params.get("client_id") ?? undefined) &&
      eligibility.mayRead(t) &&
      (!practice.includes(WRITE) || eligibility.mayWrite(t));
    return ok ? null : refusal();
  };
}
