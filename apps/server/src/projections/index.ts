import type { ControlParkEvent, EventOf } from '@controlpark/shared';
import type { Database } from '../db/database.ts';

/**
 * Read models. Events are the truth; everything here is derived and disposable.
 *
 * Projections are updated inside the same transaction that appends the event, so a booth query can
 * never see a session that is not in the log (or miss one that is). `rebuildProjections` throws the
 * tables away and replays the log — the test for that is the only proof that "events are the source
 * of truth" is a real property and not a slogan.
 */
const PROJECTION_TABLES = [
  'sessions',
  'pending_entries',
  'payments',
  'shifts',
  'staff',
  'devices',
  'tariffs',
  'device_health',
  'plate_corrections',
] as const;

export function applyEvent(db: Database, event: ControlParkEvent): void {
  switch (event.type) {
    case 'PlateSighted':
      applyPlateSighted(db, event);
      break;
    case 'SessionOpened':
      applySessionOpened(db, event);
      break;
    case 'SessionClosed':
      applySessionClosed(db, event);
      break;
    case 'PaymentRecorded':
      applyPaymentRecorded(db, event);
      break;
    case 'SessionVoided':
      applySessionVoided(db, event);
      break;
    case 'LostTicketResolved':
      db.prepare('UPDATE sessions SET lost_ticket = 1 WHERE session_id = ?').run(
        event.payload.sessionId,
      );
      break;
    case 'PlateCorrected':
      applyPlateCorrected(db, event);
      break;
    case 'ShiftOpened':
      db.prepare(
        `INSERT INTO shifts (shift_id, staff_id, gate_id, status, opened_at, opening_float_pkr)
         VALUES (?, ?, ?, 'open', ?, ?)
         ON CONFLICT (shift_id) DO NOTHING`,
      ).run(
        event.payload.shiftId,
        event.payload.staffId,
        event.payload.gateId ?? null,
        event.ts,
        event.payload.openingFloatPkr,
      );
      break;
    case 'ShiftClosed':
      db.prepare(
        `UPDATE shifts SET status = 'closed', closed_at = ?, expected_cash_pkr = ?, counted_cash_pkr = ?,
                variance_pkr = ?, supervisor_id = ? WHERE shift_id = ?`,
      ).run(
        event.ts,
        event.payload.expectedCashPkr,
        event.payload.countedCashPkr,
        event.payload.variancePkr,
        event.payload.supervisorId ?? null,
        event.payload.shiftId,
      );
      break;
    case 'DeviceHealth':
      db.prepare(
        `INSERT INTO device_health (component, component_id, status, detail, reported_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (component, component_id) DO UPDATE SET status = excluded.status,
           detail = excluded.detail, reported_at = excluded.reported_at`,
      ).run(
        event.payload.component,
        event.payload.componentId,
        event.payload.status,
        event.payload.detail ?? null,
        event.ts,
      );
      break;
    case 'TariffPublished':
      db.prepare(
        `INSERT INTO tariffs (tariff_id, version, name, tariff_json, effective_from, published_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (tariff_id, version) DO NOTHING`,
      ).run(
        event.payload.tariffId,
        event.payload.version,
        event.payload.name,
        event.payload.tariffJson,
        event.payload.effectiveFrom,
        event.ts,
      );
      break;
    case 'StaffChanged':
      db.prepare(
        `INSERT INTO staff (staff_id, name, role, active, pin_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (staff_id) DO UPDATE SET name = excluded.name, role = excluded.role,
           active = excluded.active, pin_hash = COALESCE(excluded.pin_hash, staff.pin_hash),
           updated_at = excluded.updated_at`,
      ).run(
        event.payload.staffId,
        event.payload.name,
        event.payload.role,
        event.payload.active ? 1 : 0,
        event.payload.pinHash ?? null,
        event.ts,
      );
      break;
    case 'DeviceRegistered':
      db.prepare(
        `INSERT INTO devices (device_id, device_type, label, public_key, status, registered_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (device_id) DO UPDATE SET device_type = excluded.device_type,
           label = excluded.label, public_key = excluded.public_key, status = excluded.status`,
      ).run(
        event.payload.deviceId,
        event.payload.deviceType,
        event.payload.label,
        event.payload.publicKeyHex,
        event.payload.status,
        event.ts,
      );
      break;
  }
  db.prepare(
    `INSERT INTO projection_state (name, last_seq, rebuilt_at) VALUES ('site', ?, ?)
     ON CONFLICT (name) DO UPDATE SET last_seq = excluded.last_seq`,
  ).run(event.seq, Date.now());
}

