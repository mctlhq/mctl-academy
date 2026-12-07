/**
 * The typed refusal of the session domain, in a module of its own so that service.mjs and mock-service.mjs can
 * both throw it without importing each other. service.mjs re-exports it: `SessionError` is the same class from
 * either path.
 */
import { SNAPSHOT_ERROR_CODES } from "./policy.mjs";

/**
 * A refusal of the design: a typed code, and the caller's snapshot for the five codes that carry one. The code of
 * a mock that is unavailable, `mock_unavailable`, carries the per-domain `deficits` and the `reason` instead:
 * counts only, no question text and no id.
 */
export class SessionError extends Error {
  /**
   * @param {string} code a member of ERROR_CODES, or `mock_unavailable`
   * @param {{ snapshot?: any, detail?: string, deficits?: any[], reason?: string | null }} [options]
   */
  constructor(code, { snapshot, detail, deficits, reason } = {}) {
    super(code);
    this.name = "SessionError";
    this.code = code;
    if (snapshot !== undefined) {
      if (!SNAPSHOT_ERROR_CODES.includes(code)) throw new TypeError(`${code} carries no snapshot`);
      this.snapshot = snapshot;
    } else if (SNAPSHOT_ERROR_CODES.includes(code)) {
      throw new TypeError(`${code} carries a snapshot`);
    }
    if (code === "mock_unavailable") {
      if (!Array.isArray(deficits)) throw new TypeError("mock_unavailable carries its deficits");
      this.deficits = deficits;
      this.reason = reason ?? null;
    } else if (deficits !== undefined) {
      throw new TypeError(`${code} carries no deficits`);
    }
    // For logs and tests only: not enumerable, so a serializer never sends it.
    Object.defineProperty(this, "detail", { value: detail, enumerable: false });
  }
}
