import type {
  ExitMethod,
  PaymentMethod,
  PaymentRow,
  PendingEntryRow,
  SessionRow,
  ShiftRow,
  StaffRole,
  Tariff,
  VehicleType,
} from '@controlpark/shared';

/**
 * The site server's HTTP contract, as the booth sees it.
 *
 * Row shapes (`SessionRow`, `ShiftRow`, …) come from @controlpark/shared, which is the same
 * declaration the server projects into — so a new column cannot appear on one side only. What is
 * declared here is only the response *envelopes*, which exist nowhere else.
 *
 * Every one of these types is erased at build time: `import type` costs nothing at runtime and the
 * booth ships no part of the shared package except the plate parser.
 */
export type { PaymentRow, PendingEntryRow, SessionRow, ShiftRow, VehicleType, ExitMethod };

export interface LoginResponse {
  token: string;
  staffId: string;
  name: string;
  role: StaffRole;
  shiftId: string | null;
  expiresAt: number;
}

export interface SiteInfo {
  lotId: string;
  orgId: string;
  deviceId: string;
  lotName: string;
  demo: boolean;
  publicKeyHex: string;
  /** Configured on the site box. The booth sends these back; it never invents a gate. */
  gates: { in: string | null; out: string | null };
  /** The vehicle types this lot actually prices, taken from the live tariff. */
  vehicleTypes: VehicleType[];
  tariff: Tariff | null;
}

export type ComponentStatus = 'ok' | 'degraded' | 'down' | 'offline' | 'unknown';

export interface ComponentHealth {
  status: ComponentStatus;
  detail?: string | null;
}

export interface HealthResponse {
  status: 'ok' | 'degraded' | 'down';
  mode: string;
  demo: boolean;
  lotId: string;
  deviceId: string;
  events: number;
  head: { seq: number; hash: string };
  outbox: { pending: number; sent: number; acked: number; oldestPendingSeq: number | null };
  components: {
    server: ComponentHealth;
    database: ComponentHealth;
    anpr: ComponentHealth;
    camera: ComponentHealth;
    printer: ComponentHealth;
    cloud: ComponentHealth;
    reported: {
      component: string;
      componentId: string;
      status: string;
      detail: string | null;
      reportedAt: number;
    }[];
  };
  uptimeSeconds: number;
}

export interface PendingResponse {
  pending: PendingEntryRow[];
}

export interface PrintResult {
  /** `preview`, `escpos`, or `preview (fallback: …)` when the printer refused. */
  output: string;
  durationMs: number;
  /** Text rendering of the slip. Always present for the preview output. */
  preview: string | null;
}

export interface ConfirmEntryRequest {
  sightingId?: string;
  plate: string;
  vehicleType: VehicleType;
  gateId: string;
  /**
   * When the vehicle arrived, if that is not now. Used when the booth is catching up after working
   * on paper. The server bounds it to the last 24 hours and records it as the event's timestamp.
   */
  entryTs?: number;
  print?: boolean;
}

export interface ConfirmEntryResponse {
  session: SessionRow;
  ticket: { code: string; serial: string };
  print: PrintResult | null;
  /** True when this request repeated one the server had already committed. */
  replayed: boolean;
}

export interface FeeQuote {
  session: SessionRow;
  tariff: { id: string; version: number; name: string };
  exitTs: number;
  durationMinutes: number;
  feePkr: number;
  /** Set when the tariff's daily cap applied. */
  cappedDays?: number;
  outstandingPkr: number;
}

export type ExitMatch = 'plate' | 'ticket' | 'candidates';

export interface ExitLookupResponse {
  match: ExitMatch;
  session: SessionRow | null;
  quote: FeeQuote | null;
  /** Close-but-not-equal open plates. The attendant chooses; the server never guesses. */
  candidates?: { session: SessionRow; distance: number; quote: FeeQuote | null }[];
}

export interface PaymentRequest {
  sessionId: string;
  amountPkr: number;
  method: PaymentMethod;
  reference?: string;
}

export interface PaymentResponse {
  session: SessionRow;
  payments: PaymentRow[];
  replayed: boolean;
}

export interface CloseExitRequest {
  sessionId: string;
  gateId: string;
  method: ExitMethod;
}

export interface CloseExitResponse {
  session: SessionRow;
  replayed: boolean;
}

export interface SessionDetailResponse {
  session: SessionRow;
  payments: PaymentRow[];
}

export interface TicketResponse {
  code: string;
  serial: string;
  session: SessionRow;
}

export interface CurrentShiftResponse {
  shift: ShiftRow | null;
  /** Derived from the event log: opening float plus every cash payment of the shift. */
  expectedCashPkr: number | null;
}

export interface ShiftResponse {
  shift: ShiftRow;
  replayed: boolean;
}

export interface LostTicketResponse {
  session: SessionRow;
  quote: FeeQuote | null;
  replayed: boolean;
}

export interface VoidResponse {
  session: SessionRow;
  replayed: boolean;
}

export interface PlateCorrectionResponse {
  plate: string;
  eventId: string;
  replayed: boolean;
}

export interface SightingResponse {
  sightingId: string;
  replayed: boolean;
  seq: number;
}

/** Envelope of every error the API returns; `code` is stable, `message` is for humans. */
export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
  requestId?: string;
}

/** One message from `/live`. The feed is a notification, never the source of truth. */
export type LiveMessage =
  | { type: 'hello'; lotId: string; authRequired: boolean }
  | { type: 'ready'; head: { seq: number; hash: string } }
  | {
      type: 'event';
      event: { id: string; type: string; seq: number; ts: number; payload: unknown };
    };
