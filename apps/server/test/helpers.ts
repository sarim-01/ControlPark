import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newId, type Tariff } from '@controlpark/shared';
import { ConfigSchema, type Config } from '../src/config.ts';
import { MemoryObservationSource } from '../src/anpr/source.ts';
import { MemoryKeyProvider } from '../src/keys.ts';
import { PreviewTicketOutput } from '../src/tickets/output.ts';
import { Site, hashPin } from '../src/site.ts';
import type { Actor } from '../src/domain/site-service.ts';

export const GATE_IN = '01920000-0000-7000-8000-0000000000a1';
export const GATE_OUT = '01920000-0000-7000-8000-0000000000a2';

export interface Harness {
  site: Site;
  anpr: MemoryObservationSource;
  tickets: PreviewTicketOutput;
  directory: string;
  tariff: Tariff;
  owner: Actor;
  attendant: Actor;
  /** Reopens the same database files with a fresh process-like state (restart simulation). */
  restart(): Promise<Harness>;
  close(): Promise<void>;
}

export function demoTariff(version = 1): Tariff {
  return {
    id: '01920000-0000-7000-8000-0000000000b1',
    version,
    name: `Demo tariff v${version}`,
    currency: 'PKR',
    rules: {
      car: {
        graceMinutes: 10,
        baseAmountPkr: 50 * version,
        baseMinutes: 60,
        extraBlockMinutes: 60,
        extraBlockAmountPkr: 20 * version,
        dailyCapPkr: 500 * version,
      },
      motorcycle: {
        graceMinutes: 10,
        baseAmountPkr: 20,
        baseMinutes: 60,
        extraBlockMinutes: 60,
        extraBlockAmountPkr: 10,
        dailyCapPkr: 200,
      },
    },
    lostTicketFeePkr: 200,
  };
}

export function testConfig(directory: string, overrides: Partial<Config> = {}): Config {
  return ConfigSchema.parse({
    mode: 'site',
    host: '127.0.0.1',
    port: 0,
    databasePath: join(directory, 'site.db'),
    keyDir: join(directory, 'keys'),
    orgId: '01920000-0000-7000-8000-00000000c000',
    lotId: '01920000-0000-7000-8000-00000000c001',
    deviceId: '01920000-0000-7000-8000-00000000c002',
    gateInId: GATE_IN,
    gateOutId: GATE_OUT,
    lotName: 'Test Lot',
    demo: true,
    logLevel: 'silent',
    ...overrides,
  });
}

const KEYS = new MemoryKeyProvider();

/** A site with a published tariff, an owner, an attendant and an open shift — the usual start state. */
export async function createHarness(
  options: { seed?: boolean; bootstrap?: boolean } = {},
): Promise<Harness> {
  const directory = mkdtempSync(join(tmpdir(), 'controlpark-'));
  return build(directory, options.seed ?? true, options.bootstrap ?? true);
}

/** `bootstrap: false` leaves the log completely empty, so sequence numbers in tests start at 1. */
async function build(directory: string, seed: boolean, bootstrap = true): Promise<Harness> {
  const config = testConfig(directory);
  const anpr = new MemoryObservationSource();
  const tickets = new PreviewTicketOutput();
  const site = new Site(config, { keys: KEYS, anpr, ticketOutput: tickets, pinSalt: 'test-salt' });
  if (bootstrap) {
    site.ensureDeviceRegistered();
    await site.startAnpr();
  } else {
    await anpr.start(() => {});
  }

  const ownerId = '01920000-0000-7000-8000-0000000000f1';
  const attendantId = '01920000-0000-7000-8000-0000000000f2';
  const owner: Actor = { staffId: ownerId, role: 'owner' };
  const attendant: Actor = { staffId: attendantId, role: 'attendant' };
  const tariff = demoTariff();

  if (seed && !site.service.staff(ownerId)) {
    site.service.upsertStaff(owner, {
      staffId: ownerId,
      name: 'Owner',
      role: 'owner',
      active: true,
      pinHash: hashPin('9999', 'test-salt'),
    });
    site.service.upsertStaff(owner, {
      staffId: attendantId,
      name: 'Attendant',
      role: 'attendant',
      active: true,
      pinHash: hashPin('1234', 'test-salt'),
    });
    site.service.publishTariff(owner, tariff, Date.now() - 60_000);
    site.service.openShift(attendant, { openingFloatPkr: 1000 });
  }

  const harness: Harness = {
    site,
    anpr,
    tickets,
    directory,
    tariff,
    owner,
    attendant,
    async restart() {
      await site.close();
      return build(directory, false, bootstrap);
    },
    async close() {
      await site.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
  return harness;
}

export function sighting(plate: string | null, overrides: Record<string, unknown> = {}) {
  return {
    gateId: GATE_IN,
    cameraId: 'entry-1',
    direction: 'in' as const,
    plate,
    plateRaw: plate?.replace('-', '') ?? '',
    confidence: 920,
    vehicleType: 'car' as const,
    ...overrides,
  };
}

export function uuid(): string {
  return newId();
}

/**
 * Opens an authenticated `/live` socket and resolves once the server has accepted the token.
 * The feed sends `hello`, the client answers with `auth`, the server answers `ready`; only then do
 * business events flow.
 */
export function connectLive(port: number, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/live`);
    const timer = setTimeout(() => reject(new Error('live handshake timed out')), 5_000);
    socket.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('live socket failed'));
    });
    const onMessage = (event: MessageEvent): void => {
      const message = JSON.parse(String(event.data)) as { type: string };
      if (message.type === 'hello') socket.send(JSON.stringify({ type: 'auth', token }));
      if (message.type === 'ready') {
        socket.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(socket);
      }
    };
    socket.addEventListener('message', onMessage);
  });
}
