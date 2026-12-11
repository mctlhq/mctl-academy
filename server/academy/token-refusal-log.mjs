/**
 * One warn line for every refused client at /api/auth/oauth2/token.
 *
 * The request log writes only `invalid_client`, which fits at least six causes
 * (unknown client, disabled client, auth method mismatch, incomplete or failed
 * client assertion). A directory connection that fails at the code exchange
 * shows nothing else, so the operator cannot tell which one it was.
 *
 * The line carries the shape of the request, never its secrets: which client
 * authentication the request used, which fields were present, and a client id
 * reduced to what is safe to print. The code, verifier, secret, assertion and
 * any Authorization value are never written.
 */
import { isDcrClientId } from "./dcr.mjs";
import { OPENAI_REVIEW_CLIENT_ID, OPENAI_REVIEW_PUBLIC_CLIENT_ID } from "./mcp-auth.mjs";
import { MAX_BODY_BYTES } from "./mcp-guards.mjs";
import { emitLog } from "./runtime-report.mjs";

/**
 * Client ids that are public by construction, safe to print: the one issued by
 * hand for the OpenAI Platform review (scripts/oauth-client.mjs) and the
 * ChatGPT CIMD documents. cimd.mjs is not imported: it opens connections.
 */
const KNOWN_CLIENT_IDS = new Set([
  OPENAI_REVIEW_PUBLIC_CLIENT_ID,
  OPENAI_REVIEW_CLIENT_ID,
  "https://chatgpt.com/oauth/client.json",
]);
/**
 * Reads a cloned request or response up to `max` bytes; null past it. A clone
 * is a branch of a tee, whose cancel() settles only once the other branch is
 * cancelled too, so it is cancelled without being awaited: awaiting it would
 * hang until the client has read the original.
 * @param {Request | Response} msg
 * @param {number} max
 */
