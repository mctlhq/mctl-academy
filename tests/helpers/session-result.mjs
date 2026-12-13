/**
 * How a test reads the answer of a practice session tool (issue #746). Since the amendment of 2026-12-13 a refusal is
 * a result without `isError` that carries `structuredContent.error.code`, except an authorization refusal, which is
 * still an error result. So "not an error" no longer means "succeeded": a success carries no refusal code either.
 */
import { AUTH_REFUSAL_CODES } from "../../server/academy/session/mcp-tools.mjs";

/** @param {any} r */
export const refusalCode = (r) => r?.structuredContent?.error?.code;

const isObj = (/** @type {unknown} */ v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * The session a success names: its `snapshot` (get, start, submit, finish), or for results a `summary` that names
 * its session together with the page of `items` and its `nextCursor`. Anything partial names none.
 * @param {any} data
 * @returns {string | undefined}
 */
const namedSession = (data) => {
  if (!isObj(data)) return undefined;
  if (isObj(data.snapshot))
    return typeof data.snapshot.sessionId === "string" ? data.snapshot.sessionId : undefined;
  const page =
    isObj(data.summary) &&
    Array.isArray(data.items) &&
    (data.nextCursor === null || typeof data.nextCursor === "number");
  return page && typeof data.summary.sessionId === "string" ? data.summary.sessionId : undefined;
};

/**
 * A call the server answered as it would a success: not thrown, not an error, no refusal code, and a payload that
 * names its session (see `namedSession`). A bare `{ content: [] }`, an empty `structuredContent`, a null snapshot or
 * an empty `summary` is not one.
 * @param {any} r
 */
export const succeeded = (r) =>
  r?.thrown === undefined &&
  r?.isError !== true &&
  refusalCode(r) === undefined &&
  namedSession(r?.structuredContent) !== undefined;

/**
 * A successful answer about one named session: `succeeded`, and its payload names that session.
 * @param {any} r @param {string} sessionId
 */
export const readsSession = (r, sessionId) => succeeded(r) && namedSession(r.structuredContent) === sessionId;

/**
 * What a transport error must say to count as a refusal: the HTTP layer denied the call (401/403, a token or scope
 * error) or the tool is not offered. A lost connection, a timeout or a parse failure says none of these.
 */
const REFUSED_THROWN =
  /\b(401|403)\b|invalid_token|insufficient.scope|unauthorized|forbidden|tool .*not found|unknown tool/i;

/**
 * A call that was observably refused: the transport error says so (see `REFUSED_THROWN`), it is an error result, or it
 * carries a refusal code. An incomplete result, or a transport failure that names no refusal, is neither a success
 * nor a refusal.
 * @param {any} r
 */
export const refused = (r) =>
  (typeof r?.thrown === "string" && REFUSED_THROWN.test(r.thrown)) ||
  (r?.thrown === undefined && (r?.isError === true || typeof refusalCode(r) === "string"));

/**
 * The `isError` a refusal of `code` carries: true for authorization, absent for every other code.
 * @param {string} code
 */
export const isErrorFor = (code) => (AUTH_REFUSAL_CODES.includes(code) ? true : undefined);
