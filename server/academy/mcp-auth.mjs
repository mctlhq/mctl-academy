/**
 * The ACADEMY_MCP_AUTH flag, its boot validation and the frozen invariants of
 * the personal (OAuth) endpoint. Pure: no I/O and no better-auth import.
 *
 * Task 2 of W1b only: the flag may validate a configuration, but nothing is
 * registered, mounted or issued. `mcpAuthPlugins` is the single seam that
 * later tasks plug `oauthProvider` into; they must read their values from
 * MCP_AUTH_INVARIANTS and the validated config, never from new literals.
 */
import { generateDcrClientId } from "./dcr.mjs";

export const MCP_AUTH_FLAG = "ACADEMY_MCP_AUTH";
export const MCP_ME_PATH = "/mcp/me";
/** Second switch, only meaningful with ACADEMY_MCP_AUTH=on: let trusted clients register by CIMD. */
export const MCP_CIMD_FLAG = "ACADEMY_MCP_CIMD";
/** Third switch, only meaningful with ACADEMY_MCP_AUTH=on: let allowlisted public clients register (RFC 7591). */
export const MCP_DCR_FLAG = "ACADEMY_MCP_DCR";

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

export const MCP_AUTH_INVARIANTS = deepFreeze({
  accessTokenFormat: "opaque",
  disableJwtPlugin: true,
  // Without ACADEMY_MCP_DCR. With it, only public clients whose redirect URIs
  // pass server/academy/dcr.mjs may register; see docs/mcp-dcr.md.
  allowDynamicClientRegistration: false,
  // Origins whose Client ID Metadata Documents are accepted when
  // ACADEMY_MCP_CIMD=on. Added only by a reviewed PR; the owner chose Claude and
  // ChatGPT (2026-12-04), then Grok, VS Code, Antigravity, Town and Hermes Agent
  // (2026-12-06), the CIMD clients api.mctl.ai and tg.mctl.ai already admit,
  // and Cursor (2026-12-06), whose agents and bot the owner signs in from.
  cimdTrustedOrigins: [
    "https://claude.ai",
    "https://chatgpt.com",
    "https://grok.com",
    "https://cursor.com",
    "https://vscode.dev",
    "https://antigravity.google",
    "https://www.town.com",
    "https://agentspodium.com",
  ],
  // What a discovered client may use at the token endpoint. private_key_jwt is
  // ChatGPT's preference; its keys come from a jwks_uri on the document's own
  // origin. Shared secrets are never accepted.
  cimdTokenEndpointAuthMethods: ["none", "private_key_jwt"],
  codeChallengeMethods: ["S256"],
  // 1.7.29 issues a refresh token only when offline_access is granted. It adds
  // no identity claim; openid, profile and email stay absent.
  scopes: ["academy:progress.read", "offline_access"],
  // The only scope /mcp/me requires; offline_access is requested, not required.
  requiredScope: "academy:progress.read",
  maxBearerLength: 256,
  prmPath: "/.well-known/oauth-protected-resource/mcp/me",
  // RFC 8414 section 3.1: the well-known segment goes before the issuer's
  // path, and the issuer is ${BETTER_AUTH_URL}/api/auth.
  asMetadataPath: "/.well-known/oauth-authorization-server/api/auth",
  rateWindowMs: 60 * 1000,
  // Per client address. A hosted MCP client calls from its vendor's few egress
  // addresses, so all of that vendor's users share one bucket: these two are a
  // flood bound, not a per-user quota. The per-user quota is meTokenRateMax.
  meRateMax: 600,
  meTokenRateMax: 60,
  // Token and revoke. Each connected user refreshes once per access lifetime,
  // so 300 a minute covers some thousands of active users behind one address.
  tokenEndpointRateMax: 300,
  // Registrations per client address and window with ACADEMY_MCP_DCR=on. A host
  // registers once per connection; the bound keeps an anonymous caller from
  // filling the client table.
  registerRateMax: 10,
  resourcePath: MCP_ME_PATH,
  resourceCount: 1,
  subjectSource: "user.id",
  emailMatching: false,
  cookieAuthOnResource: false,
  accessTokenTtlSeconds: 900,
  refreshTokenTtlSeconds: 2592000,
  refreshRotation: "every-use",
  storeTokens: "hashed",
  tokenEndpointAuthMethods: ["none"],
  loginPage: "/login",
  consentPage: "/oauth/consent",
  // No signed-in session may manage OAuth clients or resources: the provider
  // itself denies it, however the request path is spelled.
  sessionClientManagement: false,
  sessionResourceManagement: false,
  // Client-writing endpoints of the OAuth provider plugin (1.7.29), relative
  // to /api/auth. Clients are created only by a server-side operator script.
  blockedAuthPaths: [
    "/oauth2/register",
    "/oauth2/create-client",
    "/oauth2/update-client",
    "/oauth2/delete-client",
    "/oauth2/client/rotate-secret",
    "/oauth2/client/rotate-keys",
    // Token-reading endpoints. Academy is an OAuth authorization server for one
    // resource, not an OpenID provider, and its resource server verifies
    // in-process, so none of these has a legitimate caller. The AS metadata is
    // published once, at the RFC 8414 location at the site root.
    "/oauth2/userinfo",
    "/oauth2/introspect",
    "/oauth2/end-session",
    "/oauth2/end-session/confirm",
    "/.well-known/oauth-authorization-server",
    // Consent management. Academy's one learner-facing surface is
    // /api/account/connections (list and revoke); /oauth2/consent stays open for
    // the consent page. The database triggers of migration
    // 1755300000000_oauth-revocation cover any path that is not blocked.
    "/oauth2/get-consent",
    "/oauth2/get-consents",
    "/oauth2/update-consent",
    "/oauth2/delete-consent",
  ],
  // Every plugin admin endpoint (client and resource writes) is blocked.
  blockedAuthPrefixes: ["/admin/oauth2/"],
});

