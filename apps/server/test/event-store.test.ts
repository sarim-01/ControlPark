import { afterEach, describe, expect, it } from 'vitest';
import { GENESIS_HASH, computeEventHash } from '@controlpark/shared';
import { createHarness, sighting, type Harness } from './helpers.ts';

let harness: Harness;
afterEach(async () => harness?.close());

describe('event store', () => {
  it('starts the chain at sequence 1 linked to the genesis hash', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    const { event } = harness.site.service.recordSighting(sighting('MNA-1234'));
    expect(event.seq).toBe(1);
    expect(event.prevHash).toBe(GENESIS_HASH);
    expect(harness.site.store.head()).toEqual({ seq: 1, hash: event.hash });
  });

  it('links every event to its predecessor with no gaps', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    const hashes: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { event } = harness.site.service.recordSighting(sighting(`MNA-100${i}`));
      expect(event.seq).toBe(i + 1);
      expect(event.prevHash).toBe(i === 0 ? GENESIS_HASH : hashes[i - 1]);
      hashes.push(event.hash);
    }
    expect(harness.site.verifyEvents()).toMatchObject({ ok: true, checked: 5 });
  });

  it('signs events so tampering with a payload is detectable', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    const { event } = harness.site.service.recordSighting(sighting('MNA-1234'));
    const forged = { ...event, payload: { ...event.payload, plate: 'XXX-9999' } };
    expect(computeEventHash({ ...forged, hash: undefined, sig: undefined } as never)).not.toBe(
      event.hash,
    );
  });

  it('refuses UPDATE and DELETE on the event table', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    const { event } = harness.site.service.recordSighting(sighting('MNA-1234'));
    expect(() =>
      harness.site.db.prepare('UPDATE events SET payload = ? WHERE id = ?').run('{}', event.id),
    ).toThrow(/append-only/);
    expect(() => harness.site.db.prepare('DELETE FROM events WHERE id = ?').run(event.id)).toThrow(
      /append-only/,
    );
    expect(harness.site.store.count()).toBe(1);
  });

  it('rejects a duplicate sequence number', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    const { event } = harness.site.service.recordSighting(sighting('MNA-1234'));
    expect(() =>
      harness.site.db
        .prepare(
          `INSERT INTO events (id, type, v, org_id, lot_id, device_id, seq, ts, prev_hash, hash, sig, payload, received_at)
           VALUES (?, 'PlateSighted', 1, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
        )
        .run(
          crypto.randomUUID(),
          event.orgId,
          event.lotId,
          event.deviceId,
          event.seq,
          Date.now(),
          event.prevHash,
          'f'.repeat(64),
          'x'.repeat(86),
          Date.now(),
        ),
    ).toThrow(/UNIQUE/i);
  });

  it('rejects a duplicate event id', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    const id = crypto.randomUUID();
    harness.site.store.append('PlateSighted', sighting('MNA-1234'), { id });
    expect(() => harness.site.store.append('PlateSighted', sighting('MNA-5678'), { id })).toThrow(
      /UNIQUE/i,
    );
    expect(harness.site.store.count()).toBe(1); // the rolled-back attempt left nothing behind
  });

  it('rolls back the whole append when a projection fails', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    const before = harness.site.store.count();
    const store = harness.site.store as unknown as {
      project: (db: unknown, event: unknown) => void;
    };
    const original = store.project;
    store.project = () => {
      throw new Error('projection exploded');
    };
    expect(() => harness.site.service.recordSighting(sighting('MNA-1234'))).toThrow(/exploded/);
    store.project = original;
    expect(harness.site.store.count()).toBe(before);
    expect(harness.site.store.head().seq).toBe(before); // the sequence did not advance
  });

  it('detects a broken chain and names the first bad event', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    for (let i = 0; i < 3; i++) harness.site.service.recordSighting(sighting(`MNA-200${i}`));
    // Tamper the way an attacker with database access would: rewrite a row in place.
    harness.site.db.exec('DROP TRIGGER events_no_update');
    const second = harness.site.store.list({ limit: 10 })[1]!;
    harness.site.db
      .prepare('UPDATE events SET payload = ? WHERE id = ?')
      .run(JSON.stringify({ ...second.payload, plate: 'ZZZ-9999' }), second.id);

    const report = harness.site.verifyEvents();
    expect(report.ok).toBe(false);
    expect(report.issues[0]).toMatchObject({ seq: 2, eventId: second.id, reason: 'hash_mismatch' });
    expect(report.checked).toBe(1); // everything before the tampered event is still trustworthy
    expect(report.head.seq).toBe(1);
  });

  it('writes an outbox row in the same transaction as the event', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    const { event } = harness.site.service.recordSighting(sighting('MNA-1234'));
    const row = harness.site.db
      .prepare('SELECT * FROM outbox WHERE event_id = ?')
      .get(event.id) as { status: string; seq: number };
    expect(row).toMatchObject({ status: 'pending', seq: event.seq });
    expect(harness.site.service.outboxStatus()).toMatchObject({ pending: 1, oldestPendingSeq: 1 });
  });

  it('survives a restart with the chain intact', async () => {
    harness = await createHarness({ seed: false, bootstrap: false });
    for (let i = 0; i < 3; i++) harness.site.service.recordSighting(sighting(`MNA-300${i}`));
    const before = harness.site.store.head();
    harness = await harness.restart();
    expect(harness.site.store.head()).toEqual(before);
    const { event } = harness.site.service.recordSighting(sighting('MNA-3003'));
    expect(event.seq).toBe(4);
    expect(event.prevHash).toBe(before.hash);
    expect(harness.site.verifyEvents().ok).toBe(true);
  });
});