async function readBodyBounded(msg, max) {
  const declared = declaredLength(msg.headers);
  if (Number.isNaN(declared)) {
    msg.body?.cancel().catch(() => {});
    return null;
  }
  if (declared !== null && declared > max) {
    msg.body?.cancel().catch(() => {});
    return null;
  }
  if (!msg.body) return declared === null || declared === 0 ? "" : null;
  const reader = msg.body.getReader();
  // Past the deadline the reader itself is cancelled (the stream is locked to
  // it), which also settles the pending read; the result is null either way.
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => {
      reader.cancel().catch(() => {});
      resolve(null);
    }, READ_DEADLINE_MS);
  });
  const read = (async () => {
    const chunks = [];
    let size = 0;
    const stopAt = performance.now() + READ_DEADLINE_MS;
    for (let reads = 0; ; reads++) {
      // Reads that resolve at once (empty chunks) would starve the timer.
      if (reads >= MAX_READS || performance.now() >= stopAt) {
        reader.cancel().catch(() => {});
        return null;
      }
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    // A body shorter than it declared was cut off: unreadable, not complete.
    if (declared !== null && declared !== size) return null;
    // Fatal: invalid UTF-8 is an unreadable body, not one with U+FFFD in it.
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  })();
  try {
    return await Promise.race([read.catch(() => null), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads the start of a request body, up to `max` bytes, the end of the body or
 * READ_DEADLINE_MS, whichever comes first, and returns the text when the whole
 * body was read (else null) together with a stream that yields exactly the
 * original bytes: those already read, then the rest from the same reader.
 * @param {Request} req
 * @param {number} max
 * @returns {Promise<{ text: string | null, body: ReadableStream<Uint8Array> | null }>}
 */
export async function peekBody(req, max) {
  const declared = declaredLength(req.headers);
  // A malformed length, or one too large by its own account: not read at all,
  // so it costs no wait, and the body is left untouched for the provider.
  if (Number.isNaN(declared)) return { text: null, body: null };
  // Already read from or locked: what is left is not the whole form.
  if (req.bodyUsed || req.body?.locked) return { text: null, body: null };
  if (!req.body) return { text: declared === null || declared === 0 ? "" : null, body: null };
  if (declared !== null && declared > max) return { text: null, body: null };
  const reader = req.body.getReader();
  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;
  let done = false;
  /** @type {unknown} */
  let failure = null;
  /** @type {Promise<any> | null} */
  let pending = null;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve("deadline"), READ_DEADLINE_MS);
  });
  try {
    const stopAt = performance.now() + READ_DEADLINE_MS;
    for (let reads = 0; size <= max; reads++) {
      // Reads that resolve at once (empty chunks) would starve the timer.
      if (reads >= MAX_READS || performance.now() >= stopAt) break;
      pending = reader.read();
      // Kept for the replay stream; a rejection nobody awaits must not surface
      // as an unhandled rejection.
      pending.catch(() => {});
      let r;
      try {
        r = await Promise.race([pending, deadline]);
      } catch (err) {
        // The replay stream ends with the same error, after the bytes read.
        failure = err ?? new Error("body read failed");
        pending = null;
        break;
      }
      if (r === "deadline") break;
      pending = null;
      if (r.done) {
        done = true;
        break;
      }
      chunks.push(r.value);
      size += r.value.byteLength;
    }
  } finally {
    clearTimeout(timer);
  }
  let text = null;
  if (done && size <= max && (declared === null || declared === size)) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    } catch {
      text = null;
    }
  }
  const queue = [...chunks];
  const body = new ReadableStream({
    async pull(controller) {
      if (queue.length) return controller.enqueue(queue.shift());
      if (failure !== null) return controller.error(failure);
      if (done) return controller.close();
      const r = await (pending ?? reader.read());
      pending = null;
      if (r.done) {
        done = true;
        controller.close();
      } else controller.enqueue(r.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { text, body };
}

/**
 * A Content-Length as a number: null when absent, NaN when it is not a plain
 * decimal (RFC 9110 8.6), which callers treat as unreadable.
 * @param {Headers} headers
 */
export function declaredLength(headers) {
  const v = headers.get("content-length");
  if (v === null) return null;
  return /^\d{1,15}$/.test(v.trim()) ? Number(v.trim()) : NaN;
}

/** Reads a peek gives up after: empty chunks never advance the byte count. */
const MAX_READS = 256;

/** How long the log waits for a copied body; past it the body is unreadable. */
export const READ_DEADLINE_MS = 2000;

/** A "%" not followed by two hex digits: malformed form encoding. */
const BAD_PERCENT = /%(?![0-9A-Fa-f]{2})/;

/** An OAuth error code (RFC 6749 5.2): anything else is not an error object. */
const ERROR_CODE = /^[a-z][a-z_]{0,63}$/;

/** The media type of a Content-Type value, lowercased, without parameters. */
export function mediaType(value) {
  return (value ?? "").split(";", 1)[0].trim().toLowerCase();
}

const GRANT_TYPES = new Set([
  "authorization_code",
  "refresh_token",
  "client_credentials",
  "urn:ietf:params:oauth:grant-type:device_code",
  "urn:ietf:params:oauth:grant-type:token-exchange",
  "urn:ietf:params:oauth:grant-type:jwt-bearer",
]);
/**
 * The provider's client-authentication refusals, as fixed text. A description
 * that matches none of them is logged as "other": text the provider builds from
 * request input (an assertion's alg, say) never reaches the log.
 */
const KNOWN_DESCRIPTIONS = [
  /^client not found$/,
  /^client is disabled$/,
  /^client registered for (none|client_secret_basic|client_secret_post|private_key_jwt) cannot use (none|client_secret_basic|client_secret_post|private_key_jwt)$/,
  /^client registered for (private_key_jwt) must use client_assertion$/,
  /^client secret must be provided$/,
  /^public client, client secret should not be received$/,
  /^invalid client_secret$/,
  /^invalid authorization header format$/,
  /^unsupported authorization scheme$/,
  /^client_assertion and client_assertion_type must both be provided$/,
  /^Missing required client credentials$/,
  /^Client ID mismatch$/,
  /^client_id is required$/,
  /^client is not registered for private_key_jwt authentication$/,
  /^client assertion (signature verification failed|has expired|must include exp claim|must include jti claim|jti has already been used|aud does not match the endpoint|must contain sub or iss claim identifying the client)$/,
  /^client assertion (exp is too far in the future|iat is too far in the past) \(max \d{1,6}s\)$/,
  /^client_id in body does not match assertion sub\/iss$/,
  /^unsupported client_assertion_type$/,
  /^malformed client assertion: invalid JWT (header|payload)$/,
  /^jwks_uri must (use HTTPS|not contain credentials|not include a fragment component|not point to a private or reserved address)$/,
  /^client jwks_uri is not trusted$/,
  /^failed to fetch client JWKS$/,
  /^client has no JWKS configured$/,
  /^client discovery does not provide a metadata resource transport$/,
];
/**
 * Schemes named in the log; any other header, and one without a space after its
 * first word, is logged by kind only, so a bare credential never reaches the log.
 */
const KNOWN_SCHEMES = new Set([
  "bearer",
  "dpop",
  "digest",
  "negotiate",
  "hoba",
  "mutual",
  "vapid",
  "aws4-hmac-sha256",
]);
/** Fields whose presence (never value) helps to tell the causes apart. */
const PRESENCE_FIELDS = Object.freeze([
  "client_secret",
  "client_assertion",
  "client_assertion_type",
  "code",
  "code_verifier",
  "redirect_uri",
  "resource",
  "refresh_token",
]);

/**
 * A client id as it may appear in a log. Only ids that are public by
 * construction are printed (KNOWN_CLIENT_IDS). Anything else is a value the request chose,
 * which may be a credential sent in the wrong field, so it is logged by kind
 * and length only.
 * @param {unknown} value
 */
export function describeClientId(value) {
  if (value === undefined || value === null || value === "") return "absent";
  if (typeof value !== "string") return "not-a-string";
  if (KNOWN_CLIENT_IDS.has(value)) return value;
  if (isDcrClientId(value)) return "dcr";
  const kind = /^https?:\/\//i.test(value) ? "unknown-url" : "unknown";
  return `${kind}:len${Math.min(value.length, 9999)}`;
}

/**
 * Which client authentication a token request used, as the provider would see it.
 * @param {URLSearchParams} form
 * @param {string | null} authorization
 */
export function describeClientAuth(form, authorization) {
  if (form.has("client_assertion") || form.has("client_assertion_type")) return "client_assertion";
  if (authorization !== null && authorization.trim() === "") return "header:empty";
  if (authorization) {
    const parts = authorization.trim().split(/\s+/);
    if (parts.length < 2) return "header:no-scheme";
    const scheme = parts[0].toLowerCase();
    if (scheme === "basic") return "client_secret_basic";
    return KNOWN_SCHEMES.has(scheme) ? `header:${scheme}` : "header:other";
  }
  if (form.has("client_secret"))
    return form.get("client_secret") ? "client_secret_post" : "client_secret_post_empty";
  return "none";
}

/** The provider's description when it is one of its fixed refusals, else "other". */
export function safeDescription(value) {
  if (typeof value !== "string") return undefined;
  return KNOWN_DESCRIPTIONS.some((re) => re.test(value)) ? value : "other";
}

/**
 * @param {{ form: URLSearchParams | null, authorization: string | null, status: number, body: any }} input
 */
export function tokenRefusalEntry({ form, authorization, status, body }) {
  /** @type {Record<string, unknown>} */
  const entry = {
    level: "warn",
    msg: "oauth_token_refused",
    status,
    // body null: a 400/401 JSON answer that could not be read; it may or may not
    // be invalid_client, and the line says so rather than staying silent.
    error: body ? "invalid_client" : "unreadable",
    description: body ? safeDescription(body.error_description) : undefined,
  };
  if (!form) {
    entry.request = "unreadable";
    return entry;
  }
  const grant = form.get("grant_type");
  entry.grant_type = grant ? (GRANT_TYPES.has(grant) ? grant : "other") : "absent";
  entry.client_auth = describeClientAuth(form, authorization);
  entry.client = describeClientId(form.get("client_id"));
  entry.client_ids = form.getAll("client_id").length;
  entry.fields = PRESENCE_FIELDS.filter((f) => form.has(f));
  return entry;
}

/**
 * Hono middleware for POST /api/auth/oauth2/token. It reads a copy of the body,
 * lets the provider answer, and logs only when the answer is invalid_client.
 * @param {(entry: Record<string, unknown>) => void} [log]
 */
export function tokenRefusalLog(log = emitLog) {
  return async (c, next) => {
    const authorization = c.req.raw.headers.get("authorization");
    const isForm = mediaType(c.req.raw.headers.get("content-type")) === "application/x-www-form-urlencoded";
    // Read once, bounded, and handed on: the provider gets a stream of what was
    // read followed by the rest, so nothing is cloned or buffered twice.
    /** @type {string | null} */
    let requestText = null;
    if (isForm) {
      try {
        const peeked = await peekBody(c.req.raw, MAX_BODY_BYTES);
        requestText = peeked.text;
        if (peeked.body) {
          c.req.raw = new Request(c.req.raw, {
            body: peeked.body,
            // @ts-ignore required by Node for a stream body
            duplex: "half",
          });
        }
      } catch {
        requestText = null;
      }
    }
    await next();
    let responseCopy = null;
    try {
      const res = c.res;
      if (res.status !== 400 && res.status !== 401) return;
      if (mediaType(res.headers.get("content-type")) !== "application/json") return;
      try {
        responseCopy = res.clone();
      } catch {
        // A locked body: logged as unreadable like any other failed read.
        responseCopy = null;
      }
    } catch {
      return;
    }
    // Off the response path: a slow or stalled body delays the log line, never
    // the answer to the client.
    void logRefusal({ log, authorization, isForm, requestText, responseCopy, status: c.res.status });
  };
}

/**
 * @param {{ log: (e: Record<string, unknown>) => void, authorization: string | null,
 *   isForm: boolean, requestText: string | null, responseCopy: Response | null, status: number }} input
 */
async function logRefusal({ log, authorization, isForm, requestText, responseCopy, status }) {
  try {
    let body = null;
    try {
      // Bounded: the line is diagnostics, and an error body is small.
      const text = responseCopy ? await readBodyBounded(responseCopy, MAX_BODY_BYTES) : null;
      // JSON.parse keeps the last of repeated keys; more than one "error" key
      // is ambiguous, so such a body is unreadable.
      body = text === null || (text.match(/"error"\s*:/g) ?? []).length > 1 ? null : JSON.parse(text);
    } catch {
      body = null;
    }
    // Parsed but not an OAuth error object: as unreadable as a parse failure.
    if (
      body === null ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      typeof body.error !== "string" ||
      !ERROR_CODE.test(body.error)
    ) {
      body = null;
    } else if (body.error !== "invalid_client") return;
    const form = isForm ? parseForm(requestText) : null;
    log(tokenRefusalEntry({ form, authorization, status, body }));
  } catch {
    // Observability only.
  }
}

/**
 * A form body as the log may read it, or null. URLSearchParams decodes
 * leniently: a stray "%" stays literal and an invalid UTF-8 escape becomes
 * U+FFFD, so a mangled field name would read as absent. Such a body is
 * unreadable instead.
 * @param {string | null} text
 */
export function parseForm(text) {
  // URLSearchParams drops one leading "?", which would rename the first field.
  if (text === null || text.startsWith("?") || BAD_PERCENT.test(text)) return null;
  // Strict decoding of every piece: an escape that is not valid UTF-8 throws,
  // while a literal U+FFFD sent as %EF%BF%BD stays a readable value.
  try {
    for (const piece of text.split(/[&=]/)) decodeURIComponent(piece.replace(/\+/g, " "));
  } catch {
    return null;
  }
  return new URLSearchParams(text);
}
