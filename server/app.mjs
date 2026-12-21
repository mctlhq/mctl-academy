import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  auth,
  authPool,
  handleAuthRequest,
  assertAuthSecretConfigured,
  assertZitadelConfigValid,
  assertMcpAuthConfigValid,
  mcpAuthConfig,
  asServerMetadata,
  zitadelSignIn,
  reviewerLoginEnabled,
  pilotAllowlist,
} from "./auth.mjs";
import { isAllowlisted, warnIgnoredAllowlistEntries } from "./allowlist.mjs";
import { attemptsRouter } from "./routes/attempts.mjs";
import { accountRouter } from "./routes/account.mjs";
import { createPracticeSessionsRouter } from "./routes/practice-sessions.mjs";
import { createConnectionsRouter } from "./routes/account-connections.mjs";
import { votesRouter } from "./routes/votes.mjs";
import {
  initDb,
  checkDbReady,
  insertQuestionReport,
  listRecentQuestionReports,
  getAdminStats,
  getUserLatestAttemptsIn,
  getAttemptsIndexState,
  getAppPool,
} from "./db.mjs";
import { createAttemptsIndexGuard } from "./academy/attempts-index.mjs";
import { isKnownQuestionId } from "./questions.mjs";
import { rateLimit } from "./middleware/rate-limit.mjs";
import { requireSameOrigin } from "./middleware/csrf.mjs";
import {
  securityHeaders,
  applySecurityHeaders,
  applySecurityHeadersToResponse,
} from "./middleware/security-headers.mjs";
import { NOINDEX_ROBOTS_TAG, classifySpaPath, createSpaHandler, loadCourseCatalog } from "./spa.mjs";
import { LLMS_TXT_CONTENT_TYPE, LLMS_TXT_PATH, buildLlmsTxt } from "./llms-txt.mjs";
import {
  MARKDOWN_CONTENT_TYPE,
  MARKDOWN_DESCRIBEDBY_LINK,
  acceptsMarkdown,
  buildMarkdownPage,
  classifyMarkdownPath,
  markdownPagePath,
  markdownPathOf,
} from "./markdown-pages.mjs";
import { FLAG_GATED_SPA_PATHS } from "../client/src/seo/spaRoutes.mjs";
import { apiErrorLog } from "./middleware/request-log.mjs";
import { loadAcademyCatalog } from "./academy/catalog.mjs";
import { mountAcademyMcp } from "./academy/mcp.mjs";
import { mountAppFrame } from "./academy/app-frame.mjs";
import { mountPersonalMcp } from "./academy/mcp-me.mjs";
import { isDashboardEnabled, isStudyPlanEnabled } from "./academy/dashboard-widget.mjs";
import { isRequestLogEnabled, REQUEST_LOG_FLAG } from "./academy/mcp-request-log.mjs";
import { createBearerVerifier } from "./academy/bearer.mjs";
import { MCP_AUTH_INVARIANTS, authRelPath } from "./academy/mcp-auth.mjs";
import { MAX_BODY_BYTES, readBounded } from "./academy/mcp-guards.mjs";
import { startLedgerSweep } from "./academy/oauth-ledger-sweep.mjs";
import {
  MOCK_SESSIONS_FLAG,
  isMockSessionsEnabled,
  isSessionsEnabled,
  loadSessionRuntime,
} from "./academy/session/runtime.mjs";
import { withMockAvailability } from "./academy/mock-availability.mjs";
import { createPracticeFromEnv } from "./academy/session/mcp-practice.mjs";
import { allowlistBootLine } from "./academy/session/content-gate.mjs";
import { WEB_USERS_VAR, bootLine, parseWebPracticeUsers } from "./academy/pilot-config.mjs";

export const app = new Hono();

// Applied first so it wraps every response below, including the static
// SPA fallback — a security header baseline is not just an API concern.
app.use("*", securityHeaders);

// One log line per /api/* failure (status >= 400), with no learner data; see
// server/middleware/request-log.mjs. Registered before every API route so it
// also sees better-auth's and the rate limiter's responses.
app.use("/api/*", apiErrorLog());

