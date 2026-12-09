/**
 * The check that keeps a practice scope away from an account or client that is not the pilot's (issue #746). It runs in
 * front of the OAuth provider, on the two requests that can put such a scope into a grant:
 *
 *   GET  /oauth2/authorize   `scope` and `client_id` in the query
 *   POST /oauth2/consent     `oauth_query` in the JSON body: the signed query of the authorize request
 *
 * A request that names no practice scope is not looked at. A refusal to ALLOW is a 400 `invalid_scope`, like the
 * `invalid_target` of the resource plugin; a DENY always goes through (declining must never fail). An authorize with
 * no signed-in session goes on to the sign-in page; the consent accept that follows is judged. Anything that cannot be
 * read is a refusal, not a pass, and so is a repeated `scope` or `client_id`, which the provider might read differently
 * from this check. Without the latch the provider itself refuses these scopes, so this is built only with it.
 *
 * Who is the pilot pair, and when, comes from server/academy/pilot-config.mjs: the signed-in user's id and the
 * request's `client_id`, compared exactly, inside the window, with the client's host allowed at this instant. A read
 * scope also needs the read flag; the write scope also needs the write flag and W reached.
 *
 * It decides who may be GIVEN a practice scope. A consent given earlier keeps issuing codes on the sign-in callback and
 * continue paths, which this check does not see, so the window (and the pair) are enforced again where the practice
 * tools check access, on every call: the grant alone never reads anything.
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
 * @param {(headers: Headers) => Promise<{ id?: string } | null>} deps.getUser the signed-in user
 * @param {ReturnType<typeof import("./pilot-config.mjs").readPilotConfig>} deps.pilot
 * @param {{ read: boolean, write: boolean }} deps.flags ACADEMY_MCP_SESSION_READ (with its mounts) and
 *   ACADEMY_MCP_SESSION_WRITE, each exactly `on`
 * @param {() => Date} [deps.now] read on every request
 * @returns {(request: Request, rel: string) => Promise<Response | null>} a refusal, or null to go on
 */
export function createPracticeScopeGate({ getUser, pilot, flags, now = () => new Date() }) {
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
    if (params.getAll("scope").length > 1 || params.getAll("client_id").length > 1) return refusal();
    const scopes = (params.get("scope") ?? "").split(/\s+/).filter(Boolean);
    const practice = scopes.filter((s) => PRACTICE.has(s));
    if (practice.length === 0) return null;

    const user = await getUser(request.headers).catch(() => null);
    if (!user) return authorize ? null : refusal();
    const t = now();
    const ok =
      flags.read === true &&
      pilot.isPilotPair({ userId: user.id, clientId: params.get("client_id") ?? undefined }, t) &&
      (!practice.includes(WRITE) || (flags.write === true && pilot.writeOpen(t)));
    return ok ? null : refusal();
  };
}

/**
 * The gate's flags, from the environment (design.md "Deploy-time values", read and write phase). Each switch counts
 * only as the exact value `on`: `ON`, ` on`, `on ` or unset is off, never a default.
 *
 *   read   ACADEMY_MCP_SESSION_READ, with the latch (ACADEMY_PRACTICE_SCOPES), ACADEMY_MCP_AUTH (the personal MCP
 *          mount exists only with it) and ACADEMY_SESSIONS (the session service exists only with it)
 *   write  the read phase's flags, and ACADEMY_MCP_SESSION_WRITE
 *
 * @param {Record<string, string | undefined>} env
 * @returns {{ read: boolean, write: boolean }}
 */
export function practiceFlagsFromEnv(env) {
  const read =
    env.ACADEMY_MCP_AUTH === "on" &&
    env.ACADEMY_PRACTICE_SCOPES === "on" &&
    env.ACADEMY_SESSIONS === "on" &&
    env.ACADEMY_MCP_SESSION_READ === "on";
  return { read, write: read && env.ACADEMY_MCP_SESSION_WRITE === "on" };
}
