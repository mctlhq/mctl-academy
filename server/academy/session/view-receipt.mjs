/**
 * The view receipt of the practice tools over MCP (issue #746, R20; design.md, "Write path"): a short-lived value that
 * a get, start or submit result carries in its `_meta`, and that the next submit must bring back. It shows only that
 * the caller held that result's `_meta`. It proves no gesture, and it is not bound to the chosen option.
 *
 *   <expiry, ms since the epoch, base36>.<base64url HMAC-SHA-256>
 *
 * The MAC covers the canonical JSON of the user, the client, the session, its version, the position and the revision
 * of the question, and the expiry. Its key is derived from BETTER_AUTH_SECRET for this one purpose, so no other MAC of
 * the server can stand in for it. Nothing is stored: after a restart, or on another pod, a receipt still verifies.
 */
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { canonicalJson } from "../../../shared/canonical-json.mjs";

/**
 * HKDF info of each receipt key, by purpose. A new version string ends every outstanding receipt of its purpose.
 *
 *   view   the card's receipt, in a result's `_meta` (#746, R20)
 *   voice  the model's receipt, `answerReceipt` in a result's `structuredContent` (#971, decision D2-V). A separate key,
 *          so a voice receipt never passes as a card's and the server can tell which path a submit came by
 */
const RECEIPT_KEY_INFO = Object.freeze({
  view: "mctl-academy/session/view-receipt/v1",
  voice: "mctl-academy/session/voice-receipt/v1",
});
export const RECEIPT_TTL_MS = 15 * 60 * 1000;
/** The expiry in base36, with no leading zero, and the 43 base64url characters of 32 bytes. */
const RECEIPT_PATTERN = /^([1-9a-z][0-9a-z]{0,10})\.([A-Za-z0-9_-]{43})$/;

/**
 * @typedef {{ userId: string, clientId: string, sessionId: string, sessionVersion: number, position: number,
 *   questionRevision: string }} Bound what a receipt is bound to, besides its expiry
 */

/**
 * @param {object} deps
 * @param {string} deps.secret input key material (BETTER_AUTH_SECRET)
 * @param {() => Date} [deps.now]
 * @param {"view" | "voice"} [deps.purpose] which key: the card's (default) or the model's
 */
export function createViewReceipts({ secret, now = () => new Date(), purpose = "view" }) {
  if (typeof secret !== "string" || secret === "") throw new TypeError("view receipts: no secret");
  if (!Object.hasOwn(RECEIPT_KEY_INFO, purpose))
    throw new TypeError(`view receipts: unknown purpose ${purpose}`);
  const macKey = Buffer.from(
    hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.alloc(0), RECEIPT_KEY_INFO[purpose], 32),
  );

  /** @param {Bound} bound @param {number} expiresAt */
  const macOf = (bound, expiresAt) =>
    createHmac("sha256", macKey)
      .update(
        canonicalJson({
          userId: bound.userId,
          clientId: bound.clientId,
          sessionId: bound.sessionId,
          sessionVersion: bound.sessionVersion,
          position: bound.position,
          questionRevision: bound.questionRevision,
          expiresAt,
        }),
        "utf8",
      )
      .digest("base64url");

  return Object.freeze({
    /** @param {Bound} bound @returns {string} */
    mint(bound) {
      const expiresAt = now().getTime() + RECEIPT_TTL_MS;
      return `${expiresAt.toString(36)}.${macOf(bound, expiresAt)}`;
    },
    /**
     * Whether `receipt` was minted for exactly `bound` and has not expired. Anything else, a missing one included, is
     * false.
     *
     * @param {unknown} receipt
     * @param {Bound} bound
     * @returns {boolean}
     */
    verify(receipt, bound) {
      if (typeof receipt !== "string") return false;
      const parts = RECEIPT_PATTERN.exec(receipt);
      if (parts === null) return false;
      const expiresAt = Number.parseInt(parts[1], 36);
      if (!Number.isSafeInteger(expiresAt)) return false;
      // The text of the MAC is compared, not its bytes: base64url has spare bits in the last character, and a receipt
      // has one spelling.
      const genuine = timingSafeEqual(Buffer.from(parts[2]), Buffer.from(macOf(bound, expiresAt)));
      return genuine && now().getTime() < expiresAt;
    },
  });
}
