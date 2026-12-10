// Synthetic OAuth flow helpers for the personal-endpoint tests. Valid tokens
// are minted by the real provider plugin through `app`; nothing here talks to
// a real client, user or token.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

export const BASE = "http://localhost:8080";
export const RESOURCE = `${BASE}/mcp/me`;
export const REDIRECT = "http://127.0.0.1:9/cb";
export const SCOPE = "academy:progress.read";
export const OFFLINE_SCOPE = `${SCOPE} offline_access`;

export const sha256b64url = (v) => createHash("sha256").update(v).digest("base64url");

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: sha256b64url(verifier) };
}

/** @param {{ app: import("hono").Hono, authPool: import("pg").Pool }} deps */
export function makeFlow({ app, authPool }) {
  /** Every secret-like value this flow handles, for "never logged" assertions. */
  const secrets = new Set();
  /** A public client that must go through the consent page (skipConsent false). */
  async function createClient(clientId, { skipConsent = false } = {}) {
    // Imported here, not at the top: it loads server/auth.mjs, which must wait for the suite's environment.
    const { oauthResourceSeeded } = await import("./auth-test-helper.mjs");
    await oauthResourceSeeded();
    await authPool.query(
      `insert into "oauthClient" (id, "clientId", "redirectUris", "tokenEndpointAuthMethod", "skipConsent",
         "requirePKCE", scopes, "grantTypes", "responseTypes", "createdAt", "updatedAt")
       values ($1, $1, $2, 'none', $4, true, $3, '["authorization_code","refresh_token"]', '["code"]', now(), now())`,
      [clientId, JSON.stringify([REDIRECT]), JSON.stringify(OFFLINE_SCOPE.split(" ")), skipConsent],
    );
    await authPool.query(
      `insert into "oauthClientResource" (id, "clientId", "resourceId", "createdAt") values ($1, $2, $3, now())`,
      [`cr-${clientId}`, clientId, RESOURCE],
    );
  }

  async function authorize(cookie, clientId, over = {}) {
    const q = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT,
      scope: SCOPE,
      state: "st",
      resource: RESOURCE,
      ...over,
    });
    for (const [k, v] of Object.entries(over)) if (v === undefined) q.delete(k);
    const res = await app.request(`/api/auth/oauth2/authorize?${q}`, { headers: { Cookie: cookie } });
    const loc = res.headers.get("location");
    const json = loc ? {} : await res.json().catch(() => ({}));
    return {
      status: res.status,
      loc,
      json,
      params: loc ? new URL(loc, BASE).searchParams : new URLSearchParams(),
    };
  }

  // A fresh client address per call keeps the per-IP token limiter out of the way.
  let ipSeq = 0;
  const nextIp = () => `198.51.100.${(ipSeq++ % 250) + 1}`;

  async function token(body) {
    const res = await app.request("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "cf-connecting-ip": nextIp() },
      body: new URLSearchParams(body),
    });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }

  /**
   * Authorizes through the consent page's own endpoint: authorize redirects to
   * the consent page with a signed query, and POST /oauth2/consent (with the
   * user's session) grants it and returns the redirect carrying the code.
   */
  async function authorizeWithConsent(cookie, clientId, over = {}) {
    const first = await authorize(cookie, clientId, over);
    if (first.params.get("code")) return first;
    assert.ok(first.loc, `no redirect: ${JSON.stringify(first.json)}`);
    const consentUrl = new URL(first.loc, BASE);
    assert.equal(consentUrl.pathname, "/oauth/consent", first.loc);
    const res = await app.request("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { Cookie: cookie, Origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
    });
    const json = await res.json().catch(() => ({}));
    assert.equal(res.status, 200, JSON.stringify(json));
    const target = json.url ?? json.redirect_uri ?? json.redirectUri;
    assert.ok(target, `no redirect target: ${JSON.stringify(json)}`);
    return { status: res.status, loc: target, json, params: new URL(target, BASE).searchParams };
  }

  /** Mints a real access token (and refresh token with offline_access). */
  async function fullFlow(cookie, clientId, scope = SCOPE, { consent = true } = {}) {
    const { verifier, challenge } = pkce();
    const a = await (consent ? authorizeWithConsent : authorize)(cookie, clientId, {
      scope,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    const code = a.params.get("code");
    assert.ok(code, `no code: ${a.loc}`);
    secrets.add(code);
    secrets.add(verifier);
    const t = await token({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    });
    assert.equal(t.status, 200, JSON.stringify(t.json));
    for (const v of [t.json.access_token, t.json.refresh_token]) {
      if (v) {
        secrets.add(v);
        secrets.add(sha256b64url(v));
      }
    }
    return t.json;
  }

  return { createClient, authorize, authorizeWithConsent, token, fullFlow, nextIp, secrets };
}
