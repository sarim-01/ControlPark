import { createHash, randomBytes } from 'node:crypto';
import type { StaffRole } from '@controlpark/shared';
import type { Config } from './config.ts';
import { openDatabase, type Database } from './db/database.ts';
import { EventStore, verifyStoredEvents, type IntegrityReport } from './events/store.ts';
import { applyEvent } from './projections/index.ts';
import { SiteService, type Actor } from './domain/site-service.ts';
import { FileKeyProvider, type KeyProvider } from './keys.ts';
import {
  MemoryObservationSource,
  JsonlObservationSource,
  type ANPRObservationSource,
} from './anpr/source.ts';
import {
  EscPosTicketOutput,
  FallbackTicketOutput,
  PreviewTicketOutput,
  type TicketOutput,
} from './tickets/output.ts';
import { TcpEscPosTransport } from './tickets/tcp.ts';
import type { SyncWorker } from './sync/worker.ts';
import { DomainError } from './domain/errors.ts';

/** PIN hashing. scrypt would be better for a public service; a booth PIN is 4-6 digits behind a
 * physically controlled device, and the hash never leaves the site. Salt is per-site. */
export function hashPin(pin: string, salt: string): string {
  return createHash('sha256').update(`${salt}:${pin}`).digest('hex');
}

/**
 * Login tokens are stored hashed, never in the clear. The token is 24 random bytes, so there is
 * nothing to brute-force and no salt or work factor is needed — this is a lookup key, not a
 * password. What it buys is that a copied database file contains no usable session.
 */
function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * With no printer configured the booth simply shows the digital ticket. With one configured, the
 * printer is tried first and the preview catches it when the printer is unreachable — the slip is
 * byte-identical either way, so the gate never stops for hardware.
 */
export function buildTicketOutput(config: Config): TicketOutput {
  const preview = new PreviewTicketOutput();
  if (!config.printerHost) return preview;
  const transport = new TcpEscPosTransport({
    host: config.printerHost,
    port: config.printerPort,
  });
  return new FallbackTicketOutput(new EscPosTicketOutput(transport), preview);
}

export interface Session {
  token: string;
  staffId: string;
  role: StaffRole;
  name: string;
  shiftId?: string;
  expiresAt: number;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // one long shift

/**
 * Everything a running site needs, assembled once: database, event store, projections, domain
 * service, ANPR source, ticket output and booth login sessions.
 */
export class Site {
  readonly db: Database;
  readonly store: EventStore;
  readonly service: SiteService;
  readonly anpr: ANPRObservationSource;
  ticketOutput: TicketOutput;
  /**
   * The cloud sync worker, when this site has a cloud configured. Attached rather than constructed
   * here because a site is complete without one: syncing is something that happens *to* the outbox,
   * not something the parking domain depends on.
   */
  sync: SyncWorker | undefined;
  private readonly pinSalt: string;

  readonly config: Config;

  constructor(
    config: Config,
    options: {
      keys?: KeyProvider;
      anpr?: ANPRObservationSource;
      ticketOutput?: TicketOutput;
      pinSalt?: string;
    } = {},
  ) {
    this.config = config;
    this.db = openDatabase(config.databasePath);
    const keyProvider = options.keys ?? new FileKeyProvider(config.keyDir);
    const keys = keyProvider.deviceKeys(config.deviceId);
    this.store = new EventStore(
      this.db,
      {
        orgId: config.orgId,
        lotId: config.lotId,
        deviceId: config.deviceId,
        secretKeyHex: keys.secretKeyHex,
      },
      applyEvent,
    );
    this.service = new SiteService(this.db, this.store, {
      orgId: config.orgId,
      lotId: config.lotId,
      deviceId: config.deviceId,
      secretKeyHex: keys.secretKeyHex,
      publicKeyHex: keys.publicKeyHex,
      lotName: config.lotName,
      demo: config.demo,
    });
    this.anpr =
      options.anpr ??
      (config.anprOutbox
        ? new JsonlObservationSource(config.anprOutbox)
        : new MemoryObservationSource());
    this.ticketOutput = options.ticketOutput ?? buildTicketOutput(config);
    this.pinSalt = options.pinSalt ?? config.lotId;
  }

  /** Registers this device in its own log, so its public key is discoverable for ticket checks. */
  ensureDeviceRegistered(label = 'site-server'): void {
    const known = this.db
      .prepare('SELECT device_id FROM devices WHERE device_id = ?')
      .get(this.config.deviceId);
    if (known) return;
    this.service.registerDevice({
      deviceId: this.config.deviceId,
      deviceType: 'server',
      label,
      publicKeyHex: this.service.identity.publicKeyHex,
      status: 'active',
    });
  }

