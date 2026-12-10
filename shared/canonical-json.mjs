/**
 * The canonical JSON of the session domain and of the MCP pilot allowlist (issues #707 and #746). One implementation,
 * used by the server (question revisions, action and start hashes, the disclosure digest) and by the content lint (the
 * disclosure digest), so the two can never encode one payload differently. Pure: no I/O.
 */

const isPlainObject = (/** @type {unknown} */ v) =>
  typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));

/**
 * JSON with sorted object keys and no insignificant whitespace; the bytes
 * hashed are its UTF-8 encoding. Keys sort by UTF-16 code unit, which is the
 * default string order and not locale dependent. A value JSON cannot carry
 * throws rather than being dropped, because a silently dropped field would let
 * two different payloads hash alike. That covers undefined, a non-finite
 * number, a function, a Map or any other non-plain object, a hole in an array,
 * and a property JSON.stringify would skip: a symbol key, a non-enumerable
 * property, or a named property on an array. Only the data JSON.parse makes,
 * and plain objects and arrays like it, have a canonical form.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("canonicalJson: a number must be finite");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (!Object.hasOwn(value, i)) throw new TypeError("canonicalJson: an array must have no hole");
    }
    // Dense, so its own keys are the indices plus `length`; one more is a
    // named property that the encoding below would drop.
    if (Reflect.ownKeys(value).length !== value.length + 1) {
      throw new TypeError("canonicalJson: an array must carry no named property");
    }
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const object = /** @type {Record<string, unknown>} */ (value);
    const keys = Object.keys(object);
    if (Reflect.ownKeys(object).length !== keys.length) {
      throw new TypeError("canonicalJson: an object must have only enumerable string keys");
    }
    return `{${keys
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  throw new TypeError(`canonicalJson: cannot encode a value of type ${typeof value}`);
}
