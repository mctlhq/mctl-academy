// Pilot kit for the personal MCP endpoint /mcp/me (epic #634, W1b): the checks
// shared by scripts/mcp-personal-smoke.mjs and scripts/mcp-personal-soak.mjs.
//
// Everything takes an injectable `fetch`, so the kit is tested against the real
// app on a throwaway database (tests/mcp-personal-pilot-kit.test.mjs) and run
// against a deployment with the global fetch. Tokens are only ever passed in
// memory, never logged, and never put in a result.
//
// A check fails when it cannot observe: an unreachable server is a FAIL, not a
// pass and not "closed".

const PROGRESS_TOOL = "academy_get_progress";
const PERSONAL_TOOLS = ["academy_catalog", "academy_course", PROGRESS_TOOL].sort().join();
const REFRESH_SKEW_MS = 60_000;

/** @typedef {typeof fetch} Fetch */
/** @typedef {{ name: string, ok: boolean, detail?: string }} Check */

const trimBase = (b) => b.replace(/\/+$/, "");

async function safe(fetchImpl, url, init) {
  try {
    return await fetchImpl(url, init);
  } catch (err) {
    return /** @type {const} */ ({ unreachable: String(err?.message ?? err).slice(0, 120) });
  }
}

/**
 * JSON-RPC over POST; the answer may be plain JSON or one SSE `data:` line.
 * @param {{ base: string, fetch?: Fetch, token?: string, method: string, params?: any, id?: number, path?: string }} o
 */
