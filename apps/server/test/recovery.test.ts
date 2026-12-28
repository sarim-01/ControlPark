import { afterEach, describe, expect, it } from 'vitest';
import { projectionSnapshot, rebuildProjections } from '../src/projections/index.ts';
import { createHarness, GATE_IN, GATE_OUT, sighting, type Harness } from './helpers.ts';

let harness: Harness;
afterEach(async () => harness?.close());

/** Drives one vehicle all the way through, so the log contains every event type that matters. */
async function busyDay(h: Harness): Promise<{ sessionId: string; plate: string }> {
  const seen = h.site.service.recordSighting(sighting('MNA-1234'));
  const { session } = h.site.service.confirmEntry(h.attendant, {
    sightingId: seen.event.id,
    plate: 'MNA-1234',
    vehicleType: 'car',
    gateId: GATE_IN,
  });
  h.site.service.recordPayment(h.attendant, {
    sessionId: session.session_id,
    amountPkr: 50,
    method: 'cash',
  });
  h.site.service.closeSession(h.attendant, {
    sessionId: session.session_id,
    gateId: GATE_OUT,
    method: 'plate',
  });
  h.site.service.confirmEntry(h.attendant, {
    plate: 'LEB-7777',
    vehicleType: 'motorcycle',
    gateId: GATE_IN,
  });
  h.site.reportHealth('printer', 'booth-1', 'degraded', 'paper low');
  return { sessionId: session.session_id, plate: 'MNA-1234' };
}

describe('recovery', () => {
  it('keeps every committed event and all state across a restart', async () => {
    harness = await createHarness();
    const { sessionId } = await busyDay(harness);
    const beforeEvents = harness.site.store.count();
    const beforeHead = harness.site.store.head();
    const beforeSnapshot = projectionSnapshot(harness.site.db);

    harness = await harness.restart();

    expect(harness.site.store.count()).toBe(beforeEvents);
    expect(harness.site.store.head()).toEqual(beforeHead);
    expect(projectionSnapshot(harness.site.db)).toEqual(beforeSnapshot);
    expect(harness.site.service.session(sessionId)!.status).toBe('closed');
    expect(harness.site.verifyEvents().ok).toBe(true);
  });

  it('lets an open session continue and close after a restart', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-4444',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    const ticket = harness.site.service.ticketFor(session.session_id);

    harness = await harness.restart();

    // The ticket printed before the crash still verifies after it.
    const check = harness.site.service.verifyTicketCode(ticket.code);
    expect(check.ok).toBe(true);

    const open = harness.site.service.openSessionForPlate('MNA-4444');
    expect(open?.session_id).toBe(session.session_id);
    const quote = harness.site.service.quoteExit(session.session_id, Date.now() + 90 * 60_000);
    harness.site.service.recordPayment(harness.attendant, {
      sessionId: session.session_id,
      amountPkr: quote.feePkr,
      method: 'cash',
    });
    const closed = harness.site.service.closeSession(harness.attendant, {
      sessionId: session.session_id,
      gateId: GATE_OUT,
      method: 'plate',
      exitTs: Date.now() + 90 * 60_000,
    });
    expect(closed.session.status).toBe('closed');
    expect(harness.site.verifyEvents().ok).toBe(true);
  });

  it('rebuilds identical projections after they are deleted', async () => {
    harness = await createHarness();
    await busyDay(harness);
    const before = projectionSnapshot(harness.site.db);

    // Simulate a corrupted read model: wipe everything derived.
    harness.site.db.exec(
      'DELETE FROM sessions; DELETE FROM payments; DELETE FROM pending_entries;',
    );
    expect(projectionSnapshot(harness.site.db).sessions).toHaveLength(0);

    const events = harness.site.store.list({ limit: 10_000 });
    const result = rebuildProjections(harness.site.db, events);

    expect(result.events).toBe(harness.site.store.count());
    expect(projectionSnapshot(harness.site.db)).toEqual(before);
  });

  it('rebuild is deterministic when run twice', async () => {
    harness = await createHarness();
    await busyDay(harness);
    const events = harness.site.store.list({ limit: 10_000 });
    rebuildProjections(harness.site.db, events);
    const first = projectionSnapshot(harness.site.db);
    rebuildProjections(harness.site.db, harness.site.store.list({ limit: 10_000 }));
    expect(projectionSnapshot(harness.site.db)).toEqual(first);
  });

  it('an interrupted append leaves no trace (simulated power cut mid-transaction)', async () => {
    harness = await createHarness();
    const before = {
      events: harness.site.store.count(),
      head: harness.site.store.head(),
      sessions: harness.site.service.openSessions().length,
    };
    // Kill the transaction at the last possible moment: after the row is written, before commit.
    const store = harness.site.store as unknown as { project: () => void };
    const original = store.project;
    store.project = () => {
      throw new Error('power cut');
    };
    expect(() =>
      harness.site.service.confirmEntry(harness.attendant, {
        plate: 'MNA-8888',
        vehicleType: 'car',
        gateId: GATE_IN,
      }),
    ).toThrow(/power cut/);
    store.project = original;

    harness = await harness.restart();
    expect(harness.site.store.count()).toBe(before.events);
    expect(harness.site.store.head()).toEqual(before.head);
    expect(harness.site.service.openSessions()).toHaveLength(before.sessions);
    expect(harness.site.verifyEvents().ok).toBe(true);
  });
});
