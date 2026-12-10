import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MCP_AUTH_INVARIANTS,
  isMcpAuthEnabled,
  mcpAuthPlugins,
  readMcpAuthConfig,
} from "../server/academy/mcp-auth.mjs";

const valid = {
  ACADEMY_MCP: "on",
  ACADEMY_MCP_AUTH: "on",
  PUBLIC_BASE_URL: "https://academy.example",
  BETTER_AUTH_URL: "https://academy.example",
};
const read = (over, isProduction = false) => readMcpAuthConfig({ ...valid, ...over }, { isProduction });

describe("T1 readMcpAuthConfig", () => {
  test("anything but the exact string on is off and validates nothing", () => {
    for (const v of [undefined, "", "On", "ON", "true", "1", " on", "on ", "off"]) {
      const env = { ACADEMY_MCP_AUTH: v, PUBLIC_BASE_URL: "not a url" };
      assert.equal(isMcpAuthEnabled(env), false, String(v));
      assert.deepEqual(readMcpAuthConfig(env, { isProduction: true }), {}, String(v));
    }
  });

  test("valid configuration yields a frozen config with the canonical resource", () => {
    const { config, problem } = read({ PUBLIC_BASE_URL: "https://academy.example/" });
    assert.equal(problem, undefined);
    assert.equal(config.resource, "https://academy.example/mcp/me");
    assert.equal(config.issuerOrigin, "https://academy.example");
    assert.ok(Object.isFrozen(config));
  });

  /** @type {[string, Record<string, string | undefined>, RegExp][]} */
  const bad = [
    ["ACADEMY_MCP missing", { ACADEMY_MCP: undefined }, /ACADEMY_MCP_AUTH=on requires ACADEMY_MCP=on/],
    ["ACADEMY_MCP not exactly on", { ACADEMY_MCP: "true" }, /ACADEMY_MCP=on/],
    ["PUBLIC_BASE_URL missing", { PUBLIC_BASE_URL: undefined }, /requires PUBLIC_BASE_URL/],
    ["PUBLIC_BASE_URL empty", { PUBLIC_BASE_URL: "" }, /requires PUBLIC_BASE_URL/],
    ["BETTER_AUTH_URL missing", { BETTER_AUTH_URL: undefined }, /requires BETTER_AUTH_URL/],
    ["BETTER_AUTH_URL empty", { BETTER_AUTH_URL: "  " }, /requires BETTER_AUTH_URL/],
    ["unparseable", { PUBLIC_BASE_URL: "not a url" }, /not a valid URL/],
    ["ftp scheme", { PUBLIC_BASE_URL: "ftp://academy.example" }, /http: or https:/],
    ["credentials", { PUBLIC_BASE_URL: "https://u:p@academy.example" }, /credentials/],
    ["query", { PUBLIC_BASE_URL: "https://academy.example?x=1" }, /query or a fragment/],
    ["fragment", { BETTER_AUTH_URL: "https://academy.example#x" }, /query or a fragment/],
    ["pathful base", { PUBLIC_BASE_URL: "https://academy.example/app" }, /origin with no path/],
    ["cross-origin auth url", { BETTER_AUTH_URL: "https://other.example" }, /share the origin/],
    [
      "default port",
      { PUBLIC_BASE_URL: "https://academy.example:443", BETTER_AUTH_URL: "https://academy.example:443" },
      /must be written in its normalised form \("https:\/\/academy\.example"\)/,
    ],
    [
      "upper-case host",
      { PUBLIC_BASE_URL: "https://Academy.Example", BETTER_AUTH_URL: "https://Academy.Example" },
      /must be written in its normalised form \("https:\/\/academy\.example"\)/,
    ],
  ];
  for (const [name, over, re] of bad) {
    test(`refuses: ${name}`, () => {
      const r = read(over);
      assert.equal(r.config, undefined);
      assert.match(r.problem, re);
    });
  }

  test("refuses http: in production, accepts it outside", () => {
    const http = { PUBLIC_BASE_URL: "http://localhost:8080", BETTER_AUTH_URL: "http://localhost:8080" };
    assert.match(read(http, true).problem, /https: URL in production/);
    assert.match(
      read({ BETTER_AUTH_URL: "http://academy.example" }, true).problem,
      /https: URL in production/,
    );
    assert.ok(read(http, false).config);
  });
});

