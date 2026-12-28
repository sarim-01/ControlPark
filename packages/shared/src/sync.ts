import { z } from 'zod';
import { EventSchema } from './events.ts';
import { HashHexSchema, IdSchema } from './domain.ts';
import type { EventRejection } from './chain.ts';

/**
 * The wire contract between a site and the cloud.
 *
 * A site hands over evidence; the cloud decides whether to believe it. That asymmetry is the whole
 * design: the cloud re-verifies every event from scratch against the device's *public* key and its
 * own device registry, and never trusts an event because a site vouched for it. A site that has
 * been tampered with can produce plausible-looking rows in its own SQLite file; it cannot produce a
 * signature for a key it does not hold, and it cannot make the cloud accept an event that claims a
 * lot the device is not registered to.
 */

/** Why the cloud refused one event. The first six are the shared chain checks; the rest are its own. */
export type SyncRejection =
  | EventRejection // schema · device_mismatch · hash_mismatch · bad_signature · seq_gap · prev_hash_mismatch
  /** No such device in the cloud registry — nothing to verify the signature against. */
  | 'unknown_device'
  /** The device is registered but suspended or revoked. */
  | 'device_not_active'
  /** The event claims a lot the device does not belong to. */
  | 'site_mismatch'
  /** The event claims an organisation the device does not belong to. */
  | 'org_mismatch'
  /**
   * This device already has a *different* event at this sequence number. Two different histories
   * claiming the same position is a fork: the most serious thing this endpoint can see.
   */
  | 'seq_conflict'
  /** The cloud could not store it (an infrastructure failure, not the site's fault). */
  | 'storage_error';

export const SYNC_REJECTIONS = [
  'schema',
  'device_mismatch',
  'hash_mismatch',
  'bad_signature',
  'seq_gap',
  'prev_hash_mismatch',
  'unknown_device',
  'device_not_active',
  'site_mismatch',
  'org_mismatch',
  'seq_conflict',
  'storage_error',
] as const satisfies readonly SyncRejection[];

/**
 * What happened to one event.
 *
 * `already_received` is not a failure and not an error — it is the expected answer to a retry after
 * a lost acknowledgement, and the site treats it exactly like `accepted`.
 */
export type SyncOutcome = 'accepted' | 'already_received' | 'rejected';

export const SyncResultSchema = z.object({
  eventId: z.string(),
  seq: z.number().int().nonnegative(),
  outcome: z.enum(['accepted', 'already_received', 'rejected']),
  reason: z.enum(SYNC_REJECTIONS).optional(),
  detail: z.string().max(500).optional(),
});
export type SyncResult = z.infer<typeof SyncResultSchema>;

/**
 * How far the cloud has verified this device's chain.
 *
 * `contiguousSeq` is the honest number: the cloud has an unbroken, individually verified,
 * hash-linked run from the device's first event up to here. `highestSeq` is the furthest event it
 * holds, which may be beyond the contiguous run when events arrived out of order.
 *
 * The difference between the two is what separates "the site has not sent it yet" from "the site
 * sent something later, so this one is genuinely missing" — the distinction offline-first operation
 * depends on. A site that is simply switched off has `highestSeq === contiguousSeq` and no gap.
 */
export const SyncWatermarkSchema = z.object({
  deviceId: IdSchema,
  contiguousSeq: z.number().int().nonnegative(),
  contiguousHash: z.string(),
  highestSeq: z.number().int().nonnegative(),
  /** Sequence numbers below `highestSeq` that the cloud does not hold. Bounded for transport. */
  gaps: z.array(z.number().int().positive()).max(1000),
});
export type SyncWatermark = z.infer<typeof SyncWatermarkSchema>;

export const SyncBatchSchema = z.object({
  batchId: IdSchema,
  deviceId: IdSchema,
  /** Ordered by sequence. The cloud does not reorder; an out-of-order batch is the site's bug. */
  events: z.array(EventSchema).min(1).max(1000),
});
export type SyncBatch = z.infer<typeof SyncBatchSchema>;

export const SyncResponseSchema = z.object({
  batchId: IdSchema,
  results: z.array(SyncResultSchema),
  accepted: z.number().int().nonnegative(),
  alreadyReceived: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  watermark: SyncWatermarkSchema,
  durationMs: z.number().nonnegative(),
});
export type SyncResponse = z.infer<typeof SyncResponseSchema>;

/** A single device's position as the cloud sees it, for reconciliation. */
export const CloudDeviceStateSchema = z.object({
  deviceId: IdSchema,
  orgId: IdSchema,
  lotId: IdSchema,
  status: z.string(),
  publicKeyHex: HashHexSchema,
  events: z.number().int().nonnegative(),
  watermark: SyncWatermarkSchema,
  quarantined: z.number().int().nonnegative(),
  lastReceivedAt: z.number().int().nonnegative().nullable(),
});
export type CloudDeviceState = z.infer<typeof CloudDeviceStateSchema>;

/** Terminal outcomes: there is no point retrying these, and the site must stop. */
const PERMANENT: ReadonlySet<SyncRejection> = new Set<SyncRejection>([
  'schema',
  'device_mismatch',
  'hash_mismatch',
  'bad_signature',
  'site_mismatch',
  'org_mismatch',
  'seq_conflict',
]);

/**
 * Is this rejection worth another attempt?
 *
 * `unknown_device` and `device_not_active` are transient by nature — an operator registers the
 * device, or reinstates it, and the same events become acceptable. `prev_hash_mismatch` and
 * `seq_gap` usually mean an earlier event has not arrived yet, which a later batch fixes. Anything
 * cryptographically wrong is permanent: resending a bad signature a thousand times changes nothing,
 * and a site that keeps trying is a site that never notices it has a problem.
 */
export function isRetryableRejection(reason: SyncRejection | undefined): boolean {
  return reason === undefined ? true : !PERMANENT.has(reason);
}
