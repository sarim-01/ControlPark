import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { newId, type ControlParkEvent } from '@controlpark/shared';
import { ingestBatch, rebuildWatermark } from '../src/cloud/ingest.ts';
import { reconcileDevice } from '../src/cloud/reconcile.ts';
import type { CloudPool } from '../src/cloud/db.ts';
import {
  HAS_POSTGRES,
  SECRET_B,
  TEST_DEVICE_B,
  TEST_LOT_B,
  TestDevice,
  closeCloud,
  resetCloud,
  resignWith,
  uuid,
} from './cloud-helpers.ts';

if (!HAS_POSTGRES) {
  // eslint-disable-next-line no-console
  console.warn(
    '\n  ⚠ cloud ingest tests SKIPPED: set CP_PG_TEST_URL to a local PostgreSQL to run them.\n',
  );
}

let pool: CloudPool;
let device: TestDevice;

beforeEach(async () => {
  pool = await resetCloud();
  device = new TestDevice();
  await device.register(pool);
});

afterAll(async () => closeCloud());

const send = (events: ControlParkEvent[], deviceId = device.deviceId) =>
  ingestBatch(pool, { batchId: newId(), deviceId, events });

/**
 * The cloud's job is to disbelieve the site until the evidence holds up. Each test here damages one
 * thing about an otherwise perfect event and checks that the damage is named, not merely refused —
 * a rejection reason an operator cannot act on is only marginally better than silence.
 */
