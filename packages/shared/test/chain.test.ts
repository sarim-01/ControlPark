import { describe, expect, it } from 'vitest';
import {
  GENESIS_HEAD,
  computeEventHash,
  createEvent,
  verifyChain,
  verifyEvent,
  type ChainHead,
} from '../src/chain.ts';
import { canonicalJson } from '../src/canonical.ts';
import { generateDeviceKeyPair, publicKeyFromSecret } from '../src/crypto.ts';
import type { ControlParkEvent } from '../src/events.ts';
import { newId } from '../src/ids.ts';
import { IDS, TEST_PUBLIC_KEY, TEST_SECRET_KEY, loadVector } from './vectors.ts';

interface Golden {
  events: { event: ControlParkEvent; canonical: string; hash: string; sig: string }[];
}

const identity = {
  orgId: IDS.org,
  lotId: IDS.lot,
  deviceId: IDS.device,
  secretKeyHex: TEST_SECRET_KEY,
};
const device = { deviceId: IDS.device, publicKeyHex: TEST_PUBLIC_KEY };

function sighting(plate: string) {
  return {
    type: 'PlateSighted' as const,
    payload: {
      gateId: IDS.gate,
      cameraId: 'entry-1',
      direction: 'in' as const,
      plate,
      plateRaw: plate,
      confidence: 900,
      vehicleType: 'car' as const,
    },
  };
}

function buildChain(n: number): ControlParkEvent[] {
  let head: ChainHead = GENESIS_HEAD;
  const events: ControlParkEvent[] = [];
  for (let i = 0; i < n; i++) {
    const created = createEvent(identity, head, {
      ...sighting(`MNA-${1000 + i}`),
      ts: 1726740000000 + i,
    });
    events.push(created.event);
    head = created.head;
  }
  return events;
}

const clone = <T>(value: T): T => structuredClone(value);

describe('golden vectors', () => {
  const golden = loadVector<Golden>('golden.json');

  it('test key pair is consistent', () => {
    expect(publicKeyFromSecret(TEST_SECRET_KEY)).toBe(TEST_PUBLIC_KEY);
  });

  it.each(golden.events.map((g, i) => [i, g] as const))(
    'event %i reproduces canonical bytes, hash and signature',
    (_, g) => {
      const { hash, sig, ...unsigned } = g.event;
      expect(canonicalJson(unsigned)).toBe(g.canonical);
      expect(computeEventHash(unsigned)).toBe(g.hash);
      expect(hash).toBe(g.hash);
      expect(sig).toBe(g.sig);
    },
  );

  it('golden events verify as a chain', () => {
    const result = verifyChain(
      golden.events.map((g) => g.event),
      device,
    );
    expect(result.ok).toBe(true);
  });
});

describe('createEvent', () => {
  it('links events by seq and prevHash', () => {
    const [a, b, c] = buildChain(3);
    expect(a!.seq).toBe(1);
    expect(a!.prevHash).toBe(GENESIS_HEAD.hash);
    expect(b!.prevHash).toBe(a!.hash);
    expect(c!.seq).toBe(3);
  });

  it('rejects invalid payloads before signing', () => {
    expect(() =>
      createEvent(identity, GENESIS_HEAD, {
        type: 'PaymentRecorded',
        payload: {
          paymentId: newId(),
          sessionId: newId(),
          amountPkr: 49.5,
          method: 'cash',
          staffId: IDS.staff,
          shiftId: IDS.shift,
        },
      }),
    ).toThrow();
  });

  it('rejects unknown payload fields', () => {
    const bad = sighting('MNA-1');
    expect(() =>
      createEvent(identity, GENESIS_HEAD, {
        ...bad,
        payload: { ...bad.payload, extra: 1 } as typeof bad.payload,
      }),
    ).toThrow();
  });
});

describe('verifyEvent', () => {
  const [event] = buildChain(1);

  it('accepts an untouched event', () => {
    expect(verifyEvent(event, TEST_PUBLIC_KEY).ok).toBe(true);
  });

  it('detects an edited payload (e.g. plate changed after the fact)', () => {
    const tampered = clone(event!) as Extract<ControlParkEvent, { type: 'PlateSighted' }>;
    tampered.payload.plate = 'MNA-9999';
    expect(verifyEvent(tampered, TEST_PUBLIC_KEY)).toMatchObject({
      ok: false,
      reason: 'hash_mismatch',
    });
  });

  it('detects a re-hashed forgery without the device key', () => {
    const forged = clone(event!) as Extract<ControlParkEvent, { type: 'PlateSighted' }>;
    forged.payload.plate = 'MNA-9999';
    const { hash: _h, sig: _s, ...unsigned } = forged;
    forged.hash = computeEventHash(unsigned);
    expect(verifyEvent(forged, TEST_PUBLIC_KEY)).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects a signature from another device key', () => {
    expect(verifyEvent(event, generateDeviceKeyPair().publicKeyHex)).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects malformed input without throwing', () => {
    expect(verifyEvent(null, TEST_PUBLIC_KEY)).toMatchObject({ ok: false, reason: 'schema' });
    expect(verifyEvent({ ...event, sig: 'x' }, TEST_PUBLIC_KEY)).toMatchObject({
      ok: false,
      reason: 'schema',
    });
  });
});

describe('verifyChain', () => {
  it('accepts a full chain and returns the new head', () => {
    const events = buildChain(5);
    const result = verifyChain(events, device);
    expect(result.ok).toBe(true);
    expect(result.head).toEqual({ seq: 5, hash: events[4]!.hash });
  });

  it('continues from a previously verified head (incremental sync)', () => {
    const events = buildChain(6);
    const first = verifyChain(events.slice(0, 3), device);
    const rest = verifyChain(events.slice(3), device, first.head);
    expect(rest.ok).toBe(true);
    expect(rest.head.seq).toBe(6);
  });

  it('detects a deleted event (the skimming attack)', () => {
    const events = buildChain(5);
    events.splice(2, 1);
    const result = verifyChain(events, device);
    expect(result).toMatchObject({ ok: false, index: 2, reason: 'seq_gap' });
    expect(result.events).toHaveLength(2);
    expect(result.head.seq).toBe(2);
  });

  it('detects reordered events', () => {
    const events = buildChain(3);
    const result = verifyChain([events[0], events[2], events[1]], device);
    expect(result).toMatchObject({ ok: false, index: 1, reason: 'seq_gap' });
  });

  it('detects a replaced event re-signed by the same device (fork)', () => {
    const events = buildChain(3);
    const fork = createEvent(identity, { seq: 1, hash: 'f'.repeat(64) }, sighting('LEA-1'));
    const result = verifyChain([events[0], fork.event, events[2]], device);
    expect(result).toMatchObject({ ok: false, index: 1, reason: 'prev_hash_mismatch' });
  });

  it('rejects events from a different device in the batch', () => {
    const other = generateDeviceKeyPair();
    const foreign = createEvent(
      { ...identity, deviceId: newId(), secretKeyHex: other.secretKeyHex },
      GENESIS_HEAD,
      sighting('LEA-1'),
    );
    const result = verifyChain([foreign.event], {
      deviceId: IDS.device,
      publicKeyHex: other.publicKeyHex,
    });
    expect(result).toMatchObject({ ok: false, reason: 'device_mismatch' });
  });

  it('accepts an empty batch without moving the head', () => {
    expect(verifyChain([], device, GENESIS_HEAD)).toMatchObject({ ok: true, head: GENESIS_HEAD });
  });
});
