import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { betterAuth, getCurrentAdapter } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import { getIssuer, oauthProvider } from "@better-auth/oauth-provider";
import { cimd } from "@better-auth/cimd";
import { REVIEWER_EMAIL, REVIEWER_ID } from "./academy/reviewer.mjs";
import { academyCimdOptions } from "./academy/cimd.mjs";
import { academyDcrPlugin } from "./academy/dcr.mjs";
import { tokenRefusalLogPlugin } from "./academy/token-refusal-log.mjs";
import pg from "pg";
import { TRUSTED_IP_HEADER } from "./middleware/rate-limit.mjs";
import { dbSslConfig } from "./db-ssl.mjs";
import { DB_POOL } from "./db-pool.mjs";
import { academyMcpResourcePlugin } from "./academy/mcp-resource.mjs";
import {
  isAuthorizationCodeRow,
  needsFence,
  oauthFencePlugin,
  stampCodeValue,
} from "./academy/oauth-fence.mjs";
import { withConflictRetry } from "./academy/conflict-retry.mjs";
import {
  practiceFallbackFromEnv,
  practiceFlagsFromEnv,
  practiceScopePlugin,
} from "./academy/practice-gate.mjs";
import { pilotBootLines, readPilotConfig } from "./academy/pilot-config.mjs";
import { bootPilotAllowlist } from "./academy/session/content-gate.mjs";
import { logFenceOutcome } from "./academy/runtime-report.mjs";
import {
  readMcpAuthConfig,
  mcpAuthPlugins,
  advertisedAuthMetadata,
  authRelPath,
  isBlockedAuthPath,
} from "./academy/mcp-auth.mjs";
import {
  ZITADEL_CALLBACK_PATH,
  ZITADEL_PROVIDER_ID,
  createZitadelUserInfo,
  readZitadelConfig,
  refuseZitadelCrossLink,
} from "./zitadel.mjs";

const { Pool } = pg;

const isProduction = process.env.NODE_ENV === "production";

// No DATABASE_URL guard here, deliberately: server/routes/attempts.mjs and
// server/routes/account.mjs both import this module statically, and ES
// module imports are hoisted — their static `import "../auth.mjs"` runs
// before app.mjs's own top-level code (including its initDb() try/catch)
// gets a chance to. A throw here would fire as an unhandled top-level
// exception, bypassing that try/catch's clean "[db] Fatal:" + process.exit(1)
// entirely. The DATABASE_URL-is-required check lives in db.mjs's initDb()
// instead, which every one of this module's importers transitively waits on
// first (app.mjs awaits it before touching anything auth-related) — pg.Pool
// itself doesn't validate or connect at construction time, so building one
// here with an unset connection string is inert until actually queried, by
// which point initDb() has already either succeeded or exited the process.
//
// Shared with server/routes/account.mjs for self-service deletion — see
// there for why that route reads "user" directly instead of going through
// better-auth's own admin-only removeUser API.
export const authPool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: dbSslConfig(isProduction),
  max: DB_POOL.auth,
  connectionTimeoutMillis: DB_POOL.connectionTimeoutMillis,
});

// Same reason as db.mjs's pool.on("error"): an idle client whose backend
// goes away emits "error", and an unhandled "error" event kills the process.
// better-auth 1.7 checks its schema when it initializes, so this pool now
// holds an idle connection from boot on, not only after the first sign-in;
// without this handler a database blip crashed the pod instead of failing
// /readyz (tests/readyz-live.test.mjs).
authPool.on("error", (err) => {
  console.error("[auth] Idle client error:", err.message);
});

/**
 * Called explicitly from app.mjs's initDb() try/catch, not run at module
 * load — same hoisting reasoning as the comment above. better-auth signs
 * session cookies with a public, hardcoded dev secret when BETTER_AUTH_SECRET
 * is unset; in production that would let anyone forge a valid session cookie
 * for any user id, silently (no error, no log line — sign-in just "works").
 * BETTER_AUTH_SECRET is one of four values this app's manual deploy checklist
 * asks an operator to push via secret_env_vars, so treating a missing one as
 * fatal-at-boot (like DATABASE_URL) is the only way to be sure it's not
 * quietly skipped.
 */