describe.skipIf(!HAS_POSTGRES)('cloud ingest', () => {
  it('accepts a hundred valid events and verifies the chain end to end', async () => {
    const events = device.chain(100);
    const response = await send(events);

    expect(response.accepted).toBe(100);
    expect(response.rejected).toBe(0);
    expect(response.watermark.contiguousSeq).toBe(100);
    expect(response.watermark.contiguousHash).toBe(events[99]!.hash);
    expect(response.watermark.gaps).toEqual([]);

    // Re-derived from the stored rows with every hash recomputed, not read back from the watermark.
    const walked = await rebuildWatermark(pool, device.deviceId);
    expect(walked.contiguousSeq).toBe(100);
    expect(walked.brokenAt).toBeNull();

    const stored = await pool.query('SELECT count(*)::int AS n FROM events');
    expect(stored.rows[0].n).toBe(100);
  });

  it('stores one event however many times it is sent', async () => {
    const events = device.chain(3);
    const first = await send(events);
    const second = await send(events);
    const third = await send(events);

    expect(first.accepted).toBe(3);
    expect(second.alreadyReceived).toBe(3);
    expect(third.alreadyReceived).toBe(3);
    expect(second.rejected).toBe(0); // a retry is expected behaviour, not an error

    const stored = await pool.query('SELECT count(*)::int AS n FROM events');
    expect(stored.rows[0].n).toBe(3);
    // The watermark did not move backwards or forwards on the repeats.
    expect(third.watermark.contiguousSeq).toBe(3);
  });

  it('detects 1,2,4 as a gap at 3 — and distinguishes it from "not sent yet"', async () => {
    const [one, two, three, four] = device.chain(4);

    await send([one!, two!]);
    // Nothing is missing here: the site simply has not sent 3 and 4. A switched-off site looks
    // exactly like this, and calling it a gap would make every offline lot look broken.
    const quiet = await reconcileDevice(pool, device.deviceId);
    expect(quiet.gaps).toEqual([]);
    expect(quiet.contiguousSeq).toBe(2);
    expect(quiet.severity).toBe('ok');

    // Now 4 arrives without 3. The cloud holds something *later*, so 3 is genuinely missing.
    const skipped = await send([four!]);
    expect(skipped.accepted).toBe(1);
    expect(skipped.watermark.contiguousSeq).toBe(2); // the verified chain does not advance
    expect(skipped.watermark.highestSeq).toBe(4);
    expect(skipped.watermark.gaps).toEqual([3]);

    const report = await reconcileDevice(pool, device.deviceId);
    expect(report.gaps).toEqual([3]);
    expect(report.severity).toBe('attention');
    expect(report.findings.join(' ')).toContain('genuinely lost');

    // When 3 finally turns up the chain closes over it, without touching a stored row.
    const healed = await send([three!]);
    expect(healed.accepted).toBe(1);
    expect(healed.watermark.contiguousSeq).toBe(4);
    expect(healed.watermark.gaps).toEqual([]);
  });

  it('rejects a broken chain link', async () => {
    const events = device.chain(3);
    await send([events[0]!]);

    const tampered = { ...events[1]!, prevHash: 'f'.repeat(64) };
    const response = await send([tampered]);

    // The hash covers prevHash, so changing it breaks the hash before the link is even considered.
    expect(response.rejected).toBe(1);
    expect(response.results[0]!.reason).toBe('hash_mismatch');
    expect(response.watermark.contiguousSeq).toBe(1);

    const quarantined = await pool.query('SELECT reason FROM quarantine');
    expect(quarantined.rows[0].reason).toBe('hash_mismatch');
  });

  it('rejects an event whose prevHash points at a different history', async () => {
    // A forged event that is internally consistent — correct hash, valid signature — but claims to
    // follow an event this device never produced. Only the chain check can catch this one.
    const real = device.chain(1);
    await send(real);

    const forger = new TestDevice();
    forger.head = { seq: 1, hash: 'a'.repeat(64) }; // a history the cloud has never seen
    const forged = forger.next('DeviceHealth', {
      component: 'disk',
      componentId: 'forged',
      status: 'ok',
    });

    const response = await send([forged]);
    expect(response.rejected).toBe(1);
    expect(response.results[0]!.reason).toBe('prev_hash_mismatch');
  });

  it('rejects a corrupted payload', async () => {
    const [event] = device.chain(1);
    const corrupted = {
      ...event!,
      payload: { ...(event!.payload as object), status: 'down' },
    } as ControlParkEvent;

    const response = await send([corrupted]);
    expect(response.rejected).toBe(1);
    expect(response.results[0]!.reason).toBe('hash_mismatch');

    // The corrupted version is kept exactly as it arrived: rejected evidence is still evidence.
    const held = await pool.query<{ raw: { payload: { status: string } } }>(
      'SELECT raw FROM quarantine',
    );
    expect(held.rows[0]!.raw.payload.status).toBe('down');
  });

  it('rejects an event whose hash was recomputed but not re-signed', async () => {
    // The subtler attack: change the payload *and* fix the hash so it matches. The signature is
    // over the hash, so it no longer verifies — which is the entire reason signing exists.
    const [event] = device.chain(1);
    const impostor = new TestDevice({ secretKeyHex: SECRET_B });
    impostor.head = { seq: 0, hash: '0'.repeat(64) };
    const rehashed = impostor.next('DeviceHealth', {
      component: 'disk',
      componentId: 'rehashed',
      status: 'down',
    });
    // Same device id, correct internal hash — but signed with the wrong key.
    const swapped = { ...rehashed, deviceId: event!.deviceId } as ControlParkEvent;

    const response = await send([swapped]);
    expect(response.rejected).toBe(1);
    expect(['hash_mismatch', 'bad_signature']).toContain(response.results[0]!.reason);
  });

  it('rejects a replaced signature', async () => {
    const [event] = device.chain(1);
    const other = new TestDevice({ secretKeyHex: SECRET_B });
    other.head = { seq: 0, hash: '0'.repeat(64) };
    const otherEvent = other.next('DeviceHealth', {
      component: 'disk',
      componentId: 'probe-0',
      status: 'ok',
    });

    const forged = { ...event!, sig: otherEvent.sig } as ControlParkEvent;
    const response = await send([forged]);
    expect(response.rejected).toBe(1);
    expect(response.results[0]!.reason).toBe('bad_signature');
  });

  it('rejects an event signed by the wrong device key', async () => {
    const [good] = device.chain(1);
    const impostor = resignWith(good!, SECRET_B);
    // Everything about it is well-formed; only the key is wrong.
    expect(impostor.deviceId).toBe(device.deviceId);
    expect(impostor.hash).not.toBe(good!.hash);

    const response = await send([impostor]);
    expect(response.rejected).toBe(1);
    expect(response.results[0]!.reason).toBe('bad_signature');
  });

  it('rejects a batch from a device the cloud does not know', async () => {
    const stranger = new TestDevice({ deviceId: TEST_DEVICE_B, secretKeyHex: SECRET_B });
    const response = await send(stranger.chain(2), stranger.deviceId);

    expect(response.rejected).toBe(2);
    expect(response.results[0]!.reason).toBe('unknown_device');
    // Quarantined rather than dropped: unknown traffic is worth an operator's attention.
    const quarantined = await pool.query('SELECT count(*)::int AS n FROM quarantine');
    expect(quarantined.rows[0].n).toBe(2);
  });

  it('rejects a suspended device', async () => {
    await pool.query(`UPDATE devices SET status = 'suspended' WHERE device_id = $1`, [
      device.deviceId,
    ]);
    const response = await send(device.chain(1));
    expect(response.results[0]!.reason).toBe('device_not_active');
  });

  it('refuses events that claim a lot the device does not belong to', async () => {
    // Site isolation. The signature is genuine — this really is device A — but it is filing events
    // against somebody else's lot, and the cloud's own registry is what says no.
    const crossSite = new TestDevice({ lotId: TEST_LOT_B });
    const response = await send(crossSite.chain(1));

    expect(response.rejected).toBe(1);
    expect(response.results[0]!.reason).toBe('site_mismatch');
    expect(response.results[0]!.detail).toContain('belongs to lot');
  });

  it('refuses events that claim the wrong organisation', async () => {
    const crossOrg = new TestDevice({ orgId: '01920000-0000-7000-8000-00000000cff0' });
    const response = await send(crossOrg.chain(1));
    expect(response.results[0]!.reason).toBe('org_mismatch');
  });

  it('refuses a batch whose deviceId does not match the events inside it', async () => {
    const other = new TestDevice({ deviceId: TEST_DEVICE_B, secretKeyHex: SECRET_B });
    await other.register(pool);
    const response = await send(device.chain(1), other.deviceId);
    // The batch says device B; the event says device A. Trusting either over the other would be a
    // way to file events against a device you do not hold the key for.
    expect(response.results[0]!.reason).toBe('bad_signature');
  });

  it('calls two different events at the same sequence a fork, not a duplicate', async () => {
    const [first] = device.chain(1);
    await send([first!]);

    // A second, differently-signed event claiming seq 1. One of the two histories is fabricated.
    const rival = new TestDevice();
    rival.head = { seq: 0, hash: '0'.repeat(64) };
    const conflicting = rival.next('DeviceHealth', {
      component: 'network',
      componentId: 'rival',
      status: 'down',
    });
    expect(conflicting.seq).toBe(1);
    expect(conflicting.hash).not.toBe(first!.hash);

    const response = await send([conflicting]);
    expect(response.rejected).toBe(1);
    expect(response.results[0]!.reason).toBe('seq_conflict');

    // The original is untouched, and the conflict is on record.
    const stored = await pool.query<{ hash: string }>('SELECT hash FROM events WHERE seq = 1');
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]!.hash).toBe(first!.hash);

    const report = await reconcileDevice(pool, device.deviceId);
    expect(report.severity).toBe('alarm');
    expect(report.quarantineReasons[0]!.reason).toBe('seq_conflict');
  });

  it('accepts the good events in a batch and rejects only the bad ones', async () => {
    const events = device.chain(10);
    const poisoned = [...events];
    poisoned[4] = { ...events[4]!, sig: 'A'.repeat(86) } as ControlParkEvent;

    const response = await send(poisoned);

    expect(response.accepted).toBe(9);
    expect(response.rejected).toBe(1);
    expect(response.results[4]!.outcome).toBe('rejected');
    expect(response.results[4]!.reason).toBe('bad_signature');

    // Events 1–4 are chain-verified; 6–10 are held but cannot be linked past the hole at 5.
    expect(response.watermark.contiguousSeq).toBe(4);
    expect(response.watermark.highestSeq).toBe(10);
    expect(response.watermark.gaps).toEqual([5]);

    const stored = await pool.query('SELECT count(*)::int AS n FROM events');
    expect(stored.rows[0].n).toBe(9);
  });

  it('keeps two sites apart in the same database', async () => {
    const siteB = new TestDevice({
      lotId: TEST_LOT_B,
      deviceId: TEST_DEVICE_B,
      secretKeyHex: SECRET_B,
    });
    await siteB.register(pool, 'Lot B');

    await send(device.chain(5));
    await ingestBatch(pool, {
      batchId: newId(),
      deviceId: siteB.deviceId,
      events: siteB.chain(7),
    });

    const a = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM events WHERE lot_id = $1',
      [device.lotId],
    );
    const b = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM events WHERE lot_id = $1',
      [TEST_LOT_B],
    );
    expect(a.rows[0]!.n).toBe(5);
    expect(b.rows[0]!.n).toBe(7);

    // Each device's sequence is its own: both start at 1 without colliding.
    const marks = await pool.query<{ device_id: string; contiguous_seq: number }>(
      'SELECT device_id, contiguous_seq FROM device_watermarks ORDER BY contiguous_seq',
    );
    expect(marks.rows.map((row) => row.contiguous_seq)).toEqual([5, 7]);
  });

  it('will not let stored events be rewritten or deleted', async () => {
    await send(device.chain(1));
    await expect(
      pool.query(`UPDATE events SET payload = '{"tampered":true}'::jsonb`),
    ).rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM events')).rejects.toThrow(/append-only/);
  });

  it('records what it did with every batch', async () => {
    await send(device.chain(4));
    const audit = await pool.query<{ events: number; accepted: number; rejected: number }>(
      'SELECT events, accepted, rejected FROM ingest_batches',
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]).toMatchObject({ events: 4, accepted: 4, rejected: 0 });
  });

  it('notices when the stored watermark disagrees with the events', async () => {
    await send(device.chain(5));
    // Corrupt the derived table, not the evidence. Reconciliation must catch the disagreement and
    // must not quietly fix it — an owner's trust rests on records that are not silently adjusted.
    await pool.query('UPDATE device_watermarks SET contiguous_seq = 99 WHERE device_id = $1', [
      device.deviceId,
    ]);

    const report = await reconcileDevice(pool, device.deviceId);
    expect(report.watermarkDrift).toBe(true);
    expect(report.severity).toBe('alarm');
    expect(report.contiguousSeq).toBe(5); // the re-derived truth, not the stored claim
    expect(report.findings.join(' ')).toContain('Not repaired');

    const after = await pool.query<{ contiguous_seq: number }>(
      'SELECT contiguous_seq FROM device_watermarks WHERE device_id = $1',
      [device.deviceId],
    );
    expect(after.rows[0]!.contiguous_seq).toBe(99); // still wrong: reporting is not repairing
  });

  it('survives concurrent submissions of the same batch', async () => {
    // Two retries racing each other. The uniqueness constraint decides, once.
    const events = device.chain(20);
    const batchId = uuid();
    const [first, second] = await Promise.all([
      ingestBatch(pool, { batchId, deviceId: device.deviceId, events }),
      ingestBatch(pool, { batchId: uuid(), deviceId: device.deviceId, events }),
    ]);

    const stored = await pool.query('SELECT count(*)::int AS n FROM events');
    expect(stored.rows[0].n).toBe(20);
    expect(first.accepted + second.accepted).toBe(20);
    expect(first.alreadyReceived + second.alreadyReceived).toBe(20);
  });
});