/**
 * A handler throwing unwinds past securityHeaders' post-next() code (that's
 * how middleware works — a rejected next() skips straight to the nearest
 * catch), so Hono's default 500 would otherwise ship with no security
 * headers at all. This is the only other place a response leaves the app.
 *
 * Exported (rather than inlined into app.onError below) so
 * tests/security-headers.test.mjs can register this exact function on a
 * throwaway probe app instead of a hand-duplicated copy — a change here that
 * drops applySecurityHeaders() breaks that test too, not just this file.
 *
 * HTTPException is handled first and returned via its own getResponse():
 * it's Hono's mechanism for *intentional* HTTP responses raised as
 * exceptions (auth/validation libraries use it), and none of this app's own
 * code throws it today — but folding it into the generic 500 branch would
 * turn a deliberate 401/429/etc. into a wrong, generic 500 the moment
 * something in the dependency chain starts using it.
 */
export function errorHandler(err, c) {
  if (err instanceof HTTPException) {
    // getResponse() builds its own Response, never assigned to c.res, so
    // c.header() has nothing to attach to here — headers go on that
    // Response object directly. See applySecurityHeadersToResponse's doc
    // comment for why mutating it is safe.
    return applySecurityHeadersToResponse(err.getResponse(), c?.req?.path || "");
  }
  console.error("[onError] Unhandled:", err.message);
  c.status(500);
  applySecurityHeaders(c);
  return c.json({ error: "Internal server error" });
}
app.onError(errorHandler);