function applyPlateSighted(db: Database, event: EventOf<'PlateSighted'>): void {
  const { plate, direction } = event.payload;
  // One pending row per vehicle, not per frame: a plate seen again at the same gate while still
  // unconfirmed refreshes the existing row instead of stacking up duplicates in the booth list.
  if (plate) {
    const open = db
      .prepare(
        `SELECT sighting_id FROM pending_entries
         WHERE plate = ? AND gate_id = ? AND direction = ? AND status = 'pending'
         ORDER BY seen_at DESC LIMIT 1`,
      )
      .get(plate, event.payload.gateId, direction) as { sighting_id: string } | undefined;
    if (open) {
      db.prepare(
        `UPDATE pending_entries SET confidence = MAX(confidence, ?), seen_at = ?, image_ref = COALESCE(?, image_ref),
                plate_raw = ?, vehicle_type = COALESCE(?, vehicle_type) WHERE sighting_id = ?`,
      ).run(
        event.payload.confidence,
        event.ts,
        event.payload.imageRef ?? null,
        event.payload.plateRaw,
        event.payload.vehicleType ?? null,
        open.sighting_id,
      );
      return;
    }
  }
  db.prepare(
    `INSERT INTO pending_entries (sighting_id, plate, plate_raw, confidence, vehicle_type, gate_id,
       camera_id, direction, image_ref, seen_at, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
  ).run(
    event.id,
    plate,
    event.payload.plateRaw,
    event.payload.confidence,
    event.payload.vehicleType ?? null,
    event.payload.gateId,
    event.payload.cameraId,
    direction,
    event.payload.imageRef ?? null,
    event.ts,
  );
}

function applySessionOpened(db: Database, event: EventOf<'SessionOpened'>): void {
  const p = event.payload;
  db.prepare(
    `INSERT INTO sessions (session_id, plate, plate_source, vehicle_type, status, gate_in, entry_ts,
       tariff_id, tariff_version, shift_id, staff_id, opened_event)
     VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (session_id) DO NOTHING`,
  ).run(
    p.sessionId,
    p.plate,
    p.plateSource,
    p.vehicleType,
    p.gateId,
    event.ts,
    p.tariffId,
    p.tariffVersion,
    p.shiftId,
    p.staffId,
    event.id,
  );
  if (p.sightingEventId) {
    db.prepare(
      `UPDATE pending_entries SET status = 'confirmed', session_id = ? WHERE sighting_id = ?`,
    ).run(p.sessionId, p.sightingEventId);
  }
}

function applySessionClosed(db: Database, event: EventOf<'SessionClosed'>): void {
  const p = event.payload;
  db.prepare(
    `UPDATE sessions SET status = 'closed', exit_ts = ?, gate_out = ?, fee_pkr = ?, duration_minutes = ?,
            exit_method = ?, closed_event = ? WHERE session_id = ? AND status = 'open'`,
  ).run(event.ts, p.gateId, p.feePkr, p.durationMinutes, p.method, event.id, p.sessionId);
  if (p.sightingEventId) {
    db.prepare(
      `UPDATE pending_entries SET status = 'exit', session_id = ? WHERE sighting_id = ?`,
    ).run(p.sessionId, p.sightingEventId);
  }
}

function applyPaymentRecorded(db: Database, event: EventOf<'PaymentRecorded'>): void {
  const p = event.payload;
  db.prepare(
    `INSERT INTO payments (payment_id, session_id, amount_pkr, method, reference, staff_id, shift_id, paid_at, event_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (payment_id) DO NOTHING`,
  ).run(
    p.paymentId,
    p.sessionId,
    p.amountPkr,
    p.method,
    p.reference ?? null,
    p.staffId,
    p.shiftId,
    event.ts,
    event.id,
  );
  db.prepare(
    `UPDATE sessions SET paid_pkr = (SELECT COALESCE(SUM(amount_pkr), 0) FROM payments WHERE session_id = ?)
     WHERE session_id = ?`,
  ).run(p.sessionId, p.sessionId);
}

function applySessionVoided(db: Database, event: EventOf<'SessionVoided'>): void {
  db.prepare(`UPDATE sessions SET status = 'voided', void_reason = ? WHERE session_id = ?`).run(
    event.payload.reason,
    event.payload.sessionId,
  );
}

function applyPlateCorrected(db: Database, event: EventOf<'PlateCorrected'>): void {
  const p = event.payload;
  db.prepare(
    `INSERT INTO plate_corrections (event_id, sighting_id, session_id, from_plate, to_plate, staff_id, corrected_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    event.id,
    p.sightingEventId ?? null,
    p.sessionId ?? null,
    p.fromPlate,
    p.toPlate,
    p.staffId,
    event.ts,
  );
  // The correction is the new operational truth; the original sighting event stays untouched in the log.
  if (p.sightingEventId) {
    db.prepare(`UPDATE pending_entries SET plate = ? WHERE sighting_id = ?`).run(
      p.toPlate,
      p.sightingEventId,
    );
  }
  if (p.sessionId) {
    db.prepare(
      `UPDATE sessions SET plate = ?, plate_source = 'corrected' WHERE session_id = ?`,
    ).run(p.toPlate, p.sessionId);
  }
}

export interface RebuildResult {
  events: number;
  lastSeq: number;
  durationMs: number;
}

/** Drops every read model and replays the log. The event log itself is never touched. */
export function rebuildProjections(
  db: Database,
  events: Iterable<ControlParkEvent>,
): RebuildResult {
  const started = Date.now();
  let count = 0;
  let lastSeq = 0;
  db.transaction(() => {
    for (const table of PROJECTION_TABLES) db.prepare(`DELETE FROM ${table}`).run();
    db.prepare('DELETE FROM projection_state').run();
    for (const event of events) {
      applyEvent(db, event);
      count += 1;
      lastSeq = event.seq;
    }
    db.prepare(
      `INSERT INTO projection_state (name, last_seq, rebuilt_at) VALUES ('site', ?, ?)
       ON CONFLICT (name) DO UPDATE SET last_seq = excluded.last_seq, rebuilt_at = excluded.rebuilt_at`,
    ).run(lastSeq, Date.now());
  })();
  return { events: count, lastSeq, durationMs: Date.now() - started };
}

/** Stable snapshot of every read model, used to prove a rebuild produced the same state. */
export function projectionSnapshot(db: Database): Record<string, unknown[]> {
  const orderBy: Record<(typeof PROJECTION_TABLES)[number], string> = {
    sessions: 'session_id',
    pending_entries: 'sighting_id',
    payments: 'payment_id',
    shifts: 'shift_id',
    staff: 'staff_id',
    devices: 'device_id',
    tariffs: 'tariff_id, version',
    device_health: 'component, component_id',
    plate_corrections: 'event_id',
  };
  const snapshot: Record<string, unknown[]> = {};
  for (const table of PROJECTION_TABLES) {
    snapshot[table] = db
      .prepare(`SELECT * FROM ${table} ORDER BY ${orderBy[table]}`)
      .all() as unknown[];
  }
  return snapshot;
}