describe("T2 invariants and the seam", () => {
  test("MCP_AUTH_INVARIANTS is exactly the frozen literal", () => {
    assert.deepStrictEqual(MCP_AUTH_INVARIANTS, {
      accessTokenFormat: "opaque",
      disableJwtPlugin: true,
      allowDynamicClientRegistration: false,
      cimdTrustedOrigins: [
        "https://claude.ai",
        "https://chatgpt.com",
        "https://grok.com",
        "https://cursor.com",
        "https://vscode.dev",
        "https://antigravity.google",
        "https://www.town.com",
        "https://agentspodium.com",
        "https://glama.ai",
      ],
      cimdTokenEndpointAuthMethods: ["none", "private_key_jwt"],
      codeChallengeMethods: ["S256"],
      scopes: ["academy:progress.read", "offline_access"],
      requiredScope: "academy:progress.read",
      practiceScopes: ["academy:practice.read", "academy:practice.write"],
      maxBearerLength: 256,
      prmPath: "/.well-known/oauth-protected-resource/mcp/me",
      asMetadataPath: "/.well-known/oauth-authorization-server/api/auth",
      rateWindowMs: 60000,
      meRateMax: 600,
      meTokenRateMax: 60,
      tokenEndpointRateMax: 300,
      registerRateMax: 10,
      registerTotalRateMax: 60,
      resourcePath: "/mcp/me",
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
      sessionClientManagement: false,
      sessionResourceManagement: false,
      blockedAuthPaths: [
        "/oauth2/register",
        "/oauth2/create-client",
        "/oauth2/update-client",
        "/oauth2/delete-client",
        "/oauth2/client/rotate-secret",
        "/oauth2/client/rotate-keys",
        "/oauth2/userinfo",
        "/oauth2/introspect",
        "/oauth2/end-session",
        "/oauth2/end-session/confirm",
        "/.well-known/oauth-authorization-server",
        "/oauth2/get-consent",
        "/oauth2/get-consents",
        "/oauth2/update-consent",
        "/oauth2/delete-consent",
      ],
      // Every plugin admin endpoint (client and resource writes) is blocked.
      blockedAuthPrefixes: ["/admin/oauth2/"],
    });
    assert.ok(Object.isFrozen(MCP_AUTH_INVARIANTS));
    assert.ok(Object.isFrozen(MCP_AUTH_INVARIANTS.codeChallengeMethods));
    assert.ok(Object.isFrozen(MCP_AUTH_INVARIANTS.scopes));
  });

  test("mcpAuthPlugins is empty without config and wraps the injected factory with it", async () => {
    assert.deepStrictEqual(mcpAuthPlugins(undefined), []);
    const config = read({}).config;
    const seen = [];
    const plugins = mcpAuthPlugins(config, {
      oauthProvider: (o) => (seen.push(o), { id: "p" }),
      resourcePlugin: (c) => ({ id: "r", resource: c.resource }),
    });
    assert.deepStrictEqual(plugins, [{ id: "p" }, { id: "r", resource: config.resource }]);
    assert.throws(() => mcpAuthPlugins(config, { oauthProvider: () => ({}) }), /resourcePlugin/);
    assert.strictEqual(seen[0].accessTokenExpiresIn, 900);
    assert.strictEqual(seen[0].refreshTokenExpiresIn, 2592000);
    assert.deepStrictEqual(seen[0].resources, [config.resource]);
    assert.strictEqual(seen[0].allowDynamicClientRegistration, false);
    // Resource endpoints are server-only in 1.7.29, so the hooks are pinned here.
    assert.strictEqual(await seen[0].clientPrivileges(), false);
    assert.strictEqual(await seen[0].resourcePrivileges(), false);
  });
});

describe("T19 narrowed provider import", () => {
  test("only server/auth.mjs imports the OAuth provider; CIMD stays in auth.mjs and academy/cimd.mjs", () => {
    const root = fileURLToPath(new URL("../server", import.meta.url));
    const files = [];
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(mjs|js|ts)$/.test(name)) files.push(p);
      }
    };
    walk(root);
    assert.ok(files.length > 5);
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      const isRootAuth = f.endsWith(`${sep}auth.mjs`) && dirname(f) === root;
      if (!isRootAuth && !f.endsWith(`${sep}academy${sep}cimd.mjs`)) {
        assert.doesNotMatch(text, /@better-auth\/cimd/, f);
      }
      if (!isRootAuth) {
        assert.doesNotMatch(text, /@better-auth\/oauth-provider/, f);
      }
    }
  });
});
