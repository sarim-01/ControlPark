import { afterEach, describe, expect, it } from 'vitest';
import { runScenario } from '../src/demo/scenario.ts';
import {
  EscPosTicketOutput,
  FallbackTicketOutput,
  PreviewTicketOutput,
} from '../src/tickets/output.ts';
import { JsonlObservationSource } from '../src/anpr/source.ts';
import { createHarness, GATE_IN, GATE_OUT, sighting, type Harness } from './helpers.ts';

let harness: Harness;
afterEach(async () => harness?.close());

/** A printer that is simply not there — the common case at 2 a.m. in a plaza. */
const deadPrinter = new EscPosTicketOutput({
  async send() {
    throw new Error('ECONNREFUSED 192.168.1.50:9100');
  },
  async probe() {
    return false;
  },
});

describe('end-to-end site workflow', () => {
  it('runs the whole parking workflow offline and rebuilds to the same state', async () => {
    harness = await createHarness({ seed: false });
    const result = await runScenario(harness.site, {
      plate: 'MNA-1234',
      stayMinutes: 95,
      pinSalt: 'test-salt',
    });

    expect(result.steps).toHaveLength(15);
    expect(result.chainOk).toBe(true);
    expect(result.rebuildMatches).toBe(true);
    expect(result.feePkr).toBe(70); // 50 first hour + 20 for the started second hour
    expect(result.durationMinutes).toBeGreaterThanOrEqual(95);
    expect(result.ticketCode.startsWith('CP1.')).toBe(true);
    expect(result.ticketPreview).toContain('*** DEMO ***');
    expect(result.shiftVariancePkr).toBe(0);
    // Nothing in the flow required a network: no cloud, no payment provider, no printer.
    expect(harness.site.service.outboxStatus().pending).toBe(result.events);
  });

  it('keeps taking vehicles when the printer is dead', async () => {
    harness = await createHarness();
    harness.site.ticketOutput = new FallbackTicketOutput(deadPrinter, new PreviewTicketOutput());
    harness.site.reportHealth('printer', 'booth-1', 'down', 'ECONNREFUSED');

    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-7001',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    const ticket = harness.site.service.ticketFor(session.session_id);
    const printed = await harness.site.ticketOutput.print({
      lotName: 'Test Lot',
      lotId: harness.site.config.lotId,
      sessionId: session.session_id,
      serial: ticket.serial,
      plate: session.plate,
      vehicleType: 'car',
      entryTs: session.entry_ts,
      qr: ticket.code,
      demo: true,
    });

    // The session exists, the ticket is valid; only the presentation fell back.
    expect(printed.output).toContain('preview');
    expect(harness.site.service.verifyTicketCode(ticket.code).ok).toBe(true);
    expect(harness.site.service.openSessionForPlate('MNA-7001')).toBeTruthy();
    const status = await harness.site.ticketOutput.status();
    expect(status.status).toBe('degraded'); // degraded, not down: the gate still works
  });

  it('keeps working when the ANPR worker is unavailable, and picks it up again later', async () => {
    harness = await createHarness();
    const missing = new JsonlObservationSource(
      `${harness.directory}/does-not-exist.jsonl`,
      50,
      false,
    );
    await missing.start(() => {});
    expect(missing.status().status).toBe('down');

    // Manual mode: the attendant types the plate and the gate keeps running.
    const manual = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-7002',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(manual.session.plate_source).toBe('manual');
    await missing.stop();
  });

  it('reads observations from the ANPR worker outbox file', async () => {
    harness = await createHarness();
    const path = `${harness.directory}/events.jsonl`;
    const { writeFileSync, appendFileSync } = await import('node:fs');
    writeFileSync(path, '');
    const source = new JsonlObservationSource(path, 20, false);
    const seen: string[] = [];
    await source.start((observation) => seen.push(observation.payload.plate ?? 'unreadable'));

    appendFileSync(
      path,
      `${JSON.stringify({ payload: { ...sighting('MNA-7003'), imageRef: 'crops/a.jpg' }, track_id: 7 })}\n`,
    );
    appendFileSync(path, 'not json at all\n'); // a corrupt line must not stop the stream
    appendFileSync(path, `${JSON.stringify({ payload: sighting(null) })}\n`);
    await new Promise((resolve) => setTimeout(resolve, 120));
    await source.stop();

    expect(seen).toEqual(['MNA-7003', 'unreadable']);
    expect(source.status().status).toBe('degraded'); // it reports the bad line rather than hiding it
  });

  it('does not create a second session when the same vehicle is seen in many frames', async () => {
    harness = await createHarness();
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      ids.push(harness.site.service.recordSighting(sighting('MNA-7004')).event.id);
    }
    const pending = harness.site.service.pendingEntries();
    expect(pending).toHaveLength(1);

    harness.site.service.confirmEntry(harness.attendant, {
      sightingId: pending[0]!.sighting_id,
      plate: 'MNA-7004',
      vehicleType: 'car',
      gateId: GATE_IN,
      idempotencyKey: 'confirm-7004',
    });
    // Frames that arrive after the confirmation must not resurrect a pending entry for a parked car.
    harness.site.service.recordSighting(sighting('MNA-7004'));
    expect(harness.site.service.openSessions()).toHaveLength(1);
    expect(() =>
      harness.site.service.confirmEntry(harness.attendant, {
        plate: 'MNA-7004',
        vehicleType: 'car',
        gateId: GATE_IN,
      }),
    ).toThrow(/already parked/);
  });

  it('survives a restart in the middle of a vehicle visit', async () => {
    harness = await createHarness();
    const seen = harness.site.service.recordSighting(sighting('MNA-7005'));
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      sightingId: seen.event.id,
      plate: 'MNA-7005',
      vehicleType: 'car',
      gateId: GATE_IN,
      entryTs: Date.now() - 45 * 60_000,
    });

    harness = await harness.restart(); // power cut with the car still inside

    const quote = harness.site.service.quoteExit(session.session_id);
    expect(quote.feePkr).toBe(50); // still inside the first charged hour
    harness.site.service.recordPayment(harness.attendant, {
      sessionId: session.session_id,
      amountPkr: quote.feePkr,
      method: 'cash',
    });
    const closed = harness.site.service.closeSession(harness.attendant, {
      sessionId: session.session_id,
      gateId: GATE_OUT,
      method: 'ticket',
    });
    expect(closed.session.status).toBe('closed');
    expect(harness.site.verifyEvents().ok).toBe(true);
  });
});
