import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { generateDeviceKeyPair } from '../src/crypto.ts';
import { VEHICLE_TYPES } from '../src/domain.ts';
import { newId } from '../src/ids.ts';
import {
  TicketFormatError,
  decodeTicket,
  encodeTicket,
  packUuid,
  ticketSerial,
  unpackUuid,
  verifyTicket,
  type TicketData,
} from '../src/ticket.ts';
import { IDS, TEST_PUBLIC_KEY, TEST_SECRET_KEY, loadVector } from './vectors.ts';

interface Golden {
  tickets: { data: TicketData; code: string; serial: string }[];
}

const data: TicketData = {
  lotId: IDS.lot,
  sessionId: IDS.session,
  plate: 'MNA-1234',
  vehicleType: 'car',
  entryTs: 1726740002500,
  deviceId: IDS.device,
};
const keys = (id: string) => (id === IDS.device ? TEST_PUBLIC_KEY : undefined);

describe('golden tickets', () => {
  const golden = loadVector<Golden>('golden.json');

  it.each(golden.tickets)('encodes $data.plate exactly', (t) => {
    expect(encodeTicket(t.data, TEST_SECRET_KEY)).toBe(t.code);
    expect(ticketSerial(t.data.sessionId)).toBe(t.serial);
  });
});

describe('ticket round trip', () => {
  it('encodes, decodes and verifies', () => {
    const code = encodeTicket(data, TEST_SECRET_KEY);
    expect(code.startsWith('CP1.')).toBe(true);
    expect(code.length).toBeLessThan(200);
    expect(decodeTicket(code).data).toEqual(data);
    expect(verifyTicket(code, IDS.lot, keys)).toEqual({ ok: true, data });
  });

  it('tolerates scanner whitespace', () => {
    expect(verifyTicket(`  ${encodeTicket(data, TEST_SECRET_KEY)}\r\n`, IDS.lot, keys).ok).toBe(
      true,
    );
  });

  it('round-trips arbitrary valid tickets', () => {
    const plate = fc
      .tuple(fc.stringMatching(/^[A-Z]{1,4}$/), fc.stringMatching(/^[0-9]{1,4}$/))
      .map(([l, d]) => `${l}-${d}`);
    fc.assert(
      fc.property(
        plate,
        fc.constantFrom(...VEHICLE_TYPES),
        fc.integer({ min: 0, max: 4102444800000 }),
        (p, vehicleType, entryTs) => {
          const t: TicketData = { ...data, sessionId: newId(), plate: p, vehicleType, entryTs };
          expect(verifyTicket(encodeTicket(t, TEST_SECRET_KEY), IDS.lot, keys)).toEqual({
            ok: true,
            data: t,
          });
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe('ticket forgery', () => {
  const code = encodeTicket(data, TEST_SECRET_KEY);

  it('rejects an edited entry time (cheaper stay)', () => {
    const parts = code.split('.');
    parts[5] = (data.entryTs + 3_600_000).toString(36);
    expect(verifyTicket(parts.join('.'), IDS.lot, keys)).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects an edited vehicle type (bike fee for a car)', () => {
    const parts = code.split('.');
    parts[4] = 'M';
    expect(verifyTicket(parts.join('.'), IDS.lot, keys)).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects a ticket signed by an unregistered key', () => {
    const rogue = encodeTicket(data, generateDeviceKeyPair().secretKeyHex);
    expect(verifyTicket(rogue, IDS.lot, keys)).toMatchObject({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects a ticket from an unknown device', () => {
    const other = encodeTicket({ ...data, deviceId: newId() }, TEST_SECRET_KEY);
    expect(verifyTicket(other, IDS.lot, keys)).toMatchObject({
      ok: false,
      reason: 'unknown_device',
    });
  });

  it('rejects a ticket from another lot', () => {
    expect(verifyTicket(code, newId(), keys)).toMatchObject({ ok: false, reason: 'wrong_lot' });
  });

  it.each([
    '',
    'hello',
    'CP1.a.b',
    `${code}.extra`,
    code.replace('CP1', 'CP2'),
    code.replace('.C.', '.X.'),
  ])('reports malformed input %#', (bad) => {
    expect(verifyTicket(bad, IDS.lot, keys)).toMatchObject({ ok: false, reason: 'malformed' });
  });

  it('rejects non-canonical encodings of the same data', () => {
    const parts = code.split('.');
    parts[5] = `0${parts[5]}`;
    expect(() => decodeTicket(parts.join('.'))).toThrow(TicketFormatError);
  });
});

describe('uuid packing', () => {
  it('round-trips', () => {
    const id = newId();
    expect(unpackUuid(packUuid(id))).toBe(id);
    expect(packUuid(id)).toHaveLength(22);
  });
});

describe('ticketSerial', () => {
  it('is 8 unambiguous characters and stable', () => {
    const serial = ticketSerial(IDS.session);
    expect(serial).toMatch(/^[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(ticketSerial(IDS.session)).toBe(serial);
  });
});