/**
 * Whether a path under /api/auth answers as unknown. /oauth2/register is open
 * only with ACADEMY_MCP_DCR=on.
 * @param {string} rel the path relative to /api/auth, without a trailing slash
 * @param {{ dcr?: boolean }} config
 */
export function isBlockedAuthPath(rel, config) {
  if (config.dcr === true && rel === "/oauth2/register") return false;
  return (
    MCP_AUTH_INVARIANTS.blockedAuthPaths.includes(rel) ||
    MCP_AUTH_INVARIANTS.blockedAuthPrefixes.some((p) => rel.startsWith(p))
  );
}

/**
 * The provider's authorization server metadata, cut down to what this server
 * accepts: the library advertises shared-secret methods the schema refuses, and
 * a client picks its method from this list. Introspection is blocked, so it is
 * not advertised at all.
 * @param {object} meta
 * @param {{ cimd?: boolean, dcr?: boolean }} config
 */
export function advertisedAuthMetadata(meta, config) {
  const methods = config.cimd
    ? MCP_AUTH_INVARIANTS.cimdTokenEndpointAuthMethods
    : MCP_AUTH_INVARIANTS.tokenEndpointAuthMethods;
  /** @type {Record<string, unknown>} */
  const out = Object.fromEntries(
    Object.entries(meta).filter(
      ([k]) =>
        !k.startsWith("introspection_endpoint") &&
        (config.cimd || !k.endsWith("_endpoint_auth_signing_alg_values_supported")),
    ),
  );
  // Advertised only while registration is open; the library adds it whenever
  // its own option is set, which it is only with ACADEMY_MCP_DCR=on.
  if (!config.dcr) delete out.registration_endpoint;
  out.token_endpoint_auth_methods_supported = [...methods];
  out.revocation_endpoint_auth_methods_supported = [...methods];
  return out;
}