// Both fatal-on-failure by design, in production: a missing DATABASE_URL or
// BETTER_AUTH_SECRET must stop the pod from ever serving traffic rather than
// silently run with a broken data layer or a forgeable session secret. The
// process exits and lets Kubernetes restart it according to its restart
// policy. See the comments on initDb() in db.mjs and
// assertAuthSecretConfigured() in auth.mjs.
let courseCatalog;
try {
  await initDb();
  // Read at boot, not per request: without it every course page would 404,
  // so an image missing client/src/course-catalog.json must not start.
  courseCatalog = loadCourseCatalog();
  assertAuthSecretConfigured();
  assertZitadelConfigValid();
  assertMcpAuthConfigValid();
  // No timer and no query unless ACADEMY_MCP_AUTH is on (config is undefined).
  startLedgerSweep({ pool: authPool, config: mcpAuthConfig });
} catch (err) {
  console.error("[boot] Fatal:", err.message);
  process.exit(1);
}
// What mountAcademyMcp actually did, for GET /api/mcp-status: the status must
// follow the route table, not re-read the environment.
let catalogMcpMounted = false;
// The one mount state, read by GET /api/mcp-status and by /llms.txt, so the
// file cannot name an endpoint the status reports as off.
// showcase: the home page's first-party frame of the catalogue view (issue #817).
let appShowcaseMounted = false;
const mcpMountState = () => ({
  catalog: catalogMcpMounted,
  personal: Boolean(mcpAuthConfig),
  showcase: appShowcaseMounted,
});
// Opt-in local MCP adapter (anonymous, read-only catalogue). Off unless
// ACADEMY_MCP=on; when on, a missing or corrupt generated artefact is fatal
// at boot, like the catalogue above. Registered before the static/SPA
// fallback below so /mcp never reaches it.
try {
  // Loaded once and shared by both transports; nothing is loaded with the flag off.
  // With ACADEMY_MCP_MOCK_AVAILABILITY exactly "on" (A7-D6) every course also carries the counts of its mock
  // (server/academy/mock-availability.mjs); an unreadable mock block is fatal here, like any catalogue fault.
  // With the flag off the catalogue is the one of main, untouched.
  const mockAvailabilityTool = process.env.ACADEMY_MCP_MOCK_AVAILABILITY === "on";
  if (mockAvailabilityTool && process.env.ACADEMY_MCP !== "on") {
    console.warn("[boot] ACADEMY_MCP_MOCK_AVAILABILITY=on ignored: ACADEMY_MCP is not on");
  }
  const academyCatalog =
    process.env.ACADEMY_MCP === "on"
      ? mockAvailabilityTool
        ? withMockAvailability(loadAcademyCatalog())
        : loadAcademyCatalog()
      : undefined;
  // Personal /mcp/me first, so it is matched before the anonymous /mcp router
  // (whose catch-all would otherwise take it). Mounts nothing with the
  // ACADEMY_MCP_AUTH flag off.
  const dashboard = isDashboardEnabled(process.env);
  const plan = isStudyPlanEnabled(process.env);
  const requestLog = isRequestLogEnabled(process.env);
  // The MCP pilot's question list (issue #746, R26): its state, read once at boot by server/auth.mjs, on every boot
  // whatever the flags say, so rollout step 2 can check it before ACADEMY_MCP_SESSION_READ is on.
  console.log(allowlistBootLine(pilotAllowlist));
  // The practice tools of /mcp/me (issue #746): undefined, and so nothing changes, unless ACADEMY_MCP_SESSION_READ is
  // on together with what it needs. The session runtime is built later in this file, hence the getter.
  const practice = createPracticeFromEnv({
    env: process.env,
    authPool,
    mcpAuthConfig,
    sessionsOn: isSessionsEnabled(process.env),
    runtime: () => sessionRuntime,
    // The one boot load of the question list, the same one the OAuth scope gate reads (server/auth.mjs).
    allowlist: pilotAllowlist,
  });
  let personalMounted = false;
  if (
    mountPersonalMcp(app, {
      config: mcpAuthConfig,
      verifier:
        mcpAuthConfig &&
        createBearerVerifier({
          pool: authPool,
          resource: mcpAuthConfig.resource,
          allowDiscovered: mcpAuthConfig.cimd === true,
          allowDynamic: mcpAuthConfig.dcr === true,
        }),
      asServerMetadata,
      catalog: academyCatalog,
      getUserLatestAttemptsIn,
      attemptsIndexState: createAttemptsIndexGuard({ read: getAttemptsIndexState }),
      dashboard,
      plan,
      requestLog,
      ...(practice ? { practice } : {}),
    })
  ) {
    personalMounted = true;
    // The only evidence of the flag in a deployed pod: /mcp/me needs a token.
    if (dashboard) console.log("[mcp] dashboard view: on");
    // The plan is part of the dashboard card: without it, one warning and a boot.
    if (plan && dashboard) console.log("[mcp] dashboard study plan: on");
    else if (plan) console.warn("[boot] ACADEMY_MCP_STUDY_PLAN=on ignored: ACADEMY_MCP_DASHBOARD is not on");
    // Limits by the path handleAuthRequest serves, not by Hono's match of the
    // string as sent: the two differ for some spellings (see authRelPath).
    const onAuthPaths = (rels, ...limits) => {
      for (const limit of limits) {
        app.on("POST", "/api/auth/*", (c, next) =>
          rels.includes(authRelPath(c.req.raw.url)) ? limit(c, next) : next(),
        );
      }
    };
    // The provider's token and revoke endpoints take unauthenticated POSTs.
    const tokenLimiter = rateLimit({
      windowMs: MCP_AUTH_INVARIANTS.rateWindowMs,
      max: MCP_AUTH_INVARIANTS.tokenEndpointRateMax,
      store: new Map(),
    });
    onAuthPaths(["/oauth2/token", "/oauth2/revoke"], tokenLimiter);
    // Registration is unauthenticated with ACADEMY_MCP_DCR=on; with it off the
    // path answers as unknown and needs no limiter.
    if (mcpAuthConfig.dcr === true) {
      const registerLimiter = rateLimit({
        windowMs: MCP_AUTH_INVARIANTS.rateWindowMs,
        max: MCP_AUTH_INVARIANTS.registerRateMax,
        store: new Map(),
      });
      // Addresses are cheap, so the sum over all of them is bounded too. It comes
      // last: what the other two refuse does not use it up.
      const registerTotalLimiter = rateLimit({
        windowMs: MCP_AUTH_INVARIANTS.rateWindowMs,
        max: MCP_AUTH_INVARIANTS.registerTotalRateMax,
        store: new Map(),
        keyOf: () => "all",
        bucketLabel: "the bucket of all registrations together",
      });
      // /api/auth has no body cap of its own, and this path takes anyone's body.
      const registerBodyLimit = async (c, next) => {
        const text = await readBounded(c.req.raw, MAX_BODY_BYTES);
        if (text === null) {
          return c.json(
            { error: "invalid_client_metadata", error_description: "request body too large" },
            413,
          );
        }
        c.req.raw = new Request(c.req.raw, { body: text });
        return next();
      };
      onAuthPaths(["/oauth2/register"], registerLimiter, registerBodyLimit, registerTotalLimiter);
      console.log("[mcp-auth] dynamic client registration: on");
    }
  } else {
    if (dashboard) console.warn("[boot] ACADEMY_MCP_DASHBOARD=on ignored: /mcp/me is not mounted");
    if (plan) console.warn("[boot] ACADEMY_MCP_STUDY_PLAN=on ignored: /mcp/me is not mounted");
  }
  catalogMcpMounted = mountAcademyMcp(app, () => academyCatalog);
  // After /mcp, whose flags it requires; a showcase flag without them is fatal like a view without its endpoint.
  appShowcaseMounted = mountAppFrame(app);
  if (appShowcaseMounted) console.log("[mcp] web app showcase: on");
  // Diagnostic only, off by default: the boot line is the evidence of it in a pod.
  if (requestLog && (personalMounted || catalogMcpMounted)) console.log("[mcp] request log: on");
  else if (requestLog) console.warn(`[boot] ${REQUEST_LOG_FLAG}=on ignored: no MCP endpoint is mounted`);
} catch (err) {
  console.error("[boot] Fatal:", err.message);
  process.exit(1);
}
// Not fatal (see the function): only makes an allowlist typo visible.
warnIgnoredAllowlistEntries(process.env);

