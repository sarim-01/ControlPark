import { z } from 'zod';
import {
  EpochMsSchema,
  ExitMethodSchema,
  GateDirectionSchema,
  HashHexSchema,
  HealthComponentSchema,
  HealthStatusSchema,
  IdSchema,
  PaymentMethodSchema,
  PermilleSchema,
  PkrSchema,
  PlateSchema,
  PlateSourceSchema,
  SignatureSchema,
  StaffRoleSchema,
  SignedPkrSchema,
  VehicleTypeSchema,
} from './domain.ts';

/**
 * Event payloads. Events are the only thing ControlPark ever writes; all state is derived.
 * Rules: integers only (no floats), bounded strings, optional fields are omitted rather than null
 * unless null carries meaning.
 */
export const PayloadSchemas = {
  /** ANPR saw a vehicle at a gate. The independent camera count used for leakage detection. */
  PlateSighted: z.strictObject({
    gateId: IdSchema,
    cameraId: z.string().min(1).max(64),
    direction: GateDirectionSchema,
    /** Normalized plate, or null when unreadable (vehicle still counted). */
    plate: PlateSchema.nullable(),
    plateRaw: z.string().max(32),
    confidence: PermilleSchema,
    vehicleType: VehicleTypeSchema.nullable(),
    imageRef: z.string().max(200).optional(),
  }),

  /** Entry slip issued. */
  SessionOpened: z.strictObject({
    sessionId: IdSchema,
    gateId: IdSchema,
    plate: PlateSchema,
    plateSource: PlateSourceSchema,
    vehicleType: VehicleTypeSchema,
    tariffId: IdSchema,
    tariffVersion: z.int().min(1),
    staffId: IdSchema,
    shiftId: IdSchema,
    sightingEventId: IdSchema.optional(),
  }),

  /** Vehicle left. The fee is computed on the device with the shared tariff engine. */
  SessionClosed: z.strictObject({
    sessionId: IdSchema,
    gateId: IdSchema,
    method: ExitMethodSchema,
    durationMinutes: z.int().min(0),
    feePkr: PkrSchema,
    tariffId: IdSchema,
    tariffVersion: z.int().min(1),
    staffId: IdSchema,
    shiftId: IdSchema,
    sightingEventId: IdSchema.optional(),
  }),

  PaymentRecorded: z.strictObject({
    paymentId: IdSchema,
    sessionId: IdSchema,
    amountPkr: PkrSchema,
    method: PaymentMethodSchema,
    reference: z.string().max(64).optional(),
    staffId: IdSchema,
    shiftId: IdSchema,
  }),

  /** Cancellation. Always needs a reason and a supervisor; void rates appear on leakage reports. */
  SessionVoided: z.strictObject({
    sessionId: IdSchema,
    reason: z.string().min(3).max(200),
    requestedBy: IdSchema,
    approvedBy: IdSchema,
  }),

  /** Exit without a slip. Only a hash + last 4 digits of the CNIC are kept. */
  LostTicketResolved: z.strictObject({
    sessionId: IdSchema,
    cnicHash: HashHexSchema.optional(),
    cnicLast4: z
      .string()
      .regex(/^\d{4}$/)
      .optional(),
    phone: z
      .string()
      .regex(/^\+?\d{10,13}$/)
      .optional(),
    note: z.string().max(200).optional(),
    staffId: IdSchema,
  }),

  /** Attendant corrected the AI's reading. Becomes labelled training data. */
  PlateCorrected: z.strictObject({
    sightingEventId: IdSchema.optional(),
    sessionId: IdSchema.optional(),
    fromPlate: z.string().max(32),
    toPlate: PlateSchema,
    staffId: IdSchema,
  }),

  ShiftOpened: z.strictObject({
    shiftId: IdSchema,
    staffId: IdSchema,
    gateId: IdSchema.optional(),
    openingFloatPkr: PkrSchema,
  }),

  ShiftClosed: z.strictObject({
    shiftId: IdSchema,
    staffId: IdSchema,
    expectedCashPkr: PkrSchema,
    countedCashPkr: PkrSchema,
    variancePkr: SignedPkrSchema,
    supervisorId: IdSchema.optional(),
  }),

  DeviceHealth: z.strictObject({
    component: HealthComponentSchema,
    componentId: z.string().min(1).max(64),
    status: HealthStatusSchema,
    detail: z.string().max(200).optional(),
  }),

  /** A tariff version became effective. Sessions record the version they were opened under, so a
   * later publication never changes an old fee. */
  TariffPublished: z.strictObject({
    tariffId: IdSchema,
    version: z.int().min(1),
    name: z.string().min(1).max(80),
    /** Canonical JSON of the tariff document, so the exact pricing is recoverable from the log alone. */
    tariffJson: z.string().min(2).max(8000),
    effectiveFrom: EpochMsSchema,
    publishedBy: IdSchema,
  }),

  /** Staff member added, changed or deactivated on this site. */
  StaffChanged: z.strictObject({
    staffId: IdSchema,
    name: z.string().min(1).max(80),
    role: StaffRoleSchema,
    active: z.boolean(),
    /** Argon2id/scrypt hash of the booth PIN — never the PIN itself. */
    pinHash: z.string().min(16).max(256).optional(),
    changedBy: IdSchema,
  }),

  /** A device (booth PC, gate camera box) joined this lot; its public key verifies its events. */
  DeviceRegistered: z.strictObject({
    deviceId: IdSchema,
    deviceType: z.enum(['booth', 'gate', 'server', 'mobile']),
    label: z.string().min(1).max(80),
    publicKeyHex: z.string().regex(/^[0-9a-f]{64}$/),
    status: z.enum(['active', 'suspended', 'retired']),
    registeredBy: IdSchema.optional(),
  }),
} as const;

