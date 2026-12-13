/**
 * The check that keeps a practice scope away from an account or client that is not the pilot's (issue #746,
 * Amendment 3 of A4). One better-auth before-hook, matched on the endpoint path the router resolved (`ctx.path`, so
 * no spelling of the URL routes around it), runs at the four points where a practice scope can enter a grant or a
 * token:
 *
 *   /oauth2/authorize   GET query, POST form, and every internal re-run of it (after the consent page, after
 *                       /oauth2/continue, and after a sign-in, where the provider resumes the authorization)
 *   /oauth2/consent     the signed query in `oauth_query`, narrowed by the body's `scope` when it is given
 *   /oauth2/token       authorization_code: the scopes stored with the code; refresh_token: the refresh token's
 *                       stored scopes, narrowed by the body's `scope` when it is given
 *
 * Consent continuation has two endpoints. /oauth2/consent writes the consent row before it re-runs authorize, so it
 * is judged on its own. /oauth2/continue writes nothing: every branch of it (postLogin, selected, created) only
 * re-dispatches /oauth2/authorize with the stored query, and that re-run is judged by the authorize point above. A
 * hook of its own there could never be the one that refuses, so it has none; its T5 control is skipping the check
 * on that re-run.
 *
 * Each point reads the scopes the provider will actually use, and the user and client the provider will bind them
 * to: the session's user and the request's `client_id` before a code exists, the code's or the refresh token's own
 * user and client after. A request that carries no practice scope goes on unchanged. One that carries a practice
 * scope goes on only for the pilot pair of server/academy/pilot-config.mjs inside its window, with the read flag,
 * and for `academy:practice.write` with the write flag and W reached; this holds also when an existing consent
 * already covers the scope, so a consent given inside the window issues nothing after it.
 *
 * A refusal is `invalid_scope` and writes nothing: no consent row, no code, no token. At authorize and consent it is
 * the RFC 6749 section 4.1.2.1 redirect to the client's redirect_uri when the provider would accept that URI for the
 * client (registered, or for a client that is not `web` a loopback URI that differs only in its port, RFC 8252
 * section 7.3), and a 400 otherwise; at the token endpoint it is a 400 (RFC 6749 section 5.2). A failed refresh fails
 * as a whole: the host keeps no progress read either until it asks without the practice scopes (R14, accepted).
 * Declining on the consent page always goes through.
 *
 * An authorize that names no `scope`, or one that is empty or only whitespace (`scope=`, `scope=%20`), is given the
 * baseline (MCP_AUTH_INVARIANTS.scopes) before the provider sees it. Without that the provider would fall back to the
 * client's registered scopes, and a client discovered by CIMD under the latch is registered with the practice scopes
 * too. Provider 1.7.29 falls back only on a missing `scope` (an empty one becomes `[]`), but nothing here relies on
 * that: an empty scope is one the provider is free to read as "none given".
 *
 * For the same reason the consent and token points never judge an empty scope list as "nothing asked for". An empty
 * narrowing (the consent body's or the refresh body's `scope`) narrows nothing, so the scopes it would narrow are
 * judged; an empty stored scope (the signed query's, the code's, the refresh token's) is judged as the scopes the
 * provider would fall back to: the client's registered scopes, else the provider's own, else every practice scope.
 *
 * The consent-request fallback (R16, ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK exactly `on`): for the pilot pair only, an
 * authorize gains `academy:practice.read` inside the window, and `academy:practice.write` with it once the write phase
 * is effective, so one consent page names both and the learner allows once (amended 2026-12-12). It is applied
 * before the provider decides whether consent is needed, so the consent page names what is added; it is not applied
 * to the re-run that follows the consent page, where the learner has just decided on the scopes shown, nor to a
 * prompt=none request, which is no consent request.
 *
 * Anything that cannot be read is a refusal, never a pass: a session lookup that throws on a request for a practice
 * scope, a repeated `scope` or `client_id` (which the provider might read differently from this check), a stored row
 * that cannot be looked up.
 * A signed-out authorize goes on to the sign-in page; the re-run after the sign-in is judged with that session. A
 * code or refresh token that does not exist goes on, because the provider refuses it as `invalid_grant` itself.
 *
 * Every refusal writes one `practice_scope_refused` line through emitLog (runtime-report.mjs and its fixed keys): the
 * point (`path`), why (`code`, one of REFUSAL_REASONS), how it was answered (`outcome`: `redirect`, `bad_request`, or
 * `unavailable` for the token endpoint's 503), the practice scopes judged (`scopes`, only names of the fixed practice
 * set) and the client as oauth_token_refused describes it (a known public id, `dcr`, or a kind and a length). Never a
 * user id, a session, a code, a token or a redirect URI.
 *
 * Built only with the latch (ACADEMY_PRACTICE_SCOPES): without it the provider itself knows no practice scope.
 */