  /**
   * Connects the ANPR source. Observations become `PlateSighted` events keyed by the producer's id,
   * so a replayed file or a retried worker cannot create the same evidence twice.
   */
  async startAnpr(): Promise<void> {
    await this.anpr.start((observation) => {
      try {
        this.service.recordSighting(observation.payload, observation.sourceId);
      } catch (error) {
        this.reportHealth('anpr', this.anpr.name, 'degraded', (error as Error).message);
      }
    });
    const status = this.anpr.status();
    this.reportHealth(
      'anpr',
      this.anpr.name,
      status.status === 'ok' ? 'ok' : 'degraded',
      status.detail,
    );
  }

  reportHealth(
    component: 'camera' | 'anpr' | 'printer' | 'disk' | 'network' | 'clock' | 'sync',
    componentId: string,
    status: 'ok' | 'degraded' | 'down',
    detail?: string,
  ): void {
    const previous = this.db
      .prepare('SELECT status, detail FROM device_health WHERE component = ? AND component_id = ?')
      .get(component, componentId) as { status: string; detail: string | null } | undefined;
    if (previous?.status === status && (previous.detail ?? undefined) === detail) return; // only transitions
    this.service.reportHealth({
      component,
      componentId,
      status,
      ...(detail === undefined ? {} : { detail: detail.slice(0, 200) }),
    });
  }

  // ---- booth login --------------------------------------------------------------------------

  login(pin: string): Session {
    const staff = this.service.staffByPinHash(hashPin(pin, this.pinSalt));
    if (!staff) throw new DomainError('not_authorized', 'PIN not recognised');
    const token = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + SESSION_TTL_MS;
    this.db
      .prepare(
        `INSERT INTO booth_sessions (token_hash, staff_id, role, name, issued_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(tokenHash(token), staff.staff_id, staff.role, staff.name, Date.now(), expiresAt);
    this.pruneSessions();
    const open = this.service.openShiftFor(staff.staff_id);
    return {
      token,
      staffId: staff.staff_id,
      role: staff.role,
      name: staff.name,
      ...(open ? { shiftId: open.shift_id } : {}),
      expiresAt,
    };
  }

  /**
   * Looks the token up by its hash, which is both a single index hit and immune to the timing
   * attack a comparison loop would invite: an attacker learns nothing from how long a miss takes,
   * because the work is the same for every input.
   *
   * The shift is re-read on every call rather than cached in the token, so opening or closing a
   * shift takes effect immediately and a stale token cannot keep claiming an old one.
   */
  authenticate(token: string | undefined): Session | undefined {
    if (!token) return undefined;
    const row = this.db
      .prepare('SELECT * FROM booth_sessions WHERE token_hash = ?')
      .get(tokenHash(token)) as
      { staff_id: string; role: StaffRole; name: string; expires_at: number } | undefined;
    if (!row) return undefined;
    if (row.expires_at < Date.now()) {
      this.logout(token);
      return undefined;
    }
    // A staff member who has been deactivated cannot keep working on yesterday's token.
    const staff = this.service.staff(row.staff_id);
    if (!staff || !staff.active) {
      this.logout(token);
      return undefined;
    }
    const open = this.service.openShiftFor(row.staff_id);
    return {
      token,
      staffId: row.staff_id,
      role: staff.role,
      name: staff.name,
      ...(open ? { shiftId: open.shift_id } : {}),
      expiresAt: row.expires_at,
    };
  }

  logout(token: string): void {
    this.db.prepare('DELETE FROM booth_sessions WHERE token_hash = ?').run(tokenHash(token));
  }

  /** Drops expired logins. Cheap, and it keeps the table from growing over a pilot. */
  private pruneSessions(): void {
    this.db.prepare('DELETE FROM booth_sessions WHERE expires_at < ?').run(Date.now());
  }

  actor(session: Session): Actor {
    return {
      staffId: session.staffId,
      role: session.role,
      ...(session.shiftId === undefined ? {} : { shiftId: session.shiftId }),
    };
  }

  setStaffPin(
    actor: Actor,
    input: { staffId?: string; name: string; role: StaffRole; pin: string },
  ) {
    return this.service.upsertStaff(actor, {
      ...(input.staffId === undefined ? {} : { staffId: input.staffId }),
      name: input.name,
      role: input.role,
      active: true,
      pinHash: hashPin(input.pin, this.pinSalt),
    });
  }

  verifyEvents(): IntegrityReport {
    return verifyStoredEvents(this.db, {
      deviceId: this.config.deviceId,
      publicKeyHex: this.service.identity.publicKeyHex,
    });
  }

  async close(): Promise<void> {
    await this.anpr.stop();
    this.db.close();
  }
}
