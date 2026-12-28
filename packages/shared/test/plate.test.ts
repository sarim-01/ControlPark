import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  formatPlate,
  matchPlate,
  normalizePlate,
  parsePlate,
  plateDistance,
} from '../src/plate.ts';
import { loadVector } from './vectors.ts';

interface PlateVector {
  raw: string;
  normalized: string | null;
  year?: string | null;
  region?: string | null;
  corrections?: number;
}

const vectors = loadVector<{ cases: PlateVector[] }>('plates.json');

describe('parsePlate (shared vectors)', () => {
  it.each(vectors.cases)('$raw → $normalized', (v) => {
    const parsed = parsePlate(v.raw);
    if (v.normalized === null) {
      expect(parsed).toBeNull();
      return;
    }
    expect(parsed).not.toBeNull();
    expect(parsed!.normalized).toBe(v.normalized);
    expect(parsed!.year).toBe(v.year ?? null);
    expect(parsed!.region).toBe(v.region ?? null);
    expect(parsed!.corrections).toBe(v.corrections ?? 0);
  });
});

describe('parsePlate properties', () => {
  const letters = fc.stringMatching(/^[A-Z]{1,4}$/);
  const digits = fc.stringMatching(/^[1-9][0-9]{0,3}$/);

  it('round-trips any well-formed LETTERS-DIGITS plate exactly', () => {
    fc.assert(
      fc.property(letters, digits, fc.constantFrom('-', ' ', '  ', '\n'), (l, d, sep) => {
        const parsed = parsePlate(`${l}${sep}${d}`);
        expect(parsed?.normalized).toBe(`${l}-${d}`);
        expect(parsed?.corrections).toBe(0);
      }),
    );
  });

  it('never throws and always returns a valid normalized form or null', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (raw) => {
        const parsed = parsePlate(raw);
        if (parsed) expect(parsed.normalized).toMatch(/^[A-Z]{1,4}-[0-9]{1,4}$/);
      }),
    );
  });

  it('is idempotent on its own output', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), (raw) => {
        const once = normalizePlate(raw);
        if (once) expect(normalizePlate(once)).toBe(once);
      }),
    );
  });
});

describe('formatPlate', () => {
  it('includes the year when known', () => {
    expect(formatPlate(parsePlate('MNA 06 1234')!)).toBe('MNA-06-1234');
    expect(formatPlate(parsePlate('MNA 1234')!)).toBe('MNA-1234');
  });
});

describe('plateDistance', () => {
  it('is zero for identical plates regardless of dash', () => {
    expect(plateDistance('MNA-1234', 'MNA1234')).toBe(0);
  });

  it('charges half for OCR-confusable substitutions', () => {
    expect(plateDistance('MNB-1234', 'MN8-1234')).toBe(0.5);
    expect(plateDistance('MNA-1234', 'MNA-1284')).toBe(1);
  });

  it('is symmetric', () => {
    const plate = fc.stringMatching(/^[A-Z0-9]{2,8}$/);
    fc.assert(
      fc.property(plate, plate, (a, b) => {
        expect(plateDistance(a, b)).toBe(plateDistance(b, a));
      }),
    );
  });
});

describe('matchPlate', () => {
  const open = ['MNA-1234', 'LEA-5678', 'MNB-9012'];

  it('finds an exact match', () => {
    expect(matchPlate('LEA-5678', open)).toEqual({ plate: 'LEA-5678', distance: 0 });
  });

  it('tolerates one OCR error', () => {
    expect(matchPlate('LEA-5G78', open)).toEqual({ plate: 'LEA-5678', distance: 0.5 });
  });

  it('returns null when nothing is close', () => {
    expect(matchPlate('ABC-1111', open)).toBeNull();
  });

  it('returns null on an ambiguous tie so a human decides', () => {
    expect(matchPlate('MNA-1235', ['MNA-1234', 'MNA-1236'])).toBeNull();
  });
});