// Practice sessions (issue #707): off unless ACADEMY_SESSIONS is exactly "on". With it off nothing is read
// and no route is mounted. With it on, the question bank is loaded here, once, and a missing or corrupt
// bundle, a manifest mismatch or a catalogue that disagrees with the bank is fatal at boot, like the
// catalogue above under ACADEMY_MCP. The routes are mounted below, before the /api/* catch-all.
let sessionService;
// The runtime of the same boot (service and bank), for the practice tools of /mcp/me (issue #746).
/** @type {ReturnType<typeof loadSessionRuntime> | undefined} */
let sessionRuntime;
// The web mock exam (#710, A7): ACADEMY_MOCK_SESSIONS exactly "on" AND the session routes mounted. It adds no
// route of its own beyond GET /api/practice-sessions/mock-availability, which exists only then; it is read by
// GET /api/sign-in-options below, and the client learns it there.
let webMockSessions = false;
if (isSessionsEnabled(process.env)) {
  try {
    const mockEnabled = isMockSessionsEnabled(process.env);
    sessionRuntime = loadSessionRuntime({
      pool: getAppPool(),
      ...(mockEnabled ? { mockEnabled } : {}),
    });
    sessionService = sessionRuntime.service;
    webMockSessions = mockEnabled;
    console.log("[academy-sessions] practice sessions: on");
    if (mockEnabled) console.log("[academy-sessions] mock exam sessions: on");
  } catch (err) {
    console.error("[boot] Fatal:", err.message);
    process.exit(1);
  }
}

if (isMockSessionsEnabled(process.env) && !webMockSessions) {
  console.warn(`[boot] ${MOCK_SESSIONS_FLAG}=on ignored: ACADEMY_SESSIONS is not on`);
}

// The web practice switch (#709): exactly "on", and only meaningful with the session routes mounted. It adds
// no route; it is read by GET /api/sign-in-options below, and the client learns it there.
const webPracticeSessions =
  process.env.ACADEMY_WEB_PRACTICE_SESSIONS === "on" && sessionService !== undefined;
if (process.env.ACADEMY_WEB_PRACTICE_SESSIONS === "on") {
  if (webPracticeSessions) console.log("[academy-sessions] web practice sessions: on");
  else console.warn("[boot] ACADEMY_WEB_PRACTICE_SESSIONS=on ignored: ACADEMY_SESSIONS is not on");
}

// better-auth owns /api/auth/* wholesale — origin validation, CSRF/Fetch
// Metadata checks and secure production cookies are its concern, not a
// parallel hand-rolled middleware. See server/auth.mjs.
app.on(["POST", "GET"], "/api/auth/*", (c) => handleAuthRequest(c.req.raw));

