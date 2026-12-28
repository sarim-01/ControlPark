import { signBytes, sha256Hex, verifyBytes } from './crypto.ts';
import { VEHICLE_TYPES, type VehicleType } from './domain.ts';
import { base64UrlToBytes, bytesToBase64Url, hexToBytes, utf8ToBytes } from './encoding.ts';

/**
 * Signed parking ticket carried in the slip's QR code. Verifiable offline at any gate of the lot.
 *
 * Wire format (dot-separated, ~180 chars, fits a small QR):
 *   CP1.<lotId>.<sessionId>.<plate>.<vehicleCode>.<entryTs base36>.<deviceId>.<signature>
 * UUIDs are packed as 22-char base64url. The signature (Ed25519, base64url) covers every
 * character before the final dot.
 */
export const TICKET_PREFIX = 'CP1';

export interface TicketData {
  lotId: string;
  sessionId: string;
  plate: string;
  vehicleType: VehicleType;
  entryTs: number;
  deviceId: string;
}

const VEHICLE_CODES: Record<VehicleType, string> = {
  car: 'C',
  motorcycle: 'M',
  rickshaw: 'R',
  van: 'V',
  heavy: 'H',
};
const CODE_TO_VEHICLE = new Map(VEHICLE_TYPES.map((t) => [VEHICLE_CODES[t], t]));

export class TicketFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TicketFormatError';
  }
}

export function packUuid(uuid: string): string {
  const hex = uuid.replaceAll('-', '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new TicketFormatError(`not a uuid: ${uuid}`);
  return bytesToBase64Url(hexToBytes(hex.toLowerCase()));
}

export function unpackUuid(packed: string): string {
  if (!/^[A-Za-z0-9_-]{22}$/.test(packed)) throw new TicketFormatError('bad packed uuid');
  const bytes = base64UrlToBytes(packed);
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function signedPart(data: TicketData): string {
  if (!/^[A-Z]{1,4}-[0-9]{1,4}$/.test(data.plate))
    throw new TicketFormatError('plate must be normalized');
  if (!Number.isSafeInteger(data.entryTs) || data.entryTs < 0)
    throw new TicketFormatError('bad entryTs');
  return [
    TICKET_PREFIX,
    packUuid(data.lotId),
    packUuid(data.sessionId),
    data.plate,
    VEHICLE_CODES[data.vehicleType],
    data.entryTs.toString(36),
    packUuid(data.deviceId),
  ].join('.');
}

/** Encodes and signs a ticket. Ed25519 is deterministic, so the same data always yields the same code. */
export function encodeTicket(data: TicketData, secretKeyHex: string): string {
  const body = signedPart(data);
  return `${body}.${signBytes(utf8ToBytes(body), secretKeyHex)}`;
}

export interface DecodedTicket {
  data: TicketData;
  body: string;
  signature: string;
}

export function decodeTicket(code: string): DecodedTicket {
  const trimmed = code.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 8 || parts[0] !== TICKET_PREFIX)
    throw new TicketFormatError('not a ControlPark ticket');
  const [, lot, session, plate, vehicleCode, entry, device, signature] = parts as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const vehicleType = CODE_TO_VEHICLE.get(vehicleCode);
  if (!vehicleType) throw new TicketFormatError('bad vehicle code');
  if (!/^[0-9a-z]{1,12}$/.test(entry)) throw new TicketFormatError('bad entry time');
  const data: TicketData = {
    lotId: unpackUuid(lot),
    sessionId: unpackUuid(session),
    plate,
    vehicleType,
    entryTs: Number.parseInt(entry, 36),
    deviceId: unpackUuid(device),
  };
  const body = trimmed.slice(0, trimmed.lastIndexOf('.'));
  if (signedPart(data) !== body) throw new TicketFormatError('non-canonical ticket');
  return { data, body, signature };
}

export type TicketVerification =
  | { ok: true; data: TicketData }
  | {
      ok: false;
      reason: 'malformed' | 'wrong_lot' | 'unknown_device' | 'bad_signature';
      detail?: string;
    };

/**
 * Verifies a scanned ticket offline. `publicKeyFor` returns the registered key of the issuing
 * device (site devices keep all public keys of their lot). Single-use is enforced by the caller
 * against session state.
 */
export function verifyTicket(
  code: string,
  expectedLotId: string,
  publicKeyFor: (deviceId: string) => string | undefined,
): TicketVerification {
  let decoded: DecodedTicket;
  try {
    decoded = decodeTicket(code);
  } catch (error) {
    return { ok: false, reason: 'malformed', detail: (error as Error).message };
  }
  if (decoded.data.lotId !== expectedLotId) return { ok: false, reason: 'wrong_lot' };
  const publicKey = publicKeyFor(decoded.data.deviceId);
  if (!publicKey) return { ok: false, reason: 'unknown_device' };
  if (!verifyBytes(utf8ToBytes(decoded.body), decoded.signature, publicKey)) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true, data: decoded.data };
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** Short human-readable serial printed on the slip (8 chars, Crockford base32, no I/L/O/U). */
export function ticketSerial(sessionId: string): string {
  const digest = hexToBytes(sha256Hex(sessionId));
  let bits = 0n;
  for (let i = 0; i < 5; i++) bits = (bits << 8n) | BigInt(digest[i]!);
  let out = '';
  for (let i = 7; i >= 0; i--) out += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)]!;
  return out;
}