export async function rpc({
  base,
  fetch: f = globalThis.fetch,
  token,
  method,
  params,
  id = 1,
  path = "/mcp/me",
}) {
  const res = await safe(f, `${trimBase(base)}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
  });
  if ("unreachable" in res)
    return { status: 0, unreachable: res.unreachable, json: null, headers: new Headers() };
  let text;
  try {
    text = await res.text();
  } catch (err) {
    // The connection dropped after the headers: could not observe, a failure.
    return {
      status: 0,
      unreachable: String(err?.message ?? err).slice(0, 120),
      json: null,
      headers: new Headers(),
    };
  }
  let json = null;
  try {
    const line = text.startsWith("{")
      ? text
      : (text.split("\n").find((l) => l.startsWith("data: ")) ?? "").slice(6);
    json = line ? JSON.parse(line) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json, headers: res.headers };
}

/**
 * Course id of the first available course, from the public catalog tool.
 * @param {{ base: string, fetch?: Fetch }} o
 */
export async function discoverCourse({ base, fetch: f = globalThis.fetch }) {
  const r = await rpc({
    base,
    fetch: f,
    path: "/mcp",
    method: "tools/call",
    params: { name: "academy_catalog", arguments: {} },
  });
  const courses = r.json?.result?.structuredContent?.courses;
  return Array.isArray(courses) ? courses.find((c) => c.available !== false)?.id : undefined;
}

/**
 * Checks that need no credentials. `expect: "off"` is the pre-activation
 * baseline: the personal surface must not exist. `expect: "on"` checks the
 * challenge and the metadata an MCP client discovers.
 * @param {{ base: string, fetch?: Fetch, expect: "on" | "off" }} o
 * @returns {Promise<Check[]>}
 */
export async function checkUnauthenticated({ base, fetch: f = globalThis.fetch, expect }) {
  const b = trimBase(base);
  /** @type {Check[]} */
  const out = [];
  const status = async (path, init) => {
    const r = await safe(f, `${b}${path}`, init);
    return "unreachable" in r
      ? { status: 0, detail: `unreachable (${r.unreachable})` }
      : { status: r.status, res: r };
  };
  const post = { method: "POST", headers: { "content-type": "application/json" }, body: "{}" };
  const closedPaths = [
    "/.well-known/oauth-protected-resource/mcp/me",
    "/.well-known/oauth-authorization-server/api/auth",
    "/api/auth/oauth2/token",
    "/api/auth/jwks",
    "/oauth/consent",
  ];
  if (expect === "off") {
    const me = await status("/mcp/me", post);
    out.push({
      name: "POST /mcp/me is 404 with the flag off",
      ok: me.status === 404,
      detail: String(me.status),
    });
    for (const p of closedPaths) {
      const s = await status(p);
      out.push({ name: `GET ${p} is 404 with the flag off`, ok: s.status === 404, detail: String(s.status) });
    }
  } else {
    const me = await rpc({ base: b, fetch: f, method: "tools/list" });
    const wa = me.headers.get("www-authenticate") ?? "";
    out.push({
      name: "no token: 401 with a Bearer challenge naming the resource metadata and scope",
      ok:
        me.status === 401 &&
        /^Bearer /.test(wa) &&
        wa.includes("resource_metadata=") &&
        wa.includes("academy:progress.read"),
      detail: String(me.status),
    });
    const prm = await status("/.well-known/oauth-protected-resource/mcp/me");
    let prmOk = false;
    if (prm.res && prm.status === 200) {
      const j = await prm.res.json().catch(() => null);
      prmOk = j?.resource === `${b}/mcp/me` && Array.isArray(j?.authorization_servers);
    }
    out.push({ name: "protected-resource metadata names /mcp/me", ok: prmOk, detail: String(prm.status) });
    const asm = await status("/.well-known/oauth-authorization-server/api/auth");
    out.push({
      name: "authorization-server metadata is served",
      ok: asm.status === 200,
      detail: String(asm.status),
    });
    const bad = await rpc({ base: b, fetch: f, token: "not-a-real-token", method: "tools/list" });
    out.push({
      name: "a garbage token is 401 invalid_token",
      ok: bad.status === 401 && /invalid_token/.test(bad.headers.get("www-authenticate") ?? ""),
      detail: String(bad.status),
    });
  }
  // The public surface must be the same in both modes: exactly two read-only tools, no credentials.
  const pub = await rpc({ base: b, fetch: f, path: "/mcp", method: "tools/list" });
  const names = (pub.json?.result?.tools ?? []).map((t) => t.name).sort();
  out.push({
    name: "public /mcp lists exactly academy_catalog and academy_course",
    ok: pub.status === 200 && names.join() === "academy_catalog,academy_course",
    detail: names.join() || String(pub.status),
  });
  const pubAuth = await rpc({ base: b, fetch: f, path: "/mcp", token: "x", method: "tools/list" });
  out.push({
    name: "public /mcp still refuses an Authorization header",
    ok: pubAuth.status >= 400,
    detail: String(pubAuth.status),
  });
  return out;
}

const STATS_KEY_SECRETS = ["userId", "user_id", "email", "token", "questionId", "question_id"];

/**
 * Checks with a synthetic learner's access token.
 * @param {{ base: string, fetch?: Fetch, token: string, courseId: string }} o
 * @returns {Promise<Check[]>}
 */
export async function checkAuthenticated({ base, fetch: f = globalThis.fetch, token, courseId }) {
  /** @type {Check[]} */
  const out = [];
  const list = await rpc({ base, fetch: f, token, method: "tools/list" });
  const tools = list.json?.result?.tools ?? [];
  out.push({
    name: "tools/list is exactly the catalogue tools and academy_get_progress",
    ok:
      list.status === 200 &&
      tools
        .map((t) => t.name)
        .sort()
        .join() === PERSONAL_TOOLS,
    detail: tools.map((t) => t.name).join() || String(list.status),
  });
  out.push({
    name: "every tool is read-only and not destructive",
    ok:
      tools.length > 0 &&
      tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false),
  });
  const call = await rpc({
    base,
    fetch: f,
    token,
    method: "tools/call",
    params: { name: PROGRESS_TOOL, arguments: { courseId } },
  });
  const s = call.json?.result?.structuredContent;
  out.push({
    name: "progress call answers with scope server_recorded_attempts",
    ok: call.status === 200 && !call.json?.result?.isError && s?.scope === "server_recorded_attempts",
    detail: String(call.status),
  });
  const raw = JSON.stringify(call.json ?? {});
  out.push({
    name: "the answer carries no identity, token or question id field",
    ok: s !== undefined && !STATS_KEY_SECRETS.some((k) => raw.includes(`"${k}"`)) && !raw.includes(token),
  });
  const smuggle = await rpc({
    base,
    fetch: f,
    token,
    method: "tools/call",
    params: { name: PROGRESS_TOOL, arguments: { courseId, userId: "someone-else" } },
  });
  out.push({
    name: "a userId argument is refused, not honoured",
    ok: smuggle.json?.error !== undefined || smuggle.json?.result?.isError === true || smuggle.status >= 400,
    detail: String(smuggle.status),
  });
  const unknown = await rpc({
    base,
    fetch: f,
    token,
    method: "tools/call",
    params: { name: PROGRESS_TOOL, arguments: { courseId: "no-such-course" } },
  });
  out.push({
    name: "an unknown course is a tool error, not a server error",
    ok: unknown.status === 200 && unknown.json?.result?.isError === true,
    detail: String(unknown.status),
  });
  return out;
}

/**
 * One refresh-token grant. The provider rotates the refresh token: the new one
 * is returned and must replace the old one. Secrets stay in the return value.
 * @param {{ base: string, fetch?: Fetch, clientId: string, refreshToken: string, resource?: string }} o
 */
export async function refreshAccess({ base, fetch: f = globalThis.fetch, clientId, refreshToken, resource }) {
  const res = await safe(f, `${trimBase(base)}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: refreshToken,
      resource: resource ?? `${trimBase(base)}/mcp/me`,
    }),
  });
  if ("unreachable" in res) return { ok: false, status: 0 };
  const j = await res.json().catch(() => ({}));
  if (res.status !== 200 || typeof j.access_token !== "string") return { ok: false, status: res.status };
  return {
    ok: true,
    status: 200,
    accessToken: j.access_token,
    refreshToken: typeof j.refresh_token === "string" ? j.refresh_token : refreshToken,
    expiresInMs: (Number(j.expires_in) || 900) * 1000,
  };
}

