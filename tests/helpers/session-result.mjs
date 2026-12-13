/**
 * How a test reads the answer of a practice session tool (issue #746). Since the amendment of 2026-12-13 a refusal is
 * a result without `isError` that carries `structuredContent.error.code`, except an authorization refusal, which is
 * still an error result. So "not an error" no longer means "succeeded": a success carries no refusal code either.
 */
import { AUTH_REFUSAL_CODES } from "../../server/academy/session/mcp-tools.mjs";

/** @param {any} r */
export const refusalCode = (r) => r?.structuredContent?.error?.code;

/**
 * A call the server answered as it would a success: not thrown, not an error, no refusal code, and a
 * `structuredContent` object holding what a successful session tool answer holds: `snapshot` (get, start, submit,
 * finish; null for no open session of the course) or `summary` (results). A bare `{ content: [] }` or an empty
 * `structuredContent` is not a success.
 * @param {any} r
 */
export const succeeded = (r) => {
  const data = r?.structuredContent;
  return (
    r?.thrown === undefined &&
    r?.isError !== true &&
    data !== null &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    refusalCode(r) === undefined &&
    ("snapshot" in data || "summary" in data)
  );
};

/**
 * A call that was observably refused: it threw, it is an error result, or it carries a refusal code. An incomplete
 * result that is none of these is neither a success nor a refusal.
 * @param {any} r
 */
export const refused = (r) =>
  r?.thrown !== undefined || r?.isError === true || typeof refusalCode(r) === "string";

/**
 * The `isError` a refusal of `code` carries: true for authorization, absent for every other code.
 * @param {string} code
 */
export const isErrorFor = (code) => (AUTH_REFUSAL_CODES.includes(code) ? true : undefined);
