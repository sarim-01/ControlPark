import type { FastifyInstance } from 'fastify';
import {
  createEvent,
  publicKeyFromSecret,
  type ChainHead,
  type ControlParkEvent,
  type EventPayload,
  type EventType,
} from '@controlpark/shared';
import { CloudConfigSchema, type CloudConfig } from '../src/config.ts';
import { createPool, migrateCloud, truncateCloud, type CloudPool } from '../src/cloud/db.ts';
import { buildCloudServer } from '../src/cloud/server.ts';

/**
 * A real PostgreSQL for the cloud tests.
 *
 * These tests do not mock the database. Every property under test — the uniqueness constraint that
 * makes a retry harmless, the append-only triggers, the behaviour of a real transaction under a
 * partial batch — belongs to PostgreSQL and would be invented rather than verified by a fake.
 *
 * The connection comes from `CP_PG_TEST_URL`. When it is absent the cloud suites skip loudly rather
 * than silently: a green run that quietly tested nothing is worse than a red one.
 */
export const PG_TEST_URL = process.env.CP_PG_TEST_URL ?? '';
export const HAS_POSTGRES = PG_TEST_URL.length > 0;

let shared: CloudPool | undefined;

export async function cloudPool(): Promise<CloudPool> {
  if (!HAS_POSTGRES) throw new Error('CP_PG_TEST_URL is not set');
  if (!shared) {
    shared = createPool(PG_TEST_URL, 4);
    await migrateCloud(shared);
  }
  return shared;
}

export async function resetCloud(): Promise<CloudPool> {
  const pool = await cloudPool();
  await truncateCloud(pool);
  return pool;
}

export async function closeCloud(): Promise<void> {
  await shared?.end();
  shared = undefined;
}

export function testCloudConfig(overrides: Partial<CloudConfig> = {}): CloudConfig {
  return CloudConfigSchema.parse({
    mode: 'cloud',
    host: '127.0.0.1',
    port: 0,
    postgresUrl: PG_TEST_URL,
    logLevel: 'silent',
    ...overrides,
  });
}

export interface CloudHarness {
  pool: CloudPool;
  app: FastifyInstance;
  url: string;
  close(): Promise<void>;
}

/** A listening cloud on a free port. Real HTTP, because the sync worker speaks HTTP. */
export async function startCloudHarness(
  overrides: Partial<CloudConfig> = {},
): Promise<CloudHarness> {
  const pool = await resetCloud();
  const config = testCloudConfig(overrides);
  const app = await buildCloudServer(config, pool, { logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const address = app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    pool,
    app,
    url: `http://127.0.0.1:${port}`,
    async close() {
      await app.close();
    },
  };
}

// ---- a device that signs, without needing a whole Site ----------------------------------------

export const TEST_ORG = '01920000-0000-7000-8000-00000000c000';
export const TEST_LOT_A = '01920000-0000-7000-8000-00000000c001';
export const TEST_LOT_B = '01920000-0000-7000-8000-00000000c0b1';
export const TEST_DEVICE_A = '01920000-0000-7000-8000-00000000c002';
export const TEST_DEVICE_B = '01920000-0000-7000-8000-00000000c0b2';

/** Deterministic keys, so a failing test is reproducible. */
export const SECRET_A = 'a'.repeat(64);
export const SECRET_B = 'b'.repeat(64);

/**
 * Produces a correctly signed chain for one device, exactly as a site would.
 *
 * Tests that need a *broken* event take a good one from here and damage it, which is the right way
 * round: it proves the cloud rejects a tampered version of something it would otherwise accept,
 * rather than rejecting something that was malformed to begin with.
 */
export class TestDevice {
  readonly orgId: string;
  readonly lotId: string;
  readonly deviceId: string;
  readonly secretKeyHex: string;
  readonly publicKeyHex: string;
  head: ChainHead = { seq: 0, hash: '0'.repeat(64) };

  constructor(
    options: { orgId?: string; lotId?: string; deviceId?: string; secretKeyHex?: string } = {},
  ) {
    this.orgId = options.orgId ?? TEST_ORG;
    this.lotId = options.lotId ?? TEST_LOT_A;
    this.deviceId = options.deviceId ?? TEST_DEVICE_A;
    this.secretKeyHex = options.secretKeyHex ?? SECRET_A;
    this.publicKeyHex = publicKeyFromSecret(this.secretKeyHex);
  }

  next<T extends EventType>(type: T, payload: EventPayload<T>, ts?: number): ControlParkEvent {
    const created = createEvent(
      {
        orgId: this.orgId,
        lotId: this.lotId,
        deviceId: this.deviceId,
        secretKeyHex: this.secretKeyHex,
      },
      this.head,
      { type, payload, ...(ts === undefined ? {} : { ts }) },
    );
    this.head = created.head;
    return created.event;
  }

  /** `n` ordinary health events — cheap to make and enough to exercise the chain. */
  chain(n: number, from = 0): ControlParkEvent[] {
    const events: ControlParkEvent[] = [];
    for (let index = 0; index < n; index++) {
      events.push(
        this.next('DeviceHealth', {
          component: 'disk',
          componentId: `probe-${from + index}`,
          status: 'ok',
          detail: `reading ${from + index}`,
        }),
      );
    }
    return events;
  }

  async register(pool: CloudPool, name = 'Test Lot'): Promise<void> {
    await pool.query(
      `INSERT INTO sites (lot_id, org_id, name) VALUES ($1, $2, $3)
       ON CONFLICT (lot_id) DO NOTHING`,
      [this.lotId, this.orgId, name],
    );
    await pool.query(
      `INSERT INTO devices (device_id, org_id, lot_id, public_key, label)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (device_id) DO NOTHING`,
      [this.deviceId, this.orgId, this.lotId, this.publicKeyHex, 'test device'],
    );
    await pool.query(
      'INSERT INTO device_watermarks (device_id) VALUES ($1) ON CONFLICT DO NOTHING',
      [this.deviceId],
    );
  }
}

/** A structurally valid but *differently* signed copy, for "wrong key" cases. */
export function resignWith(event: ControlParkEvent, secretKeyHex: string): ControlParkEvent {
  const impostor = new TestDevice({
    orgId: event.orgId,
    lotId: event.lotId,
    deviceId: event.deviceId,
    secretKeyHex,
  });
  impostor.head = { seq: event.seq - 1, hash: event.prevHash };
  return impostor.next(event.type, event.payload as EventPayload<typeof event.type>, event.ts);
}

export function uuid(): string {
  return crypto.randomUUID();
}
