/**
 * Canonical JSON: the exact byte sequence that gets hashed and signed.
 *
 * Rules (a strict subset of RFC 8785, chosen so every language produces identical bytes):
 * - object keys sorted by UTF-16 code unit order, no whitespace
 * - only strings, booleans, null, safe integers, arrays and plain objects
 * - floats, NaN, Infinity, undefined, functions, dates, bigints are rejected
 *   (money is integer rupees, time is integer epoch milliseconds, confidence is permille)
 * - object properties whose value is `undefined` are omitted (matches JSON.stringify)
 */
export type CanonicalValue =
  | string
  | number
  | boolean
  | null
  | CanonicalValue[]
  | { [key: string]: CanonicalValue | undefined };

export class CanonicalJsonError extends Error {
  readonly path: string;

  constructor(message: string, path: string) {
    super(`${message} at ${path || '<root>'}`);
    this.name = 'CanonicalJsonError';
    this.path = path;
  }
}

export function canonicalJson(value: unknown): string {
  return write(value, '');
}

function write(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) {
        throw new CanonicalJsonError(`only safe integers are allowed, got ${value}`, path);
      }
      return Object.is(value, -0) ? '0' : String(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((v, i) => write(v, `${path}[${i}]`)).join(',')}]`;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new CanonicalJsonError('only plain objects are allowed', path);
      }
      const record = value as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of Object.keys(record).sort()) {
        const v = record[key];
        if (v === undefined) continue;
        parts.push(`${JSON.stringify(key)}:${write(v, path ? `${path}.${key}` : key)}`);
      }
      return `{${parts.join(',')}}`;
    }
    default:
      throw new CanonicalJsonError(`unsupported type ${typeof value}`, path);
  }
}
