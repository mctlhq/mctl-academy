/**
 * Authorization-code + PKCE login for the personal MCP pilot, for a native client on a
 * loopback redirect. The operator (the owner of the synthetic account) opens the printed
 * URL in their own browser, signs in and accepts the consent page; the code arrives on
 * 127.0.0.1 and never leaves this process. Tokens are written to a 0600 file, never to
 * stdout, argv or a chat. See docs/mcp-pilot-operator-runbook.md.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export const LOGIN_SCOPE = "academy:progress.read offline_access";

const trimBase = (b) => String(b).replace(/\/+$/, "");

export function makePkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** @param {{ base: string, clientId: string, redirectUri: string, challenge: string, state: string }} o */
export function buildAuthorizeUrl({ base, clientId, redirectUri, challenge, state }) {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: LOGIN_SCOPE,
    state,
    resource: `${trimBase(base)}/mcp/me`,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `${trimBase(base)}/api/auth/oauth2/authorize?${q}`;
}

const sameSecret = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Listens on 127.0.0.1 only. Resolves with { code } for the first request that has the
 * right path and state; every other request gets a fixed 400/404 and changes nothing.
 * Rejects (fixed codes only) on a provider error, a timeout or a bind failure.
 *
 * @param {{ port: number, path: string, state: string, timeoutMs?: number }} o
 * @returns {{ listening: Promise<number>, result: Promise<{ code: string }>, close: () => void }}
 */
export function startCallbackServer({ port, path, state, timeoutMs = 5 * 60_000 }) {
  /** @type {(v: { code: string }) => void} */
  let resolve;
  /** @type {(e: Error) => void} */
  let reject;
  const result = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // A rejection before the caller awaits `result` must not be an unhandled rejection;
  // the caller still sees it when it awaits.
  result.catch(() => {});
  let settled = false;
  const settle = (fn, v) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    fn(v);
    setTimeout(() => server.close(), 50).unref?.();
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const plain = (status, text) => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(text);
    };
    if (req.method !== "GET" || url.pathname !== path) return plain(404, "not found\n");
    if (!sameSecret(url.searchParams.get("state") ?? "", state)) return plain(400, "state mismatch\n");
    if (url.searchParams.get("error")) {
      plain(400, "authorization was not granted\n");
      return settle(reject, new Error("authorization_refused"));
    }
    const code = url.searchParams.get("code");
    if (!code) return plain(400, "missing code\n");
    plain(200, "Signed in. You can close this tab and return to the terminal.\n");
    settle(resolve, { code });
  });
  const timer = setTimeout(() => settle(reject, new Error("login_timeout")), timeoutMs);
  timer.unref?.();
  const listening = new Promise((res, rej) => {
    server.once("error", (e) => {
      settle(reject, new Error("callback_bind_failed"));
      rej(e);
    });
    server.listen(port, "127.0.0.1", () =>
      res(/** @type {import("node:net").AddressInfo} */ (server.address()).port),
    );
  });
  listening.catch(() => {});
  return { listening, result, close: () => settle(reject, new Error("closed")) };
}

/**
 * @param {{ base: string, fetch?: typeof fetch, clientId: string, redirectUri: string, code: string, verifier: string }} o
 * @returns {Promise<{ accessToken: string, refreshToken: string | null, expiresInMs: number }>}
 */
export async function exchangeCode({
  base,
  fetch: f = globalThis.fetch,
  clientId,
  redirectUri,
  code,
  verifier,
}) {
  const res = await f(`${trimBase(base)}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: clientId,
      code_verifier: verifier,
      resource: `${trimBase(base)}/mcp/me`,
    }),
  });
  const j = await res.json().catch(() => ({}));
  // Only a fixed code leaves this function: the body may carry provider detail.
  if (res.status !== 200 || typeof j.access_token !== "string") {
    throw new Error(`token_exchange_failed_${res.status}`);
  }
  return {
    accessToken: j.access_token,
    refreshToken: typeof j.refresh_token === "string" ? j.refresh_token : null,
    expiresInMs: (Number(j.expires_in) || 900) * 1000,
  };
}

/**
 * Atomic 0600 write into a private directory (created 0700; an existing one that group or
 * others can access is refused). Refuses a symlink target.
 * @param {string} file
 * @param {{ base: string, clientId: string, accessToken: string, refreshToken: string | null, expiresAt: number }} t
 */
export function writeTokenFile(file, t) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((statSync(dir).mode & 0o077) !== 0) throw new Error("token_dir_permissions_too_open");
  if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error("token_file_is_symlink");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(t)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** Refuses a file that group or others can read. @returns {{ base: string, clientId: string, accessToken: string, refreshToken: string | null, expiresAt: number }} */
export function readTokenFile(file) {
  const st = lstatSync(file);
  if (st.isSymbolicLink()) throw new Error("token_file_is_symlink");
  if ((st.mode & 0o077) !== 0) throw new Error("token_file_permissions_too_open");
  const j = JSON.parse(readFileSync(file, "utf8"));
  if (typeof j.accessToken !== "string" || typeof j.clientId !== "string")
    throw new Error("token_file_malformed");
  return j;
}
