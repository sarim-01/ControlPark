import { z } from 'zod';

export const VEHICLE_TYPES = ['car', 'motorcycle', 'rickshaw', 'van', 'heavy'] as const;
export type VehicleType = (typeof VEHICLE_TYPES)[number];
export const VehicleTypeSchema = z.enum(VEHICLE_TYPES);

export const STAFF_ROLES = ['attendant', 'supervisor', 'owner', 'admin'] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];
export const StaffRoleSchema = z.enum(STAFF_ROLES);

export const PAYMENT_METHODS = ['cash', 'raast', 'exempt'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const PaymentMethodSchema = z.enum(PAYMENT_METHODS);

/** Where the plate on a session came from. `manual` entries are flagged in leakage reports. */
export const PLATE_SOURCES = ['camera', 'corrected', 'manual'] as const;
export type PlateSource = (typeof PLATE_SOURCES)[number];
export const PlateSourceSchema = z.enum(PLATE_SOURCES);

/** How a vehicle was matched at exit. */
export const EXIT_METHODS = ['ticket', 'plate', 'lost'] as const;
export type ExitMethod = (typeof EXIT_METHODS)[number];
export const ExitMethodSchema = z.enum(EXIT_METHODS);

export const GATE_DIRECTIONS = ['in', 'out'] as const;
export type GateDirection = (typeof GATE_DIRECTIONS)[number];
export const GateDirectionSchema = z.enum(GATE_DIRECTIONS);

export const HEALTH_COMPONENTS = [
  'camera',
  'anpr',
  'printer',
  'disk',
  'network',
  'clock',
  'sync',
] as const;
export type HealthComponent = (typeof HEALTH_COMPONENTS)[number];
export const HealthComponentSchema = z.enum(HEALTH_COMPONENTS);

export const HEALTH_STATUSES = ['ok', 'degraded', 'down'] as const;
export type HealthStatus = (typeof HEALTH_STATUSES)[number];
export const HealthStatusSchema = z.enum(HEALTH_STATUSES);

/** Integer Pakistani rupees. Parking fees are whole rupees; never use floats for money. */
export const PkrSchema = z.int().min(0).max(10_000_000);
/** Signed rupee amount (e.g. shift cash variance). */
export const SignedPkrSchema = z.int().min(-10_000_000).max(10_000_000);
/** Confidence in permille (0–1000) so it stays an integer in canonical JSON. */
export const PermilleSchema = z.int().min(0).max(1000);
export const EpochMsSchema = z.int().min(0);
export const IdSchema = z.uuid();
export const HashHexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'expected 64 lowercase hex chars');
export const SignatureSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{86}$/, 'expected 86-char base64url signature');
/** Normalized plate, e.g. `MNA-1234` (see plate.ts). */
export const PlateSchema = z.string().regex(/^[A-Z]{1,4}-[0-9]{1,4}$/, 'expected normalized plate');
