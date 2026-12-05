/**
 * Deterministic serialisation of better-auth's resolved options, used to prove
 * that ACADEMY_MCP_AUTH changes nothing in them while the OAuth seam is inert.
 * Sorted keys, functions as `fn:<name>`, class instances as `obj:<Class>`,
 * plugins as their ids, and every string at or below a key matching
 * /secret|token|password/i replaced by a redaction marker. Booleans, numbers
 * and functions there stay visible: they are settings, not credentials.
 */
export const REDACTED = "[redacted]";

function walk(value, key, secret = false) {
  const hide = secret || (key !== undefined && /secret|token|password/i.test(key));
  if (hide && typeof value === "string") return REDACTED;
  if (typeof value === "function") return `fn:${value.name}`;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((v) =>
      v && typeof v === "object" && typeof v.id === "string" && key === "plugins"
        ? `plugin:${v.id}`
        : walk(v, undefined, hide),
    );
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return `obj:${proto.constructor?.name}`;
  const out = {};
  for (const k of Object.keys(value).sort()) out[k] = walk(value[k], k, hide);
  return out;
}

export function fingerprintAuthOptions(options) {
  return JSON.stringify(walk(options), null, 2) + "\n";
}
