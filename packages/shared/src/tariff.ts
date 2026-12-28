import { z } from 'zod';
import { IdSchema, PkrSchema, VEHICLE_TYPES, type VehicleType } from './domain.ts';

/**
 * One pricing rule per vehicle type. Covers the schemes used in Pakistan:
 *  - flat per visit (Le-Park style):   baseMinutes = null
 *  - hourly:                           baseMinutes = 60, extraBlockMinutes = 60
 *  - first N hours then per block:     baseMinutes = N*60, extraBlockMinutes = 60
 * Stays longer than 24h are charged per started 24h window, each window capped by dailyCapPkr.
 */
export const TariffRuleSchema = z
  .strictObject({
    /** Stays up to this many minutes are free (0 = no grace). */
    graceMinutes: z.int().min(0).max(240),
    /** Charged for the first `baseMinutes` (or for the whole window when baseMinutes is null). */
    baseAmountPkr: PkrSchema,
    baseMinutes: z.int().min(1).max(1440).nullable(),
    /** Each started block after the base period costs `extraBlockAmountPkr`. */
    extraBlockMinutes: z.int().min(1).max(1440).nullable(),
    extraBlockAmountPkr: PkrSchema,
    /** Maximum charged per 24h window (null = uncapped). */
    dailyCapPkr: PkrSchema.nullable(),
  })
  .refine(
    (r) => r.baseMinutes === null || r.extraBlockAmountPkr === 0 || r.extraBlockMinutes !== null,
    {
      message: 'extraBlockMinutes is required when extra blocks are charged',
    },
  )
  .refine((r) => r.dailyCapPkr === null || r.dailyCapPkr >= r.baseAmountPkr, {
    message: 'dailyCapPkr must be at least baseAmountPkr',
  });

export type TariffRule = z.infer<typeof TariffRuleSchema>;

export const TariffSchema = z.strictObject({
  id: IdSchema,
  version: z.int().min(1),
  name: z.string().min(1).max(80),
  currency: z.literal('PKR'),
  rules: z.partialRecord(z.enum(VEHICLE_TYPES), TariffRuleSchema),
  /** Charged when the vehicle leaves without its slip (0 = no penalty, like Le-Park). */
  lostTicketFeePkr: PkrSchema,
});

export type Tariff = z.infer<typeof TariffSchema>;

export interface FeeQuote {
  durationMinutes: number;
  feePkr: number;
  /** Full 24h windows charged at the daily rate. */
  fullDays: number;
  graceApplied: boolean;
}

export class TariffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TariffError';
  }
}

const MINUTE_MS = 60_000;
const DAY_MINUTES = 1440;

/** Billable minutes: every started minute counts; clock skew (exit before entry) counts as 0. */
export function billableMinutes(entryTs: number, exitTs: number): number {
  return Math.max(0, Math.ceil((exitTs - entryTs) / MINUTE_MS));
}

/** Fee for a single window of `minutes` (1..1440) under `rule`, before grace. */
function windowFee(rule: TariffRule, minutes: number): number {
  if (minutes <= 0) return 0;
  let fee = rule.baseAmountPkr;
  if (rule.baseMinutes !== null && minutes > rule.baseMinutes && rule.extraBlockMinutes !== null) {
    const blocks = Math.ceil((minutes - rule.baseMinutes) / rule.extraBlockMinutes);
    fee += blocks * rule.extraBlockAmountPkr;
  }
  return rule.dailyCapPkr === null ? fee : Math.min(fee, rule.dailyCapPkr);
}

export function ruleFor(tariff: Tariff, vehicleType: VehicleType): TariffRule {
  const rule = tariff.rules[vehicleType];
  if (!rule)
    throw new TariffError(
      `tariff ${tariff.name} v${tariff.version} has no rule for ${vehicleType}`,
    );
  return rule;
}

export function quoteFee(
  tariff: Tariff,
  vehicleType: VehicleType,
  entryTs: number,
  exitTs: number,
): FeeQuote {
  const rule = ruleFor(tariff, vehicleType);
  const durationMinutes = billableMinutes(entryTs, exitTs);
  if (durationMinutes <= rule.graceMinutes && rule.graceMinutes > 0) {
    return { durationMinutes, feePkr: 0, fullDays: 0, graceApplied: true };
  }
  const fullDays = Math.floor(durationMinutes / DAY_MINUTES);
  const remainder = durationMinutes % DAY_MINUTES;
  // A 0-minute stay (instant exit) still pays the base amount unless grace covers it.
  const firstWindow = durationMinutes === 0 ? 1 : remainder;
  const feePkr = fullDays * windowFee(rule, DAY_MINUTES) + windowFee(rule, firstWindow);
  return { durationMinutes, feePkr, fullDays, graceApplied: false };
}

/** Fee for a lost-ticket exit: normal fee plus the configured penalty. */
export function quoteLostTicketFee(
  tariff: Tariff,
  vehicleType: VehicleType,
  entryTs: number,
  exitTs: number,
): FeeQuote {
  const quote = quoteFee(tariff, vehicleType, entryTs, exitTs);
  return { ...quote, feePkr: quote.feePkr + tariff.lostTicketFeePkr };
}