/** Exactly the string "on": no trimming, no case folding. */
export function isMcpAuthEnabled(env) {
  return env[MCP_AUTH_FLAG] === "on";
}

function readUrl(env, name, isProduction) {
  const raw = env[name];
  const value = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  if (value === "") return { problem: `${MCP_AUTH_FLAG}=on requires ${name} to be set` };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { problem: `${name} is not a valid URL: ${JSON.stringify(value)}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { problem: `${name} must be an http: or https: URL: ${JSON.stringify(value)}` };
  }
  if (url.username || url.password) {
    return { problem: `${name} must not carry credentials` };
  }
  if (url.search || url.hash || value.includes("?") || value.includes("#")) {
    return { problem: `${name} must not carry a query or a fragment: ${JSON.stringify(value)}` };
  }
  if (isProduction && url.protocol !== "https:") {
    return { problem: `${name} must be an https: URL in production: ${JSON.stringify(value)}` };
  }
  return { value, url };
}

/**
 * @returns {{ problem?: string, config?: Readonly<{ publicBaseUrl: string, authBaseUrl: string, issuerOrigin: string, resource: string, cimd?: boolean, dcr?: boolean }> }}
 *   {} when the flag is off, { problem } on a misconfiguration, { config } when valid.
 */
export function readMcpAuthConfig(env, { isProduction }) {
  if (!isMcpAuthEnabled(env)) return {};
  if (env.ACADEMY_MCP !== "on") {
    return {
      problem: `${MCP_AUTH_FLAG}=on requires ACADEMY_MCP=on: the personal endpoint extends the anonymous adapter and is never served without it`,
    };
  }
  const pub = readUrl(env, "PUBLIC_BASE_URL", isProduction);
  if (pub.problem) return { problem: pub.problem };
  const auth = readUrl(env, "BETTER_AUTH_URL", isProduction);
  if (auth.problem) return { problem: auth.problem };

  if (pub.url.origin !== pub.value) {
    // A bare origin that URL parsing rewrites (explicit default port, upper-case
    // host) has no path to remove; say what is actually wrong.
    if (pub.url.pathname === "/") {
      return {
        problem: `PUBLIC_BASE_URL must be written in its normalised form (${JSON.stringify(pub.url.origin)}): ${JSON.stringify(pub.value)}`,
      };
    }
    return {
      problem: `PUBLIC_BASE_URL must be an origin with no path, so the resource is exactly \${PUBLIC_BASE_URL}${MCP_ME_PATH}: ${JSON.stringify(pub.value)}`,
    };
  }
  if (auth.url.origin !== pub.url.origin) {
    return {
      problem: `BETTER_AUTH_URL (${JSON.stringify(auth.value)}) must share the origin of PUBLIC_BASE_URL (${JSON.stringify(pub.value)}): the OAuth issuer must be Academy's own origin`,
    };
  }
  const resource = `${pub.value}${MCP_ME_PATH}`;
  // Defence in depth: unreachable while the origin check above holds, because a
  // normalised origin plus MCP_ME_PATH round-trips unchanged. It stays so that
  // loosening that check cannot publish a non-canonical resource.
  if (new URL(resource).href !== resource) {
    return {
      problem: `canonical resource ${JSON.stringify(resource)} does not survive URL normalisation (${JSON.stringify(new URL(resource).href)}); write PUBLIC_BASE_URL in its normalised form`,
    };
  }
  return {
    config: Object.freeze({
      publicBaseUrl: pub.value,
      authBaseUrl: auth.value,
      issuerOrigin: pub.url.origin,
      resource,
      ...(env[MCP_CIMD_FLAG] === "on" ? { cimd: true } : {}),
      ...(env[MCP_DCR_FLAG] === "on" ? { dcr: true } : {}),
    }),
  };
}

