import { afterEach, describe, expect, it } from 'vitest';
import { verifyTicket } from '@controlpark/shared';
import { createHarness, demoTariff, GATE_IN, GATE_OUT, sighting, type Harness } from './helpers.ts';

let harness: Harness;
afterEach(async () => harness?.close());

const HOUR = 60 * 60 * 1000;

describe('parking session lifecycle', () => {
  it('turns a camera sighting into a session only when an attendant confirms', async () => {
    harness = await createHarness();
    const seen = harness.site.service.recordSighting(sighting('MNA-1234'));

    // Evidence alone changes no business state.
    expect(harness.site.service.openSessions()).toHaveLength(0);
    expect(harness.site.service.pendingEntries()).toHaveLength(1);

    const result = harness.site.service.confirmEntry(harness.attendant, {
      sightingId: seen.event.id,
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(result.session.status).toBe('open');
    expect(result.session.plate_source).toBe('camera');
    expect(harness.site.service.pendingEntries()).toHaveLength(0);
  });

  it('accepts a manual entry when no camera saw the vehicle', async () => {
    harness = await createHarness();
    const result = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'lea 4321',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(result.session.plate).toBe('LEA-4321'); // normalized by the shared parser
    expect(result.session.plate_source).toBe('manual');
  });

  it('records a correction event when the attendant changes the AI plate', async () => {
    harness = await createHarness();
    const seen = harness.site.service.recordSighting(sighting('MNA-1284'));
    const result = harness.site.service.confirmEntry(harness.attendant, {
      sightingId: seen.event.id,
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(result.session.plate).toBe('MNA-1234');
    expect(result.session.plate_source).toBe('corrected');
    const corrections = harness.site.db.prepare('SELECT * FROM plate_corrections').all() as {
      from_plate: string;
      to_plate: string;
    }[];
    expect(corrections).toHaveLength(1);
    expect(corrections[0]).toMatchObject({ from_plate: 'MNA-1284', to_plate: 'MNA-1234' });
    // The original observation is untouched in the log.
    const sighted = harness.site.store.byId(seen.event.id);
    expect((sighted?.payload as { plate: string }).plate).toBe('MNA-1284');
  });

  it('refuses to open a second session for a vehicle already inside', async () => {
    harness = await createHarness();
    harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(() =>
      harness.site.service.confirmEntry(harness.attendant, {
        plate: 'MNA-1234',
        vehicleType: 'car',
        gateId: GATE_IN,
      }),
    ).toThrow(/already parked/);
  });

  it('is idempotent: a retried confirmation returns the first session', async () => {
    harness = await createHarness();
    const key = 'booth-retry-1';
    const first = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
      idempotencyKey: key,
    });
    const second = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
      idempotencyKey: key,
    });
    expect(second.replayed).toBe(true);
    expect(second.session.session_id).toBe(first.session.session_id);
    expect(harness.site.service.openSessions()).toHaveLength(1);
  });

  it('ignores repeated sightings of the same vehicle in the pending list', async () => {
    harness = await createHarness();
    for (let i = 0; i < 5; i++) harness.site.service.recordSighting(sighting('MNA-1234'));
    expect(harness.site.service.pendingEntries()).toHaveLength(1); // one vehicle, not five frames
    expect(harness.site.store.list({ type: 'PlateSighted' })).toHaveLength(5); // all evidence kept
  });

  it('charges the fee, takes payment and closes', async () => {
    harness = await createHarness();
    const entry = Date.now() - 2 * HOUR;
    const opened = harness.site.store.append(
      'SessionOpened',
      {
        sessionId: crypto.randomUUID(),
        gateId: GATE_IN,
        plate: 'MNA-1234',
        plateSource: 'manual',
        vehicleType: 'car',
        tariffId: harness.tariff.id,
        tariffVersion: 1,
        staffId: harness.attendant.staffId,
        shiftId: harness.site.service.openShiftFor(harness.attendant.staffId)!.shift_id,
      },
      { ts: entry },
    );
    const sessionId = opened.event.payload.sessionId;

    const quote = harness.site.service.quoteExit(sessionId);
    expect(quote.durationMinutes).toBeGreaterThanOrEqual(120);
    expect(quote.feePkr).toBe(90); // 50 for the first hour + 2 x 20 for two started blocks
    expect(quote.outstandingPkr).toBe(90);

    harness.site.service.recordPayment(harness.attendant, {
      sessionId,
      amountPkr: quote.feePkr,
      method: 'cash',
    });
    const closed = harness.site.service.closeSession(harness.attendant, {
      sessionId,
      gateId: GATE_OUT,
      method: 'plate',
    });
    expect(closed.session.status).toBe('closed');
    expect(closed.session.fee_pkr).toBe(90);
    expect(closed.session.paid_pkr).toBe(90);
  });

  it('refuses to close a session that has not been paid', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(() =>
      harness.site.service.closeSession(harness.attendant, {
        sessionId: session.session_id,
        gateId: GATE_OUT,
        method: 'plate',
        exitTs: Date.now() + HOUR,
      }),
    ).toThrow(/not fully paid/);
  });

  it('refuses to close an already closed session', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    harness.site.service.closeSession(harness.attendant, {
      sessionId: session.session_id,
      gateId: GATE_OUT,
      method: 'plate',
    }); // free: inside the grace period
    expect(() =>
      harness.site.service.closeSession(harness.attendant, {
        sessionId: session.session_id,
        gateId: GATE_OUT,
        method: 'plate',
      }),
    ).toThrow(/already closed/);
  });

  it('keeps a voided session in the log and blocks payment against it', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    harness.site.service.voidSession(harness.owner, {
      sessionId: session.session_id,
      reason: 'double entry by mistake',
    });
    const after = harness.site.service.session(session.session_id)!;
    expect(after.status).toBe('voided');
    expect(after.void_reason).toBe('double entry by mistake');
    expect(() =>
      harness.site.service.recordPayment(harness.attendant, {
        sessionId: session.session_id,
        amountPkr: 50,
        method: 'cash',
      }),
    ).toThrow(/voided/);
  });

  it('will not let an attendant void a session', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(() =>
      harness.site.service.voidSession(harness.attendant, {
        sessionId: session.session_id,
        reason: 'no supervisor around',
      }),
    ).toThrow(/only supervisor/);
  });

  it('adds the lost-ticket penalty and records the resolution', async () => {
    harness = await createHarness();
    const shiftId = harness.site.service.openShiftFor(harness.attendant.staffId)!.shift_id;
    const opened = harness.site.store.append(
      'SessionOpened',
      {
        sessionId: crypto.randomUUID(),
        gateId: GATE_IN,
        plate: 'MNA-9999',
        plateSource: 'manual',
        vehicleType: 'car',
        tariffId: harness.tariff.id,
        tariffVersion: 1,
        staffId: harness.attendant.staffId,
        shiftId,
      },
      { ts: Date.now() - HOUR },
    );
    const sessionId = opened.event.payload.sessionId;
    const before = harness.site.service.quoteExit(sessionId).feePkr;
    harness.site.service.resolveLostTicket(harness.attendant, { sessionId, cnicLast4: '1234' });
    const after = harness.site.service.quoteExit(sessionId);
    expect(after.feePkr).toBe(before + harness.tariff.lostTicketFeePkr);
    expect(harness.site.service.session(sessionId)!.lost_ticket).toBe(1);
  });

  it('prices a session with the tariff it was opened under, not the newest one', async () => {
    harness = await createHarness();
    const shiftId = harness.site.service.openShiftFor(harness.attendant.staffId)!.shift_id;
    const opened = harness.site.store.append(
      'SessionOpened',
      {
        sessionId: crypto.randomUUID(),
        gateId: GATE_IN,
        plate: 'MNA-1234',
        plateSource: 'manual',
        vehicleType: 'car',
        tariffId: harness.tariff.id,
        tariffVersion: 1,
        staffId: harness.attendant.staffId,
        shiftId,
      },
      { ts: Date.now() - HOUR },
    );
    const sessionId = opened.event.payload.sessionId;
    const priceUnderV1 = harness.site.service.quoteExit(sessionId).feePkr;

    harness.site.service.publishTariff(harness.owner, demoTariff(2), Date.now() - 1000);
    expect(harness.site.service.currentTariff().version).toBe(2);

    // The open session still prices under v1 even though v2 is now in force.
    expect(harness.site.service.quoteExit(sessionId).feePkr).toBe(priceUnderV1);
    const fresh = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'LEB-1111',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(fresh.session.tariff_version).toBe(2);
  });

  it('issues a ticket that verifies offline against the lot key', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    const ticket = harness.site.service.ticketFor(session.session_id);
    const check = verifyTicket(ticket.code, harness.site.config.lotId, (deviceId) =>
      harness.site.service.devicePublicKey(deviceId),
    );
    expect(check.ok).toBe(true);
    expect(check.ok && check.data.plate).toBe('MNA-1234');
    // A ticket from another lot is rejected even though the signature is genuine.
    const wrongLot = verifyTicket(ticket.code, crypto.randomUUID(), (deviceId) =>
      harness.site.service.devicePublicKey(deviceId),
    );
    expect(wrongLot).toMatchObject({ ok: false, reason: 'wrong_lot' });
  });

  it('rejects a tampered ticket', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    const ticket = harness.site.service.ticketFor(session.session_id);
    const tampered = ticket.code.replace('MNA-1234', 'ZZZ-0001');
    expect(harness.site.service.verifyTicketCode(tampered).ok).toBe(false);
  });
});

