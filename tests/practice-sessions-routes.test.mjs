// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import pg from "pg";
import { createThrowawayDb } from "./helpers/oauth-db.mjs";
import { FIXTURE_CATALOG, writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

/**
 * T11 of issue #707, slice 2a: the web adapter /api/practice-sessions over a real database. IDOR (a foreign
 * session answers byte-identically to an unknown one, on every route), CSRF (every write route), the two rate
 * limits with an injected clock (each at n-1, n and n+1, both kinds, the five routes counted together, both
 * statuses of each check-order pair), no purge after a refusal that is no start, and the adapter contract:
 * five method and path pairs, no id in a path, one status per typed code, the keys of each success, the
 * results paging, `Cache-Control: no-store` on every response, the 8 KiB body bound, and the exact 401, 403
 * and 429 bodies. The boot with a broken bundle is practice-sessions-boot.test.mjs.
 *
 * Expected values are written out from the design ("Implementation clarifications", lines 1, 2, 15 and 19;
 * "Session operations and conflict contract"). Two kinds of probe app are used, both over the router that
 * server/app.mjs mounts: one over a stub service and a fake web session (the limits and the order of the
 * checks do not need a database, and the stub counts the calls that reach the service), one over the real
 * service, the real web session of better-auth and the database. The real app, flag on, is used for the mount.
 *
 * The database is a throwaway one, migrated by the app's own boot; the file skips without one, and throws
 * under CI (helpers/oauth-db.mjs).
 */
const db = await createThrowawayDb();
if (db.url) process.env.DATABASE_URL = db.url;
process.env.ACADEMY_SESSIONS = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
delete process.env.ACADEMY_MCP;
delete process.env.ACADEMY_MCP_AUTH;

const {
  BUNDLE,
  DAY,
  NOW,
  bankOf,
  cleanBanks,
  clockAt,
  dumpDb,
  injectFault,
  clearFaults,
  installFaults,
  key,
  lcg,
  newUser,
  seedSession,
  sid,
} = await import("./helpers/session-fixture.mjs");
const CATALOG = [{ ...FIXTURE_CATALOG[0], publishedQuestionCount: 6 }, FIXTURE_CATALOG[1]];
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture({ bundle: BUNDLE(), catalog: CATALOG });

const { app: realApp, errorHandler } = await import("../server/app.mjs");
const { auth } = await import("../server/auth.mjs");
const { authedUser } = await import("./helpers/auth-test-helper.mjs");
const { securityHeaders } = await import("../server/middleware/security-headers.mjs");
const { apiErrorLog } = await import("../server/middleware/request-log.mjs");
const { createSessionService, SessionError } = await import("../server/academy/session/service.mjs");
const { ERROR_CODES, SNAPSHOT_ERROR_CODES } = await import("../server/academy/session/policy.mjs");
const { PRACTICE_RATE, STATUS_OF, createPracticeSessionsRouter } =
  await import("../server/routes/practice-sessions.mjs");

const SKIP = db.skip ?? false;
/** @type {pg.Pool} */
let pool;
before(async () => {
  if (SKIP) return;
  pool = new pg.Pool({ connectionString: db.url, max: 12 });
  pool.on("error", () => {});
  await installFaults(pool);
});
after(async () => {
  await pool?.end();
  await db.drop();
  cleanBanks();
});
/** Every test starts from empty session tables: a purge reaches the rows of any learner. */
const it = (name, fn) =>
  test(name, { skip: SKIP }, async () => {
    await pool.query(`TRUNCATE academy_session, academy_session_quota CASCADE`);
    await clearFaults(pool);
    await fn();
  });

const ORIGIN = "http://localhost:8080";
const TOO_MANY = '{"error":"Too many requests. Please try again later."}';
const NEED_AUTH = '{"error":"Authentication required"}';
const CROSS_ORIGIN = '{"error":"Cross-origin request rejected."}';
const WRITES = ["start", "submit", "finish"];
const READS = ["session", "results"];
const ROUTES = [
  ["POST", "start"],
  ["GET", "session"],
  ["POST", "submit"],
  ["POST", "finish"],
  ["GET", "results"],
];

const bank0 = bankOf(BUNDLE(), CATALOG);
let keys = 100;
const nextKey = () => key(keys++);
let ips = 1;
const freshIp = () => `198.51.100.${ips++}`;
const service = (clock = clockAt(), over = {}) =>
  createSessionService({ pool, bank: bank0, now: clock.now, random: lcg(7), ...over });

/** The real web session, as app.mjs reads it. */
const realUser = async (/** @type {Headers} */ headers) =>
  (await auth.api.getSession({ headers }))?.user ?? null;
/** A fake web session: the cookie `fake=<id>`. */
const fakeUser = async (/** @type {Headers} */ headers) => {
  const cookie = headers.get("cookie") ?? "";
  return cookie.startsWith("fake=") ? { id: cookie.slice(5) } : null;
};

/**
 * A stub service that counts what reaches it and answers, or throws, as told.
 *
 * @param {any} [behaviour]
 * @returns {any}
 */
function stubService(behaviour = async () => ({})) {
  /** @type {any[]} */
  const calls = [];
  const op =
    (/** @type {string} */ name) => async (/** @type {string} */ userId, /** @type {any} */ body) => {
      // Input validation is the service's: the stub stands in for it with the one shape that every route refuses.
      const valid = typeof body === "object" && body !== null && Object.keys(body).length > 0;
      calls.push({ name, userId, body, valid });
      if (!valid) throw new SessionError("invalid_input");
      return behaviour(name, userId, body);
    };
  return {
    calls,
    start: op("start"),
    get: op("get"),
    submit: op("submit"),
    finish: op("finish"),
    results: op("results"),
  };
}
const SNAP = { sessionId: "stub" };
const okStub = () =>
  stubService(async (/** @type {string} */ name) => {
    if (name === "start") return { snapshot: SNAP, resumed: false };
    if (name === "submit") return { feedback: { position: 0 }, snapshot: SNAP, replayed: false };
    if (name === "results") return { summary: {}, items: [], nextCursor: null };
    return { snapshot: SNAP };
  });

/**
 * A probe app shaped like server/app.mjs around the router: the security headers, the error log of /api/*,
 * the router under its prefix, the catch-all and the error handler.
 */
function probeApp(
  /** @type {{ svc?: any, getUser?: any, limits?: any, clock?: { now: () => number }, ipStore?: any, learnerStore?: any, maxEntries?: number }} */ {
    svc = okStub(),
    getUser = fakeUser,
    limits = undefined,
    clock = { now: () => 1_000_000 },
    ipStore = undefined,
    learnerStore = undefined,
    maxEntries = undefined,
  } = {},
) {
  /** @type {string[]} */
  const logs = [];
  /** @type {string[]} */
  const limiterLogs = [];
  const app = new Hono();
  app.use("*", securityHeaders);
  app.use("/api/*", apiErrorLog({ write: (line) => logs.push(line) }));
  app.route(
    "/api/practice-sessions",
    createPracticeSessionsRouter({
      service: /** @type {any} */ (svc),
      getUser,
      limits,
      now: clock.now,
      ipStore,
      learnerStore,
      maxEntries,
      logger: { warn: (m) => limiterLogs.push(m) },
    }),
  );
  app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
  app.onError(errorHandler);
  return { app, svc, logs, limiterLogs };
}
const mutableClock = (start = 1_000_000) => {
  const c = { t: start, now: () => c.t, advance: (/** @type {number} */ ms) => (c.t += ms) };
  return c;
};

/**
 * @param {{ request: Function }} app
 * @param {string} method
 * @param {string} route e.g. `start`
 * @param {{ cookie?: string, ip?: string, origin?: string | null, body?: any, query?: Record<string, any>,
 *   headers?: Record<string, string> }} [o] `origin: null` sends none; an object body is JSON
 */
async function call(app, method, route, o = {}) {
  const { cookie, ip = freshIp(), origin = ORIGIN, body, query, headers = {} } = o;
  const url = new URL(`http://localhost/api/practice-sessions/${route}`);
  for (const [k, v] of Object.entries(query ?? {})) url.searchParams.append(k, String(v));
  /** @type {Record<string, string>} */
  const h = { "cf-connecting-ip": ip, ...headers };
  if (cookie) h.cookie = cookie;
  if (origin !== null && method === "POST") h.origin = origin;
  if (body !== undefined && method === "POST") h["content-type"] = "application/json";
  const res = await app.request(url.pathname + url.search, {
    method,
    headers: h,
    body:
      method === "POST" && body !== undefined
        ? typeof body === "string"
          ? body
          : JSON.stringify(body)
        : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    json: () => JSON.parse(text),
    headers: Object.fromEntries([...res.headers.entries()].sort()),
  };
}
const post = (app, route, o) => call(app, "POST", route, o);
const get = (app, route, o) => call(app, "GET", route, o);
const as = (/** @type {string} */ id) => `fake=${id}`;

const VALID_START = () => ({ idempotencyKey: nextKey(), courseId: "course-one" });
const VALID_SUBMIT = () => ({
  sessionId: sid(1),
  expectedSessionVersion: 1,
  questionId: "q-p-a1",
  questionRevision: "r",
  action: "skip",
  idempotencyKey: nextKey(),
});
const VALID_FINISH = () => ({ sessionId: sid(1), expectedSessionVersion: 1 });
/** A well-formed request of each route. */
const wellFormed = {
  start: () => ({ method: "POST", route: "start", body: VALID_START() }),
  submit: () => ({ method: "POST", route: "submit", body: VALID_SUBMIT() }),
  finish: () => ({ method: "POST", route: "finish", body: VALID_FINISH() }),
  session: () => ({ method: "GET", route: "session", query: { courseId: "course-one" } }),
  results: () => ({ method: "GET", route: "results", query: { sessionId: sid(1) } }),
};
/** A request of each route that input validation refuses. */
const malformed = {
  start: () => ({ method: "POST", route: "start", body: {} }),
  submit: () => ({ method: "POST", route: "submit", body: {} }),
  finish: () => ({ method: "POST", route: "finish", body: {} }),
  session: () => ({ method: "GET", route: "session", query: {} }),
  results: () => ({ method: "GET", route: "results", query: {} }),
};
const send = (/** @type {any} */ app, /** @type {any} */ r, /** @type {any} */ o = {}) =>
  call(app, r.method, r.route, { body: r.body, query: r.query, ...o });

// ============================================================================ the mount

it("the real app, flag on: exactly the five method and path pairs are mounted, and no path carries an id", async () => {
  const mounted = realApp.routes
    .filter((r) => r.path.startsWith("/api/practice-sessions"))
    .map((r) => `${r.method} ${r.path}`);
  // The route table lists a route once per handler of its chain.
  const unique = [...new Set(mounted)].sort();
  assert.deepEqual(unique, [
    "GET /api/practice-sessions/results",
    "GET /api/practice-sessions/session",
    "POST /api/practice-sessions/finish",
    "POST /api/practice-sessions/start",
    "POST /api/practice-sessions/submit",
  ]);
  assert.ok(!mounted.some((p) => p.includes(":")), "a path parameter would carry an id");

  // A session id in a path, or any other path or method under the prefix, is the API's generic 404.
  const id = sid(5);
  for (const [method, path] of [
    ["GET", `/api/practice-sessions/${id}`],
    ["POST", `/api/practice-sessions/${id}`],
    ["GET", `/api/practice-sessions/session/${id}`],
    ["POST", `/api/practice-sessions/submit/${id}`],
    ["GET", `/api/practice-sessions/results/${id}`],
    ["POST", `/api/practice-sessions/finish/${id}`],
    ["GET", "/api/practice-sessions/start"],
    ["GET", "/api/practice-sessions/submit"],
    ["GET", "/api/practice-sessions/finish"],
    ["POST", "/api/practice-sessions/session"],
    ["POST", "/api/practice-sessions/results"],
    ["DELETE", "/api/practice-sessions/start"],
    ["GET", "/api/practice-sessions"],
  ]) {
    const res = await realApp.request(path, { method, headers: { origin: ORIGIN } });
    assert.equal(res.status, 404, `${method} ${path}`);
    assert.equal(await res.text(), '{"error":"not_found"}', `${method} ${path}`);
  }
});

it("the real app, flag on: a signed-in start answers 200 with the security headers and no-store, and existing routes are untouched", async () => {
  const { cookie } = await authedUser({ githubLogin: "t11-real-app" });
  const res = await realApp.request("/api/practice-sessions/start", {
    method: "POST",
    headers: { cookie, origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": freshIp() },
    body: JSON.stringify({ idempotencyKey: nextKey(), courseId: "course-one", size: 2 }),
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), ["resumed", "snapshot"]);
  assert.equal(body.resumed, false);

  // /api/attempts answers as before: no cache header was added to it.
  const attempts = await realApp.request("/api/attempts", { headers: { cookie } });
  assert.equal(attempts.status, 200);
  assert.equal(attempts.headers.get("cache-control"), null);
});

// ====================================================================== the adapter contract

it("every typed code answers with the status of line 1 as {error:code}, with the snapshot for the five that carry one, on every route", async () => {
  // Written out from line 1, not read from STATUS_OF.
  const expected = {
    version_conflict: 409,
    stale_item: 409,
    question_unavailable: 409,
    session_finished: 409,
    item_already_answered: 409,
    idempotency_conflict: 409,
    session_busy: 409,
    mode_not_available: 409,
    no_eligible_questions: 409,
    not_found: 404,
    invalid_input: 400,
    unknown_option: 400,
    daily_limit_reached: 429,
    temporarily_unavailable: 503,
  };
  assert.deepEqual(STATUS_OF, expected);
  assert.deepEqual(
    [...ERROR_CODES].sort(),
    Object.keys(expected).sort(),
    "a code has no status, or one too many",
  );
  const snapshot = { sessionId: "S", marker: "the caller's snapshot" };
  for (const [code, status] of Object.entries(expected)) {
    const carries = SNAPSHOT_ERROR_CODES.includes(code);
    const svc = stubService(async () => {
      throw carries ? new SessionError(code, { snapshot }) : new SessionError(code);
    });
    const { app } = probeApp({ svc });
    for (const name of Object.keys(wellFormed)) {
      const r = /** @type {any} */ (wellFormed)[name]();
      const res = await send(app, r, { cookie: as("u1") });
      assert.equal(res.status, status, `${code} on ${name}`);
      assert.equal(
        res.text,
        carries ? JSON.stringify({ error: code, snapshot }) : JSON.stringify({ error: code }),
        `${code} on ${name}`,
      );
      assert.equal(res.headers["cache-control"], "no-store", `${code} on ${name}`);
      assert.match(res.headers["content-type"], /^application\/json/);
    }
  }
});

it("an error that is no typed refusal reaches the app's error handler: 500, the generic body, no-store, nothing of the message", async () => {
  const svc = stubService(async () => {
    throw new Error("secret detail of a driver");
  });
  const { app } = probeApp({ svc });
  for (const name of Object.keys(wellFormed)) {
    const res = await send(app, /** @type {any} */ (wellFormed)[name](), { cookie: as("u1") });
    assert.equal(res.status, 500, name);
    assert.equal(res.text, '{"error":"Internal server error"}', name);
    assert.equal(res.headers["cache-control"], "no-store", name);
    assert.ok(res.headers["x-content-type-options"], `${name}: the error handler keeps the security headers`);
  }
});

/** An error as better-auth's getSession throws it: an APIError "Failed to get session", no code, a cause. */
const wrapped = (/** @type {unknown} */ cause) =>
  Object.assign(new Error("Failed to get session", cause === undefined ? undefined : { cause }), {
    name: "APIError",
    status: "INTERNAL_SERVER_ERROR",
  });
const cyclic = () => {
  const e = wrapped(undefined);
  e.cause = e;
  return e;
};

it("a web session that cannot be read is temporarily_unavailable (503), never 401; an unmapped error is the 500", async () => {
  for (const [label, error, status, text] of [
    [
      "a refused connection",
      Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
      503,
      '{"error":"temporarily_unavailable"}',
    ],
    [
      "a pool timeout",
      new Error("timeout exceeded when trying to connect"),
      503,
      '{"error":"temporarily_unavailable"}',
    ],
    [
      "a lock timeout",
      Object.assign(new Error("x"), { code: "55P03" }),
      503,
      '{"error":"temporarily_unavailable"}',
    ],
    ["a bug", new TypeError("boom"), 500, '{"error":"Internal server error"}'],
    // better-auth's session reader wraps every database failure in an error of its own, with no code, and keeps
    // the original as `cause` ("Failed to get session"): the chain is read, not only the outer error.
    [
      "a refused connection wrapped as better-auth wraps it",
      wrapped(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:5432"), { code: "ECONNREFUSED" })),
      503,
      '{"error":"temporarily_unavailable"}',
    ],
    [
      "a lost connection (SQLSTATE 08006) wrapped",
      wrapped(Object.assign(new Error("x"), { code: "08006" })),
      503,
      '{"error":"temporarily_unavailable"}',
    ],
    [
      "a pool timeout wrapped twice",
      wrapped(wrapped(new Error("timeout exceeded when trying to connect"))),
      503,
      '{"error":"temporarily_unavailable"}',
    ],
    ["a wrapped bug", wrapped(new TypeError("boom")), 500, '{"error":"Internal server error"}'],
    [
      "a wrapped database error that is not an unavailability (unique violation)",
      wrapped(Object.assign(new Error("duplicate"), { code: "23505" })),
      500,
      '{"error":"Internal server error"}',
    ],
    ["a wrapper with no cause", wrapped(undefined), 500, '{"error":"Internal server error"}'],
    ["a cycle of causes", cyclic(), 500, '{"error":"Internal server error"}'],
    [
      "an unavailability at the fifth link, the last one read",
      wrapped(wrapped(wrapped(wrapped(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))))),
      503,
      '{"error":"temporarily_unavailable"}',
    ],
    [
      "an unavailability at the sixth link, one past the chain read",
      wrapped(wrapped(wrapped(wrapped(wrapped(Object.assign(new Error("x"), { code: "ECONNREFUSED" })))))),
      500,
      '{"error":"Internal server error"}',
    ],
  ]) {
    const svc = okStub();
    const { app } = probeApp({
      svc,
      getUser: async () => {
        throw error;
      },
    });
    for (const name of Object.keys(wellFormed)) {
      const res = await send(app, /** @type {any} */ (wellFormed)[name](), { cookie: as("u1") });
      assert.equal(res.status, status, `${label} on ${name}`);
      assert.equal(res.text, text, `${label} on ${name}`);
      assert.equal(res.headers["cache-control"], "no-store", `${label} on ${name}`);
    }
    assert.equal(svc.calls.length, 0, `${label}: the service is not reached`);
  }
});

it("the 401 and 403 bodies are exactly those of /api/attempts, and a missing session is 401 on every route", async () => {
  // The control: what /api/attempts answers today, from the real app.
  const a401 = await realApp.request("/api/attempts", { headers: { "cf-connecting-ip": freshIp() } });
  assert.equal(a401.status, 401);
  assert.equal(await a401.text(), NEED_AUTH);
  const a403 = await realApp.request("/api/attempts", {
    method: "POST",
    headers: { origin: "https://evil.example", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(a403.status, 403);
  assert.equal(await a403.text(), CROSS_ORIGIN);

  const svc = okStub();
  const { app } = probeApp({ svc });
  for (const [name, r] of Object.entries(wellFormed)) {
    const none = await send(app, r(), {});
    assert.equal(none.status, 401, name);
    assert.equal(none.text, NEED_AUTH, name);
    assert.equal(none.headers["cache-control"], "no-store", name);
    // A cookie that names no session is the same answer.
    const bad = await send(app, r(), { cookie: "better-auth.session_token=nope" });
    assert.equal(bad.status, 401, name);
    assert.equal(bad.text, NEED_AUTH, name);
  }
  for (const name of WRITES) {
    const r = /** @type {any} */ (wellFormed)[name]();
    const res = await send(app, r, { cookie: as("u1"), origin: "https://evil.example" });
    assert.equal(res.status, 403, name);
    assert.equal(res.text, CROSS_ORIGIN, name);
    assert.equal(res.headers["cache-control"], "no-store", name);
  }
  assert.equal(svc.calls.length, 0, "no refusal reaches the service");
});

it("a body over 8 KiB is invalid_input at 8192 bytes plus one, and not at 8192, whether declared or streamed", async () => {
  const svc = okStub();
  const { app } = probeApp({ svc });
  const pad = (/** @type {number} */ total) => {
    const base = JSON.stringify({ ...VALID_FINISH() });
    return base.slice(0, -1) + " ".repeat(total - Buffer.byteLength(base)) + "}";
  };
  for (const [size, status] of [
    [8191, 200],
    [8192, 200],
    [8193, 400],
    [100_000, 400],
  ]) {
    const text = pad(size);
    assert.equal(Buffer.byteLength(text), size);
    const res = await post(app, "finish", { cookie: as("u1"), body: text });
    assert.equal(res.status, status, `${size} bytes with a Content-Length`);
    if (status === 400) assert.equal(res.text, '{"error":"invalid_input"}');
    assert.equal(res.headers["cache-control"], "no-store");
  }
  // The same bound without a Content-Length: a stream is cut at the bound.
  for (const [size, status] of [
    [8192, 200],
    [8193, 400],
  ]) {
    const bytes = new TextEncoder().encode(pad(size));
    const stream = new ReadableStream({
      start(c) {
        for (let i = 0; i < bytes.length; i += 1000) c.enqueue(bytes.slice(i, i + 1000));
        c.close();
      },
    });
    const res = await app.request("/api/practice-sessions/finish", {
      method: "POST",
      headers: { "cf-connecting-ip": freshIp(), cookie: as("u1"), origin: ORIGIN },
      body: stream,
      // @ts-ignore: node's fetch needs it for a streamed body
      duplex: "half",
    });
    assert.equal(res.status, status, `${size} bytes streamed`);
  }
});

it("a body that is not one JSON object is invalid_input: empty, malformed, a scalar, null, an array", async () => {
  const svc = okStub();
  const { app } = probeApp({ svc });
  for (const name of WRITES) {
    for (const text of ["", "{", "not json", "1", "null", "[]", '"x"', "true"]) {
      const res = await post(app, name, { cookie: as("u1"), body: text === "" ? undefined : text });
      // An absent body, and every one of these, is invalid_input: the stub is never reached.
      assert.equal(res.status, 400, `${name} ${JSON.stringify(text)}`);
      assert.equal(res.text, '{"error":"invalid_input"}');
    }
  }
  // Text that is not JSON never reaches the service; JSON that is not an object does, and is its invalid_input.
  assert.equal(svc.calls.length, WRITES.length * 5);
  assert.equal(svc.calls.filter((c) => c.valid).length, 0);
});

it("a request that is valid in shape reaches the service as the learner of the session, and a user named in the request is not read", async () => {
  const svc = okStub();
  const { app } = probeApp({ svc });
  await post(app, "start", {
    cookie: as("learner-A"),
    body: { ...VALID_START(), userId: "learner-B", user_id: "learner-B" },
  });
  await get(app, "session", {
    cookie: as("learner-A"),
    query: { courseId: "course-one", userId: "learner-B" },
  });
  await get(app, "results", { cookie: as("learner-A"), query: { sessionId: sid(1), userId: "learner-B" } });
  assert.deepEqual(
    svc.calls.map((c) => c.userId),
    ["learner-A", "learner-A", "learner-A"],
  );
});

// ----------------------------------------------------------------- the success of each route

const SNAPSHOT_KEYS = [
  "counts",
  "courseId",
  "currentItem",
  "domainId",
  "expiresAt",
  "filter",
  "mode",
  "sessionId",
  "sessionVersion",
  "status",
];
const ITEM_KEYS = ["domainTitle", "options", "position", "questionId", "questionRevision", "stem"];

it("each success answers 200 with the keys of the contract; every feedback and item carries position and questionId", async () => {
  const { app } = probeApp({ svc: service(), getUser: realUser });
  const { cookie } = await authedUser({ githubLogin: "t11-keys" });
  const ok = { cookie, ip: freshIp() };

  const started = await post(app, "start", {
    ...ok,
    body: { idempotencyKey: nextKey(), courseId: "course-one", size: 3, filter: "all" },
  });
  assert.equal(started.status, 200);
  assert.deepEqual(Object.keys(started.json()).sort(), ["resumed", "snapshot"]);
  const snap = started.json().snapshot;
  assert.deepEqual(Object.keys(snap).sort(), SNAPSHOT_KEYS);
  assert.deepEqual(Object.keys(snap.currentItem).sort(), ITEM_KEYS);
  assert.ok(
    snap.currentItem.options.every((/** @type {any} */ o) => Object.keys(o).sort().join() === "id,text"),
  );
  assert.deepEqual(Object.keys(snap.counts).sort(), [
    "answered",
    "correct",
    "remaining",
    "skipped",
    "total",
    "withdrawn",
  ]);
  assert.equal(snap.status, "active");
  assert.equal(snap.sessionVersion, 1);
  assert.equal(started.headers["cache-control"], "no-store");

  const byCourse = await get(app, "session", { ...ok, query: { courseId: "course-one" } });
  assert.equal(byCourse.status, 200);
  assert.deepEqual(Object.keys(byCourse.json()), ["snapshot"]);
  assert.deepEqual(byCourse.json().snapshot, snap);
  const byId = await get(app, "session", { ...ok, query: { sessionId: snap.sessionId } });
  assert.equal(byId.status, 200);
  assert.deepEqual(byId.json().snapshot, snap);

  const item = snap.currentItem;
  const answerBody = {
    sessionId: snap.sessionId,
    expectedSessionVersion: 1,
    questionId: item.questionId,
    questionRevision: item.questionRevision,
    action: "answer",
    optionId: "a",
    idempotencyKey: nextKey(),
  };
  const answered = await post(app, "submit", { ...ok, body: answerBody });
  assert.equal(answered.status, 200);
  assert.deepEqual(Object.keys(answered.json()).sort(), ["feedback", "replayed", "snapshot"]);
  const fb = answered.json().feedback;
  assert.equal(fb.position, 0);
  assert.equal(fb.questionId, item.questionId);
  assert.equal(answered.json().replayed, false);
  assert.equal(answered.json().snapshot.sessionVersion, 2);

  const replay = await post(app, "submit", { ...ok, body: answerBody });
  assert.equal(replay.status, 200);
  assert.equal(replay.json().replayed, true);
  assert.deepEqual(replay.json().feedback, fb);

  const next = answered.json().snapshot.currentItem;
  const skipped = await post(app, "submit", {
    ...ok,
    body: {
      sessionId: snap.sessionId,
      expectedSessionVersion: 2,
      questionId: next.questionId,
      questionRevision: next.questionRevision,
      action: "skip",
      idempotencyKey: nextKey(),
    },
  });
  assert.equal(skipped.status, 200);
  assert.deepEqual(skipped.json().feedback, { position: 1, questionId: next.questionId, status: "skipped" });
  assert.ok(!("attemptedAt" in skipped.json().feedback));

  const finished = await post(app, "finish", {
    ...ok,
    body: { sessionId: snap.sessionId, expectedSessionVersion: 3 },
  });
  assert.equal(finished.status, 200);
  assert.deepEqual(Object.keys(finished.json()), ["snapshot"]);
  assert.equal(finished.json().snapshot.status, "finished");
  assert.equal(finished.json().snapshot.finishedReason, "ended_by_learner");
  assert.equal(finished.json().snapshot.currentItem, null);

  const results = await get(app, "results", { ...ok, query: { sessionId: snap.sessionId } });
  assert.equal(results.status, 200);
  assert.deepEqual(Object.keys(results.json()).sort(), ["items", "nextCursor", "summary"]);
  assert.equal(results.json().items.length, 3);
  for (const [i, it] of results.json().items.entries()) {
    assert.equal(it.position, i);
    assert.equal(typeof it.questionId, "string");
  }
  assert.equal(results.json().nextCursor, null);
  assert.ok(!("currentItem" in results.json().summary));
  assert.ok("finishedAt" in results.json().summary && "score" in results.json().summary);
  for (const r of [byCourse, byId, answered, skipped, finished, results]) {
    assert.equal(r.headers["cache-control"], "no-store");
  }
});

it("a conflict carries the caller's snapshot as 409, and a refused learner never sees a snapshot of a session that is not theirs", async () => {
  const { app } = probeApp({ svc: service(), getUser: realUser });
  const { cookie } = await authedUser({ githubLogin: "t11-conflict" });
  const ok = { cookie, ip: freshIp() };
  const s = (
    await post(app, "start", { ...ok, body: { idempotencyKey: nextKey(), courseId: "course-one", size: 2 } })
  ).json().snapshot;
  const stale = await post(app, "submit", {
    ...ok,
    body: {
      sessionId: s.sessionId,
      expectedSessionVersion: 7,
      questionId: s.currentItem.questionId,
      questionRevision: s.currentItem.questionRevision,
      action: "skip",
      idempotencyKey: nextKey(),
    },
  });
  assert.equal(stale.status, 409);
  assert.deepEqual(Object.keys(stale.json()).sort(), ["error", "snapshot"]);
  assert.equal(stale.json().error, "version_conflict");
  assert.deepEqual(stale.json().snapshot, s);
  await post(app, "finish", { ...ok, body: { sessionId: s.sessionId, expectedSessionVersion: 1 } });
  const again = await post(app, "finish", {
    ...ok,
    body: { sessionId: s.sessionId, expectedSessionVersion: 2 },
  });
  assert.equal(again.status, 409);
  assert.equal(again.json().error, "session_finished");
  assert.equal(again.json().snapshot.status, "finished");
});

it("a store that cannot be read or written is temporarily_unavailable (503), never not_found or an empty page", async () => {
  const { cookie } = await authedUser({ githubLogin: "t11-unavailable" });
  const dead = {
    connect: async () => {
      throw new Error("timeout exceeded when trying to connect");
    },
  };
  const { app: down } = probeApp({
    svc: createSessionService({ pool: dead, bank: bank0, now: clockAt().now, random: lcg(7) }),
    getUser: realUser,
  });
  const ok = { cookie };
  for (const r of [
    { method: "GET", route: "session", query: { courseId: "course-one" } },
    { method: "GET", route: "results", query: { sessionId: sid(9) } },
    { method: "POST", route: "start", body: VALID_START() },
    { method: "POST", route: "submit", body: { ...VALID_SUBMIT(), sessionId: sid(9) } },
    { method: "POST", route: "finish", body: { ...VALID_FINISH(), sessionId: sid(9) } },
  ]) {
    const res = await send(down, r, { ...ok, ip: freshIp() });
    assert.equal(res.status, 503, r.route);
    assert.equal(res.text, '{"error":"temporarily_unavailable"}', r.route);
  }

  // A write that fails inside the transaction with a lock timeout: the same answer, and nothing stored.
  const { app } = probeApp({ svc: service(), getUser: realUser });
  const s = (
    await post(app, "start", {
      ...ok,
      ip: freshIp(),
      body: { idempotencyKey: nextKey(), courseId: "course-one", size: 2 },
    })
  ).json().snapshot;
  const user = (await pool.query(`SELECT user_id FROM academy_session WHERE id = $1`, [s.sessionId])).rows[0]
    .user_id;
  const before = await dumpDb(pool, user);
  await injectFault(pool, "academy_session", "UPDATE", "55P03");
  const res = await post(app, "submit", {
    ...ok,
    ip: freshIp(),
    body: {
      sessionId: s.sessionId,
      expectedSessionVersion: 1,
      questionId: s.currentItem.questionId,
      questionRevision: s.currentItem.questionRevision,
      action: "skip",
      idempotencyKey: nextKey(),
    },
  });
  assert.equal(res.status, 503);
  assert.equal(res.text, '{"error":"temporarily_unavailable"}');
  assert.deepEqual(await dumpDb(pool, user), before);
});

// ------------------------------------------------------------------------ results paging

it("results paging: positions from 0, an omitted cursor and limit are 0 and 10, the cursor is inclusive, nextCursor is null after the last item", async () => {
  const { cookie } = await authedUser({ githubLogin: "t11-paging" });
  // 25 items: the seeded session of a bank of 25 questions, served by a service on that bank.
  const userId = (await realUser(new Headers({ cookie })))?.id;
  const questions = Array.from({ length: 25 }, (_, n) => `q-p-${n}`);
  const big = bankOf(
    questions.map((id) => ({ ...BUNDLE()[0], id })),
    [{ ...FIXTURE_CATALOG[0], publishedQuestionCount: 25 }, FIXTURE_CATALOG[1]],
  );
  const { app } = probeApp({
    svc: createSessionService({ pool, bank: big, now: clockAt().now, random: lcg(7) }),
    getUser: realUser,
  });
  const id = await seedSession(pool, big, {
    userId,
    items: questions.map((questionId) => ({ questionId, state: "pending" })),
  });
  const ok = { cookie };
  const page = async (/** @type {any} */ query) =>
    get(app, "results", { ...ok, ip: freshIp(), query: { sessionId: id, ...query } });
  const positions = (/** @type {any} */ r) => r.json().items.map((/** @type {any} */ i) => i.position);
  const range = (/** @type {number} */ from, /** @type {number} */ to) =>
    Array.from({ length: to - from }, (_, n) => from + n);

  const first = await page({});
  assert.equal(first.status, 200);
  assert.deepEqual(positions(first), range(0, 10));
  assert.equal(first.json().nextCursor, 10);
  assert.deepEqual(first.json().items[0], { position: 0, questionId: "q-p-0", status: "unanswered" });

  const second = await page({ cursor: 10, limit: 10 });
  assert.deepEqual(positions(second), range(10, 20));
  assert.equal(second.json().nextCursor, 20);
  const last = await page({ cursor: 20 });
  assert.deepEqual(positions(last), range(20, 25));
  assert.equal(last.json().nextCursor, null);

  for (const [query, from, to, next] of /** @type {any[][]} */ ([
    [{ cursor: 0, limit: 1 }, 0, 1, 1],
    [{ cursor: 24, limit: 1 }, 24, 25, null],
    [{ cursor: 23, limit: 2 }, 23, 25, null],
    [{ cursor: 22, limit: 2 }, 22, 24, 24],
    [{ cursor: 5, limit: 10 }, 5, 15, 15],
    [{ limit: 25 - 15 }, 0, 10, 10],
  ])) {
    const r = await page(query);
    assert.equal(r.status, 200, JSON.stringify(query));
    assert.deepEqual(positions(r), range(from, to), JSON.stringify(query));
    assert.equal(r.json().nextCursor, next, JSON.stringify(query));
  }
  // Past the last position: an empty page, a null nextCursor, not an error.
  for (const cursor of [25, 26, 1000, 9007199254740991]) {
    const r = await page({ cursor });
    assert.equal(r.status, 200, `cursor ${cursor}`);
    assert.deepEqual(r.json().items, []);
    assert.equal(r.json().nextCursor, null);
  }
  // Out of bounds or not an integer: invalid_input.
  for (const query of [
    { cursor: -1 },
    { limit: 0 },
    { limit: 11 },
    { limit: -1 },
    { limit: 100 },
    { cursor: "" },
    { limit: "" },
    { cursor: "abc" },
    { limit: "ten" },
    { cursor: "1.5" },
    { limit: "1e1" },
    { cursor: "01" },
    { cursor: "-0" },
    { limit: "-0" },
    { cursor: "+1" },
    { cursor: " 1" },
    { cursor: "0x1" },
    { cursor: "NaN" },
    { cursor: "Infinity" },
    { cursor: "99999999999999999999" },
  ]) {
    const r = await page(query);
    assert.equal(r.status, 400, JSON.stringify(query));
    assert.equal(r.text, '{"error":"invalid_input"}', JSON.stringify(query));
  }
  // A repeated parameter is not one value.
  const dupRes = await app.request(`/api/practice-sessions/results?sessionId=${id}&limit=1&limit=2`, {
    headers: { cookie, "cf-connecting-ip": freshIp() },
  });
  assert.equal(dupRes.status, 400);
  assert.equal(await dupRes.text(), '{"error":"invalid_input"}');
});

it("get: exactly one of sessionId and courseId; mode only with courseId; a repeated name; mock_exam is refused first; none is not_found", async () => {
  const { app } = probeApp({ svc: service(), getUser: realUser });
  const { cookie } = await authedUser({ githubLogin: "t11-get" });
  const ok = { cookie };
  const q = (/** @type {any} */ query) => get(app, "session", { ...ok, ip: freshIp(), query });
  assert.equal((await q({ courseId: "course-one" })).text, '{"error":"not_found"}');
  assert.equal((await q({ courseId: "course-one" })).status, 404);
  const s = (await post(app, "start", { ...ok, ip: freshIp(), body: VALID_START() })).json().snapshot;
  assert.equal((await q({ courseId: "course-one", mode: "practice" })).status, 200);
  for (const [query, code, status] of [
    [{}, "invalid_input", 400],
    [{ sessionId: s.sessionId, courseId: "course-one" }, "invalid_input", 400],
    [{ sessionId: s.sessionId, mode: "practice" }, "invalid_input", 400],
    [{ sessionId: "not-a-uuid" }, "invalid_input", 400],
    [{ sessionId: "" }, "invalid_input", 400],
    [{ courseId: "" }, "invalid_input", 400],
    [{ courseId: "course-one", mode: "bogus" }, "invalid_input", 400],
    [{ courseId: "course-one", mode: "mock_exam" }, "mode_not_available", 409],
    [{ courseId: "course-two", mode: "mock_exam" }, "mode_not_available", 409],
    [{ courseId: "no-such-course" }, "not_found", 404],
    [{ sessionId: sid(77) }, "not_found", 404],
  ]) {
    const r = await q(query);
    assert.equal(r.status, status, JSON.stringify(query));
    assert.equal(r.text, JSON.stringify({ error: code }), JSON.stringify(query));
  }
  const dup = await app.request(`/api/practice-sessions/session?courseId=course-one&courseId=course-two`, {
    headers: { cookie, "cf-connecting-ip": freshIp() },
  });
  assert.equal(dup.status, 400);
  // The query string is never logged: only method, path, status and code.
});

// ====================================================================================== IDOR

it("IDOR: a foreign session answers byte-identically to an unknown one on every route, and nothing of the owner changes", async () => {
  const { app } = probeApp({ svc: service(), getUser: realUser });
  const A = await authedUser({ githubLogin: "t11-idor-a" });
  const B = await authedUser({ githubLogin: "t11-idor-b" });
  const s = (
    await post(app, "start", {
      cookie: A.cookie,
      ip: freshIp(),
      body: { idempotencyKey: nextKey(), courseId: "course-one", size: 3 },
    })
  ).json().snapshot;
  const item = s.currentItem;
  const before = await dumpDb(pool, A.userId);

  const aim = (/** @type {string} */ id) => ({
    start: {
      method: "POST",
      route: "start",
      body: {
        idempotencyKey: nextKey(),
        courseId: "course-one",
        replace: { sessionId: id, expectedSessionVersion: 1 },
      },
    },
    submit: {
      method: "POST",
      route: "submit",
      body: {
        sessionId: id,
        expectedSessionVersion: 1,
        questionId: item.questionId,
        questionRevision: item.questionRevision,
        action: "answer",
        optionId: "a",
        idempotencyKey: nextKey(),
      },
    },
    finish: { method: "POST", route: "finish", body: { sessionId: id, expectedSessionVersion: 1 } },
    session: { method: "GET", route: "session", query: { sessionId: id } },
    results: { method: "GET", route: "results", query: { sessionId: id } },
  });
  const foreign = aim(s.sessionId);
  const unknown = aim(sid(4242));
  for (const name of Object.keys(foreign)) {
    // The keys differ per request, the answers must not: the shape of both is the same.
    const f = await send(app, /** @type {any} */ (foreign)[name], { cookie: B.cookie, ip: freshIp() });
    const u = await send(app, /** @type {any} */ (unknown)[name], { cookie: B.cookie, ip: freshIp() });
    assert.equal(f.status, 404, name);
    assert.equal(f.text, '{"error":"not_found"}', name);
    assert.equal(f.status, u.status, name);
    assert.equal(f.text, u.text, name);
    assert.deepEqual(f.headers, u.headers, name);
  }
  assert.deepEqual(await dumpDb(pool, A.userId), before, "nothing of the owner moved");
  assert.equal((await dumpDb(pool, B.userId)).session.length, 0, "the stranger holds no session");

  // The owner still has the session untouched, and a foreign id changes no state of it.
  const mine = await get(app, "session", {
    cookie: A.cookie,
    ip: freshIp(),
    query: { sessionId: s.sessionId },
  });
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.json().snapshot, s);
});

it("IDOR: no input names a user; a learner id in the query or the body is not read", async () => {
  const { app } = probeApp({ svc: service(), getUser: realUser });
  const A = await authedUser({ githubLogin: "t11-user-a" });
  const B = await authedUser({ githubLogin: "t11-user-b" });
  await post(app, "start", {
    cookie: A.cookie,
    ip: freshIp(),
    body: { idempotencyKey: nextKey(), courseId: "course-one", size: 2 },
  });
  for (const name of ["userId", "user_id", "user", "learnerId", "learner_id", "ownerId"]) {
    // B asks for A's course and names A: B has no session there.
    const r = await get(app, "session", {
      cookie: B.cookie,
      ip: freshIp(),
      query: { courseId: "course-one", [name]: A.userId },
    });
    assert.equal(r.status, 404, name);
    assert.equal(r.text, '{"error":"not_found"}');
  }
  // A start that names A as the owner creates B's own session.
  const started = await post(app, "start", {
    cookie: B.cookie,
    ip: freshIp(),
    body: { idempotencyKey: nextKey(), courseId: "course-one", size: 2, userId: A.userId, user_id: A.userId },
  });
  assert.equal(started.status, 200);
  const owner = (
    await pool.query(`SELECT user_id FROM academy_session WHERE id = $1`, [started.json().snapshot.sessionId])
  ).rows[0].user_id;
  assert.equal(owner, B.userId);
  assert.equal((await dumpDb(pool, A.userId)).session.length, 1);
});

// ====================================================================================== CSRF

it("CSRF: every write route refuses a cross-origin request with the 403 of /api/attempts, before the session and before any write", async () => {
  const svc = okStub();
  const { app } = probeApp({ svc });
  for (const name of WRITES) {
    const r = /** @type {any} */ (wellFormed)[name]();
    for (const [label, o] of /** @type {[string, any][]} */ ([
      ["a foreign Origin", { origin: "https://evil.example" }],
      ["a null Origin", { origin: "null" }],
      ["a lookalike Origin", { origin: "http://localhost:8080.evil.example" }],
      ["Sec-Fetch-Site cross-site", { headers: { "sec-fetch-site": "cross-site" } }],
      ["both", { origin: "https://evil.example", headers: { "sec-fetch-site": "cross-site" } }],
    ])) {
      // With a session, and without one (the check precedes the session).
      for (const cookie of [as("u1"), undefined]) {
        const res = await send(app, r, { cookie, ...o });
        assert.equal(res.status, 403, `${name}: ${label}`);
        assert.equal(res.text, CROSS_ORIGIN, `${name}: ${label}`);
        assert.equal(res.headers["cache-control"], "no-store");
      }
    }
    // Same origin, no Origin header at all (a scripted client) and same-site fetch metadata pass the check.
    const none = await send(app, r, { cookie: as("u1"), origin: null });
    assert.equal(none.status, 200, `${name}: no Origin`);
    const same = await send(app, r, { cookie: as("u1"), headers: { "sec-fetch-site": "same-origin" } });
    assert.equal(same.status, 200, `${name}: same-origin`);
  }
  assert.equal(
    svc.calls.length,
    WRITES.length * 2,
    "only the four accepted requests of each write reached the service",
  );
});

it("CSRF: a cross-origin start creates nothing; a cross-origin submit and finish write nothing", async () => {
  const { app } = probeApp({ svc: service(), getUser: realUser });
  const A = await authedUser({ githubLogin: "t11-csrf" });
  const evil = { cookie: A.cookie, origin: "https://evil.example" };
  const refused = await post(app, "start", {
    ...evil,
    ip: freshIp(),
    body: { idempotencyKey: nextKey(), courseId: "course-one" },
  });
  assert.equal(refused.status, 403);
  assert.equal((await dumpDb(pool, A.userId)).session.length, 0);
  assert.equal((await dumpDb(pool, A.userId)).quota.length, 0);

  const s = (
    await post(app, "start", {
      cookie: A.cookie,
      ip: freshIp(),
      body: { idempotencyKey: nextKey(), courseId: "course-one", size: 2 },
    })
  ).json().snapshot;
  const before = await dumpDb(pool, A.userId);
  const submit = await post(app, "submit", {
    ...evil,
    ip: freshIp(),
    body: {
      sessionId: s.sessionId,
      expectedSessionVersion: 1,
      questionId: s.currentItem.questionId,
      questionRevision: s.currentItem.questionRevision,
      action: "skip",
      idempotencyKey: nextKey(),
    },
  });
  const finish = await post(app, "finish", {
    ...evil,
    ip: freshIp(),
    body: { sessionId: s.sessionId, expectedSessionVersion: 1 },
  });
  assert.equal(submit.status, 403);
  assert.equal(finish.status, 403);
  assert.deepEqual(await dumpDb(pool, A.userId), before);
});

it("a read is not a state change: GET routes carry no same-origin check, as GET /api/attempts", async () => {
  const { app } = probeApp({ svc: okStub() });
  for (const name of READS) {
    const r = /** @type {any} */ (wellFormed)[name]();
    const res = await call(app, "GET", r.route, {
      cookie: as("u1"),
      query: r.query,
      headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    });
    assert.equal(res.status, 200, name);
  }
});

// ============================================================================== the rate limits

it("production limits: 60 a minute per learner and 600 a minute per client address, one window of 60 s", () => {
  assert.deepEqual({ ...PRACTICE_RATE }, { windowMs: 60000, perAddress: 600, perLearner: 60 });
});

/** Sends `n` requests and returns their statuses. */
async function burst(app, n, make, o = {}) {
  /** @type {number[]} */
  const out = [];
  for (let i = 0; i < n; i += 1)
    out.push((await send(app, make(i), typeof o === "function" ? o(i) : o)).status);
  return out;
}
const all = (/** @type {number[]} */ list, /** @type {number} */ status) => list.every((s) => s === status);
const MALFORMED = ["start", "submit", "finish", "session", "results"].map(
  (n) => /** @type {any} */ (malformed)[n],
);

it("the learner limit: the 60th request is served, the 61st is 429, with the limiter's untyped body, whoever is next at the address", async () => {
  const clock = mutableClock();
  const svc = okStub();
  const { app } = probeApp({ svc, clock });
  const ip = "203.0.113.50";
  const first = await burst(app, 60, () => malformed.finish(), { cookie: as("L1"), ip });
  assert.ok(all(first, 400), "requests 1 to 60 are judged (invalid_input)");
  const over = await send(app, malformed.finish(), { cookie: as("L1"), ip });
  assert.equal(over.status, 429);
  assert.equal(over.text, TOO_MANY);
  assert.equal(over.headers["cache-control"], "no-store");
  assert.ok(!over.text.includes("daily_limit_reached"), "the limiter's 429 is no typed code");
  // n+1 and n+2: still refused. The learner's budget is theirs: another address does not reset it.
  assert.equal((await send(app, malformed.finish(), { cookie: as("L1"), ip })).status, 429);
  assert.equal((await send(app, malformed.finish(), { cookie: as("L1"), ip: "203.0.113.51" })).status, 429);
  // Another learner at the same address is still served.
  assert.equal((await send(app, malformed.finish(), { cookie: as("L2"), ip })).status, 400);
  assert.equal((await send(app, wellFormed.session(), { cookie: as("L2"), ip })).status, 200);
  assert.equal(
    svc.calls.filter((c) => c.valid).length,
    1,
    "only the one valid request of L2 was judged valid",
  );
});

it("the learner limit's window: 59.999 s after the first request it still holds, at 60 s it is a new window", async () => {
  const clock = mutableClock();
  const { app } = probeApp({ clock });
  const opts = { cookie: as("L1"), ip: "203.0.113.60" };
  await burst(app, 61, () => malformed.finish(), opts);
  clock.advance(59_999);
  assert.equal((await send(app, malformed.finish(), opts)).status, 429);
  clock.advance(1);
  assert.equal((await send(app, malformed.finish(), opts)).status, 400);
  assert.ok(all(await burst(app, 59, () => malformed.finish(), opts), 400));
  assert.equal((await send(app, malformed.finish(), opts)).status, 429);
});

it("the five routes count into the same learner counter, and into the same address counter", async () => {
  for (const [label, limits, learner] of [
    ["learner", { ipMax: 1_000_000 }, true],
    ["address", { learnerMax: 1_000_000 }, false],
  ]) {
    const max = learner ? 60 : 600;
    for (const target of MALFORMED) {
      const { app } = probeApp({ clock: mutableClock(), limits });
      const o = { cookie: as("L1"), ip: freshIp() };
      // max - 1 requests spread over the five routes, then one on each in turn: the max-th is served, the next is not.
      const spread = await burst(app, max - 1, (i) => MALFORMED[i % 5](), o);
      assert.ok(all(spread, 400), `${label}: requests below the limit`);
      assert.equal(
        (await send(app, target(), o)).status,
        400,
        `${label}: the ${max}th, on ${target().route}`,
      );
      for (const other of MALFORMED) {
        assert.equal(
          (await send(app, other(), o)).status,
          429,
          `${label}: the ${max + 1}th, on ${other().route}`,
        );
      }
    }
  }
});

it("the address limit: the 600th request is served, the 601st is 429 whoever sends it, with a session or without", async () => {
  const clock = mutableClock();
  const svc = okStub();
  const { app } = probeApp({ svc, clock });
  const ip = "203.0.113.70";
  // 600 requests of no session at all: each counts against the address.
  const first = await burst(app, 600, (i) => MALFORMED[i % 5](), { ip });
  assert.ok(all(first, 401), "requests 1 to 600 are refused for want of a session, not limited");
  for (const o of [{}, { cookie: as("fresh-learner") }, { cookie: as("another") }]) {
    const res = await send(app, malformed.session(), { ip, ...o });
    assert.equal(res.status, 429);
    assert.equal(res.text, TOO_MANY);
    assert.equal(res.headers["cache-control"], "no-store");
  }
  // Another address is its own bucket.
  assert.equal((await send(app, malformed.session(), { ip: "203.0.113.71" })).status, 401);
  // At 60 s the window is new.
  clock.advance(60_000);
  assert.equal((await send(app, malformed.session(), { ip })).status, 401);
  assert.equal(svc.calls.length, 0);
});

it("the address limit counts every request of the five routes: refused ones too, and the learner limit counts only those that reach it", async () => {
  const clock = mutableClock();
  const { app } = probeApp({ clock });
  const ip = "203.0.113.80";
  // 100 cross-origin writes of L1 (403) and 100 requests with no session (401): they spend no learner budget.
  assert.ok(
    all(
      await burst(app, 100, () => malformed.finish(), {
        cookie: as("L1"),
        ip,
        origin: "https://evil.example",
      }),
      403,
    ),
  );
  assert.ok(all(await burst(app, 100, () => malformed.session(), { ip }), 401));
  // L1 still has all of its 60.
  assert.ok(all(await burst(app, 60, () => malformed.finish(), { cookie: as("L1"), ip }), 400));
  assert.equal((await send(app, malformed.finish(), { cookie: as("L1"), ip })).status, 429);
  // 100 + 100 + 61 were counted at the address; 339 more reach 600, the next is refused for the address.
  assert.ok(all(await burst(app, 339, () => malformed.session(), { ip }), 401));
  const gone = await send(app, malformed.session(), { cookie: as("L2"), ip });
  assert.equal(gone.status, 429);
  assert.equal(gone.text, TOO_MANY);
});

it("order of the checks, each pair with both statuses: address limit, origin, session, learner limit, input", async () => {
  // address limit before the session: 401 below it, 429 over it.
  {
    const { app } = probeApp({ clock: mutableClock(), limits: { ipMax: 2 } });
    const ip = freshIp();
    assert.equal((await send(app, wellFormed.session(), { ip })).status, 401);
    assert.equal((await send(app, wellFormed.session(), { ip })).status, 401);
    assert.equal((await send(app, wellFormed.session(), { ip })).status, 429);
  }
  // address limit before the origin: a cross-origin write without a session is 429 over the limit, 403 below it.
  {
    const { app } = probeApp({ clock: mutableClock(), limits: { ipMax: 1 } });
    const ip = freshIp();
    assert.equal((await send(app, wellFormed.finish(), { ip, origin: "https://evil.example" })).status, 403);
    assert.equal((await send(app, wellFormed.finish(), { ip, origin: "https://evil.example" })).status, 429);
  }
  // origin before the session: 403 for a cross-origin write without one, 401 for a same-origin one.
  {
    const { app } = probeApp({ clock: mutableClock() });
    assert.equal((await send(app, wellFormed.finish(), { origin: "https://evil.example" })).status, 403);
    assert.equal((await send(app, wellFormed.finish(), {})).status, 401);
  }
  // session before the learner limit, and the limit before input validation: a request with invalid input from a
  // learner is 400 under their limit and 429 over it, and a valid one is 429 over it too.
  {
    const svc = okStub();
    const { app } = probeApp({ svc, clock: mutableClock(), limits: { learnerMax: 2 } });
    const o = { cookie: as("L1"), ip: freshIp() };
    assert.equal((await send(app, malformed.submit(), o)).status, 400);
    assert.equal((await send(app, malformed.submit(), o)).status, 400);
    assert.equal((await send(app, malformed.submit(), o)).status, 429, "invalid input over the limit");
    assert.equal((await send(app, wellFormed.submit(), o)).status, 429, "valid input over the limit");
    assert.equal(
      (await post(app, "submit", { ...o, body: "x".repeat(9000) })).status,
      429,
      "an oversized body over the limit",
    );
    assert.equal(
      (await send(app, wellFormed.session(), { ip: freshIp() })).status,
      401,
      "no session, no learner bucket",
    );
    assert.equal(svc.calls.filter((c) => c.valid).length, 0);
    assert.equal(svc.calls.length, 2, "only the two requests under the limit reached the service");
  }
  // origin before the learner limit: a learner over their limit sending a cross-origin write is 403, not 429.
  {
    const { app } = probeApp({ clock: mutableClock(), limits: { learnerMax: 1 } });
    const o = { cookie: as("L1"), ip: freshIp() };
    assert.equal((await send(app, malformed.finish(), o)).status, 400);
    assert.equal((await send(app, malformed.finish(), o)).status, 429);
    assert.equal((await send(app, malformed.finish(), { ...o, origin: "https://evil.example" })).status, 403);
  }
  // input after the learner limit, and the body bound is input: under the limit an oversized body is 400.
  {
    const { app } = probeApp({ clock: mutableClock() });
    const o = { cookie: as("L1"), ip: freshIp() };
    const res = await post(app, "finish", { ...o, body: "x".repeat(9000) });
    assert.equal(res.status, 400);
    assert.equal(res.text, '{"error":"invalid_input"}');
  }
});

it("with production limits and the real clock the default router refuses the 61st request of a learner and the 601st of an address", async () => {
  const { app } = probeApp({ clock: { now: Date.now } });
  const L = await burst(app, 61, () => malformed.finish(), { cookie: as("real-clock-L"), ip: freshIp() });
  assert.ok(all(L.slice(0, 60), 400));
  assert.equal(L[60], 429);
  const ip = freshIp();
  const A = await burst(app, 601, () => malformed.session(), { ip });
  assert.ok(all(A.slice(0, 600), 401));
  assert.equal(A[600], 429);
});

it("the limiter takes limits, clock and store as options: unreachable limits never refuse, and the stores are the ones given", async () => {
  const ipStore = new Map();
  const learnerStore = new Map();
  const { app } = probeApp({
    limits: { ipMax: Infinity, learnerMax: Number.MAX_SAFE_INTEGER, windowMs: 1e12 },
    ipStore,
    learnerStore,
    clock: mutableClock(),
  });
  const statuses = await burst(app, 700, () => malformed.finish(), {
    cookie: as("bench"),
    ip: "203.0.113.99",
  });
  assert.ok(all(statuses, 400));
  assert.equal(ipStore.get("203.0.113.99").count, 700);
  assert.equal(learnerStore.get("bench").count, 700);
});

it("a limiter log line carries no address, learner id or path parameter", async () => {
  const { app, limiterLogs } = probeApp({ clock: mutableClock(), limits: { learnerMax: 0, ipMax: 0 } });
  await send(app, malformed.finish(), { cookie: as("secret-learner-id"), ip: "203.0.113.123" });
  assert.ok(limiterLogs.length > 0);
  for (const line of limiterLogs) {
    assert.ok(!line.includes("203.0.113.123") && !line.includes("secret-learner-id"), line);
  }
});

// =============================================================================== no purge after a refusal

const GONE_AT = new Date(NOW.getTime() - 100 * DAY);
/** A purgeable session of another learner: finished 100 days before the service's clock. */
async function plantPurgeable() {
  const victim = await newUser(pool);
  const id = await seedSession(pool, bank0, {
    userId: victim,
    status: "finished",
    finishedReason: "ended_by_learner",
    finishedAt: GONE_AT,
    expiresAt: new Date(GONE_AT.getTime() + 10 * DAY),
    version: 3,
    score: { correct: 0, denominator: 1, withdrawn: 0 },
    items: [{ questionId: "q-p-a1", state: "skipped" }],
  });
  return id;
}
const exists = async (/** @type {string} */ id) =>
  (await pool.query(`SELECT 1 FROM academy_session WHERE id = $1`, [id])).rowCount === 1;

it("a start refused with 429, 401 or 403, or for a body over 8 KiB, runs no purge; an accepted one does (control)", async () => {
  const A = await authedUser({ githubLogin: "t11-purge" });
  const good = () => ({ idempotencyKey: nextKey(), courseId: "course-one" });
  /** @type {[string, any, any, number][]} */
  const refusals = [
    ["the address limit", { limits: { ipMax: 0 } }, { cookie: A.cookie, body: good() }, 429],
    ["the learner limit", { limits: { learnerMax: 0 } }, { cookie: A.cookie, body: good() }, 429],
    ["no web session", {}, { body: good() }, 401],
    ["a cross-origin write", {}, { cookie: A.cookie, origin: "https://evil.example", body: good() }, 403],
    [
      "a body over 8 KiB",
      {},
      { cookie: A.cookie, body: JSON.stringify({ ...good(), pad: "x".repeat(9000) }) },
      400,
    ],
    ["a body that is not JSON", {}, { cookie: A.cookie, body: "{" }, 400],
    [
      "a shape violation",
      {},
      { cookie: A.cookie, body: { idempotencyKey: "not-a-uuid", courseId: "course-one" } },
      400,
    ],
  ];
  for (const [label, probeOptions, request, status] of refusals) {
    await pool.query(`TRUNCATE academy_session, academy_session_quota CASCADE`);
    const planted = await plantPurgeable();
    const { app } = probeApp({ svc: service(), getUser: realUser, clock: mutableClock(), ...probeOptions });
    const res = await post(app, "start", { ip: freshIp(), ...request });
    assert.equal(res.status, status, label);
    assert.equal(
      await exists(planted),
      true,
      `${label}: a seeded purgeable session of another learner is still there`,
    );
  }
  // Controls, each alone: an accepted start and a start refused for its mode do purge (line 6), so the check can fail.
  for (const [label, body] of /** @type {[string, any][]} */ ([
    ["an accepted start", good()],
    ["a start refused for its mode", { ...good(), mode: "mock_exam" }],
    ["a start for an unknown course", { ...good(), courseId: "no-such-course" }],
  ])) {
    await pool.query(`TRUNCATE academy_session, academy_session_quota CASCADE`);
    const planted = await plantPurgeable();
    const { app } = probeApp({ svc: service(), getUser: realUser, clock: mutableClock() });
    const res = await post(app, "start", { cookie: A.cookie, ip: freshIp(), body });
    assert.notEqual(res.status, 401, label);
    assert.equal(await exists(planted), false, `${label}: the purgeable session is removed`);
  }
});

// ================================================================================ the request log

it("the error log keeps method, path, status and code, and never a query string, a session id or a body", async () => {
  const { app, logs } = probeApp({ svc: service(), getUser: realUser });
  const A = await authedUser({ githubLogin: "t11-log" });
  const id = sid(31337);
  await get(app, "session", { cookie: A.cookie, ip: freshIp(), query: { sessionId: id } });
  await get(app, "results", { cookie: A.cookie, ip: freshIp(), query: { sessionId: id, cursor: 3 } });
  await post(app, "finish", {
    cookie: A.cookie,
    ip: freshIp(),
    body: { sessionId: id, expectedSessionVersion: 1 },
  });
  assert.equal(logs.length, 3);
  for (const line of logs) {
    const entry = JSON.parse(line);
    assert.deepEqual(Object.keys(entry).sort(), ["code", "level", "method", "ms", "msg", "path", "status"]);
    assert.ok(entry.path.startsWith("/api/practice-sessions/"));
    assert.ok(!line.includes(id) && !line.includes("sessionId") && !line.includes("cursor"));
    assert.equal(entry.code, "not_found");
  }
});

it("every response of every route carries Cache-Control: no-store, each status of the adapter included", async () => {
  const seen = new Set();
  const svc = stubService(async () => {
    throw new SessionError("session_busy");
  });
  const { app } = probeApp({ svc, clock: mutableClock(), limits: { learnerMax: 3 } });
  for (const [, route] of ROUTES) {
    const r = /** @type {any} */ (wellFormed)[route]();
    const m = /** @type {any} */ (malformed)[route]();
    const results = [
      await send(app, r, { ip: freshIp() }), // 401
      await send(app, r, { ip: freshIp(), cookie: as(`u-${route}`) }), // 409 typed
      await send(app, m, { ip: freshIp(), cookie: as(`u-${route}`) }), // 400
      await send(app, r, { ip: freshIp(), cookie: as(`u-${route}`) }),
      await send(app, r, { ip: freshIp(), cookie: as(`u-${route}`) }), // 429 learner
    ];
    if (r.method === "POST")
      results.push(
        await send(app, r, { ip: freshIp(), cookie: as("other"), origin: "https://evil.example" }),
      ); // 403
    for (const res of results) {
      seen.add(res.status);
      assert.equal(res.headers["cache-control"], "no-store", `${route} ${res.status}`);
    }
  }
  assert.deepEqual([...seen].sort(), [400, 401, 403, 409, 429]);
});

// ============================================================ round 2: what the first review found

it("the real web session of better-auth, with the database unreachable: 503 temporarily_unavailable on every route, never 401 or 500", async () => {
  const { authPool } = await import("../server/auth.mjs");
  const { cookie } = await authedUser({ githubLogin: "t11-auth-outage" });
  const { app } = probeApp({ svc: okStub(), getUser: realUser });
  // The control: the same cookie is a session while the database answers.
  assert.equal((await send(app, wellFormed.session(), { cookie, ip: freshIp() })).status, 200);

  const connect = authPool.connect.bind(authPool);
  const query = authPool.query.bind(authPool);
  const refuse = () =>
    Promise.reject(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }));
  // @ts-ignore: an outage of the auth pool, as the real one throws it
  authPool.connect = refuse;
  // @ts-ignore
  authPool.query = refuse;
  try {
    // What better-auth throws is the premise of the fix: an error with no code, the cause kept.
    const thrown = await auth.api.getSession({ headers: new Headers({ cookie }) }).then(
      () => null,
      (/** @type {any} */ e) => e,
    );
    assert.ok(thrown, "an unreadable session is thrown, not answered null");
    assert.equal(typeof thrown.code, "undefined");
    for (const [name, r] of Object.entries(wellFormed)) {
      const res = await send(app, r(), { cookie, ip: freshIp() });
      assert.equal(res.status, 503, name);
      assert.equal(res.text, '{"error":"temporarily_unavailable"}', name);
      assert.equal(res.headers["cache-control"], "no-store", name);
    }
  } finally {
    authPool.connect = connect;
    authPool.query = query;
  }
  assert.equal((await send(app, wellFormed.session(), { cookie, ip: freshIp() })).status, 200, "back up");
});

it("start returns resumed: true for a second start of an active session, and a replay returns the recorded value, true or false", async () => {
  const { app } = probeApp({ svc: service(), getUser: realUser });
  const { cookie } = await authedUser({ githubLogin: "t11-resumed" });
  const ok = { cookie };
  const k1 = nextKey();
  const k2 = nextKey();
  const first = await post(app, "start", {
    ...ok,
    ip: freshIp(),
    body: { idempotencyKey: k1, courseId: "course-one", size: 2 },
  });
  assert.equal(first.status, 200);
  assert.equal(first.json().resumed, false);
  const second = await post(app, "start", {
    ...ok,
    ip: freshIp(),
    body: { idempotencyKey: k2, courseId: "course-one", size: 2 },
  });
  assert.equal(second.status, 200);
  assert.equal(second.json().resumed, true, "an existing active session was returned");
  assert.deepEqual(second.json().snapshot, first.json().snapshot);
  // Replays: each key answers with what it recorded.
  const replay2 = await post(app, "start", {
    ...ok,
    ip: freshIp(),
    body: { idempotencyKey: k2, courseId: "course-one", size: 2 },
  });
  assert.equal(replay2.json().resumed, true);
  const replay1 = await post(app, "start", {
    ...ok,
    ip: freshIp(),
    body: { idempotencyKey: k1, courseId: "course-one", size: 2 },
  });
  assert.equal(replay1.json().resumed, false);
  // The adapter passes the service's value on, whichever it is.
  for (const resumed of [true, false]) {
    const stub = probeApp({ svc: stubService(async () => ({ snapshot: SNAP, resumed })) });
    const res = await send(stub.app, wellFormed.start(), { cookie: as("u1") });
    assert.deepEqual(res.json(), { snapshot: SNAP, resumed });
  }
});

it("each success is built key by key: a service result with extra keys never reaches the body", async () => {
  const extra = {
    bankVersion: "BV",
    contentMac: "MAC",
    correct: "a",
    userId: "u1",
    receipt: {},
    nested: { correct: "a" },
  };
  const svc = stubService(async (/** @type {string} */ name) => {
    if (name === "start") return { snapshot: SNAP, resumed: true, ...extra };
    if (name === "submit") return { feedback: { position: 0 }, snapshot: SNAP, replayed: true, ...extra };
    if (name === "results") return { summary: {}, items: [], nextCursor: null, ...extra };
    return { snapshot: SNAP, ...extra };
  });
  const { app } = probeApp({ svc });
  const keys = {
    start: "resumed,snapshot",
    submit: "feedback,replayed,snapshot",
    finish: "snapshot",
    session: "snapshot",
    results: "items,nextCursor,summary",
  };
  for (const [name, r] of Object.entries(wellFormed)) {
    const res = await send(app, r(), { cookie: as("u1") });
    assert.equal(res.status, 200, name);
    assert.equal(Object.keys(res.json()).sort().join(), /** @type {any} */ (keys)[name], name);
    for (const word of ["bankVersion", "contentMac", "MAC", "userId", "receipt"]) {
      assert.ok(!res.text.includes(word), `${name}: ${word}`);
    }
  }
});

it("a SessionError whose code has no status of line 1 is a 500 of the error handler, never a 200 with an error body", async () => {
  for (const code of ["some_future_code", "toString", "__proto__", ""]) {
    const svc = stubService(async () => {
      throw new SessionError(/** @type {any} */ (code));
    });
    const { app } = probeApp({ svc });
    for (const [name, r] of Object.entries(wellFormed)) {
      const res = await send(app, r(), { cookie: as("u1") });
      assert.equal(res.status, 500, `${code || "empty"} on ${name}`);
      assert.equal(res.text, '{"error":"Internal server error"}', `${code} on ${name}`);
      assert.equal(res.headers["cache-control"], "no-store", `${code} on ${name}`);
    }
  }
});

it("a cursor or limit of -0 is not a canonical integer: it reaches the service as the string and is refused", async () => {
  const svc = okStub();
  const { app } = probeApp({ svc });
  for (const [query, key] of [
    [{ sessionId: sid(1), cursor: "-0" }, "cursor"],
    [{ sessionId: sid(1), limit: "-0" }, "limit"],
    [{ sessionId: sid(1), cursor: "0" }, "cursor"],
    [{ sessionId: sid(1), cursor: "-1" }, "cursor"],
    [{ sessionId: sid(1), limit: "5" }, "limit"],
  ]) {
    await get(app, "results", { cookie: as("u1"), query });
    const seen = svc.calls.at(-1).body[/** @type {any} */ (key)];
    const sent = /** @type {any} */ (query)[/** @type {any} */ (key)];
    assert.strictEqual(seen, sent === "-0" ? "-0" : Number(sent), `${key}=${sent}`);
  }
});

it("the body check is input validation: it comes after the address limit, the origin check, the session and the learner limit, on every write", async () => {
  const OVERSIZED = "x".repeat(9000);
  const NOT_JSON = "{not json";
  for (const route of WRITES) {
    for (const [label, body] of [
      ["an oversized body", OVERSIZED],
      ["a body that is not JSON", NOT_JSON],
    ]) {
      const bad = { body };
      const at = `${route}, ${label}`;
      // address limit first: 429 for a request that has no session and is cross-origin
      {
        const { app } = probeApp({ clock: mutableClock(), limits: { ipMax: 1 } });
        const ip = freshIp();
        await send(app, wellFormed.finish(), { ip });
        const res = await call(app, "POST", route, { ...bad, ip, origin: "https://evil.example" });
        assert.equal(res.status, 429, `${at}: over the address limit`);
        assert.equal(res.text, TOO_MANY);
      }
      // then the origin: 403 with no session
      {
        const { app } = probeApp({ clock: mutableClock() });
        const res = await call(app, "POST", route, { ...bad, origin: "https://evil.example" });
        assert.equal(res.status, 403, `${at}: cross-origin`);
        assert.equal(res.text, CROSS_ORIGIN);
      }
      // then the session: 401
      {
        const { app } = probeApp({ clock: mutableClock() });
        const res = await call(app, "POST", route, { ...bad });
        assert.equal(res.status, 401, `${at}: no session`);
        assert.equal(res.text, NEED_AUTH);
      }
      // then the learner limit: 429
      {
        const { app } = probeApp({ clock: mutableClock(), limits: { learnerMax: 1 } });
        const o = { cookie: as("L1"), ip: freshIp() };
        await send(app, malformed.finish(), o);
        const res = await call(app, "POST", route, { ...bad, ...o });
        assert.equal(res.status, 429, `${at}: over the learner limit`);
        assert.equal(res.text, TOO_MANY);
      }
      // and only then the body: invalid_input
      {
        const { app } = probeApp({ clock: mutableClock() });
        const res = await call(app, "POST", route, { ...bad, cookie: as("L1") });
        assert.equal(res.status, 400, `${at}: under every limit`);
        assert.equal(res.text, '{"error":"invalid_input"}');
      }
    }
  }
});

it("a declared Content-Length of exactly 8192 is accepted and 8193 is refused, for a body of that size", async () => {
  const { app } = probeApp();
  const pad = (/** @type {number} */ total) => {
    const base = JSON.stringify(VALID_FINISH());
    return base.slice(0, -1) + " ".repeat(total - Buffer.byteLength(base)) + "}";
  };
  for (const [size, status] of [
    [8191, 200],
    [8192, 200],
    [8193, 400],
  ]) {
    const text = pad(size);
    const res = await post(app, "finish", {
      cookie: as("u1"),
      body: text,
      headers: { "content-length": String(size) },
    });
    assert.equal(res.status, status, `declared ${size}`);
  }
  // A declaration over the bound is refused whatever the body is.
  const lying = await post(app, "finish", {
    cookie: as("u1"),
    body: JSON.stringify(VALID_FINISH()),
    headers: { "content-length": "8193" },
  });
  assert.equal(lying.status, 400);
});

it("the limiter's options are wired: windowMs for both limiters, the production window of the address limit, and maxEntries for both stores", async () => {
  // windowMs given: a window of 1000 ms, for each limiter.
  for (const [label, limits, make] of /** @type {any[][]} */ ([
    ["address", { ipMax: 3, windowMs: 1000 }, () => malformed.session()],
    ["learner", { learnerMax: 3, windowMs: 1000 }, () => malformed.session()],
  ])) {
    const clock = mutableClock();
    const { app } = probeApp({ clock, limits });
    const o = { cookie: as("W1"), ip: "203.0.113.150" };
    assert.ok(all(await burst(app, 3, make, o), 400), `${label}: three are served`);
    assert.equal((await send(app, make(), o)).status, 429, `${label}: the fourth is refused`);
    clock.advance(999);
    assert.equal((await send(app, make(), o)).status, 429, `${label}: still refused at 999 ms`);
    clock.advance(1);
    assert.equal((await send(app, make(), o)).status, 400, `${label}: a new window at 1000 ms`);
  }
  // The production window of the address limit: 60 s, not shorter, not longer (the learner's is in its own test).
  {
    const clock = mutableClock();
    const { app } = probeApp({ clock, limits: { ipMax: 3 } });
    const o = { ip: "203.0.113.151" };
    assert.ok(all(await burst(app, 3, () => malformed.session(), o), 401));
    assert.equal((await send(app, malformed.session(), o)).status, 429);
    clock.advance(59_999);
    assert.equal(
      (await send(app, malformed.session(), o)).status,
      429,
      "an address window still holds at 59.999 s",
    );
    clock.advance(1);
    assert.equal((await send(app, malformed.session(), o)).status, 401, "and is new at 60 s");
  }
  // maxEntries: the capacity of each store. Past it a new key is refused (fail closed); a known one is served.
  {
    const { app } = probeApp({ clock: mutableClock(), maxEntries: 3 });
    const statuses = [];
    for (let i = 0; i < 5; i++)
      statuses.push((await send(app, malformed.session(), { ip: `203.0.113.16${i}` })).status);
    assert.deepEqual(statuses, [401, 401, 401, 429, 429], "the address store holds three");
    assert.equal(
      (await send(app, malformed.session(), { ip: "203.0.113.160" })).status,
      401,
      "a known address is served",
    );
  }
  {
    const { app } = probeApp({ clock: mutableClock(), maxEntries: 3, limits: { ipMax: 1_000_000 } });
    const statuses = [];
    for (let i = 0; i < 5; i++)
      statuses.push(
        (await send(app, malformed.session(), { cookie: as(`cap${i}`), ip: "203.0.113.170" })).status,
      );
    assert.deepEqual(statuses, [400, 400, 400, 429, 429], "the learner store holds three");
    assert.equal(
      (await send(app, malformed.session(), { cookie: as("cap0"), ip: "203.0.113.170" })).status,
      400,
    );
  }
});