/**
 * GET /api/sign-in-options - which optional sign-in buttons to show, and
 * whether a signed-in Progress view offers the study plan (#712).
 *
 * GitHub's button is always rendered; ZITADEL's only when the server has it
 * configured, so a deployment without the ZITADEL_* variables looks exactly
 * as before. Outside /api/auth/* because better-auth owns that prefix.
 *
 * With ACADEMY_STUDY_PLAN_WEB exactly "on" the body gains `studyPlan: true`
 * and is not cached, so switching the flag off takes the list away on the
 * next view. Otherwise neither the field nor the header is added.
 *
 * The web practice session switch (#709, A6) is carried the same way: the body
 * gains `webPracticeSessions: true` only when ACADEMY_WEB_PRACTICE_SESSIONS is
 * exactly "on" AND the session routes are mounted (ACADEMY_SESSIONS is on), so
 * the client is never told to use routes that do not exist. The field is
 * `true` or absent; the client reads a failed request or a body it cannot read
 * as an error, never as "off". With the flag off the answer is byte-identical
 * to the one before the flag existed.
 *
 * The web mock exam (#710, A7) is carried the same way, as `webMockSessions: true`:
 * only when ACADEMY_MOCK_SESSIONS is exactly "on" AND the session routes are
 * mounted. Absent otherwise, and then the answer is byte-identical to main's.
 */
const studyPlanWeb = process.env.ACADEMY_STUDY_PLAN_WEB === "on";
// The per-account web practice switch (issue #746, R27): ACADEMY_WEB_PRACTICE_SESSIONS_USERS lists Academy user ids,
// parsed fail-closed by server/academy/pilot-config.mjs (the whole list or no one; no wildcard, no login matching). It
// is read only with the session routes mounted and the global switch off. Missing, invalid or without sessions it does
// nothing: no session read, no header, the baseline bytes.
const webPracticeUsers = parseWebPracticeUsers(process.env[WEB_USERS_VAR]);
const webPracticePilotOn =
  !webPracticeSessions && sessionService !== undefined && webPracticeUsers.state === "ok";
if (!webPracticeSessions && sessionService !== undefined) {
  const line = bootLine(WEB_USERS_VAR, webPracticeUsers.state);
  if (webPracticeUsers.state === "invalid") console.warn(line);
  else console.log(line);
} else if (process.env[WEB_USERS_VAR] !== undefined) {
  console.warn(
    webPracticeSessions
      ? `[boot] ${WEB_USERS_VAR} ignored: the global switch is on`
      : `[boot] ${WEB_USERS_VAR} ignored: ACADEMY_SESSIONS is not on`,
  );
}
/** The fixed answer when the switch is on and the session lookup fails: never the baseline body (R27). */
const SIGN_IN_OPTIONS_UNAVAILABLE = { error: "temporarily_unavailable" };
app.get("/api/sign-in-options", async (c) => {
  const options = mcpAuthConfig
    ? {
        zitadel: zitadelSignIn(),
        connectedApps: true,
        ...(reviewerLoginEnabled ? { reviewerLogin: true } : {}),
      }
    : { zitadel: zitadelSignIn() };
  // The answer depends on who asks only while the switch is on; the session read is for that case alone. A lookup
  // that throws is not "signed out": answering the baseline would tell a listed user the switch is off.
  let pilotPractice = false;
  if (webPracticePilotOn) {
    let session;
    try {
      session = await auth.api.getSession({ headers: c.req.raw.headers });
    } catch {
      c.header("Cache-Control", "no-store");
      return c.json(SIGN_IN_OPTIONS_UNAVAILABLE, 503);
    }
    const id = session?.user?.id;
    pilotPractice = typeof id === "string" && webPracticeUsers.users.has(id);
  }
  // A non-listed answer equals the baseline, headers included (R27): no-store is added for the listed user only.
  // The reviewer-login option is the same for every caller, so it keeps its own no-store independently.
  if (!studyPlanWeb && !webPracticeSessions && !webMockSessions && !pilotPractice && !reviewerLoginEnabled)
    return c.json(options);
  c.header("Cache-Control", "no-store");
  return c.json({
    ...options,
    ...(studyPlanWeb ? { studyPlan: true } : {}),
    ...(webPracticeSessions || pilotPractice ? { webPracticeSessions: true } : {}),
    ...(webMockSessions ? { webMockSessions: true } : {}),
  });
});

/**
 * GET /api/mcp-status - whether the anonymous catalog MCP is mounted.
 *
 * Read from the same flag that mounts it, so the home page can say "live" or
 * "not enabled" without probing /mcp (which would spend the caller's quota).
 * Carries no learner data and no request-derived value. The personal
 * transport is reported separately and stays false until its own GO.
 */
