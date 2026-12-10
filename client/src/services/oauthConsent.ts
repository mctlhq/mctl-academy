import { CONSENT_PATH } from "../seo/spaRoutes.mjs";

/**
 * The scopes Academy's OAuth provider can grant (MCP_AUTH_INVARIANTS.scopes).
 * A null-prototype object read through Object.hasOwn: a scope named
 * `constructor` or `toString` must resolve to "Other access", not to an
 * inherited function.
 */
const SCOPE_LABELS: Record<string, string> = Object.assign(Object.create(null), {
  "academy:progress.read": "Read your recorded progress",
  "academy:practice.read": "Read your practice sessions, including questions and your answers",
  "academy:practice.write": "Start and end practice sessions and record answers for you",
  offline_access: "Stay connected after you sign out",
});

export const OTHER_ACCESS_LABEL = "Other access";

/** Whether a requested scope reaches questions or answers (issue #746). */
export function isPracticeScope(scope: string): boolean {
  return scope === "academy:practice.read" || scope === "academy:practice.write";
}

export function isKnownScope(scope: string): boolean {
  return Object.hasOwn(SCOPE_LABELS, scope);
}

export function scopeLabel(scope: string): string {
  return Object.hasOwn(SCOPE_LABELS, scope) ? SCOPE_LABELS[scope] : OTHER_ACCESS_LABEL;
}

export interface ConsentQuery {
  /** The page's query string without the leading "?", byte for byte. */
  raw: string;
  clientId: string;
  scopes: string[];
  /** Where the answer goes, set only for an app that registered itself (isSelfRegistered). */
  destination: string | null;
}

/** The only private-use redirect URI the server lets a client register (server/academy/dcr.mjs). */
const CURSOR_REDIRECT = "cursor://anysphere.cursor-mcp/oauth/callback";

/**
 * Whether the URL is Cursor's callback, whatever query the provider added. Compared as text: browsers
 * disagree on the host and path of a URL whose scheme they do not know.
 */
function isCursorCallback(url: URL): boolean {
  return url.href.split(/[?#]/)[0] === CURSOR_REDIRECT;
}

/** A client of dynamic registration (server/academy/dcr.mjs): it chose its own name, and nobody checked it. */
function isSelfRegistered(clientId: string): boolean {
  return clientId.startsWith("dcr_");
}

/** What to show of a redirect URI: the host of a web address, else the URI without its query. */
function describeDestination(redirectUri: string | null): string {
  try {
    const url = new URL(redirectUri ?? "");
    if (url.protocol === "https:") return url.host;
    if (url.protocol === "http:") return `${url.host} on this device`;
    return url.href.split(/[?#]/)[0];
  } catch {
    return "an address Academy could not read";
  }
}

/**
 * Reads the signed query the provider redirected with, for display only.
 * `raw` is what the provider signed and what the decision sends back, so it
 * is never rebuilt, reordered or re-encoded.
 */
export function parseConsentQuery(search: string): ConsentQuery | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(raw);
  const clientId = params.get("client_id");
  const scope = params.get("scope");
  if (!clientId || !scope) return null;
  const scopes = scope.split(/\s+/).filter(Boolean);
  if (scopes.length === 0) return null;
  const destination = isSelfRegistered(clientId) ? describeDestination(params.get("redirect_uri")) : null;
  return { raw, clientId, scopes, destination };
}

export type ConsentOutcome =
  | { kind: "redirect"; url: string }
  | { kind: "consent-again"; url: URL }
  | { kind: "server-error"; url: string }
  | { kind: "retry" }
  | { kind: "signed-out" }
  | { kind: "invalid" };

/**
 * Classifies the provider's answer like tests/oauth-fence.test.mjs `outcomeOf`:
 * a code or error=access_denied on the redirect URI, a redirect back to
 * Academy's own consent page (the fence refused a stale write), or
 * error=server_error on the redirect URI.
 */
export function classifyConsentUrl(raw: unknown, origin: string): ConsentOutcome {
  if (typeof raw !== "string" || raw === "") return { kind: "invalid" };
  let url: URL;
  try {
    url = new URL(raw, origin);
  } catch {
    return { kind: "invalid" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:" && !isCursorCallback(url))
    return { kind: "invalid" };
  if (url.origin === origin) {
    return url.pathname === CONSENT_PATH ? { kind: "consent-again", url } : { kind: "invalid" };
  }
  const error = url.searchParams.get("error");
  if (error === "server_error") return { kind: "server-error", url: url.toString() };
  if (error === null && url.searchParams.get("code")) return { kind: "redirect", url: url.toString() };
  if (error === "access_denied") return { kind: "redirect", url: url.toString() };
  return { kind: "invalid" };
}

/**
 * One decision: POST /api/auth/oauth2/consent with exactly { accept, oauth_query }.
 * The server's own request-start snapshot is the fence; the client sends no
 * generation, counter or timestamp.
 */
export async function submitConsent(raw: string, accept: boolean): Promise<ConsentOutcome> {
  let res: Response;
  try {
    res = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accept, oauth_query: raw }),
    });
  } catch {
    return { kind: "retry" };
  }
  if (res.status === 401) return { kind: "signed-out" };
  if (res.status === 429 || res.status >= 500) return { kind: "retry" };
  if (!res.ok) return { kind: "invalid" };
  let body: Record<string, unknown> | null;
  try {
    body = (await res.json()) as Record<string, unknown> | null;
  } catch {
    return { kind: "invalid" };
  }
  const target = body?.url ?? body?.redirect_uri ?? body?.redirectUri;
  return classifyConsentUrl(target, window.location.origin);
}

export interface ConsentClient {
  clientId: string;
  clientName: string | null;
}

/**
 * The registered client's name from the provider's own public-client endpoint
 * (GET /api/auth/oauth2/public-client, session required). Only the name is
 * read; every other field of the answer is dropped. Any failure yields no
 * name, and the page shows "Unnamed app <client id>".
 */
export async function fetchConsentClient(clientId: string): Promise<ConsentClient> {
  try {
    const res = await fetch(`/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`, {
      credentials: "same-origin",
    });
    if (!res.ok) return { clientId, clientName: null };
    const body = (await res.json()) as { client_name?: unknown } | null;
    const name = typeof body?.client_name === "string" ? body.client_name.trim() : "";
    return { clientId, clientName: name === "" ? null : name };
  } catch {
    return { clientId, clientName: null };
  }
}

export function appDisplayName(client: ConsentClient): string {
  return client.clientName ?? `Unnamed app ${client.clientId}`;
}

/**
 * The only place /login may send a learner back to: the provider's authorize
 * endpoint on this origin, with the signed query exactly as the provider issued
 * it. It never reads a redirect target from the query, and a query without a
 * signature or client id yields null.
 */
export function authorizeContinueUrl(search: string): string | null {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  const params = new URLSearchParams(raw);
  if (!params.get("sig") || !params.get("client_id")) return null;
  return `/api/auth/oauth2/authorize?${raw}`;
}

/** Navigates the top window (an indirection so tests can observe it). */
export function navigateTop(url: string): void {
  window.location.assign(url);
}
