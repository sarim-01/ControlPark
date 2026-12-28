import { canonicalJson } from './canonical.ts';
import { sha256Hex, signBytes, verifyBytes } from './crypto.ts';
import { hexToBytes } from './encoding.ts';
import {
  EVENT_SCHEMA_VERSION,
  EventSchema,
  PayloadSchemas,
  type ControlParkEvent,
  type EventOf,
  type EventPayload,
  type EventType,
} from './events.ts';
import { newId } from './ids.ts';

export const GENESIS_HASH = '0'.repeat(64);

/** Position of a device's chain: last sequence number and hash. */
export interface ChainHead {
  seq: number;
  hash: string;
}

export const GENESIS_HEAD: ChainHead = Object.freeze({ seq: 0, hash: GENESIS_HASH });

export interface DeviceIdentity {
  orgId: string;
  lotId: string;
  deviceId: string;
  secretKeyHex: string;
}

export interface NewEventInput<T extends EventType> {
  type: T;
  payload: EventPayload<T>;
  /** Defaults to Date.now(). */
  ts?: number;
  /** Defaults to a new UUIDv7. */
  id?: string;
}

/** SHA-256 over the canonical JSON of every field except `hash` and `sig`. */
export function computeEventHash(event: Omit<ControlParkEvent, 'hash' | 'sig'>): string {
  return sha256Hex(canonicalJson(event));
}

/**
 * Creates the next event in a device's chain: validates the payload, links it to `head`,
 * hashes and signs it. Returns the event and the new head. Pure — persisting is the caller's job.
 */
export function createEvent<T extends EventType>(
  identity: DeviceIdentity,
  head: ChainHead,
  input: NewEventInput<T>,
): { event: EventOf<T>; head: ChainHead } {
  const payload = PayloadSchemas[input.type].parse(input.payload);
  const unsigned = {
    id: input.id ?? newId(),
    v: EVENT_SCHEMA_VERSION,
    type: input.type,
    orgId: identity.orgId,
    lotId: identity.lotId,
    deviceId: identity.deviceId,
    seq: head.seq + 1,
    ts: input.ts ?? Date.now(),
    prevHash: head.hash,
    payload,
  };
  const hash = sha256Hex(canonicalJson(unsigned));
  const sig = signBytes(hexToBytes(hash), identity.secretKeyHex);
  const event = EventSchema.parse({ ...unsigned, hash, sig }) as EventOf<T>;
  return { event, head: { seq: event.seq, hash } };
}

export type EventRejection =
  | 'schema'
  | 'device_mismatch'
  | 'hash_mismatch'
  | 'bad_signature'
  | 'seq_gap'
  | 'prev_hash_mismatch';

export type EventCheck =
  { ok: true; event: ControlParkEvent } | { ok: false; reason: EventRejection; detail?: string };

/** Verifies one event in isolation: schema, hash and signature. */
export function verifyEvent(raw: unknown, publicKeyHex: string): EventCheck {
  const parsed = EventSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, reason: 'schema', detail: parsed.error.issues[0]?.message ?? 'invalid' };
  }
  const event = parsed.data;
  const { hash, sig, ...unsigned } = event;
  const expected = computeEventHash(unsigned);
  if (expected !== hash) return { ok: false, reason: 'hash_mismatch' };
  if (!verifyBytes(hexToBytes(hash), sig, publicKeyHex))
    return { ok: false, reason: 'bad_signature' };
  return { ok: true, event };
}

export type ChainCheck =
  | { ok: true; head: ChainHead; events: ControlParkEvent[] }
  | {
      ok: false;
      /** Head after the last valid event — everything before `index` is trustworthy. */
      head: ChainHead;
      events: ControlParkEvent[];
      index: number;
      eventId: string | undefined;
      reason: EventRejection;
      detail?: string;
    };

/**
 * Verifies an ordered batch from one device continuing from `head`.
 * Stops at the first broken link and reports it; valid events before it are returned.
 */
export function verifyChain(
  batch: readonly unknown[],
  device: { deviceId: string; publicKeyHex: string },
  head: ChainHead = GENESIS_HEAD,
): ChainCheck {
  const accepted: ControlParkEvent[] = [];
  let current = head;
  for (let index = 0; index < batch.length; index++) {
    const raw = batch[index];
    const eventId = (raw as { id?: unknown } | null)?.id;
    const id = typeof eventId === 'string' ? eventId : undefined;
    const fail = (reason: EventRejection, detail?: string): ChainCheck => ({
      ok: false,
      head: current,
      events: accepted,
      index,
      eventId: id,
      reason,
      ...(detail === undefined ? {} : { detail }),
    });

    const check = verifyEvent(raw, device.publicKeyHex);
    if (!check.ok) return fail(check.reason, check.detail);
    const event = check.event;
    if (event.deviceId !== device.deviceId) return fail('device_mismatch');
    if (event.seq !== current.seq + 1) {
      return fail('seq_gap', `expected seq ${current.seq + 1}, got ${event.seq}`);
    }
    if (event.prevHash !== current.hash) return fail('prev_hash_mismatch');
    accepted.push(event);
    current = { seq: event.seq, hash: event.hash };
  }
  return { ok: true, head: current, events: accepted };
}