app.get("/api/mcp-status", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json(mcpMountState());
});

// Mount attempt sync router (issue #57)
app.route("/api/attempts", attemptsRouter);

// The five practice-session routes, only with ACADEMY_SESSIONS=on (see above). The web session is read as
// /api/attempts reads it.
if (sessionService) {
  app.route(
    "/api/practice-sessions",
    createPracticeSessionsRouter({
      service: sessionService,
      getUser: async (headers) => (await auth.api.getSession({ headers }))?.user ?? null,
    }),
  );
}

// Per-question +1/-1 voting for signed-in learners (fully auth-gated, like
// attempts — see server/routes/votes.mjs).
app.route("/api/votes", votesRouter);

// Self-service account deletion (Art 17 erasure) — not better-auth's own
// deleteUser, which requires email verification even for OAuth-only users.
// See server/routes/account.mjs.
// Connected apps (list and revoke MCP grants): only with ACADEMY_MCP_AUTH=on,
// before /api/account and the /api/* catch-all.
if (mcpAuthConfig) {
  app.route(
    "/api/account/connections",
    createConnectionsRouter({ pool: authPool, getSession: (headers) => auth.api.getSession({ headers }) }),
  );
}
app.route("/api/account", accountRouter);

// No content-safety endpoint exists by design. Whether a question is safe to
// show is decided at build time by scripts/build-content-bundle.mjs, so the
// shipped bundle contains only eligible published questions and no learner
// ever depends on a network request to be protected from drifted content.
// Withdrawing an item means marking its source in content/ and redeploying.

const VALID_REASONS = new Set(["typo", "factual_error", "unclear_stem", "bad_distractor", "other"]);

const MAX_COMMENT_LENGTH = 2000;

/**
 * /healthz and /livez both answer "is the process alive", with no dependency
 * checks — a Postgres blip must never fail liveness, or Kubernetes will
 * restart an application pod that has nothing wrong with it. /healthz is kept
 * as an alias: it is the chart's configured liveness path today.
 */
function livenessHandler(c) {
  return c.json({
    status: "ok",
    service: "mctl-academy",
    runtime: typeof Bun !== "undefined" ? "bun" : "node",
  });
}
app.get("/healthz", livenessHandler);
app.get("/livez", livenessHandler);

/**
 * /readyz answers "can this pod serve traffic" — it is the only probe allowed
 * to depend on the database. In production checkDbReady() always has a real
 * pool to query (initDb() throws at boot otherwise), so this is a genuine
 * round trip, not a cached assumption that the connection made at startup is
 * still good.
 */
app.get("/readyz", async (c) => {
  try {
    const { mode } = await checkDbReady();
    return c.json({ status: "ok", service: "mctl-academy", db: mode });
  } catch (err) {
    // Logged, not just returned: a readiness flap in production needs a
    // server-side trail to correlate against, since the 503 response body
    // alone doesn't say whether it was a timeout, an auth failure, or
    // something else.
    console.error("[readyz] Database check failed:", err.message);
    return c.json({ status: "error", service: "mctl-academy", error: "database unreachable" }, 503);
  }
});

/**
 * Question Report intake endpoint (issue #22).
 *
 * Practice mode is reachable without signing in, so this route deliberately
 * stays open to anonymous callers rather than gating it behind a session the
 * way /api/attempts is — requiring a GitHub login just to flag a bad question
 * would suppress reports from exactly the learners most likely to hit one.
 * No reporter identifier is captured (insertQuestionReport's reporterUserId
 * is never passed here, even though the column exists for a possible future
 * moderator-linked flow): rate limiting, same-origin checks, question ID
 * validation and the comment length cap are the abuse controls instead of
 * authentication.
 */
