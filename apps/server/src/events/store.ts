import {
  createEvent,
  verifyChain,
  verifyEvent,
  GENESIS_HEAD,
  type ChainHead,
  type ControlParkEvent,
  type DeviceIdentity,
  type EventOf,
  type EventPayload,
  type EventType,
} from '@controlpark/shared';
import type { Database } from '../db/database.ts';

export interface AppendOptions {
  /** Repeating a command with the same key returns the first event instead of writing a second one. */
  idempotencyKey?: string;
  /** Logical scope of the key, so two different commands can use the same client-supplied key. */
  scope?: string;
  ts?: number;
  id?: string;
}

export interface AppendResult<T extends EventType> {
  event: EventOf<T>;
  /** True when an earlier identical command produced this event and nothing new was written. */
  replayed: boolean;
}

interface EventRow {
  id: string;
  type: string;
  v: number;
  org_id: string;
  lot_id: string;
  device_id: string;
  seq: number;
  ts: number;
  prev_hash: string;
  hash: string;
  sig: string;
  payload: string;
}

export function rowToEvent(row: EventRow): ControlParkEvent {
  return {
    id: row.id,
    type: row.type,
    v: row.v,
    orgId: row.org_id,
    lotId: row.lot_id,
    deviceId: row.device_id,
    seq: row.seq,
    ts: row.ts,
    prevHash: row.prev_hash,
    hash: row.hash,
    sig: row.sig,
    payload: JSON.parse(row.payload) as unknown,
  } as ControlParkEvent;
}

export type EventListener = (event: ControlParkEvent) => void;

/**
 * Append-only, hash-chained event log for one device.
 *
 * Every append happens inside one SQLite transaction that (1) reads the chain head, (2) writes the
 * event, (3) writes the outbox row, (4) updates the projections and (5) records the idempotency key.
 * Nothing is derived outside that transaction, so a crash can only leave the database either fully
 * before or fully after an event — never with an event whose sequence counter was not advanced.
 */
export class EventStore {
  private readonly listeners = new Set<EventListener>();

  private readonly db: Database;
  private readonly identity: DeviceIdentity;
  /** Applied inside the append transaction; throwing here rolls the event back. */
  private readonly project: (db: Database, event: ControlParkEvent) => void;

  constructor(
    db: Database,
    identity: DeviceIdentity,
    project: (db: Database, event: ControlParkEvent) => void = () => {},
  ) {
    this.db = db;
    this.identity = identity;
    this.project = project;
  }

  onAppend(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  head(deviceId: string = this.identity.deviceId): ChainHead {
    const row = this.db
      .prepare('SELECT seq, hash FROM events WHERE device_id = ? ORDER BY seq DESC LIMIT 1')
      .get(deviceId) as { seq: number; hash: string } | undefined;
    return row ? { seq: row.seq, hash: row.hash } : GENESIS_HEAD;
  }

  append<T extends EventType>(
    type: T,
    payload: EventPayload<T>,
    options: AppendOptions = {},
  ): AppendResult<T> {
    const scope = options.scope ?? type;
    const result = this.db.transaction((): AppendResult<T> => {
      if (options.idempotencyKey !== undefined) {
        const seen = this.db
          .prepare('SELECT event_id FROM idempotency WHERE scope = ? AND key = ?')
          .get(scope, options.idempotencyKey) as { event_id: string | null } | undefined;
        if (seen?.event_id) {
          const existing = this.byId(seen.event_id);
          if (existing) return { event: existing as EventOf<T>, replayed: true };
        }
      }
      const { event } = createEvent(this.identity, this.head(), {
        type,
        payload,
        ...(options.ts === undefined ? {} : { ts: options.ts }),
        ...(options.id === undefined ? {} : { id: options.id }),
      });
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO events (id, type, v, org_id, lot_id, device_id, seq, ts, prev_hash, hash, sig, payload, received_at)
           VALUES (@id, @type, @v, @orgId, @lotId, @deviceId, @seq, @ts, @prevHash, @hash, @sig, @payload, @receivedAt)`,
        )
        .run({
          id: event.id,
          type: event.type,
          v: event.v,
          orgId: event.orgId,
          lotId: event.lotId,
          deviceId: event.deviceId,
          seq: event.seq,
          ts: event.ts,
          prevHash: event.prevHash,
          hash: event.hash,
          sig: event.sig,
          payload: JSON.stringify(event.payload),
          receivedAt: now,
        });
      this.db
        .prepare(
          `INSERT INTO outbox (event_id, seq, status, attempts, created_at, updated_at)
           VALUES (?, ?, 'pending', 0, ?, ?)`,
        )
        .run(event.id, event.seq, now, now);
      this.project(this.db, event);
      if (options.idempotencyKey !== undefined) {
        this.db
          .prepare(
            `INSERT INTO idempotency (scope, key, event_id, response, created_at) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(scope, options.idempotencyKey, event.id, JSON.stringify({ eventId: event.id }), now);
      }
      return { event: event as EventOf<T>, replayed: false };
    })();

    if (!result.replayed) {
      for (const listener of this.listeners) listener(result.event);
    }
    return result;
  }