import { createHash } from "node:crypto";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { MCP_AUTH_INVARIANTS } from "./mcp-auth.mjs";
import { emitLog } from "./runtime-report.mjs";
import { describeClientId } from "./token-refusal-log.mjs";

export const PRACTICE_SCOPE_PLUGIN_ID = "academy-practice-scope";
export const PRACTICE_GATE_PATHS = Object.freeze(["/oauth2/authorize", "/oauth2/consent", "/oauth2/token"]);

const PRACTICE = new Set(MCP_AUTH_INVARIANTS.practiceScopes);
export const READ_SCOPE = "academy:practice.read";
export const WRITE_SCOPE = "academy:practice.write";
const REFUSAL = "Practice access is not available for this account or app.";
const NO_STORE = { "Cache-Control": "no-store" };

/** The provider's own storage of codes and refresh tokens (storeTokens: "hashed"): SHA-256, base64url, unpadded. */
export const storedTokenId = (/** @type {string} */ value) =>
  createHash("sha256").update(value).digest("base64url");

/** @param {unknown} value @returns {string[]} */
const splitScopes = (value) => (typeof value === "string" ? value.split(/\s+/).filter(Boolean) : []);

/**
 * Why a refusal was made, as its log line says (`code`):
 *
 *   read_off            the read phase is not in effect (a flag, the latch or the question list)
 *   pilot_invalid       the pilot values are missing or invalid (their boot lines say which), so no pair exists
 *   outside_window      the pilot window is not open at this instant
 *   not_pilot           the user and client are not the pilot pair (or the client's origin is not yet allowed)
 *   write_off           `academy:practice.write` without the write flag or before W
 *   ambiguous_request   a repeated `scope` or `client_id`, or a `scope` that is not a string
 *   session_unreadable  the signed-in session could not be read
 *   signed_out          a consent with no signed-in user
 *   client_unreadable   the client's registered scopes could not be read
 *   store_unreadable    the code or refresh token could not be read (the token endpoint's 503)
 */
export const REFUSAL_REASONS = Object.freeze([
  "read_off",
  "pilot_invalid",
  "outside_window",
  "not_pilot",
  "write_off",
  "ambiguous_request",
  "session_unreadable",
  "signed_out",
  "client_unreadable",
  "store_unreadable",
]);

/**
 * Why scopes may not be granted or used by this user and client at this instant, or null when they may. Pure.
 *
 * @param {{ scopes: string[], userId?: unknown, clientId?: unknown }} request
 * @param {{ pilot: ReturnType<typeof import("./pilot-config.mjs").readPilotConfig>,
 *           flags: { read: boolean, write: boolean }, now: Date }} deps
 * @returns {"read_off" | "pilot_invalid" | "outside_window" | "not_pilot" | "write_off" | null}
 */
export function practiceRefusalReason({ scopes, userId, clientId }, { pilot, flags, now }) {
  const practice = scopes.filter((s) => PRACTICE.has(s));
  if (practice.length === 0) return null;
  if (flags.read !== true) return "read_off";
  if (pilot.valid === false) return "pilot_invalid";
  if (!pilot.isPilotPair({ userId, clientId }, now)) {
    return typeof pilot.inWindow === "function" && !pilot.inWindow(now) ? "outside_window" : "not_pilot";
  }
  if (practice.includes(WRITE_SCOPE) && !(flags.write === true && pilot.writeOpen(now))) return "write_off";
  return null;
}

