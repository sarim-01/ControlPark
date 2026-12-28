import {
  encodeTicket,
  newId,
  normalizePlate,
  quoteFee,
  quoteLostTicketFee,
  ticketSerial,
  TariffSchema,
  verifyTicket,
  type EventPayload,
  type ExitMethod,
  type PaymentMethod,
  type StaffRole,
  type Tariff,
  type VehicleType,
} from '@controlpark/shared';
import type { Database } from '../db/database.ts';
import type { EventStore } from '../events/store.ts';
import { DomainError, notFound } from './errors.ts';
import type {
  PaymentRow,
  PendingEntryRow,
  SessionRow,
  ShiftRow,
  StaffRow,
  TariffRow,
} from './types.ts';

export interface Actor {
  staffId: string;
  role: StaffRole;
  shiftId?: string;
}

export interface SiteIdentity {
  orgId: string;
  lotId: string;
  deviceId: string;
  secretKeyHex: string;
  publicKeyHex: string;
  lotName: string;
  demo: boolean;
}

export interface ConfirmEntryInput {
  /** Sighting to confirm, when the vehicle came from a camera. */
  sightingId?: string;
  /** Plate the attendant is happy with (may differ from what the camera read). */
  plate: string;
  vehicleType: VehicleType;
  gateId: string;
  /**
   * When the vehicle actually arrived. Defaults to now. A booth needs this after working in manual
   * mode or after a restart: the vehicle has been inside for an hour and must be billed from then,
   * not from the moment someone got round to typing it in. Bounded to the last 24 hours and never
   * in the future, and it becomes the event's own timestamp — the log stays the source of truth.
   */
  entryTs?: number;
  idempotencyKey?: string;
}

export interface CloseSessionInput {
  sessionId: string;
  method: ExitMethod;
  gateId: string;
  sightingId?: string;
  exitTs?: number;
  idempotencyKey?: string;
}

export interface PaymentInput {
  sessionId: string;
  amountPkr: number;
  method: PaymentMethod;
  reference?: string;
  idempotencyKey?: string;
}

/**
 * The business authority of one site.
 *
 * ANPR observations are evidence, never commands: a `PlateSighted` event creates a *pending entry*
 * and nothing else. Only an attendant action turns evidence into a parking session. Every state
 * change goes through an event; the projections are updated in the same transaction.
 */
export class SiteService {
  private readonly db: Database;
  private readonly store: EventStore;
  readonly identity: SiteIdentity;

  constructor(db: Database, store: EventStore, identity: SiteIdentity) {
    this.db = db;
    this.store = store;
    this.identity = identity;
  }

  // ---- observations -------------------------------------------------------------------------

  /** Records what a camera saw. Never opens a session. */
  recordSighting(payload: EventPayload<'PlateSighted'>, idempotencyKey?: string) {
    return this.store.append('PlateSighted', payload, {
      ...(idempotencyKey === undefined ? {} : { idempotencyKey, scope: 'sighting' }),
    });
  }

  pendingEntries(direction: 'in' | 'out' = 'in', limit = 50): PendingEntryRow[] {
    return this.db
      .prepare(
        `SELECT * FROM pending_entries WHERE direction = ? AND status = 'pending'
         ORDER BY seen_at DESC LIMIT ?`,
      )
      .all(direction, limit) as PendingEntryRow[];
  }

  pendingEntry(sightingId: string): PendingEntryRow | undefined {
    return this.db
      .prepare('SELECT * FROM pending_entries WHERE sighting_id = ?')
      .get(sightingId) as PendingEntryRow | undefined;
  }

  dismissPending(sightingId: string): void {
    const pending = this.pendingEntry(sightingId);
    if (!pending) throw notFound('sighting', sightingId);
    this.db
      .prepare(`UPDATE pending_entries SET status = 'dismissed' WHERE sighting_id = ?`)
      .run(sightingId);
  }

  // ---- entry --------------------------------------------------------------------------------