  /**
   * The event a previous identical command produced, if any. Commands look this up *before* their
   * domain guards: a retry after a timeout must return the original outcome, not be rejected by a
   * rule ("this vehicle is already parked") that the first attempt itself created.
   */
  findByIdempotencyKey(scope: string, key: string): ControlParkEvent | undefined {
    const row = this.db
      .prepare('SELECT event_id FROM idempotency WHERE scope = ? AND key = ?')
      .get(scope, key) as { event_id: string | null } | undefined;
    return row?.event_id ? this.byId(row.event_id) : undefined;
  }

  byId(id: string): ControlParkEvent | undefined {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as
      EventRow | undefined;
    return row ? rowToEvent(row) : undefined;
  }

  /** Events in chain order. `afterSeq` streams only what a caller has not seen. */
  list(options: { afterSeq?: number; limit?: number; type?: EventType } = {}): ControlParkEvent[] {
    const clauses = ['seq > ?'];
    const params: unknown[] = [options.afterSeq ?? 0];
    if (options.type) {
      clauses.push('type = ?');
      params.push(options.type);
    }
    params.push(options.limit ?? 1000);
    const rows = this.db
      .prepare(`SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY seq LIMIT ?`)
      .all(...params) as EventRow[];
    return rows.map(rowToEvent);
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n;
  }

  /** Idempotency records for commands that do not produce an event (e.g. a no-op retry). */
  rememberCommand(scope: string, key: string, response: unknown): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO idempotency (scope, key, event_id, response, created_at) VALUES (?, ?, NULL, ?, ?)`,
      )
      .run(scope, key, JSON.stringify(response), Date.now());
  }

  recallCommand<T>(scope: string, key: string): T | undefined {
    const row = this.db
      .prepare('SELECT response FROM idempotency WHERE scope = ? AND key = ?')
      .get(scope, key) as { response: string } | undefined;
    return row ? (JSON.parse(row.response) as T) : undefined;
  }
}

export type IntegrityIssue = {
  index: number;
  seq: number | undefined;
  eventId: string | undefined;
  reason: string;
  detail?: string;
};

export interface IntegrityReport {
  ok: boolean;
  checked: number;
  head: ChainHead;
  issues: IntegrityIssue[];
}

/**
 * Walks the whole log: schema, hash, signature, sequence continuity and prevHash links.
 * Reports the first broken event rather than a bare boolean, because "the chain is broken" is
 * useless to an operator who has to decide what is still trustworthy.
 */
export function verifyStoredEvents(
  db: Database,
  device: { deviceId: string; publicKeyHex: string },
): IntegrityReport {
  const rows = db
    .prepare('SELECT * FROM events WHERE device_id = ? ORDER BY seq')
    .all(device.deviceId) as EventRow[];
  const batch = rows.map(rowToEvent);
  const check = verifyChain(batch, device);
  if (check.ok) return { ok: true, checked: batch.length, head: check.head, issues: [] };
  const broken = batch[check.index];
  return {
    ok: false,
    checked: check.events.length,
    head: check.head,
    issues: [
      {
        index: check.index,
        seq: broken?.seq,
        eventId: check.eventId,
        reason: check.reason,
        ...(check.detail === undefined ? {} : { detail: check.detail }),
      },
    ],
  };
}

export { verifyEvent };
