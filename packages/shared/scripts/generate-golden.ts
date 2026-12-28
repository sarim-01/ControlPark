/**
 * Regenerates test-vectors/golden.json: deterministic event hashes/signatures and ticket codes
 * produced with the RFC 8032 test key. Other implementations (Python ANPR, future clients) must
 * reproduce these byte-for-byte. Only regenerate on an intentional, versioned format change.
 *
 *   node packages/shared/scripts/generate-golden.ts
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GENESIS_HEAD, createEvent } from '../src/chain.ts';
import { canonicalJson } from '../src/canonical.ts';
import { encodeTicket, ticketSerial } from '../src/ticket.ts';
import { IDS, TEST_PUBLIC_KEY, TEST_SECRET_KEY } from '../test/vectors.ts';

const identity = {
  orgId: IDS.org,
  lotId: IDS.lot,
  deviceId: IDS.device,
  secretKeyHex: TEST_SECRET_KEY,
};

const first = createEvent(identity, GENESIS_HEAD, {
  id: '01920000-0000-7000-8000-000000000100',
  ts: 1726740000000,
  type: 'PlateSighted',
  payload: {
    gateId: IDS.gate,
    cameraId: 'entry-1',
    direction: 'in',
    plate: 'MNA-1234',
    plateRaw: 'MNA 1234',
    confidence: 962,
    vehicleType: 'car',
  },
});

const second = createEvent(identity, first.head, {
  id: '01920000-0000-7000-8000-000000000101',
  ts: 1726740002500,
  type: 'SessionOpened',
  payload: {
    sessionId: IDS.session,
    gateId: IDS.gate,
    plate: 'MNA-1234',
    plateSource: 'camera',
    vehicleType: 'car',
    tariffId: IDS.tariff,
    tariffVersion: 1,
    staffId: IDS.staff,
    shiftId: IDS.shift,
    sightingEventId: first.event.id,
  },
});

const ticketData = {
  lotId: IDS.lot,
  sessionId: IDS.session,
  plate: 'MNA-1234',
  vehicleType: 'car' as const,
  entryTs: 1726740002500,
  deviceId: IDS.device,
};

const golden = {
  description:
    'Deterministic outputs with the RFC 8032 test key. Do not edit by hand; run packages/shared/scripts/generate-golden.ts.',
  secretKeyHex: TEST_SECRET_KEY,
  publicKeyHex: TEST_PUBLIC_KEY,
  events: [first.event, second.event].map((event) => {
    const { hash, sig, ...unsigned } = event;
    return { event, canonical: canonicalJson(unsigned), hash, sig };
  }),
  tickets: [
    {
      data: ticketData,
      code: encodeTicket(ticketData, TEST_SECRET_KEY),
      serial: ticketSerial(IDS.session),
    },
  ],
};

const target = fileURLToPath(new URL('../../../test-vectors/golden.json', import.meta.url));
writeFileSync(target, `${JSON.stringify(golden, null, 2)}\n`);
process.stdout.write(`wrote ${target}\n`);