app.post("/api/reports", requireSameOrigin, rateLimit(), async (c) => {
  // Only the parse is guarded, matching routes/attempts.mjs and
  // routes/votes.mjs: a malformed body is the client's fault and 400 is the
  // truth. Everything after this -- the insert in particular -- must be
  // allowed to reach app.onError, which logs it and returns 500. A wider try
  // here reported a database outage as "Invalid JSON payload", blaming the
  // caller for a request that was perfectly valid, and logged nothing at all.
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON payload" }, 400);
  }

  const { question_id, reason, comment } = body || {};

  if (!question_id || typeof question_id !== "string") {
    return c.json({ error: "question_id is required" }, 400);
  }

  if (!reason || !VALID_REASONS.has(reason)) {
    return c.json({ error: "Invalid or missing reason" }, 400);
  }

  if (comment !== undefined && comment !== null) {
    if (typeof comment !== "string") {
      return c.json({ error: "comment must be a string" }, 400);
    }
    if (comment.length > MAX_COMMENT_LENGTH) {
      return c.json({ error: `comment must be ${MAX_COMMENT_LENGTH} characters or fewer` }, 400);
    }
  }

  if (!isKnownQuestionId(question_id)) {
    return c.json({ error: "Unknown question_id" }, 404);
  }

  const report = await insertQuestionReport({
    questionId: question_id,
    reason,
    comment: typeof comment === "string" ? comment : "",
  });

  return c.json(
    {
      success: true,
      report: {
        id: report.id,
        question_id: report.questionId,
        reason: report.reason,
        comment: report.comment,
        created_at: report.createdAt,
      },
    },
    201,
  );
});

/**
 * GET /api/reports - moderator-only.
 *
 * Reports carry learner-authored free text and a reporter user id, so this
 * listing is personal data and must never be world-readable. Access requires a
 * valid session whose user is in MCTL_ACADEMY_MODERATORS (a comma-separated
 * allowlist of GitHub logins and `zitadel:<sub>` entries; see
 * server/allowlist.mjs). With the allowlist unset the route is closed to
 * everyone, so an unconfigured environment fails shut rather than open.
 */
app.get("/api/reports", async (c) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!(await isAllowlisted(session, process.env.MCTL_ACADEMY_MODERATORS, authPool))) {
    return c.json({ error: "Not found" }, 404);
  }

  const reports = await listRecentQuestionReports();
  return c.json({
    reports: reports.map((r) => ({
      id: r.id,
      question_id: r.questionId,
      reason: r.reason,
      comment: r.comment,
      created_at: r.createdAt,
    })),
    count: reports.length,
  });
});

/**
 * GET /api/admin/stats - maintainer-only.
 *
 * Aggregate counts (sign-ups, sessions, attempts, accuracy) for an in-app
 * view of the same numbers the private Grafana dashboard shows. Gated the
 * same way /api/reports is: a valid session whose user is in
 * MCTL_ACADEMY_STATS_ADMINS (same entry format), 404 for everyone else so an
 * unconfigured environment fails shut and the route's existence isn't
 * revealed to non-admins.
 */
app.get("/api/admin/stats", async (c) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!(await isAllowlisted(session, process.env.MCTL_ACADEMY_STATS_ADMINS, authPool))) {
    return c.json({ error: "Not found" }, 404);
  }

  const stats = await getAdminStats();
  return c.json(stats);
});

// Unmatched API paths answer like an API: JSON and a real 404, never the SPA
// shell with 200 (a typo'd endpoint used to "succeed" with an HTML body).
app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));

// /llms.txt: public facts about the site for AI agents, built on every request
// from the course catalog loaded at boot (server/llms-txt.mjs). Registered
// before the static middleware so this route is the only thing that can
// answer the path: there is no llms.txt in client/public, and a stray copy in
// client/dist would never be served in its place.
//
// It advertises an MCP endpoint only while that endpoint is mounted, from the
// same state GET /api/mcp-status reports. A catalog entry the builder cannot
// read throws, and errorHandler answers 500: no partial file is served.
//
// X-Robots-Tag keeps the file out of search results (see server/llms-txt.mjs).
// No Cache-Control is set: the body follows the running release's catalog and
// flags, so a caching rule must be added on purpose; the tests pin its absence.
//
// The Content-Type is given explicitly. c.text(body) alone builds a Response
// with none and leaves it to the runtime; on Bun, which the image runs, that
// implicit type is lost when securityHeaders adds its headers afterwards, and
// the file went out as application/octet-stream. Node keeps it, so the server
// suite cannot see the difference: scripts/ci-image-smoke.sh checks the type
// on the built image.
app.get(LLMS_TXT_PATH, (c) =>
  c.text(buildLlmsTxt(courseCatalog, mcpMountState()), 200, {
    "Content-Type": LLMS_TXT_CONTENT_TYPE,
    "X-Robots-Tag": NOINDEX_ROBOTS_TAG,
  }),
);

