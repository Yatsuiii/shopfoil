import { createHash } from "node:crypto";

/**
 * Recursively serialize any JSON-compatible value into a deterministic string
 * with lexicographically sorted object keys. Rejects circular references.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalStringify(value) {
  const seen = new Set();

  function serialize(current) {
    if (current === null || current === undefined) {
      return "null";
    }

    const type = typeof current;

    if (type === "boolean") {
      return current ? "true" : "false";
    }

    if (type === "number") {
      if (!Number.isFinite(current)) {
        return "null";
      }
      return Object.is(current, -0) ? "0" : JSON.stringify(current);
    }

    if (type === "string") {
      return JSON.stringify(current);
    }

    if (type === "bigint") {
      throw new TypeError("Cannot canonicalize BigInt value");
    }

    if (type === "function" || type === "symbol") {
      return "null";
    }

    if (typeof current.toJSON === "function") {
      return serialize(current.toJSON());
    }

    if (seen.has(current)) {
      throw new TypeError("Cannot canonicalize circular structure");
    }
    seen.add(current);

    try {
      if (Array.isArray(current)) {
        const items = [];
        for (let i = 0; i < current.length; i += 1) {
          const item = current[i];
          if (item === undefined || typeof item === "function" || typeof item === "symbol") {
            items.push("null");
          } else {
            items.push(serialize(item));
          }
        }
        return `[${items.join(",")}]`;
      }

      const keys = Object.keys(current).sort();
      const entries = [];
      for (const key of keys) {
        const val = current[key];
        if (val === undefined || typeof val === "function" || typeof val === "symbol") {
          continue;
        }
        entries.push(`${JSON.stringify(key)}:${serialize(val)}`);
      }
      return `{${entries.join(",")}}`;
    } finally {
      seen.delete(current);
    }
  }

  return serialize(value);
}

/**
 * Compute lowercase 64-character hex SHA-256 digest of a UTF-8 string or Buffer.
 *
 * @param {string | Buffer | Uint8Array} input
 * @returns {string}
 */
export function sha256Hex(input) {
  if (typeof input !== "string" && !Buffer.isBuffer(input) && !(input instanceof Uint8Array)) {
    throw new TypeError("sha256Hex expects a string, Buffer, or Uint8Array");
  }
  return createHash("sha256").update(input).digest("hex");
}