/**
 * The option object for oauthProvider, derived only from the invariants and the
 * validated config. Refresh rotation on every use is the plugin's behaviour
 * (it has no option for it); storeTokens is stated explicitly.
 */
/** @param {{ resource: string, cimd?: boolean, dcr?: boolean }} config */
export function mcpAuthProviderOptions(config) {
  const inv = MCP_AUTH_INVARIANTS;
  return Object.freeze({
    disableJwtPlugin: inv.disableJwtPlugin,
    allowDynamicClientRegistration: config.dcr === true || inv.allowDynamicClientRegistration,
    storeTokens: inv.storeTokens,
    scopes: [...inv.scopes],
    resources: [config.resource],
    // A discovered or registered client is linked to the one resource, like an operator-created one.
    ...(config.cimd || config.dcr ? { clientRegistrationDefaultResources: [config.resource] } : {}),
    // Registration needs no session or initial access token: the hosts that use
    // it have neither. What may be registered is held by academyDcrPlugin.
    ...(config.dcr
      ? {
          allowUnauthenticatedClientRegistration: true,
          generateClientId: generateDcrClientId,
          // RFC 8252: a loopback or private-use redirect makes a native client,
          // so Claude Code and Cursor need not send application_type.
          clientRegistrationDefaultApplicationType: "infer",
        }
      : {}),
    accessTokenExpiresIn: inv.accessTokenTtlSeconds,
    refreshTokenExpiresIn: inv.refreshTokenTtlSeconds,
    loginPage: inv.loginPage,
    consentPage: inv.consentPage,
    // The provider's own defaults (20 and 30 a minute per address) would sit
    // below the app's bound and be just as shared behind a hosted client.
    // Authorize stays at the default: it comes from each user's own browser.
    rateLimit: {
      token: { window: inv.rateWindowMs / 1000, max: inv.tokenEndpointRateMax },
      revoke: { window: inv.rateWindowMs / 1000, max: inv.tokenEndpointRateMax },
    },
    // Without these hooks 1.7.29 lets any session manage clients and resources.
    clientPrivileges: async () => inv.sessionClientManagement,
    resourcePrivileges: async () => inv.sessionResourceManagement,
  });
}

/**
 * The single seam for OAuth provider plugins: [] when the flag is off (config
 * undefined), otherwise the injected oauthProvider followed by the injected
 * resource-parameter plugin. Both factories are injected so this file keeps
 * no better-auth import.
 */
/**
 * @template P
 * @template R
 * @param {ReturnType<typeof readMcpAuthConfig>["config"]} mcpAuthConfig
 * @param {{ oauthProvider?: (options: ReturnType<typeof mcpAuthProviderOptions>) => P,
 *           resourcePlugin?: (config: { resource: string }) => R,
 *           cimdPlugin?: () => any,
 *           dcrPlugin?: (config: { dcr?: boolean }) => any }} [deps]
 * @returns {(P | R)[]}
 */
export function mcpAuthPlugins(mcpAuthConfig, { oauthProvider, resourcePlugin, cimdPlugin, dcrPlugin } = {}) {
  if (mcpAuthConfig === undefined) return [];
  if (!oauthProvider) throw new Error("mcpAuthPlugins: oauthProvider factory is required when configured");
  if (!resourcePlugin) throw new Error("mcpAuthPlugins: resourcePlugin factory is required when configured");
  const plugins = [oauthProvider(mcpAuthProviderOptions(mcpAuthConfig)), resourcePlugin(mcpAuthConfig)];
  // Always with the provider: with DCR off it is what refuses a stored dynamic client.
  if (dcrPlugin) plugins.push(dcrPlugin(mcpAuthConfig));
  if (!mcpAuthConfig.cimd) return plugins;
  if (!cimdPlugin) throw new Error("mcpAuthPlugins: cimdPlugin factory is required with CIMD on");
  // It extends the provider, so it follows it.
  return [...plugins, cimdPlugin()];
}