// Markdown copies of the public pages for AI agents (server/markdown-pages.mjs),
// built per request from the catalog loaded at boot, like /llms.txt.
// Registered before the static middleware and the SPA handler, so a .md path
// is answered here and nowhere else: a copy, or a real 404 -- never a file of
// that name in client/dist and never the SPA document. The page URL itself
// answers with the copy when the request asks for text/markdown, and its HTML
// names the copy in a Link header; both vary on Accept.
//
// The Content-Type is given explicitly for the reason the /llms.txt route
// gives. No Cache-Control is set, as for /llms.txt.
const markdownHeaders = (vary) => ({
  "Content-Type": MARKDOWN_CONTENT_TYPE,
  "X-Robots-Tag": NOINDEX_ROBOTS_TAG,
  Link: MARKDOWN_DESCRIBEDBY_LINK,
  ...(vary ? { Vary: "Accept" } : {}),
});
app.get("/*", async (c, next) => {
  const path = c.req.path;
  if (path.endsWith(".md")) {
    const page = classifyMarkdownPath(path, courseCatalog);
    if (!page) {
      return c.text("Not found", 404, {
        "Content-Type": "text/plain; charset=utf-8",
        "X-Robots-Tag": NOINDEX_ROBOTS_TAG,
      });
    }
    return c.text(buildMarkdownPage(page, courseCatalog), 200, markdownHeaders(false));
  }
  const page = classifySpaPath(path, courseCatalog);
  const pagePath = markdownPagePath(page);
  if (pagePath === null) return next();
  if (acceptsMarkdown(c.req.header("accept"))) {
    return c.text(buildMarkdownPage(page, courseCatalog), 200, markdownHeaders(true));
  }
  await next();
  if (c.res.status === 200 && /^text\/html\b/i.test(c.res.headers.get("content-type") ?? "")) {
    c.header("Vary", "Accept", { append: true });
    c.header("Link", `<${markdownPathOf(pagePath)}>; rel="alternate"; type="text/markdown"`, {
      append: true,
    });
  }
});

// OpenAI checks this origin directly. Keep the exact configured bytes and
// avoid caching an old challenge or a 404 while the domain is being verified.
app.get("/.well-known/openai-apps-challenge", (c) => {
  const token = process.env.ACADEMY_OPENAI_APPS_CHALLENGE;
  return c.text(token || "Not Found", token ? 200 : 404, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Robots-Tag": NOINDEX_ROBOTS_TAG,
  });
});

// Static frontend assets from client/dist, then index.html for everything
// else -- 200 for the router's pages and catalog courses (with the course's
// own head tags), 404 + noindex for the rest. See server/spa.mjs.
// ACADEMY_CLIENT_DIST exists for the test suite, which serves a fixture dist.
const CLIENT_DIST = process.env.ACADEMY_CLIENT_DIST || "./client/dist";
const { serveStatic } =
  typeof Bun !== "undefined" ? await import("hono/bun") : await import("@hono/node-server/serve-static");
const staticFiles = serveStatic({ root: CLIENT_DIST });
// index.html is the SPA handler's template, never a file to serve as is.
// serveStatic answers a directory path ("/", or any path ending in "/") with
// its index.html, and "/index.html" names the file directly; either way the
// template would go out raw, without the per-route head and <noscript>
// content. Both runtimes' serveStatic append index.html to a directory (Bun's
// has no option to turn that off), so the guard sits here, in front of
// either. "/index.html" then gets the SPA handler's 404 + noindex.
export function servesSpaTemplate(path) {
  return path.endsWith("/") || path.toLowerCase().endsWith("/index.html");
}
app.use("/*", (c, next) => (servesSpaTemplate(c.req.path) ? next() : staticFiles(c, next)));
// /oauth/consent and /login exist only while ACADEMY_MCP_AUTH=on; with the flag
// off they stay 404 as before.
app.get(
  "/*",
  createSpaHandler({
    indexPath: `${CLIENT_DIST}/index.html`,
    catalog: courseCatalog,
    extraPaths: mcpAuthConfig ? FLAG_GATED_SPA_PATHS : [],
  }),
);
