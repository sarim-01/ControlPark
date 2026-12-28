import { newId, type Tariff } from '@controlpark/shared';
import { projectionSnapshot, rebuildProjections } from '../projections/index.ts';
import { buildTicketDocument } from '../tickets/output.ts';
import { hashPin, type Site } from '../site.ts';
import type { Actor } from '../domain/site-service.ts';

/**
 * The whole parking workflow, driven through the real domain (no shortcuts, no faked events):
 * configure lot → shift → camera sighting → attendant confirmation → signed ticket → exit lookup →
 * fee → payment → close → shift close → verify chain → rebuild projections → compare.
 *
 * Used by `site:demo` and by the end-to-end test, so the demo cannot drift away from what is tested.
 */
export const DEMO_GATE_IN = '01920000-0000-7000-8000-0000000000e1';
export const DEMO_GATE_OUT = '01920000-0000-7000-8000-0000000000e2';
const OWNER_ID = '01920000-0000-7000-8000-0000000000e3';
const ATTENDANT_ID = '01920000-0000-7000-8000-0000000000e4';

export function demoTariff(lotName: string): Tariff {
  return {
    id: '01920000-0000-7000-8000-0000000000e5',
    version: 1,
    name: `${lotName} standard`,
    currency: 'PKR',
    rules: {
      car: {
        graceMinutes: 10,
        baseAmountPkr: 50,
        baseMinutes: 60,
        extraBlockMinutes: 60,
        extraBlockAmountPkr: 20,
        dailyCapPkr: 500,
      },
      motorcycle: {
        graceMinutes: 10,
        baseAmountPkr: 20,
        baseMinutes: 60,
        extraBlockMinutes: 60,
        extraBlockAmountPkr: 10,
        dailyCapPkr: 200,
      },
      rickshaw: {
        graceMinutes: 10,
        baseAmountPkr: 30,
        baseMinutes: 60,
        extraBlockMinutes: 60,
        extraBlockAmountPkr: 15,
        dailyCapPkr: 300,
      },
    },
    lostTicketFeePkr: 200,
  };
}

export interface ScenarioStep {
  step: string;
  detail: string;
  durationMs: number;
}

export interface ScenarioResult {
  steps: ScenarioStep[];
  plate: string;
  sessionId: string;
  ticketCode: string;
  ticketPreview: string;
  feePkr: number;
  durationMinutes: number;
  events: number;
  chainOk: boolean;
  rebuildMatches: boolean;
  shiftVariancePkr: number;
}

export interface ScenarioOptions {
  plate?: string;
  /** Simulated parking duration; the demo does not wait two hours. */
  stayMinutes?: number;
  pinSalt?: string;
}