export function assertAuthSecretConfigured() {
  if (isProduction && !process.env.BETTER_AUTH_SECRET) {
    throw new Error(
      "BETTER_AUTH_SECRET is not set in production. Refusing to start: better-auth " +
        "would otherwise sign session cookies with its own public, hardcoded dev " +
        "secret, letting anyone forge a valid session for any user.",
    );
  }
}

/**
 * ZITADEL is optional: registered only when all three of its variables are
 * set. A half-set configuration registers nothing here and fails the boot in
 * assertZitadelConfigValid (called from app.mjs next to the secret check) —
 * not at module load, for the same hoisting reason as above.
 */
const zitadel = readZitadelConfig(process.env);

export function assertZitadelConfigValid() {
  if (zitadel.problem) throw new Error(zitadel.problem);
}

/**
 * ACADEMY_MCP_AUTH: validated like ZITADEL (read at load, thrown from
 * assertMcpAuthConfigValid at boot). When on, mcpAuthPlugins registers the
 * oauthProvider plugin; when off it returns [].
 */
const mcpAuth = readMcpAuthConfig(process.env, { isProduction });

export function assertMcpAuthConfigValid() {
  if (mcpAuth.problem) throw new Error(mcpAuth.problem);
  if (mcpAuth.config) {
    console.warn(
      "[mcp-auth] ACADEMY_MCP_AUTH=on: OAuth provider registered (no client, no public route mounted).",
    );
  }
}

/** The validated personal-endpoint config; undefined while ACADEMY_MCP_AUTH is off. */
export const mcpAuthConfig = mcpAuth.config;

/**
 * The provider's own authorization server metadata, read through the
 * server-side API (the HTTP route under /api/auth is blocked), without the
 * introspection members: introspection is blocked, so it is not advertised.
 * Undefined while the flag is off.
 */
export const asServerMetadata = mcpAuth.config
  ? async () =>
      advertisedAuthMetadata(await auth.api.getOAuthServerConfig({ asResponse: false }), mcpAuth.config)
  : undefined;

/** What the client needs to decide which sign-in buttons to show. */
export function zitadelSignIn() {
  return zitadel.config ? { providerId: ZITADEL_PROVIDER_ID, label: zitadel.config.displayName } : null;
}

/**
 * githubLogin is stored as a custom field because MCTL_ACADEMY_MODERATORS
 * (see app.mjs) allowlists by GitHub username, and better-auth's built-in
 * user table has no such column — only name/email/image, none of which is
 * guaranteed to be the GitHub login.
 *
 * It is deliberately declared `input: false` below: better-auth's public
 * POST /api/auth/update-user accepts any additionalField that isn't marked
 * input: false, and this field gates the moderator/admin-stats allowlists —
 * if it were writable there, any signed-in user could self-elevate by
 * PATCHing their own githubLogin to an allowlisted name.
 *
 * The cost of that is that better-auth's own OAuth-profile mapping
 * (mapProfileToUser below) is filtered by that exact same `input: false`
 * flag before the value ever reaches the DB — better-auth has no separate
 * "settable by the provider, not by the user" flag, so the profile-mapped
 * value is silently dropped on both signup and sign-in, and githubLogin
 * stays null forever. (Discovered 2026-08-10: the admin-stats/moderator
 * gates 404'd for an allowlisted, signed-in user because of this.)
 *
 * So the login is written by this module, not by better-auth's field
 * system, and the update-user endpoint's protection is untouched. It is
 * written synchronously, as part of the sign-in that maps the GitHub
 * account, before that sign-in's session exists:
 *
 * - a first sign-in: user.create.before puts it into the INSERT of the user
 *   row, in the same transaction that creates the GitHub account row;
 * - a returning (or newly e-mail-linked) user: session.create.before sets it
 *   on the existing row before the session row is written. That also
 *   self-heals a row whose login is missing or stale (a renamed GitHub
 *   account).
 *
 * mapProfileToUser hands the login to those hooks through request-scoped
 * state (githubSignInScope), not through anything that outlives the
 * request: an earlier in-process Map keyed by account id was lost on a
 * restart and was invisible to a second replica, and it was drained by a
 * best-effort session.create.after hook, so a moderator could sign in and
 * still not be recognised (mctl-academy#209).
 */

