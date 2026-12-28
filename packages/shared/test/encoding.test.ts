import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { base64UrlToBytes, bytesToBase64Url } from '../src/encoding.ts';
import { isUuidV7, newId, uuidV7Timestamp } from '../src/ids.ts';

describe('base64url', () => {
  it('matches Node Buffer encoding for any bytes', () => {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 100 }), (bytes) => {
        const encoded = bytesToBase64Url(bytes);
        expect(encoded).toBe(Buffer.from(bytes).toString('base64url'));
        expect(base64UrlToBytes(encoded)).toEqual(bytes);
      }),
    );
  });

  it('rejects invalid characters and lengths', () => {
    expect(() => base64UrlToBytes('ab+c')).toThrow();
    expect(() => base64UrlToBytes('abcde')).toThrow();
  });
});

describe('ids', () => {
  it('generates time-ordered UUIDv7', () => {
    const before = Date.now();
    const ids = Array.from({ length: 1000 }, newId);
    expect(ids.every(isUuidV7)).toBe(true);
    expect([...ids].sort()).toEqual(ids);
    expect(uuidV7Timestamp(ids[0]!)).toBeGreaterThanOrEqual(before);
  });
});