/**
 * Whether scopes may be granted or used by this user and client at this instant. Pure.
 *
 * @param {{ scopes: string[], userId?: unknown, clientId?: unknown }} request
 * @param {Parameters<typeof practiceRefusalReason>[1]} deps
 */
export function allowsPracticeScopes(request, deps) {
  return practiceRefusalReason(request, deps) === null;
}

/** The `clientId` of a refusal whose client could not be read: logged as `unknown`, never as `absent`. */
export const UNKNOWN_CLIENT = Symbol("unknown client");

/**
 * The log entry of one refusal. Only fixed vocabularies and the client as oauth_token_refused describes it, or
 * `unknown` when the refusal could not read which client it was (UNKNOWN_CLIENT).
 * @param {{ path: string, reason: string, outcome: "redirect" | "bad_request" | "unavailable",
 *           scopes?: string[] | null, clientId?: unknown }} refusal
 */
export function refusalEntry({ path, reason, outcome, scopes, clientId }) {
  /** @type {Record<string, unknown>} */
  const entry = {
    level: "warn",
    msg: "practice_scope_refused",
    path: PRACTICE_GATE_PATHS.includes(path) ? path : "other",
    code: REFUSAL_REASONS.includes(reason) ? reason : "other",
    outcome,
    client: clientId === UNKNOWN_CLIENT ? "unknown" : describeClientId(clientId),
  };
  if (Array.isArray(scopes)) entry.scopes = [...new Set(scopes.filter((s) => PRACTICE.has(s)))].sort();
  return entry;
}

/**
 * The scopes the consent-request fallback adds (R16), in order. Pure.
 *
 * @param {{ scopes: string[], userId?: unknown, clientId?: unknown }} request
 * @param {{ pilot: ReturnType<typeof import("./pilot-config.mjs").readPilotConfig>,
 *           flags: { read: boolean, write: boolean }, fallback: boolean, now: Date }} deps
 * @returns {string[]}
 */
export function fallbackScopes({ scopes, userId, clientId }, { pilot, flags, fallback, now }) {
  if (fallback !== true || flags.read !== true || !pilot.isPilotPair({ userId, clientId }, now)) return [];
  const added = [];
  if (!scopes.includes(READ_SCOPE)) added.push(READ_SCOPE);
  if (!scopes.includes(WRITE_SCOPE) && flags.write === true && pilot.writeOpen(now)) added.push(WRITE_SCOPE);
  return added;
}

/**
 * The URI without its port when it is an http loopback URI, else undefined: the provider's own rule for native
 * clients (oauth-provider stripLoopbackRedirectPort, which is not exported), compared on the raw string as it does.
 * @param {string} uri
 */