/** @type {AsyncLocalStorage<{ githubLogin?: string, persisted?: boolean }>} */
const githubSignInScope = new AsyncLocalStorage();

/**
 * mapProfileToUser for GitHub: remember the login for this request's hooks.
 * Outside a handleAuthRequest scope there is nowhere to keep it, and a
 * sign-in that cannot store the login must not pass for one that has none:
 * the allowlists would then quietly fail shut for an allowlisted user.
 *
 * @param {{ login?: unknown }} profile
 */
function rememberGithubLogin(profile) {
  const scope = githubSignInScope.getStore();
  if (!scope) throw new Error("GitHub sign-in outside handleAuthRequest: githubLogin cannot be stored");
  if (typeof profile.login !== "string" || profile.login === "") {
    throw new Error("GitHub profile has no login");
  }
  scope.githubLogin = profile.login;
  return { githubLogin: profile.login };
}

/** @type {AsyncLocalStorage<{ stamp?: string }>} */
const oauthFenceScope = new AsyncLocalStorage();
const currentOauthStamp = () => oauthFenceScope.getStore()?.stamp;

/** "<nonce>/<database snapshot>" for one request, or undefined if unreadable. */
async function captureOauthStamp() {
  try {
    const { rows } = await authPool.query("SELECT pg_current_snapshot()::text AS s");
    return `${randomUUID()}/${rows[0].s}`;
  } catch (err) {
    console.error("[mcp-auth] request fence capture failed:", err?.code || "unknown");
    return undefined;
  }
}

/**
 * The practice-scope check (issue #746), built only with ACADEMY_PRACTICE_SCOPES on: one before-hook at authorize,
 * consent, continue and token keeps a practice scope out of the grants and tokens of any account or client that is
 * not the pilot's, and fills a missing `scope` with the baseline. See server/academy/practice-gate.mjs.
 */
/**
 * The MCP pilot's question list, read once at every boot whatever the flags say (R26); server/app.mjs logs its state.
 * The same load serves the MCP adapter (app.mjs); here it decides whether the read phase, and so
 * `academy:practice.read`, can be in effect.
 */
export const pilotAllowlist = bootPilotAllowlist();
const practiceScope = mcpAuth.config?.practice
  ? readPracticeScopeConfig(process.env, undefined, pilotAllowlist)
  : null;
/** The flags the scope gate was built with, or null without the latch: what a boot test reads. */
export const practiceScopeFlags = practiceScope ? { ...practiceScope.flags } : null;

export const reviewerLoginEnabled = Boolean(mcpAuth.config) && process.env.ACADEMY_REVIEWER_LOGIN === "on";

