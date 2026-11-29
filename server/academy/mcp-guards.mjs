/**
 * Request guards shared by the anonymous /mcp adapter and the personal
 * /mcp/me transport, so the two can never drift apart.
 */
import { LOOPBACK_HOSTS } from "../middleware/origin.mjs";

export const MAX_BODY_BYTES = 8 * 1024;

/** @param {string | undefined} host */
export function hostIsLoopback(host) {
  if (host === undefined) return true;
  // The whole header must be a loopback name plus an optional port, so
  // "[::1].evil.example" or "localhost:80@evil.example" is not loopback.
  const m = /^(\[[^\]]*\]|[^:[\]]+)(?::\d{1,5})?$/.exec(host);
  return m !== null && LOOPBACK_HOSTS.has(m[1].toLowerCase());
}

/** Reads at most `max` bytes; returns null when the body is larger. */
export async function readBounded(req, max) {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