  /**
   * Attendant confirms a vehicle is in. The plate is normalized with the shared parser, so a booth
   * typing "mna 1234" and a camera reading "MNA1234" produce the same session key.
   */
  confirmEntry(actor: Actor, input: ConfirmEntryInput) {
    const replay = this.replayed('confirm-entry', input.idempotencyKey);
    if (replay?.type === 'SessionOpened') {
      return {
        session: this.requireSession(replay.payload.sessionId),
        event: replay,
        replayed: true as const,
      };
    }
    const plate = normalizePlate(input.plate);
    if (!plate) throw new DomainError('invalid_input', `"${input.plate}" is not a Pakistani plate`);
    const shift = this.requireOpenShift(actor);
    const tariff = this.currentTariff();

    const already = this.openSessionForPlate(plate);
    if (already) {
      throw new DomainError('session_already_open', `${plate} is already parked`, {
        sessionId: already.session_id,
        entryTs: already.entry_ts,
      });
    }

    const now = Date.now();
    const entryTs = input.entryTs ?? now;
    if (entryTs > now + 60_000 || entryTs < now - 24 * 60 * 60_000) {
      throw new DomainError('invalid_input', 'entry time must be within the last 24 hours');
    }

    const sighting = input.sightingId ? this.pendingEntry(input.sightingId) : undefined;
    if (input.sightingId && !sighting) throw notFound('sighting', input.sightingId);
    const plateSource = !sighting ? 'manual' : sighting.plate === plate ? 'camera' : 'corrected';
    const sessionId = newId();

    const opened = this.store.append(
      'SessionOpened',
      {
        sessionId,
        gateId: input.gateId,
        plate,
        plateSource,
        vehicleType: input.vehicleType,
        tariffId: tariff.id,
        tariffVersion: tariff.version,
        staffId: actor.staffId,
        shiftId: shift.shift_id,
        ...(input.sightingId === undefined ? {} : { sightingEventId: input.sightingId }),
      },
      {
        ts: entryTs,
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey, scope: 'confirm-entry' }),
      },
    );

    // An attendant correcting the camera is labelled training data, so it becomes its own event
    // rather than silently overwriting what the AI reported.
    if (sighting && sighting.plate !== plate && !opened.replayed) {
      this.store.append('PlateCorrected', {
        sightingEventId: sighting.sighting_id,
        sessionId,
        fromPlate: sighting.plate ?? sighting.plate_raw,
        toPlate: plate,
        staffId: actor.staffId,
      });
    }

    const session = this.session(opened.event.payload.sessionId);
    if (!session) throw new DomainError('invalid_state', 'session projection missing after open');
    return { session, event: opened.event, replayed: opened.replayed };
  }

  // ---- exit ---------------------------------------------------------------------------------

  /** What the booth shows before taking money. Pure: no event, no state change. */
  quoteExit(sessionId: string, exitTs: number = Date.now()) {
    const session = this.requireSession(sessionId);
    if (session.status !== 'open') {
      throw new DomainError('session_not_open', `session is ${session.status}`, {
        status: session.status,
      });
    }
    const tariff = this.tariffVersion(session.tariff_id, session.tariff_version);
    const quote = session.lost_ticket
      ? quoteLostTicketFee(tariff, session.vehicle_type, session.entry_ts, exitTs)
      : quoteFee(tariff, session.vehicle_type, session.entry_ts, exitTs);
    return {
      session,
      tariff: { id: tariff.id, version: tariff.version, name: tariff.name },
      exitTs,
      ...quote,
      outstandingPkr: Math.max(0, quote.feePkr - session.paid_pkr),
    };
  }

  closeSession(actor: Actor, input: CloseSessionInput) {
    const replay = this.replayed('close-session', input.idempotencyKey);
    if (replay?.type === 'SessionClosed') {
      return {
        session: this.requireSession(replay.payload.sessionId),
        event: replay,
        replayed: true as const,
      };
    }
    const shift = this.requireOpenShift(actor);
    const exitTs = input.exitTs ?? Date.now();
    const session = this.requireSession(input.sessionId);
    if (session.status === 'voided') {
      throw new DomainError('session_voided', 'a voided session cannot be closed');
    }
    if (session.status !== 'open') {
      throw new DomainError('session_not_open', `session is already ${session.status}`, {
        status: session.status,
        closedEvent: session.closed_event,
      });
    }
    const quote = this.quoteExit(input.sessionId, exitTs);
    if (quote.outstandingPkr > 0) {
      throw new DomainError('payment_mismatch', 'fee is not fully paid', {
        feePkr: quote.feePkr,
        paidPkr: session.paid_pkr,
        outstandingPkr: quote.outstandingPkr,
      });
    }
    const closed = this.store.append(
      'SessionClosed',
      {
        sessionId: session.session_id,
        gateId: input.gateId,
        method: input.method,
        durationMinutes: quote.durationMinutes,
        feePkr: quote.feePkr,
        tariffId: session.tariff_id,
        tariffVersion: session.tariff_version,
        staffId: actor.staffId,
        shiftId: shift.shift_id,
        ...(input.sightingId === undefined ? {} : { sightingEventId: input.sightingId }),
      },
      {
        ts: exitTs,
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey, scope: 'close-session' }),
      },
    );
    return {
      session: this.requireSession(session.session_id),
      event: closed.event,
      replayed: closed.replayed,
    };
  }

  recordPayment(actor: Actor, input: PaymentInput) {
    const replay = this.replayed('record-payment', input.idempotencyKey);
    if (replay?.type === 'PaymentRecorded') {
      return {
        session: this.requireSession(replay.payload.sessionId),
        event: replay,
        replayed: true as const,
      };
    }
    const shift = this.requireOpenShift(actor);
    const session = this.requireSession(input.sessionId);
    if (session.status === 'voided') {
      throw new DomainError('session_voided', 'a voided session cannot be paid');
    }
    if (input.amountPkr <= 0) {
      throw new DomainError('invalid_input', 'payment amount must be positive');
    }
    const paid = this.store.append(
      'PaymentRecorded',
      {
        paymentId: newId(),
        sessionId: session.session_id,
        amountPkr: input.amountPkr,
        method: input.method,
        ...(input.reference === undefined ? {} : { reference: input.reference }),
        staffId: actor.staffId,
        shiftId: shift.shift_id,
      },
      {
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey, scope: 'record-payment' }),
      },
    );
    return {
      session: this.requireSession(session.session_id),
      event: paid.event,
      replayed: paid.replayed,
    };
  }

  // ---- exceptions ---------------------------------------------------------------------------

  /** Voiding is a supervisor action and never deletes the session. */
  voidSession(
    actor: Actor,
    input: { sessionId: string; reason: string; approvedBy?: string; idempotencyKey?: string },
  ) {
    const replay = this.replayed('void-session', input.idempotencyKey);
    if (replay?.type === 'SessionVoided') {
      return {
        session: this.requireSession(replay.payload.sessionId),
        event: replay,
        replayed: true as const,
      };
    }
    const session = this.requireSession(input.sessionId);
    if (session.status === 'voided') {
      throw new DomainError('invalid_state', 'session is already voided');
    }
    const approver = input.approvedBy ?? actor.staffId;
    this.requireRole(this.staff(approver), ['supervisor', 'owner', 'admin'], 'void a session');
    const voided = this.store.append(
      'SessionVoided',
      {
        sessionId: session.session_id,
        reason: input.reason,
        requestedBy: actor.staffId,
        approvedBy: approver,
      },
      {
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey, scope: 'void-session' }),
      },
    );
    return {
      session: this.requireSession(session.session_id),
      event: voided.event,
      replayed: voided.replayed,
    };
  }

  /** Exit without a slip: recorded as its own event, so the lost-ticket rate is measurable later. */
  resolveLostTicket(
    actor: Actor,
    input: {
      sessionId: string;
      cnicLast4?: string;
      phone?: string;
      note?: string;
      idempotencyKey?: string;
    },
  ) {
    const replay = this.replayed('lost-ticket', input.idempotencyKey);
    if (replay?.type === 'LostTicketResolved') {
      return {
        session: this.requireSession(replay.payload.sessionId),
        event: replay,
        replayed: true as const,
      };
    }
    const session = this.requireSession(input.sessionId);
    if (session.status !== 'open') {
      throw new DomainError('session_not_open', `session is ${session.status}`);
    }
    const resolved = this.store.append(
      'LostTicketResolved',
      {
        sessionId: session.session_id,
        ...(input.cnicLast4 === undefined ? {} : { cnicLast4: input.cnicLast4 }),
        ...(input.phone === undefined ? {} : { phone: input.phone }),
        ...(input.note === undefined ? {} : { note: input.note }),
        staffId: actor.staffId,
      },
      {
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey, scope: 'lost-ticket' }),
      },
    );
    return {
      session: this.requireSession(session.session_id),
      event: resolved.event,
      replayed: resolved.replayed,
    };
  }

  correctPlate(
    actor: Actor,
    input: {
      toPlate: string;
      sessionId?: string;
      sightingId?: string;
      idempotencyKey?: string;
    },
  ) {
    const plate = normalizePlate(input.toPlate);
    if (!plate)
      throw new DomainError('invalid_input', `"${input.toPlate}" is not a Pakistani plate`);
    const from = input.sessionId
      ? this.requireSession(input.sessionId).plate
      : input.sightingId
        ? (this.pendingEntry(input.sightingId)?.plate ??
          this.pendingEntry(input.sightingId)?.plate_raw ??
          '')
        : '';
    if (!from) throw new DomainError('invalid_input', 'nothing to correct');
    const corrected = this.store.append(
      'PlateCorrected',
      {
        ...(input.sightingId === undefined ? {} : { sightingEventId: input.sightingId }),
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        fromPlate: from,
        toPlate: plate,
        staffId: actor.staffId,
      },
      {
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey, scope: 'correct-plate' }),
      },
    );
    return { event: corrected.event, replayed: corrected.replayed, plate };
  }

  // ---- tickets ------------------------------------------------------------------------------

  ticketFor(sessionId: string) {
    const session = this.requireSession(sessionId);
    const code = encodeTicket(
      {
        lotId: this.identity.lotId,
        sessionId: session.session_id,
        plate: session.plate,
        vehicleType: session.vehicle_type,
        entryTs: session.entry_ts,
        deviceId: this.identity.deviceId,
      },
      this.identity.secretKeyHex,
    );
    return { session, code, serial: ticketSerial(session.session_id) };
  }

  /** Offline check of a scanned slip against this lot's registered device keys. */
  verifyTicketCode(code: string) {
    const result = verifyTicket(code, this.identity.lotId, (deviceId) =>
      this.devicePublicKey(deviceId),
    );
    if (!result.ok) return result;
    const session = this.session(result.data.sessionId);
    return { ...result, session };
  }

  devicePublicKey(deviceId: string): string | undefined {
    const row = this.db
      .prepare(`SELECT public_key FROM devices WHERE device_id = ? AND status = 'active'`)
      .get(deviceId) as { public_key: string } | undefined;
    if (row) return row.public_key;
    return deviceId === this.identity.deviceId ? this.identity.publicKeyHex : undefined;
  }

  // ---- shifts -------------------------------------------------------------------------------

  openShift(
    actor: Actor,
    input: { openingFloatPkr: number; gateId?: string; idempotencyKey?: string },
  ) {
    const existing = this.openShiftFor(actor.staffId);
    if (existing) return { shift: existing, replayed: true as const };
    const shiftId = newId();
    const opened = this.store.append(
      'ShiftOpened',
      {
        shiftId,
        staffId: actor.staffId,
        ...(input.gateId === undefined ? {} : { gateId: input.gateId }),
        openingFloatPkr: input.openingFloatPkr,
      },
      {
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey, scope: 'open-shift' }),
      },
    );
    return { shift: this.shift(opened.event.payload.shiftId)!, replayed: opened.replayed };
  }

  /** Expected cash is derived from the log: opening float plus every cash payment of the shift. */
  shiftCashExpected(shiftId: string): number {
    const shift = this.shift(shiftId);
    if (!shift) throw notFound('shift', shiftId);
    const cash = this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_pkr), 0) AS total FROM payments WHERE shift_id = ? AND method = 'cash'`,
      )
      .get(shiftId) as { total: number };
    return shift.opening_float_pkr + cash.total;
  }

  closeShift(
    actor: Actor,
    input: {
      shiftId: string;
      countedCashPkr: number;
      supervisorId?: string;
      idempotencyKey?: string;
    },
  ) {
    const shift = this.shift(input.shiftId);
    if (!shift) throw notFound('shift', input.shiftId);
    if (shift.status === 'closed') {
      if (input.idempotencyKey) return { shift, replayed: true as const };
      throw new DomainError('shift_already_closed', 'shift is already closed');
    }
    const expected = this.shiftCashExpected(input.shiftId);
    const closed = this.store.append(
      'ShiftClosed',
      {
        shiftId: shift.shift_id,
        staffId: actor.staffId,
        expectedCashPkr: expected,
        countedCashPkr: input.countedCashPkr,
        variancePkr: input.countedCashPkr - expected,
        ...(input.supervisorId === undefined ? {} : { supervisorId: input.supervisorId }),
      },
      {
        ...(input.idempotencyKey === undefined
          ? {}
          : { idempotencyKey: input.idempotencyKey, scope: 'close-shift' }),
      },
    );
    return { shift: this.shift(shift.shift_id)!, event: closed.event, replayed: closed.replayed };
  }

  openShiftFor(staffId: string): ShiftRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM shifts WHERE staff_id = ? AND status = 'open' ORDER BY opened_at DESC LIMIT 1`,
      )
      .get(staffId) as ShiftRow | undefined;
  }

  shift(shiftId: string): ShiftRow | undefined {
    return this.db.prepare('SELECT * FROM shifts WHERE shift_id = ?').get(shiftId) as
      ShiftRow | undefined;
  }

  // ---- configuration ------------------------------------------------------------------------

  publishTariff(actor: Actor, tariff: Tariff, effectiveFrom = Date.now()) {
    this.requireRole(
      this.staff(actor.staffId),
      ['owner', 'admin', 'supervisor'],
      'publish a tariff',
    );
    const parsed = TariffSchema.parse(tariff);
    return this.store.append('TariffPublished', {
      tariffId: parsed.id,
      version: parsed.version,
      name: parsed.name,
      tariffJson: JSON.stringify(parsed),
      effectiveFrom,
      publishedBy: actor.staffId,
    });
  }

  /** The newest tariff version already in effect. */
  currentTariff(at: number = Date.now()): Tariff {
    const row = this.db
      .prepare(
        `SELECT * FROM tariffs WHERE effective_from <= ? ORDER BY effective_from DESC, version DESC LIMIT 1`,
      )
      .get(at) as TariffRow | undefined;
    if (!row) throw new DomainError('tariff_missing', 'no tariff has been published for this lot');
    return TariffSchema.parse(JSON.parse(row.tariff_json));
  }

  /** The exact version a session was opened under — history never re-prices. */
  tariffVersion(tariffId: string, version: number): Tariff {
    const row = this.db
      .prepare('SELECT * FROM tariffs WHERE tariff_id = ? AND version = ?')
      .get(tariffId, version) as TariffRow | undefined;
    if (!row) {
      throw new DomainError(
        'tariff_missing',
        `tariff ${tariffId} v${version} is not on this device`,
      );
    }
    return TariffSchema.parse(JSON.parse(row.tariff_json));
  }

  upsertStaff(
    actor: Actor,
    input: { staffId?: string; name: string; role: StaffRole; active: boolean; pinHash?: string },
  ) {
    const staffId = input.staffId ?? newId();
    return this.store.append('StaffChanged', {
      staffId,
      name: input.name,
      role: input.role,
      active: input.active,
      ...(input.pinHash === undefined ? {} : { pinHash: input.pinHash }),
      changedBy: actor.staffId,
    });
  }

  registerDevice(input: {
    deviceId: string;
    deviceType: 'booth' | 'gate' | 'server' | 'mobile';
    label: string;
    publicKeyHex: string;
    status?: 'active' | 'suspended' | 'retired';
    registeredBy?: string;
  }) {
    return this.store.append('DeviceRegistered', {
      deviceId: input.deviceId,
      deviceType: input.deviceType,
      label: input.label,
      publicKeyHex: input.publicKeyHex,
      status: input.status ?? 'active',
      ...(input.registeredBy === undefined ? {} : { registeredBy: input.registeredBy }),
    });
  }

  reportHealth(payload: EventPayload<'DeviceHealth'>) {
    return this.store.append('DeviceHealth', payload);
  }

  // ---- queries ------------------------------------------------------------------------------

  session(sessionId: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as
      SessionRow | undefined;
  }

  requireSession(sessionId: string): SessionRow {
    const session = this.session(sessionId);
    if (!session) throw notFound('session', sessionId);
    return session;
  }

  openSessionForPlate(plate: string): SessionRow | undefined {
    return this.db
      .prepare(
        `SELECT * FROM sessions WHERE plate = ? AND status = 'open' ORDER BY entry_ts DESC LIMIT 1`,
      )
      .get(plate) as SessionRow | undefined;
  }

  openSessions(limit = 200): SessionRow[] {
    return this.db
      .prepare(`SELECT * FROM sessions WHERE status = 'open' ORDER BY entry_ts DESC LIMIT ?`)
      .all(limit) as SessionRow[];
  }

  recentSessions(limit = 50): SessionRow[] {
    return this.db
      .prepare(`SELECT * FROM sessions ORDER BY COALESCE(exit_ts, entry_ts) DESC LIMIT ?`)
      .all(limit) as SessionRow[];
  }

  paymentsForSession(sessionId: string): PaymentRow[] {
    return this.db
      .prepare('SELECT * FROM payments WHERE session_id = ? ORDER BY paid_at')
      .all(sessionId) as PaymentRow[];
  }

  staff(staffId: string): StaffRow | undefined {
    return this.db.prepare('SELECT * FROM staff WHERE staff_id = ?').get(staffId) as
      StaffRow | undefined;
  }

  staffByPinHash(pinHash: string): StaffRow | undefined {
    return this.db.prepare(`SELECT * FROM staff WHERE pin_hash = ? AND active = 1`).get(pinHash) as
      StaffRow | undefined;
  }

  health(): {
    component: string;
    componentId: string;
    status: string;
    detail: string | null;
    reportedAt: number;
  }[] {
    return (
      this.db.prepare('SELECT * FROM device_health ORDER BY component').all() as {
        component: string;
        component_id: string;
        status: string;
        detail: string | null;
        reported_at: number;
      }[]
    ).map((row) => ({
      component: row.component,
      componentId: row.component_id,
      status: row.status,
      detail: row.detail,
      reportedAt: row.reported_at,
    }));
  }

  outboxStatus(): {
    pending: number;
    sent: number;
    acked: number;
    rejected: number;
    oldestPendingSeq: number | null;
  } {
    const counts = this.db
      .prepare(`SELECT status, COUNT(*) AS n FROM outbox GROUP BY status`)
      .all() as { status: string; n: number }[];
    const by = Object.fromEntries(counts.map((row) => [row.status, row.n]));
    const oldest = this.db
      .prepare(`SELECT MIN(seq) AS seq FROM outbox WHERE status IN ('pending', 'sent')`)
      .get() as { seq: number | null };
    return {
      pending: by.pending ?? 0,
      sent: by.sent ?? 0,
      acked: by.acked ?? 0,
      rejected: by.rejected ?? 0,
      oldestPendingSeq: oldest.seq,
    };
  }

  // ---- guards -------------------------------------------------------------------------------

  /** Looks up the event a previous attempt with this key produced (see EventStore). */
  private replayed(scope: string, key: string | undefined) {
    return key === undefined ? undefined : this.store.findByIdempotencyKey(scope, key);
  }

  private requireOpenShift(actor: Actor): ShiftRow {
    const shift = actor.shiftId ? this.shift(actor.shiftId) : this.openShiftFor(actor.staffId);
    if (!shift || shift.status !== 'open') {
      throw new DomainError('shift_not_open', 'open a shift before handling vehicles');
    }
    return shift;
  }

  private requireRole(staff: StaffRow | undefined, roles: StaffRole[], action: string): void {
    if (!staff || !staff.active || !roles.includes(staff.role)) {
      throw new DomainError('not_authorized', `only ${roles.join('/')} may ${action}`);
    }
  }
}