export type EventType = keyof typeof PayloadSchemas;
export const EVENT_TYPES = Object.keys(PayloadSchemas) as EventType[];
export type EventPayload<T extends EventType> = z.infer<(typeof PayloadSchemas)[T]>;

export const EVENT_SCHEMA_VERSION = 1;

const envelopeShape = {
  id: IdSchema,
  v: z.literal(EVENT_SCHEMA_VERSION),
  orgId: IdSchema,
  lotId: IdSchema,
  deviceId: IdSchema,
  /** Per-device, gapless, starting at 1. A gap means an event was removed. */
  seq: z.int().min(1),
  /** Device clock, epoch ms. Ordering never relies on this alone (seq does). */
  ts: EpochMsSchema,
  /** Hash of the previous event from the same device (GENESIS_HASH for seq 1). */
  prevHash: HashHexSchema,
  hash: HashHexSchema,
  sig: SignatureSchema,
};

function envelopeFor<T extends EventType>(type: T) {
  return z.strictObject({ ...envelopeShape, type: z.literal(type), payload: PayloadSchemas[type] });
}

export const EventSchema = z.discriminatedUnion('type', [
  envelopeFor('PlateSighted'),
  envelopeFor('SessionOpened'),
  envelopeFor('SessionClosed'),
  envelopeFor('PaymentRecorded'),
  envelopeFor('SessionVoided'),
  envelopeFor('LostTicketResolved'),
  envelopeFor('PlateCorrected'),
  envelopeFor('ShiftOpened'),
  envelopeFor('ShiftClosed'),
  envelopeFor('DeviceHealth'),
  envelopeFor('TariffPublished'),
  envelopeFor('StaffChanged'),
  envelopeFor('DeviceRegistered'),
]);

export type ControlParkEvent = z.infer<typeof EventSchema>;
export type EventOf<T extends EventType> = Extract<ControlParkEvent, { type: T }>;
/** An event before hashing/signing. */
export type UnsignedEvent = Omit<ControlParkEvent, 'hash' | 'sig'>;
