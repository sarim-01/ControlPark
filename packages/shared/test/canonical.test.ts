import { describe, expect, it } from 'vitest';
import { CanonicalJsonError, canonicalJson } from '../src/canonical.ts';
import { loadVector } from './vectors.ts';

interface CanonicalVectors {
  cases: { value: unknown; canonical: string }[];
  rejected: unknown[];
}

const vectors = loadVector<CanonicalVectors>('canonical.json');

describe('canonicalJson', () => {
  it.each(vectors.cases)('serializes %j', ({ value, canonical }) => {
    expect(canonicalJson(value)).toBe(canonical);
  });

  it.each(vectors.rejected)('rejects non-integer number %s', (value) => {
    expect(() => canonicalJson(value)).toThrow(CanonicalJsonError);
  });

  it('omits undefined properties like JSON.stringify', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
  });

  it('rejects dates, bigints, NaN and class instances with a path', () => {
    expect(() => canonicalJson({ at: new Date(0) })).toThrow(/at at/);
    expect(() => canonicalJson({ n: 1n })).toThrow(CanonicalJsonError);
    expect(() => canonicalJson({ list: [1, Number.NaN] })).toThrow(/list\[1\]/);
    expect(() => canonicalJson(new Map())).toThrow(CanonicalJsonError);
  });

  it('is independent of key insertion order', () => {
    expect(canonicalJson({ b: { d: 1, c: 2 }, a: 0 })).toBe(
      canonicalJson({ a: 0, b: { c: 2, d: 1 } }),
    );
  });

  it('normalizes negative zero', () => {
    expect(canonicalJson(-0)).toBe('0');
  });
});