export const auth = betterAuth({
  ...(reviewerLoginEnabled
    ? {
        emailAndPassword: { enabled: true, disableSignUp: true, requireEmailVerification: true },
        hooks: {
          before: createAuthMiddleware(async (ctx) => {
            if (ctx.path !== "/sign-in/email") return;
            const body = ctx.body;
            const email = body && typeof body === "object" && "email" in body ? body.email : undefined;
            if (typeof email !== "string" || email.toLowerCase() !== REVIEWER_EMAIL) {
              throw new APIError("UNAUTHORIZED", { message: "Invalid email or password" });
            }
          }),
        },
      }
    : {}),
  database: authPool,
  secret: process.env.BETTER_AUTH_SECRET,
  baseURL: process.env.BETTER_AUTH_URL,
  trustedOrigins: [process.env.PUBLIC_BASE_URL].filter(Boolean),
  // The library's own rate limits are keyed by client address, by default from
  // X-Forwarded-For. Behind Traefik that header holds the Cloudflare edge, so
  // unrelated users shared one bucket. Use the header our own limiter trusts
  // (see middleware/rate-limit.mjs).
  advanced: { ipAddress: { ipAddressHeaders: [TRUSTED_IP_HEADER] } },
  user: {
    additionalFields: {
      githubLogin: {
        type: "string",
        required: false,
        input: false,
      },
    },
  },
  account: {
    // The app never calls the GitHub/Google API again after login, so the
    // stored access/refresh tokens are pure liability if the DB ever leaks.
    encryptOAuthTokens: true,
  },
  // better-auth's session table has ipAddress/userAgent columns, and its
  // internal-adapter unconditionally populates both on every sign-in (see
  // node_modules/better-auth/dist/db/internal-adapter.mjs's createSession) —
  // there is no top-level option to disable capturing them, only this
  // per-write hook. PRIVACY.md commits to "the minimum needed... and nothing
  // else"; this app has no use for either field (no security dashboards, no
  // "sign out other devices" UI), so scrubbing them before they're written
  // keeps the promise rather than requiring a PRIVACY.md rewrite to match
  // better-auth's own defaults.
  databaseHooks: {
    ...(mcpAuth.config
      ? {
          verification: {
            create: {
              before: async (row) => {
                if (!isAuthorizationCodeRow(row)) return;
                const stamp = currentOauthStamp();
                // false: no row is stored and the provider answers server_error.
                if (!stamp) return false;
                return { data: { ...row, value: stampCodeValue(row.value, stamp) } };
              },
            },
          },
        }
      : {}),
    // A first GitHub sign-in: the login goes into the user row's own INSERT.
    user: {
      create: {
        before: async (user) => {
          const scope = githubSignInScope.getStore();
          if (!scope?.githubLogin) return;
          scope.persisted = true;
          return { data: { ...user, githubLogin: scope.githubLogin } };
        },
      },
    },
    session: {
      create: {
        before: async (session, ctx) => {
          if (ctx?.path === "/sign-in/email" && session.userId !== REVIEWER_ID) {
            throw new APIError("UNAUTHORIZED", { message: "Invalid email or password" });
          }
          // A returning GitHub user: the login is set before the session
          // row exists. Through the adapter in use, so a transaction, if
          // one is open, is not waited on from a second pool client. A
          // failure fails the sign-in rather than issuing a session whose
          // user the allowlists cannot recognise.
          const scope = githubSignInScope.getStore();
          if (scope?.githubLogin && !scope.persisted) {
            const fallback = ctx?.context?.adapter;
            const adapter = fallback ? await getCurrentAdapter(fallback) : undefined;
            if (!adapter) throw new Error("no database adapter to store githubLogin with");
            await adapter.update({
              model: "user",
              where: [{ field: "id", value: session.userId }],
              update: { githubLogin: scope.githubLogin },
            });
            scope.persisted = true;
          }
          return { data: { ...session, ipAddress: null, userAgent: null } };
        },
      },
    },
    // See server/zitadel.mjs: no implicit e-mail linking across the ZITADEL
    // boundary, in either direction. GitHub <-> Google linking is unchanged.
    account: {
      create: {
        before: async (account, ctx) => {
          // The shared synthetic account must never acquire a social identity.
          if (account.userId === REVIEWER_ID) {
            throw new APIError("FORBIDDEN", { message: "Reviewer account linking is disabled" });
          }
          await refuseZitadelCrossLink(async (userId) => {
            // A first sign-in creates the user and the account in one
            // better-auth transaction. Asking through that transaction's
            // adapter keeps the lookup on the connection already held,
            // rather than waiting on a second pool client per sign-up.
            const fallback = ctx?.context?.adapter;
            const adapter = fallback ? await getCurrentAdapter(fallback) : undefined;
            if (adapter) {
              const rows = await adapter.findMany({
                model: "account",
                where: [{ field: "userId", value: userId }],
              });
              return rows.map((row) => row.providerId);
            }
            // Reached only when the hook runs outside any endpoint context,
            // which better-auth's own sign-in paths never do; kept so such a
            // caller still gets an answer rather than a crash.
            const { rows } = await authPool.query(`SELECT "providerId" FROM "account" WHERE "userId" = $1`, [
              userId,
            ]);
            return rows.map((row) => row.providerId);
          }, account);
        },
      },
    },
  },
  // Only registering a provider when both its id and secret are actually
  // set — rather than defaulting missing values to "" — so an unconfigured
  // environment gets better-auth's own clean "provider not found" error
  // instead of silently attempting an OAuth handshake with empty
  // credentials, which the old hand-rolled route's explicit 503 avoided and
  // this should too.
  socialProviders: {
    ...(process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET
      ? {
          github: {
            clientId: process.env.GITHUB_CLIENT_ID,
            clientSecret: process.env.GITHUB_CLIENT_SECRET,
            // better-auth drops the returned githubLogin (input: false);
            // the hooks above store it. See the comment above
            // githubSignInScope.
            mapProfileToUser: rememberGithubLogin,
          },
        }
      : {}),
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? {
          google: {
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          },
        }
      : {}),
  },
  plugins: [
    ...(zitadel.config
      ? [
          genericOAuth({
            config: [
              {
                providerId: ZITADEL_PROVIDER_ID,
                // better-auth 1.7 takes the expected issuer from this document
                // (it dropped the `issuer` option) and rejects a callback whose
                // `iss` names another one; the document is the issuer's own,
                // and createZitadelUserInfo checks that it names this issuer.
                discoveryUrl: `${zitadel.config.issuer}/.well-known/openid-configuration`,
                // Without discovery's issuer and JWKS the plugin would register
                // the provider with no ID-token verification of its own; skip
                // it instead (the plugin retries discovery on the next request).
                requireIdTokenVerification: true,
                // The URI registered in ZITADEL, not 1.7's default
                // /api/auth/callback/zitadel; handleAuthRequest forwards it.
                redirectURI: zitadel.config.redirectURI,
                clientId: zitadel.config.clientId,
                clientSecret: zitadel.config.clientSecret,
                authentication: "basic",
                scopes: ["openid", "email", "profile"],
                pkce: true,
                // The account id stays the verified ID-token `sub`, as in 1.6.
                // 1.7's default for an OIDC provider reads `profile.sub`, which
                // createZitadelUserInfo does not return; naming it here keeps
                // the account key independent of how discovery went.
                accountSubject: ({ profile }) => {
                  if (typeof profile.id !== "string" || profile.id === "") {
                    throw new Error("ZITADEL profile has no verified subject");
                  }
                  return profile.id;
                },
                getUserInfo: createZitadelUserInfo(zitadel.config),
                // Never a githubLogin: the allowlists name a ZITADEL user only
                // as zitadel:<sub> (server/allowlist.mjs).
                mapProfileToUser: () => ({}),
              },
            ],
          }),
        ]
      : []),
    ...mcpAuthPlugins(mcpAuth.config, {
      oauthProvider,
      resourcePlugin: academyMcpResourcePlugin,
      cimdPlugin: () => cimd(academyCimdOptions()),
      // The parameter is annotated so the arrow is not context-sensitive: an
      // untyped one defers inference and loses the provider's endpoints from auth.api.
      dcrPlugin: (/** @type {{ dcr?: boolean, dcrRedirectUris?: readonly string[] }} */ config) =>
        academyDcrPlugin(config, { createAuthMiddleware, APIError }),
    }),
    ...(mcpAuth.config ? [oauthFencePlugin(currentOauthStamp)] : []),
    // After the provider: logs why /oauth2/token refused a client (invalid_client).
    ...(mcpAuth.config ? [tokenRefusalLogPlugin()] : []),
    // After the provider: its own before-hook verifies the signature of `oauth_query` first.
    ...(practiceScope
      ? [
          practiceScopePlugin({
            ...practiceScope,
            getUser: async (headers) => (await auth.api.getSession({ headers }))?.user ?? null,
            getIssuer,
          }),
        ]
      : []),
  ],
});

