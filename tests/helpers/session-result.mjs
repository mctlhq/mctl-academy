/**
 * How a test reads the answer of a practice session tool (issue #746). Since the amendment of 2026-12-13 a refusal is
 * a result without `isError` that carries `structuredContent.error.code`, except an authorization refusal, which is
 * still an error result. So "not an error" no longer means "succeeded": a success carries no refusal code either.
 */
import { AUTH_REFUSAL_CODES } from "../../server/academy/session/mcp-tools.mjs";

/** @param {any} r */
export const refusalCode = (r) => r?.structuredContent?.error?.code;

/**
 * A call the server answered as it would a success: not thrown, not an error, no refusal code, and the
 * `structuredContent` object every successful session tool answer carries (a bare `{ content: [] }` is not one).
 * @param {any} r
 */
export const succeeded = (r) =>
  r?.thrown === undefined &&
  r?.isError !== true &&
  r?.structuredContent !== null &&
  typeof r?.structuredContent === "object" &&
  !Array.isArray(r.structuredContent) &&
  refusalCode(r) === undefined;

/** Any failed call: thrown, an error result, or a refusal answered as a result. @param {any} r */
export const failed = (r) => !succeeded(r);

/**
 * The `isError` a refusal of `code` carries: true for authorization, absent for every other code.
 * @param {string} code
 */
export const isErrorFor = (code) => (AUTH_REFUSAL_CODES.includes(code) ? true : undefined);
