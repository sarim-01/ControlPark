import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { SyncWorker, backoffDelay } from '../src/sync/worker.ts';
import { reconcileDevice } from '../src/cloud/reconcile.ts';
import { rebuildWatermark } from '../src/cloud/ingest.ts';
import type { CloudHarness } from './cloud-helpers.ts';
import { HAS_POSTGRES, closeCloud, startCloudHarness } from './cloud-helpers.ts';
import { createHarness, type Harness } from './helpers.ts';

if (!HAS_POSTGRES) {
  // eslint-disable-next-line no-console
  console.warn('\n  ⚠ sync tests SKIPPED: set CP_PG_TEST_URL to a local PostgreSQL to run them.\n');
}

let site: Harness;
let cloud: CloudHarness;

afterEach(async () => {
  await cloud?.close();
  await site?.close();
});
afterAll(async () => closeCloud());

/** A site whose device is registered with the cloud, and a worker pointed at it. */
async function connected(options: { batchSize?: number } = {}) {
  site = await createHarness();
  cloud = await startCloudHarness();
  const identity = site.site.service.identity;
  await cloud.pool.query(
    `INSERT INTO sites (lot_id, org_id, name) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [identity.lotId, identity.orgId, 'Test Lot'],
  );
  await cloud.pool.query(
    `INSERT INTO devices (device_id, org_id, lot_id, public_key, label)
     VALUES ($1, $2, $3, $4, 'site server') ON CONFLICT DO NOTHING`,
    [identity.deviceId, identity.orgId, identity.lotId, identity.publicKeyHex],
  );
  await cloud.pool.query(
    'INSERT INTO device_watermarks (device_id) VALUES ($1) ON CONFLICT DO NOTHING',
    [identity.deviceId],
  );
  const worker = new SyncWorker(site.site.db, {
    cloudUrl: cloud.url,
    deviceId: identity.deviceId,
    batchSize: options.batchSize ?? 200,
    intervalMs: 50,
  });
  return { worker, identity };
}

/** Drives the worker until the outbox has nothing left to offer. */
async function drain(worker: SyncWorker, maxCycles = 200): Promise<number> {
  let cycles = 0;
  for (; cycles < maxCycles; cycles++) {
    const status = worker.status();
    if (status.pending === 0 && status.sent === 0) break;
    const cycle = await worker.runOnce();
    if (cycle.attempted === 0) {
      // Everything left is waiting on a backoff; let it expire rather than spinning.
      await new Promise((done) => setTimeout(done, 25));
    }
  }
  return cycles;
}

describe.skipIf(!HAS_POSTGRES)('outbox sync', () => {
  it('delivers everything the site has produced', async () => {
    const { worker, identity } = await connected();
    // The harness bootstrap alone writes device registration, staff, tariff and a shift.
    const produced = site.site.store.count();
    expect(produced).toBeGreaterThan(0);

    await drain(worker);

    const status = worker.status();
    expect(status.acked).toBe(produced);
    expect(status.pending).toBe(0);
    expect(status.rejected).toBe(0);

    const stored = await cloud.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM events WHERE device_id = $1',
      [identity.deviceId],
    );
    expect(stored.rows[0]!.n).toBe(produced);

    const report = await reconcileDevice(cloud.pool, identity.deviceId);
    expect(report.contiguousSeq).toBe(produced);
    expect(report.gaps).toEqual([]);
    expect(report.severity).toBe('ok');
  });

  it('accumulates while the cloud is down, then drains when it returns', async () => {
    const { worker, identity } = await connected();
    await drain(worker);
    const before = worker.status().acked;

    await cloud.app.close(); // the cloud goes away mid-shift

    // Parking carries on. This is the property the whole outbox exists for.
    for (let index = 0; index < 25; index++) {
      site.site.service.recordSighting({
        gateId: '01920000-0000-7000-8000-0000000000a1',
        cameraId: 'offline-cam',
        direction: 'in',
        plate: `MNA-${4000 + index}`,
        plateRaw: `MNA${4000 + index}`,
        confidence: 900,
        vehicleType: 'car',
      });
    }
    const failed = await worker.runOnce();
    expect(failed.error).toBeTruthy();
    expect(failed.accepted).toBe(0);
    expect(worker.status().pending).toBeGreaterThanOrEqual(25);
    expect(worker.status().acked).toBe(before); // nothing marked delivered on a failure

    // The cloud comes back on the same port and database.
    const port = Number(new URL(cloud.url).port);
    const { buildCloudServer } = await import('../src/cloud/server.ts');
    const { testCloudConfig } = await import('./cloud-helpers.ts');
    const revived = await buildCloudServer(testCloudConfig(), cloud.pool, { logger: false });
    await revived.listen({ port, host: '127.0.0.1' });
    cloud.app = revived;

    await drain(worker);
    expect(worker.status().pending).toBe(0);

    const stored = await cloud.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM events WHERE device_id = $1',
      [identity.deviceId],
    );
    expect(stored.rows[0]!.n).toBe(site.site.store.count());
  });

  it('keeps pending events across a site restart and loses nothing', async () => {
    const { worker, identity } = await connected();
    await drain(worker);

    await cloud.app.close();
    for (let index = 0; index < 30; index++) {
      site.site.service.recordSighting({
        gateId: '01920000-0000-7000-8000-0000000000a1',
        cameraId: 'restart-cam',
        direction: 'in',
        plate: `LEB-${5000 + index}`,
        plateRaw: `LEB${5000 + index}`,
        confidence: 880,
        vehicleType: 'car',
      });
    }
    await worker.runOnce(); // fails; rows go back to pending with a backoff
    const expected = site.site.store.count();
    const pendingBefore = worker.status().pending;
    expect(pendingBefore).toBeGreaterThanOrEqual(30);

    // The site process dies and comes back on the same database.
    site = await site.restart();

    const port = Number(new URL(cloud.url).port);
    const { buildCloudServer } = await import('../src/cloud/server.ts');
    const { testCloudConfig } = await import('./cloud-helpers.ts');
    const revived = await buildCloudServer(testCloudConfig(), cloud.pool, { logger: false });
    await revived.listen({ port, host: '127.0.0.1' });
    cloud.app = revived;

    const restarted = new SyncWorker(site.site.db, {
      cloudUrl: cloud.url,
      deviceId: identity.deviceId,
      intervalMs: 50,
    });
    // Backoff survives the restart, so clear it rather than waiting it out in a test.
    site.site.db.prepare('UPDATE outbox SET next_attempt_at = 0').run();
    await drain(restarted);

    expect(restarted.status().pending).toBe(0);
    const stored = await cloud.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM events WHERE device_id = $1',
      [identity.deviceId],
    );
    expect(stored.rows[0]!.n).toBe(expected);
  });

  it('returns in-flight rows to the queue after a crash', async () => {
    const { worker } = await connected();
    // Simulate a process that died between claiming a batch and hearing back.
    site.site.db.prepare(`UPDATE outbox SET status = 'sent' WHERE status = 'pending'`).run();
    expect(worker.status().sent).toBeGreaterThan(0);

    const recovered = worker.recoverInFlight();
    expect(recovered).toBeGreaterThan(0);
    expect(worker.status().sent).toBe(0);

    await drain(worker);
    expect(worker.status().acked).toBe(site.site.store.count());
  });

  it('does not duplicate when the answer is lost but the cloud committed', async () => {
    const { worker, identity } = await connected();

    // A cloud that stores the batch and then fails to answer. The site cannot tell this apart from
    // a cloud that never received it — which is exactly why it must be safe to send again.
    let swallowed = false;
    const lossy = new SyncWorker(site.site.db, {
      cloudUrl: cloud.url,
      deviceId: identity.deviceId,
      intervalMs: 50,
      fetchImpl: async (input, init) => {
        const response = await fetch(input as string, init as RequestInit);
        if (!swallowed) {
          swallowed = true;
          await response.text(); // the cloud has committed by now
          throw new Error('connection reset before the answer arrived');
        }
        return response;
      },
    });

    const first = await lossy.runOnce();
    expect(first.error).toContain('connection reset');
    expect(lossy.status().acked).toBe(0); // nothing claimed as delivered

    site.site.db.prepare('UPDATE outbox SET next_attempt_at = 0').run();
    await drain(lossy);

    const stored = await cloud.pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM events WHERE device_id = $1',
      [identity.deviceId],
    );
    expect(stored.rows[0]!.n).toBe(site.site.store.count());
    expect(lossy.status().acked).toBe(site.site.store.count());

    const walked = await rebuildWatermark(cloud.pool, identity.deviceId);
    expect(walked.brokenAt).toBeNull();
    expect(walked.gaps).toEqual([]);
    void worker;
  });

  it('marks only acknowledged events delivered when a batch is partly refused', async () => {
    const { worker, identity } = await connected();
    await drain(worker);

    // Suspend the device so the next batch is refused wholesale, then reinstate it.
    site.site.service.recordSighting({
      gateId: '01920000-0000-7000-8000-0000000000a1',
      cameraId: 'partial-cam',
      direction: 'in',
      plate: 'MNA-7001',
      plateRaw: 'MNA7001',
      confidence: 900,
      vehicleType: 'car',
    });
    await cloud.pool.query(`UPDATE devices SET status = 'suspended' WHERE device_id = $1`, [
      identity.deviceId,
    ]);

    const refused = await worker.runOnce();
    expect(refused.accepted).toBe(0);
    // `device_not_active` is transient: an operator can reinstate the device, so the site keeps it.
    expect(worker.status().rejected).toBe(0);
    expect(worker.status().pending).toBe(1);

    await cloud.pool.query(`UPDATE devices SET status = 'active' WHERE device_id = $1`, [
      identity.deviceId,
    ]);
    site.site.db.prepare('UPDATE outbox SET next_attempt_at = 0').run();
    await drain(worker);
    expect(worker.status().pending).toBe(0);
    expect(worker.status().acked).toBe(site.site.store.count());
  });

  it('stops retrying an event the cloud will never accept', async () => {
    const { worker, identity } = await connected();
    await drain(worker);

    // Re-register the device under a different key, so everything it signs now fails verification.
    // This stands in for the real case: a site whose database has been tampered with.
    await cloud.pool.query('UPDATE devices SET public_key = $2 WHERE device_id = $1', [
      identity.deviceId,
      'c'.repeat(64),
    ]);
    site.site.service.recordSighting({
      gateId: '01920000-0000-7000-8000-0000000000a1',
      cameraId: 'doomed-cam',
      direction: 'in',
      plate: 'MNA-9999',
      plateRaw: 'MNA9999',
      confidence: 900,
      vehicleType: 'car',
    });

    await worker.runOnce();
    const status = worker.status();
    expect(status.rejected).toBe(1);
    expect(status.pending).toBe(0); // it stops, rather than hammering forever

    const row = site.site.db
      .prepare(`SELECT reject_reason FROM outbox WHERE status = 'rejected'`)
      .get() as { reject_reason: string };
    expect(row.reject_reason).toBe('bad_signature');

    const report = await reconcileDevice(cloud.pool, identity.deviceId);
    expect(report.severity).toBe('alarm');
  });

  it('never blocks the parking workflow', async () => {
    const { worker } = await connected();
    await cloud.app.close();

    // With the cloud dead, a booth command must still complete at booth speed.
    const started = performance.now();
    const confirmed = site.site.service.confirmEntry(site.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: '01920000-0000-7000-8000-0000000000a1',
    });
    const elapsed = performance.now() - started;

    expect(confirmed.session.plate).toBe('MNA-1234');
    expect(elapsed).toBeLessThan(200);
    expect(worker.status().pending).toBeGreaterThan(0);
  });
});

describe('backoff', () => {
  it('grows exponentially and is capped', () => {
    const highest = (attempts: number) => backoffDelay(attempts, () => 1);
    expect(highest(1)).toBe(1_000);
    expect(highest(2)).toBe(2_000);
    expect(highest(5)).toBe(16_000);
    expect(highest(20)).toBe(60_000); // capped
  });

  it('spreads retries instead of synchronising them', () => {
    // Full jitter: without it, every site that lost the same network retries in lockstep forever.
    const samples = new Set(Array.from({ length: 50 }, () => backoffDelay(6)));
    expect(samples.size).toBeGreaterThan(10);
    expect(Math.min(...samples)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...samples)).toBeLessThanOrEqual(32_000);
  });
});
