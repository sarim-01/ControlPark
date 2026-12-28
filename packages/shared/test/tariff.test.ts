import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import type { VehicleType } from '../src/domain.ts';
import {
  TariffError,
  TariffRuleSchema,
  TariffSchema,
  billableMinutes,
  quoteFee,
  quoteLostTicketFee,
  type Tariff,
} from '../src/tariff.ts';
import { loadVector } from './vectors.ts';

interface TariffVectors {
  tariff: unknown;
  cases: {
    vehicleType: VehicleType;
    entryTs: number;
    exitTs: number;
    durationMinutes: number;
    feePkr: number;
    graceApplied: boolean;
  }[];
  lostTicketCases: { vehicleType: VehicleType; entryTs: number; exitTs: number; feePkr: number }[];
  errorCases: { vehicleType: VehicleType; entryTs: number; exitTs: number }[];
}

const vectors = loadVector<TariffVectors>('tariffs.json');
const tariff: Tariff = TariffSchema.parse(vectors.tariff);

describe('quoteFee (shared vectors)', () => {
  it.each(vectors.cases)('$vehicleType $entryTs→$exitTs = Rs $feePkr', (c) => {
    const quote = quoteFee(tariff, c.vehicleType, c.entryTs, c.exitTs);
    expect(quote.feePkr).toBe(c.feePkr);
    expect(quote.durationMinutes).toBe(c.durationMinutes);
    expect(quote.graceApplied).toBe(c.graceApplied);
  });

  it.each(vectors.lostTicketCases)('lost ticket $vehicleType = Rs $feePkr', (c) => {
    expect(quoteLostTicketFee(tariff, c.vehicleType, c.entryTs, c.exitTs).feePkr).toBe(c.feePkr);
  });

  it.each(vectors.errorCases)('throws for $vehicleType without a rule', (c) => {
    expect(() => quoteFee(tariff, c.vehicleType, c.entryTs, c.exitTs)).toThrow(TariffError);
  });
});

describe('billableMinutes', () => {
  it('counts every started minute', () => {
    expect(billableMinutes(0, 1)).toBe(1);
    expect(billableMinutes(0, 60_000)).toBe(1);
    expect(billableMinutes(0, 60_001)).toBe(2);
  });

  it('treats clock skew as zero', () => {
    expect(billableMinutes(10_000, 0)).toBe(0);
  });
});

describe('tariff invariants', () => {
  const rule = fc
    .record({
      graceMinutes: fc.integer({ min: 0, max: 60 }),
      baseAmountPkr: fc.integer({ min: 0, max: 500 }),
      baseMinutes: fc.option(fc.integer({ min: 1, max: 1440 }), { nil: null }),
      extraBlockMinutes: fc.integer({ min: 1, max: 240 }),
      extraBlockAmountPkr: fc.integer({ min: 0, max: 200 }),
      capExtra: fc.option(fc.integer({ min: 0, max: 2000 }), { nil: null }),
    })
    .map(({ capExtra, ...r }) =>
      TariffRuleSchema.parse({
        ...r,
        dailyCapPkr: capExtra === null ? null : r.baseAmountPkr + capExtra,
      }),
    );
  const makeTariff = (r: ReturnType<typeof TariffRuleSchema.parse>): Tariff => ({
    id: '01920000-0000-7000-8000-000000000001',
    version: 1,
    name: 'prop',
    currency: 'PKR',
    rules: { car: r },
    lostTicketFeePkr: 0,
  });
  const minutes = fc.integer({ min: 0, max: 60 * 24 * 10 });

  it('never decreases as the stay gets longer', () => {
    fc.assert(
      fc.property(rule, minutes, minutes, (r, a, b) => {
        const t = makeTariff(r);
        const [short, long] = a <= b ? [a, b] : [b, a];
        expect(quoteFee(t, 'car', 0, short * 60_000).feePkr).toBeLessThanOrEqual(
          quoteFee(t, 'car', 0, long * 60_000).feePkr,
        );
      }),
    );
  });

  it('is free within the grace period', () => {
    fc.assert(
      fc.property(rule, (r) => {
        fc.pre(r.graceMinutes > 0);
        expect(quoteFee(makeTariff(r), 'car', 0, r.graceMinutes * 60_000).feePkr).toBe(0);
      }),
    );
  });

  it('never exceeds the daily cap per started 24h window', () => {
    fc.assert(
      fc.property(rule, minutes, (r, m) => {
        fc.pre(r.dailyCapPkr !== null);
        const windows = Math.max(1, Math.ceil(m / 1440));
        expect(quoteFee(makeTariff(r), 'car', 0, m * 60_000).feePkr).toBeLessThanOrEqual(
          windows * r.dailyCapPkr!,
        );
      }),
    );
  });

  it('always returns a non-negative safe integer', () => {
    fc.assert(
      fc.property(rule, minutes, (r, m) => {
        const fee = quoteFee(makeTariff(r), 'car', 0, m * 60_000).feePkr;
        expect(Number.isSafeInteger(fee) && fee >= 0).toBe(true);
      }),
    );
  });
});

describe('TariffRuleSchema', () => {
  it('rejects extra charges without a block size', () => {
    expect(() =>
      TariffRuleSchema.parse({
        graceMinutes: 0,
        baseAmountPkr: 50,
        baseMinutes: 60,
        extraBlockMinutes: null,
        extraBlockAmountPkr: 30,
        dailyCapPkr: null,
      }),
    ).toThrow(/extraBlockMinutes/);
  });

  it('rejects a cap below the base amount', () => {
    expect(() =>
      TariffRuleSchema.parse({
        graceMinutes: 0,
        baseAmountPkr: 50,
        baseMinutes: null,
        extraBlockMinutes: null,
        extraBlockAmountPkr: 0,
        dailyCapPkr: 10,
      }),
    ).toThrow(/dailyCapPkr/);
  });

  it('rejects fractional rupees', () => {
    expect(() =>
      TariffRuleSchema.parse({
        graceMinutes: 0,
        baseAmountPkr: 49.5,
        baseMinutes: null,
        extraBlockMinutes: null,
        extraBlockAmountPkr: 0,
        dailyCapPkr: null,
      }),
    ).toThrow();
  });
});
