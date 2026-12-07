/**
 * A probe app shaped like server/app.mjs around the practice-session router (issue #707, slice 2a): the
 * security headers, the error log of /api/*, the router under its prefix, the API catch-all and the error
 * handler, plus a request helper that records status, body and every response header. Used by the key-recovery
 * and parity tests, which need two services (two banks) or a stub in one process. The caller passes what needs
 * the app's own imports (`getUser`, `errorHandler`), so that this file imports nothing that opens a pool.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { securityHeaders } from "../../server/middleware/security-headers.mjs";
import { apiErrorLog } from "../../server/middleware/request-log.mjs";
import { createPracticeSessionsRouter } from "../../server/routes/practice-sessions.mjs";

export const ORIGIN = "http://localhost:8080";

/**
 * @param {object} o
 * @param {any} o.service
 * @param {(headers: Headers) => Promise<any>} o.getUser
 * @param {any} o.errorHandler
 * @param {any} [o.limits]
 * @param {() => number} [o.now]
 */
export function probeApp({ service, getUser, errorHandler, limits, now = () => 1_000_000 }) {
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
      service,
      getUser,
      limits,
      now,
      logger: { warn: (m) => limiterLogs.push(m) },
    }),
  );
  app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));
  app.onError(errorHandler);
  return { app, logs, limiterLogs };
}

let ips = 1;
export const freshIp = () => `192.0.2.${(ips++ % 250) + 1}`;

/**
 * @param {{ request: Function }} app
 * @param {{ method: string, route: string, body?: any, query?: Record<string, any> }} r
 * @param {{ cookie?: string, ip?: string, origin?: string | null, headers?: Record<string, string> }} [o]
 */
export async function send(app, r, o = {}) {
  const { cookie, ip = freshIp(), origin = ORIGIN, headers = {} } = o;
  const url = new URL(`http://localhost/api/practice-sessions/${r.route}`);
  for (const [k, v] of Object.entries(r.query ?? {})) url.searchParams.append(k, String(v));
  /** @type {Record<string, string>} */
  const h = { "cf-connecting-ip": ip, ...headers };
  if (cookie) h.cookie = cookie;
  if (r.method === "POST") {
    if (origin !== null) h.origin = origin;
    if (r.body !== undefined) h["content-type"] = "application/json";
  }
  const res = await app.request(url.pathname + url.search, {
    method: r.method,
    headers: h,
    body: r.method === "POST" && r.body !== undefined ? JSON.stringify(r.body) : undefined,
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    json: () => JSON.parse(text),
    headers: Object.fromEntries([...res.headers.entries()].sort()),
  };
}

export const post = (/** @type {any} */ app, /** @type {string} */ route, /** @type {any} */ body, o) =>
  send(app, { method: "POST", route, body }, o);
export const get = (/** @type {any} */ app, /** @type {string} */ route, /** @type {any} */ query, o) =>
  send(app, { method: "GET", route, query }, o);

/** Runs `fn` with every console method recording what it is given, and returns the recorded lines. */
export async function captureConsole(/** @type {() => Promise<void>} */ fn) {
  /** @type {string[]} */
  const lines = [];
  /** @type {Record<string, any>} */
  const saved = {};
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    saved[level] = /** @type {any} */ (console)[level];
    /** @type {any} */ (console)[level] = (/** @type {any[]} */ ...args) =>
      lines.push(`${level}: ${args.join(" ")}`);
  }
  try {
    await fn();
  } finally {
    for (const [level, f] of Object.entries(saved)) /** @type {any} */ (console)[level] = f;
  }
  return lines;
}

/**
 * The repository's real generated files (the eligible bundle, the course catalogue and the manifest), built from
 * content/ by the real builder into a directory of its own, so that a test does not depend on a gitignored
 * `server/generated` that exists on a developer machine and not in CI. Nothing in the repository is written.
 *
 * @returns {string} the directory, for ACADEMY_MCP_GENERATED_DIR; the caller removes it
 */
export function buildRealGeneratedDir() {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
  const out = mkdtempSync(join(tmpdir(), "academy-real-generated-"));
  execFileSync(process.execPath, [join(root, "scripts", "build-content-bundle.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      ACADEMY_BUNDLE_OUT: join(out, "client-content-bundle.json"),
      ACADEMY_CATALOG_OUT: join(out, "client-course-catalog.json"),
      ACADEMY_SERVER_GENERATED_DIR: join(out, "server"),
    },
    stdio: "pipe",
  });
  return join(out, "server");
}