export async function runScenario(
  site: Site,
  options: ScenarioOptions = {},
): Promise<ScenarioResult> {
  const plate = options.plate ?? 'MNA-1234';
  const stayMinutes = options.stayMinutes ?? 95;
  const salt = options.pinSalt ?? site.config.lotId;
  const steps: ScenarioStep[] = [];
  const step = async <T>(
    name: string,
    fn: () => T | Promise<T>,
    describe: (value: T) => string,
  ): Promise<T> => {
    const started = performance.now();
    const value = await fn();
    steps.push({
      step: name,
      detail: describe(value),
      durationMs: Number((performance.now() - started).toFixed(2)),
    });
    return value;
  };

  const owner: Actor = { staffId: OWNER_ID, role: 'owner' };

  await step(
    'configure staff',
    () => {
      site.service.upsertStaff(owner, {
        staffId: OWNER_ID,
        name: 'Demo Owner',
        role: 'owner',
        active: true,
        pinHash: hashPin('9999', salt),
      });
      site.service.upsertStaff(owner, {
        staffId: ATTENDANT_ID,
        name: 'Demo Attendant',
        role: 'attendant',
        active: true,
        pinHash: hashPin('1234', salt),
      });
      return 2;
    },
    (count) => `${count} staff members (PINs 9999 owner / 1234 attendant)`,
  );

  await step(
    'register device',
    () => {
      site.ensureDeviceRegistered('demo-site-server');
      return site.config.deviceId;
    },
    (id) => `device ${id.slice(0, 8)}… public key registered for ticket verification`,
  );

  await step(
    'publish tariff',
    () => {
      const value = demoTariff(site.config.lotName);
      site.service.publishTariff(owner, value, Date.now() - 60_000);
      return value;
    },
    (value) => `${value.name} v${value.version}: car ${value.rules.car?.baseAmountPkr} PKR/h`,
  );

  const attendant: Actor = { staffId: ATTENDANT_ID, role: 'attendant' };
  const shift = await step(
    'open shift',
    () => site.service.openShift(attendant, { openingFloatPkr: 2000, gateId: DEMO_GATE_IN }).shift,
    (value) =>
      `shift ${value.shift_id.slice(0, 8)}… opened with ${value.opening_float_pkr} PKR float`,
  );

  const entryTs = Date.now() - stayMinutes * 60_000;
  const sighted = await step(
    'camera sees a vehicle',
    () =>
      site.service.recordSighting(
        {
          gateId: DEMO_GATE_IN,
          cameraId: 'demo-entry-cam',
          direction: 'in',
          plate,
          plateRaw: plate.replace('-', ''),
          confidence: 940,
          vehicleType: 'car',
        },
        `demo-sighting-${plate}`,
      ).event,
    (event) => `PlateSighted ${plate} (seq ${event.seq}) — pending, no session yet`,
  );

  const entry = await step(
    'attendant confirms entry',
    () =>
      site.service.confirmEntry(attendant, {
        sightingId: sighted.id,
        plate,
        vehicleType: 'car',
        gateId: DEMO_GATE_IN,
        entryTs,
        idempotencyKey: `demo-confirm-${plate}`,
      }),
    (result) =>
      `SessionOpened ${result.session.session_id.slice(0, 8)}… source=${result.session.plate_source}`,
  );
  const ticket = await step(
    'print ticket',
    async () => {
      const issued = site.service.ticketFor(entry.session.session_id);
      const printed = await site.ticketOutput.print(
        buildTicketDocument({
          lotName: site.config.lotName,
          lotId: site.config.lotId,
          sessionId: issued.session.session_id,
          plate: issued.session.plate,
          vehicleType: issued.session.vehicle_type,
          entryTs: issued.session.entry_ts,
          qr: issued.code,
          demo: site.config.demo,
          staffName: 'Demo Attendant',
          gateName: 'Gate 1',
        }),
      );
      return { issued, printed };
    },
    ({ issued, printed }) =>
      `serial ${issued.serial} via ${printed.output} (${Math.round(printed.durationMs)} ms)`,
  );

  await step(
    'verify ticket offline',
    () => site.service.verifyTicketCode(ticket.issued.code),
    (result) =>
      result.ok ? `signature valid for ${result.data.plate}` : `REJECTED: ${result.reason}`,
  );

  await step(
    'camera sees it leaving',
    () =>
      site.service.recordSighting(
        {
          gateId: DEMO_GATE_OUT,
          cameraId: 'demo-exit-cam',
          direction: 'out',
          plate,
          plateRaw: plate.replace('-', ''),
          confidence: 910,
          vehicleType: 'car',
        },
        `demo-exit-${plate}`,
      ).event,
    (event) => `PlateSighted ${plate} at exit (seq ${event.seq})`,
  );

  const quote = await step(
    'calculate fee',
    () => site.service.quoteExit(entry.session.session_id),
    (value) => `${value.durationMinutes} minutes → ${value.feePkr} PKR under ${value.tariff.name}`,
  );

  await step(
    'record payment',
    () =>
      site.service.recordPayment(attendant, {
        sessionId: entry.session.session_id,
        amountPkr: quote.feePkr,
        method: 'cash',
        idempotencyKey: `demo-pay-${plate}`,
      }),
    (result) => `${result.session.paid_pkr} PKR cash recorded`,
  );

  const closed = await step(
    'close session',
    () =>
      site.service.closeSession(attendant, {
        sessionId: entry.session.session_id,
        gateId: DEMO_GATE_OUT,
        method: 'plate',
        idempotencyKey: `demo-close-${plate}`,
      }),
    (result) =>
      `SessionClosed, fee ${result.session.fee_pkr} PKR, ${result.session.duration_minutes} minutes`,
  );

  const shiftClose = await step(
    'close shift',
    () =>
      site.service.closeShift(attendant, {
        shiftId: shift.shift_id,
        countedCashPkr: 2000 + quote.feePkr,
        idempotencyKey: `demo-shift-${shift.shift_id}`,
      }),
    (result) =>
      `expected ${result.shift.expected_cash_pkr} PKR, counted ${result.shift.counted_cash_pkr} PKR, variance ${result.shift.variance_pkr}`,
  );

  const integrity = await step(
    'verify event chain',
    () => site.verifyEvents(),
    (report) =>
      report.ok
        ? `PASS ${report.checked} events (hash, signature, sequence)`
        : `FAIL at seq ${report.issues[0]?.seq}: ${report.issues[0]?.reason}`,
  );

  const rebuilt = await step(
    'rebuild projections from the log',
    () => {
      const before = JSON.stringify(projectionSnapshot(site.db));
      const result = rebuildProjections(site.db, site.store.list({ limit: 1_000_000 }));
      const after = JSON.stringify(projectionSnapshot(site.db));
      return { matches: before === after, result };
    },
    ({ matches, result }) =>
      `${result.events} events replayed in ${result.durationMs} ms — state ${matches ? 'identical' : 'DIFFERENT'}`,
  );

  return {
    steps,
    plate,
    sessionId: entry.session.session_id,
    ticketCode: ticket.issued.code,
    ticketPreview: ticket.printed.preview ?? '',
    feePkr: closed.session.fee_pkr ?? 0,
    durationMinutes: closed.session.duration_minutes ?? 0,
    events: site.store.count(),
    chainOk: integrity.ok,
    rebuildMatches: rebuilt.matches,
    shiftVariancePkr: shiftClose.shift.variance_pkr ?? 0,
  };
}

export function newDemoPlate(): string {
  const id = newId().replace(/\D/g, '');
  return `MNA-${id.slice(-4)}`;
}