function loopbackWithoutPort(uri) {
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return undefined;
  }
  const host = parsed.hostname;
  const loopback = host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (parsed.protocol !== "http:" || !loopback) return undefined;
  const separator = uri.indexOf("://");
  if (separator < 0) return undefined;
  const authorityStart = separator + 3;
  const offset = uri.slice(authorityStart).search(/[/?#]/);
  const authorityEnd = offset >= 0 ? authorityStart + offset : uri.length;
  const authority = uri.slice(authorityStart, authorityEnd);
  const bracket = authority.indexOf("]");
  const portStart = authority.startsWith("[")
    ? authority[bracket + 1] === ":"
      ? bracket + 1
      : -1
    : authority.lastIndexOf(":");
  if (portStart < 0) return uri;
  if (!/^\d*$/.test(authority.slice(portStart + 1))) return undefined;
  return `${uri.slice(0, authorityStart + portStart)}${uri.slice(authorityEnd)}`;
}

/**
 * Whether the provider would accept `requested` for a client with these registered URIs (findRegisteredRedirectUri):
 * an exact match, or for a client that is not `web` an http loopback URI that differs only in its port.
 * @param {string[]} registered @param {string} requested @param {boolean} isWebClient
 */
export function matchesRegisteredRedirect(registered, requested, isWebClient) {
  if (registered.includes(requested)) return true;
  if (isWebClient || requested.includes("#")) return false;
  try {
    const u = new URL(requested);
    if (u.username || u.password) return false;
  } catch {
    return false;
  }
  const stripped = loopbackWithoutPort(requested);
  return stripped !== undefined && registered.some((r) => loopbackWithoutPort(r) === stripped);
}

/** @param {string | undefined} url */
function relPath(url) {
  if (!url) return "";
  try {
    return new URL(url).pathname.replace(/^\/api\/auth/, "").replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/** @param {unknown} value @returns {string[]} */
function asStringArray(value) {
  if (Array.isArray(value)) return value.filter((v) => typeof v === "string");
  if (typeof value === "string") {
    try {
      return asStringArray(JSON.parse(value));
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * @param {object} deps
 * @param {ReturnType<typeof import("./pilot-config.mjs").readPilotConfig>} deps.pilot
 * @param {{ read: boolean, write: boolean }} deps.flags see practiceFlagsFromEnv
 * @param {boolean} [deps.fallback] ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK exactly `on`
 * @param {(headers: Headers | undefined) => Promise<{ id?: string } | null>} deps.getUser the signed-in user; throws
 *   when the session cannot be read
 * @param {(ctx: any, opts: any) => string} deps.getIssuer the provider's issuer, for the `iss` of an error redirect
 * @param {() => Date} [deps.now] read on every request
 * @param {(entry: Record<string, unknown>) => void} [deps.log] the refusal line; emitLog by default
 */
export function practiceScopePlugin({
  pilot,
  flags,
  fallback = false,
  getUser,
  getIssuer,
  now = () => new Date(),
  log = emitLog,
}) {
  const reasonFor = (/** @type {Parameters<typeof practiceRefusalReason>[0]} */ request) =>
    practiceRefusalReason(request, { pilot, flags, now: now() });

  /** One line per refusal; logging never changes the answer. @param {Parameters<typeof refusalEntry>[0]} refusal */
  const report = (refusal) => {
    try {
      log(refusalEntry(refusal));
    } catch {
      // The refusal stands whatever the log does.
    }
  };

  /** The signed-in user: the session a sign-in just made (the provider's resume) or the request's cookie. */
  const sessionUser = async (/** @type {any} */ ctx) => {
    if (ctx.context?.session?.user) return ctx.context.session.user;
    return getUser(ctx.headers ?? ctx.request?.headers);
  };

  /**
   * The redirect_uri of the request when the provider would accept it for the client, else null: an error may be sent
   * only there.
   * @param {any} ctx @param {unknown} clientId @param {unknown} redirectUri
   */
  const trustedRedirect = async (ctx, clientId, redirectUri) => {
    if (typeof clientId !== "string" || typeof redirectUri !== "string") return null;
    try {
      const client = await ctx.context.adapter.findOne({
        model: "oauthClient",
        where: [{ field: "clientId", value: clientId }],
      });
      if (!client || client.disabled) return null;
      const isWebClient = client.applicationType === "web";
      return matchesRegisteredRedirect(asStringArray(client.redirectUris), redirectUri, isWebClient)
        ? redirectUri
        : null;
    } catch {
      return null;
    }
  };

  /**
   * The invalid_scope redirect (RFC 6749 4.1.2.1, with `iss` per RFC 9207), as the provider sends its own errors.
   * @param {any} ctx @param {string} redirectUri @param {Record<string, unknown>} params
   */
  const errorUrl = (ctx, redirectUri, params) => {
    const opts = ctx.context.options?.plugins?.find(
      (/** @type {any} */ p) => p.id === "oauth-provider",
    )?.options;
    const search = new URLSearchParams({ error: "invalid_scope", error_description: REFUSAL });
    if (typeof params.state === "string" && params.state) search.append("state", params.state);
    search.append("iss", getIssuer(ctx, opts));
    const fragment =
      params.response_mode === "fragment" ||
      (params.response_mode !== "query" &&
        typeof params.response_type === "string" &&
        /\b(token|id_token)\b/.test(params.response_type));
    if (fragment) return `${redirectUri}#${search}`;
    const url = new URL(redirectUri);
    for (const [k, v] of search) url.searchParams.append(k, v);
    return url.toString();
  };

  /**
   * The scopes the provider would use for a client when a request names none (authorize: `client.scopes ??
   * opts.scopes`): the client's registered scopes, else the provider's, else every practice scope. A client that does
   * not exist gives none, because the provider refuses it itself. Throws when the client cannot be looked up.
   * @param {any} ctx @param {unknown} clientId @returns {Promise<string[]>}
   */
  const unnamedScopes = async (ctx, clientId) => {
    if (typeof clientId !== "string" || !clientId) return [];
    const client = await ctx.context.adapter.findOne({
      model: "oauthClient",
      where: [{ field: "clientId", value: clientId }],
    });
    if (!client) return [];
    if (client.scopes !== undefined && client.scopes !== null) return asStringArray(client.scopes);
    const providerScopes = ctx.context.options?.plugins?.find(
      (/** @type {any} */ p) => p.id === "oauth-provider",
    )?.options?.scopes;
    return Array.isArray(providerScopes) ? asStringArray(providerScopes) : [...PRACTICE];
  };

  /**
   * The scopes to judge: `named` when it names any, else what the provider would use in their place.
   * @param {any} ctx @param {string[]} named @param {unknown} clientId
   */
  const judged = async (ctx, named, clientId) => (named.length > 0 ? named : unnamedScopes(ctx, clientId));

  const badRequest = () =>
    new APIError("BAD_REQUEST", { error: "invalid_scope", error_description: REFUSAL }, NO_STORE);

  /**
   * Refuses an authorization request: the redirect when its redirect_uri is registered, else a 400.
   * @param {any} ctx @param {Record<string, unknown>} params
   * @param {{ json: boolean, path: string, reason: string, scopes?: string[] | null }} mode
   */
  const refuseAuthorization = async (ctx, params, { json, path, reason, scopes }) => {
    const redirectUri = await trustedRedirect(ctx, params.client_id, params.redirect_uri);
    report({
      path,
      reason,
      outcome: redirectUri ? "redirect" : "bad_request",
      scopes,
      clientId: params.client_id,
    });
    if (!redirectUri) throw badRequest();
    const url = errorUrl(ctx, redirectUri, params);
    if (json) return { redirect: true, url };
    throw ctx.redirect(url);
  };

  /** @param {any} ctx */
  const wantsJson = (ctx) =>
    ctx.request?.headers?.get("sec-fetch-mode") === "cors" ||
    ctx.headers?.get?.("accept")?.includes("application/json") === true;

  /** @param {any} ctx */
  async function authorize(ctx) {
    // Where the provider reads the request (getAuthorizationRequestParameters): the parsed form of an external POST,
    // the query otherwise, including the internal re-runs, which carry the signed query in ctx.query.
    const settings = ctx.authorizeSettings ?? { isAuthorize: true };
    const method = String(ctx.request?.method ?? ctx.method ?? "GET").toUpperCase();
    const fromBody = method === "POST" && settings.isAuthorize === true;
    const source = fromBody ? ctx.body : ctx.query;
    /** @type {Record<string, unknown>} */
    const params = source && typeof source === "object" ? { ...source } : {};

    // A repeated key in the query arrives as an array, which the provider might read differently from this check. A
    // form body keeps only the last value of a key (better-call getBody), and that parsed body is what the provider
    // reads too, so it needs no second look.
    const ambiguous =
      Array.isArray(params.scope) ||
      Array.isArray(params.client_id) ||
      (params.scope !== undefined && params.scope !== null && typeof params.scope !== "string");
    if (ambiguous) {
      report({
        path: "/oauth2/authorize",
        reason: "ambiguous_request",
        outcome: "bad_request",
        clientId: params.client_id,
      });
      throw badRequest();
    }

    // Missing, empty and whitespace-only are one case: no scope named, so the baseline, never the client's own.
    let changed = false;
    let scopes = splitScopes(params.scope);
    if (scopes.length === 0) {
      scopes = [...MCP_AUTH_INVARIANTS.scopes];
      changed = true;
    }

    const finish = () => {
      if (!changed) return undefined;
      const scope = scopes.join(" ");
      return { context: fromBody ? { body: { ...ctx.body, scope } } : { query: { ...ctx.query, scope } } };
    };
    // The session is read only when a practice scope is asked for, or the fallback could add one: a baseline
    // authorize is left exactly as the provider would handle it.
    if (!fallback && !scopes.some((s) => PRACTICE.has(s))) return finish();

    /** @type {{ id?: string } | null} */
    let user;
    try {
      user = await sessionUser(ctx);
    } catch {
      // A request that asks for a practice scope is refused. A baseline one (read only for the fallback) goes on as
      // the provider would handle it: without a known user the fallback can add nothing.
      if (!scopes.some((s) => PRACTICE.has(s))) return finish();
      return refuseAuthorization(ctx, params, {
        json: wantsJson(ctx),
        path: "/oauth2/authorize",
        reason: "session_unreadable",
        scopes,
      });
    }
    if (!user) return finish(); // signed out: the provider sends the sign-in page; the re-run after it is judged
    const clientId = params.client_id;

    // R16 adds scopes to the consent request only: never on the re-run that follows the consent page, where the
    // learner has just decided, and never on a prompt=none request, which shows no consent page and would turn the
    // silent re-authorization into consent_required.
    const silent = typeof params.prompt === "string" && splitScopes(params.prompt).includes("none");
    if (fallback && !silent && relPath(ctx.request?.url) !== "/oauth2/consent") {
      const t = now();
      if (flags.read === true && pilot.isPilotPair({ userId: user.id, clientId }, t)) {
        const added = fallbackScopes(
          { scopes, userId: user.id, clientId },
          { pilot, flags, fallback, now: t },
        );
        if (added.length > 0) {
          scopes = [...scopes, ...added];
          changed = true;
        }
      }
    }

    const reason = reasonFor({ scopes, userId: user.id, clientId });
    if (reason !== null) {
      return refuseAuthorization(ctx, params, {
        json: wantsJson(ctx),
        path: "/oauth2/authorize",
        reason,
        scopes,
      });
    }
    return finish();
  }

  /**
   * /oauth2/consent: the signed query (the provider's own before-hook has verified its signature by now: it is
   * registered before this one), narrowed by the body's `scope`.
   * @param {any} ctx
   */
  async function consent(ctx) {
    const body = ctx.body;
    if (body?.accept !== true) return; // declining must never fail
    if (typeof body?.oauth_query !== "string") return; // the provider refuses it with nothing granted
    const query = new URLSearchParams(body.oauth_query);
    if (query.getAll("scope").length > 1 || query.getAll("client_id").length > 1) {
      report({
        path: "/oauth2/consent",
        reason: "ambiguous_request",
        outcome: "bad_request",
        clientId: query.getAll("client_id").length > 1 ? query.getAll("client_id") : query.get("client_id"),
      });
      throw badRequest();
    }
    const params = Object.fromEntries(query);
    const clientId = query.get("client_id");
    // An empty body `scope` narrows nothing: the signed query's scopes are judged, and an empty one of those as the
    // scopes the provider would use in its place.
    const narrowed = splitScopes(body.scope);
    /** @type {string[] | null} */
    let scopes;
    try {
      scopes = narrowed.length > 0 ? narrowed : await judged(ctx, splitScopes(query.get("scope")), clientId);
    } catch {
      scopes = null; // the client could not be read: not "no scopes"
    }
    if (scopes && !scopes.some((s) => PRACTICE.has(s))) return;
    let user;
    let unreadable = false;
    try {
      user = await sessionUser(ctx);
    } catch {
      user = null;
      unreadable = true;
    }
    const reason = !scopes
      ? "client_unreadable"
      : unreadable
        ? "session_unreadable"
        : !user
          ? "signed_out"
          : reasonFor({ scopes, userId: user.id, clientId });
    if (reason === null) return;
    return refuseAuthorization(ctx, params, { json: true, path: "/oauth2/consent", reason, scopes });
  }

  /** @param {any} ctx */
  async function token(ctx) {
    const body = ctx.body ?? {};
    /** @type {{ scopes: string[], userId: unknown, clientId: unknown } | null} */
    let use = null;
    try {
      if (body.grant_type === "authorization_code" && typeof body.code === "string") {
        const row = await ctx.context.internalAdapter.findVerificationValue(storedTokenId(body.code));
        if (!row) return;
        let value;
        try {
          value = JSON.parse(row.value);
        } catch {
          return; // the provider refuses a malformed code as invalid_grant
        }
        use = {
          scopes: await judged(ctx, splitScopes(value?.query?.scope), value?.query?.client_id),
          userId: value?.userId,
          clientId: value?.query?.client_id,
        };
      } else if (body.grant_type === "refresh_token" && typeof body.refresh_token === "string") {
        const row = await ctx.context.adapter.findOne({
          model: "oauthRefreshToken",
          where: [{ field: "token", value: storedTokenId(body.refresh_token) }],
        });
        if (!row) return;
        // An empty body `scope` narrows nothing: the stored scopes are judged, and empty stored ones as the scopes the
        // provider would use in their place.
        const narrowed = splitScopes(body.scope);
        use = {
          scopes: narrowed.length > 0 ? narrowed : await judged(ctx, asStringArray(row.scopes), row.clientId),
          userId: row.userId,
          clientId: row.clientId,
        };
      } else {
        return;
      }
    } catch {
      // Could not read what the provider would issue: not a pass. The grant's client is unknown: a body `client_id` is
      // the caller's own claim, not yet verified, so it is never taken for the grant's client.
      report({
        path: "/oauth2/token",
        reason: "store_unreadable",
        outcome: "unavailable",
        clientId: UNKNOWN_CLIENT,
      });
      throw new APIError(
        "SERVICE_UNAVAILABLE",
        { error: "temporarily_unavailable", error_description: "Please try again." },
        NO_STORE,
      );
    }
    const reason = reasonFor(use);
    if (reason !== null) {
      report({
        path: "/oauth2/token",
        reason,
        outcome: "bad_request",
        scopes: use.scopes,
        clientId: use.clientId,
      });
      throw badRequest();
    }
  }

  return {
    id: PRACTICE_SCOPE_PLUGIN_ID,
    hooks: {
      before: [
        {
          matcher: (/** @type {any} */ ctx) => PRACTICE_GATE_PATHS.includes(ctx.path),
          handler: createAuthMiddleware(async (ctx) => {
            if (ctx.path === "/oauth2/authorize") return authorize(ctx);
            if (ctx.path === "/oauth2/token") return token(ctx);
            return consent(ctx);
          }),
        },
      ],
    },
  };
}

/**
 * The gate's flags, from the environment and the question list (design.md "Deploy-time values", read and write
 * phase). Each switch counts only as the exact value `on`: `ON`, ` on`, `on ` or unset is off, never a default.
 *
 *   read   ACADEMY_MCP_SESSION_READ, with the latch (ACADEMY_PRACTICE_SCOPES), ACADEMY_MCP_AUTH (the personal MCP
 *          mount exists only with it) and ACADEMY_SESSIONS (the session service exists only with it), and the question
 *          list content/mcp-pilot-allowlist.yaml `loaded` (R26): a list that is missing or invalid means the read
 *          phase is not in effect, so its scope is refused (R14, Amendment 3)
 *   write  the read phase's flags, and ACADEMY_MCP_SESSION_WRITE
 *
 * @param {Record<string, string | undefined>} env
 * @param {"missing" | "invalid" | "loaded" | undefined} listState the boot state of the question list; anything but
 *   `loaded`, including no state at all, keeps the read phase off
 * @returns {{ read: boolean, write: boolean }}
 */
export function practiceFlagsFromEnv(env, listState) {
  const read =
    listState === "loaded" &&
    env.ACADEMY_MCP_AUTH === "on" &&
    env.ACADEMY_PRACTICE_SCOPES === "on" &&
    env.ACADEMY_SESSIONS === "on" &&
    env.ACADEMY_MCP_SESSION_READ === "on";
  return { read, write: read && env.ACADEMY_MCP_SESSION_WRITE === "on" };
}

export const CONSENT_FALLBACK_FLAG = "ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK";

/**
 * ACADEMY_MCP_PRACTICE_CONSENT_FALLBACK, exactly `on` (R16). It adds nothing outside the pilot pair and its phase.
 * @param {Record<string, string | undefined>} env
 */
export function practiceFallbackFromEnv(env) {
  return env[CONSENT_FALLBACK_FLAG] === "on";
}