/**
 * The practice-scope configuration as the server reads it from an environment: the pilot values, the flags of
 * practiceFlagsFromEnv and the consent-request fallback, and one boot line per pilot value with its name and state,
 * never its value (R7). Exported so a test can read an environment of its own.
 *
 * R7 is read here as "logged with the latch": the lines are written only when the latch (ACADEMY_PRACTICE_SCOPES) is
 * on, because with it off no practice scope exists and the pilot is off whatever the values say. Leaving a latch-off
 * boot's output unchanged is a choice made here, not a property that a test enforces. Rollout step 3 sets the values
 * and the latch together, so the activation check reads these lines on that boot.
 *
 * The read phase also needs the question list `loaded` (practiceFlagsFromEnv): `list` is the boot list unless a test
 * passes one of its own.
 *
 * @param {Record<string, string | undefined>} env
 * @param {(line: string) => void} [warn]
 * @param {import("./academy/session/content-gate.mjs").Allowlist} [list]
 */
export function readPracticeScopeConfig(
  env,
  warn = (line) => console.warn(line),
  list = bootPilotAllowlist(),
) {
  const pilot = readPilotConfig(env);
  for (const line of pilotBootLines(pilot)) warn(line);
  return { pilot, flags: practiceFlagsFromEnv(env, list?.state), fallback: practiceFallbackFromEnv(env) };
}