const pct = (sorted, p) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] : 0;

/**
 * Low-rate soak. Calls the tool every `intervalMs` for `durationMs`, refreshes
 * the access token (with rotation) before it expires, and reports counts and
 * latency percentiles. Never returns or logs a token.
 *
 * Pass = zero failed calls, at least one successful in-run refresh (after the bootstrap one) whenever the run is
 * longer than one token lifetime, and p95 under `p95BudgetMs`.
 * @param {{ base: string, fetch?: Fetch, clientId: string, refreshToken: string, accessToken?: string,
 *   accessExpiresInMs?: number, courseId: string, durationMs?: number, intervalMs?: number,
 *   p95BudgetMs?: number, now?: () => number, sleep?: (ms: number) => Promise<void>,
 *   onRotate?: (t: { accessToken: string, refreshToken: string, expiresInMs: number }) => void }} o
 */
export async function soak({
  base,
  fetch: f = globalThis.fetch,
  clientId,
  refreshToken,
  accessToken,
  accessExpiresInMs = 0,
  courseId,
  durationMs = 40 * 60_000,
  intervalMs = 10_000,
  p95BudgetMs = 1500,
  onRotate,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}) {
  let access = accessToken;
  let refresh = refreshToken;
  let expiresAt = now() + accessExpiresInMs;
  const stats = {
    calls: 0,
    ok: 0,
    refreshes: 0,
    inRunRefreshes: 0,
    refreshFailures: 0,
    persistFailures: 0,
    failures: /** @type {Record<string, number>} */ ({}),
  };
  const latencies = [];
  const fail = (k) => (stats.failures[k] = (stats.failures[k] ?? 0) + 1);
  const end = now() + durationMs;
  let lifetimeMs = accessExpiresInMs;

  const refreshNow = async (bootstrap = false) => {
    const r = await refreshAccess({ base, fetch: f, clientId, refreshToken: refresh });
    if (!r.ok) {
      stats.refreshFailures += 1;
      return false;
    }
    access = r.accessToken;
    refresh = r.refreshToken;
    lifetimeMs = r.expiresInMs;
    expiresAt = now() + r.expiresInMs;
    stats.refreshes += 1;
    if (!bootstrap) stats.inRunRefreshes += 1;
    // The old refresh token is dead now: the caller can persist the new pair.
    try {
      onRotate?.({ accessToken: access, refreshToken: refresh, expiresInMs: r.expiresInMs });
    } catch {
      // The run does not depend on persisting, but the stored refresh token is now stale:
      // count it so the result shows it.
      stats.persistFailures += 1;
    }
    return true;
  };

  while (now() < end) {
    if (!access) await refreshNow(true);
    else if (now() > expiresAt - REFRESH_SKEW_MS) await refreshNow();
    const t0 = now();
    const r = await rpc({
      base,
      fetch: f,
      token: access,
      method: "tools/call",
      params: { name: PROGRESS_TOOL, arguments: { courseId } },
    });
    latencies.push(now() - t0);
    stats.calls += 1;
    if (r.status === 200 && r.json?.result?.structuredContent && !r.json.result.isError) stats.ok += 1;
    else fail(r.status === 0 ? "unreachable" : r.status === 200 ? "tool_error" : String(r.status));
    await sleep(intervalMs);
  }
  const sorted = [...latencies].sort((a, b) => a - b);
  const p95 = pct(sorted, 95);
  const needsRefresh = durationMs > lifetimeMs && lifetimeMs > 0;
  const failed = Object.values(stats.failures).reduce((a, b) => a + b, 0);
  const pass =
    stats.calls > 0 &&
    failed === 0 &&
    stats.refreshFailures === 0 &&
    (!needsRefresh || stats.inRunRefreshes > 0) &&
    p95 <= p95BudgetMs;
  return {
    pass,
    ...stats,
    latencyMs: { p50: pct(sorted, 50), p95, max: sorted.at(-1) ?? 0 },
    p95BudgetMs,
  };
}

/** Prints checks and returns true only when all passed and at least one ran. */
export function report(checks, log = console.log) {
  for (const c of checks) log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
  return checks.length > 0 && checks.every((c) => c.ok);
}