describe('payments and shifts', () => {
  it('does not double-charge on a retried payment', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    const key = 'pay-retry-1';
    harness.site.service.recordPayment(harness.attendant, {
      sessionId: session.session_id,
      amountPkr: 50,
      method: 'cash',
      idempotencyKey: key,
    });
    const retry = harness.site.service.recordPayment(harness.attendant, {
      sessionId: session.session_id,
      amountPkr: 50,
      method: 'cash',
      idempotencyKey: key,
    });
    expect(retry.replayed).toBe(true);
    expect(harness.site.service.paymentsForSession(session.session_id)).toHaveLength(1);
    expect(harness.site.service.session(session.session_id)!.paid_pkr).toBe(50);
  });

  it('rejects a non-positive payment', async () => {
    harness = await createHarness();
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    expect(() =>
      harness.site.service.recordPayment(harness.attendant, {
        sessionId: session.session_id,
        amountPkr: 0,
        method: 'cash',
      }),
    ).toThrow(/positive/);
  });

  it('rejects payment against an unknown session', async () => {
    harness = await createHarness();
    expect(() =>
      harness.site.service.recordPayment(harness.attendant, {
        sessionId: crypto.randomUUID(),
        amountPkr: 50,
        method: 'cash',
      }),
    ).toThrow(/does not exist/);
  });

  it('computes expected cash from the log and records the variance', async () => {
    harness = await createHarness();
    const shift = harness.site.service.openShiftFor(harness.attendant.staffId)!;
    const { session } = harness.site.service.confirmEntry(harness.attendant, {
      plate: 'MNA-1234',
      vehicleType: 'car',
      gateId: GATE_IN,
    });
    harness.site.service.recordPayment(harness.attendant, {
      sessionId: session.session_id,
      amountPkr: 150,
      method: 'cash',
    });
    harness.site.service.recordPayment(harness.attendant, {
      sessionId: session.session_id,
      amountPkr: 60,
      method: 'raast', // digital: not part of expected cash in the drawer
    });
    expect(harness.site.service.shiftCashExpected(shift.shift_id)).toBe(1000 + 150);

    const closed = harness.site.service.closeShift(harness.attendant, {
      shiftId: shift.shift_id,
      countedCashPkr: 1100,
    });
    expect(closed.shift.expected_cash_pkr).toBe(1150);
    expect(closed.shift.variance_pkr).toBe(-50); // 50 rupees short
    expect(closed.shift.status).toBe('closed');
  });

  it('refuses to close a shift twice and refuses work without an open shift', async () => {
    harness = await createHarness();
    const shift = harness.site.service.openShiftFor(harness.attendant.staffId)!;
    harness.site.service.closeShift(harness.attendant, {
      shiftId: shift.shift_id,
      countedCashPkr: 1000,
    });
    expect(() =>
      harness.site.service.closeShift(harness.attendant, {
        shiftId: shift.shift_id,
        countedCashPkr: 1000,
      }),
    ).toThrow(/already closed/);
    expect(() =>
      harness.site.service.confirmEntry(harness.attendant, {
        plate: 'MNA-5555',
        vehicleType: 'car',
        gateId: GATE_IN,
      }),
    ).toThrow(/open a shift/);
  });
});