/**
 * The /api/auth/* handler. Everything goes to better-auth unchanged except
 * ZITADEL's registered callback path, which better-auth 1.7 no longer
 * mounts: it is served by the shared callback route for the same provider,
 * with the query (code, state, iss) intact. Only when ZITADEL is
 * configured; otherwise the path stays a 404 like any unknown route.
 *
 * Every request runs in its own githubSignInScope; a GitHub sign-in through
 * any other entry point refuses to complete (rememberGithubLogin).
 *
 * @param {Request} request
 */
export function handleAuthRequest(request) {
  const url = new URL(request.url);
  if (zitadel.config && url.pathname === ZITADEL_CALLBACK_PATH) {
    url.pathname = `/api/auth/callback/${ZITADEL_PROVIDER_ID}`;
    request = new Request(url, request);
  }
  // With the provider registered, its client-writing endpoints answer as an
  // unknown /api/auth path: clients are created only server-side.
  if (mcpAuth.config) {
    if (isBlockedAuthPath(authRelPath(request.url), mcpAuth.config)) {
      url.pathname = "/api/auth/__blocked__";
      request = new Request(url, request);
    }
  }
  // One scope per request: what a GitHub sign-in maps is visible to that
  // sign-in's database hooks and to nothing else.
  const rel = authRelPath(request.url);
  const run = (req) => githubSignInScope.run({}, () => auth.handler(req));
  // better-auth's sign-out swallows a failed session delete (a deadlock, #666):
  // it answers 200 and clears the cookies while the row, and so every access
  // token bound to it, lives on. Read the session first, then make sure the
  // row is gone with an idempotent delete, repeated once on a deadlock. The
  // database triggers revoke the session's access tokens on that delete.
  const handle =
    request.method === "POST" && rel === "/sign-out"
      ? async () => {
          const before = await auth.api.getSession({ headers: request.headers }).catch(() => null);
          const res = await run(request);
          const id = before?.session?.id;
          if (!id || !res.ok) return res;
          try {
            await withConflictRetry("sign-out", () =>
              authPool.query('DELETE FROM "session" WHERE id = $1', [id]),
            );
          } catch (err) {
            console.error("[auth] sign-out cleanup failed:", err?.code || err?.message);
            // No cookie change: the session still exists, so the caller can sign out again.
            return Response.json({ error: "sign_out_failed" }, { status: 500 });
          }
          return res;
        }
      : () => run(request);
  if (mcpAuth.config && needsFence(rel)) {
    // Request fence (#661): captured before better-auth reads the session or the
    // consent, so a grant change committed after this point makes the request's
    // later writes stale.
    return captureOauthStamp().then((stamp) => {
      // An unfenced consent write would be rejected by the database as a 500.
      if (!stamp && rel === "/oauth2/consent") {
        // The fence's own refusal: log it like any other refusal on a fenced path.
        const refused = Response.json({ error: "temporarily_unavailable" }, { status: 503 });
        logFenceOutcome(rel, refused);
        return refused;
      }
      return Promise.resolve(oauthFenceScope.run({ stamp }, handle)).then((res) => {
        logFenceOutcome(rel, res);
        return res;
      });
    });
  }
  return handle();
}
