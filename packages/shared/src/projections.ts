import type { ExitMethod, PaymentMethod, PlateSource, StaffRole, VehicleType } from './domain.ts';

/**
 * Shapes of the site server's read models.
 *
 * These are derived from the event log (see the server's projections), never authored directly, and
 * they are the wire shape of every session/shift/payment the booth receives. They live here so the
 * booth types itself from the same declaration the server projects into, instead of a hand-copied
 * duplicate that drifts the first time a column is added.
 *
 * snake_case is deliberate: these are SQLite rows sent verbatim, and renaming them on the way out
 * would only hide where they come from.
 */
export interface SessionRow {
  session_id: string;
  plate: string;
  plate_source: PlateSource;
  vehicle_type: VehicleType;
  status: 'open' | 'closed' | 'voided';
  gate_in: string;
  gate_out: string | null;
  entry_ts: number;
  exit_ts: number | null;
  tariff_id: string;
  tariff_version: number;
  fee_pkr: number | null;
  duration_minutes: number | null;
  exit_method: ExitMethod | null;
  paid_pkr: number;
  shift_id: string;
  staff_id: string;
  opened_event: string;
  closed_event: string | null;
  /** SQLite has no boolean: 0 or 1. */
  lost_ticket: number;
  void_reason: string | null;
}

/** What a camera saw at a gate, before any human has decided what it means. */
export interface PendingEntryRow {
  sighting_id: string;
  /** Normalized plate, or null when the reading could not be parsed as a Pakistani plate. */
  plate: string | null;
  plate_raw: string;
  /** Permille (0–1000), so it stays an integer in canonical JSON. */
  confidence: number;
  vehicle_type: VehicleType | null;
  gate_id: string;
  camera_id: string;
  direction: 'in' | 'out';
  image_ref: string | null;
  seen_at: number;
  status: 'pending' | 'confirmed' | 'dismissed' | 'exit';
  session_id: string | null;
}

export interface ShiftRow {
  shift_id: string;
  staff_id: string;
  gate_id: string | null;
  status: 'open' | 'closed';
  opened_at: number;
  closed_at: number | null;
  opening_float_pkr: number;
  expected_cash_pkr: number | null;
  counted_cash_pkr: number | null;
  variance_pkr: number | null;
  supervisor_id: string | null;
}

export interface StaffRow {
  staff_id: string;
  name: string;
  role: StaffRole;
  active: number;
  pin_hash: string | null;
  updated_at: number;
}

export interface PaymentRow {
  payment_id: string;
  session_id: string;
  amount_pkr: number;
  method: PaymentMethod;
  reference: string | null;
  staff_id: string;
  shift_id: string;
  paid_at: number;
  event_id: string;
}

export interface TariffRow {
  tariff_id: string;
  version: number;
  name: string;
  tariff_json: string;
  effective_from: number;
  published_at: number;
}
