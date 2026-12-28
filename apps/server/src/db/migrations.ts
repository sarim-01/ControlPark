import type { Database } from 'better-sqlite3';

/**
 * Versioned schema. Each migration runs once, inside a transaction, and `schema_version` records
 * where the database is. A fresh file and an existing one take the same path, so there is never a
 * hand-written SQL step on a site box.
 *
 * Two rules the schema itself enforces, because application code is not a safe place for them:
 *  - `events` is append-only: triggers reject UPDATE and DELETE. Corrections are new events.
 *  - `(device_id, seq)` is unique, so two writers cannot both claim the same sequence number.
 */
export interface Migration {
  version: number;
  name: string;
  up: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'event-store-and-projections',
    up: `
      CREATE TABLE events (
        id          TEXT PRIMARY KEY,
        type        TEXT NOT NULL,
        v           INTEGER NOT NULL,
        org_id      TEXT NOT NULL,
        lot_id      TEXT NOT NULL,
        device_id   TEXT NOT NULL,
        seq         INTEGER NOT NULL,
        ts          INTEGER NOT NULL,
        prev_hash   TEXT NOT NULL,
        hash        TEXT NOT NULL UNIQUE,
        sig         TEXT NOT NULL,
        payload     TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        UNIQUE (device_id, seq)
      ) STRICT;
      CREATE INDEX events_type_ts ON events (type, ts);
      CREATE INDEX events_device_seq ON events (device_id, seq);

      CREATE TRIGGER events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'events are append-only: use a correcting event'); END;
      CREATE TRIGGER events_no_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'events are append-only: use a correcting event'); END;

      -- Durable hand-off to the cloud (Phase 5). Rows are written in the same transaction as the
      -- event, so an event can never exist without its outbox entry.
      CREATE TABLE outbox (
        event_id     TEXT PRIMARY KEY REFERENCES events (id),
        seq          INTEGER NOT NULL,
        status       TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'acked')),
        attempts     INTEGER NOT NULL DEFAULT 0,
        last_error   TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX outbox_status_seq ON outbox (status, seq);

      -- Retry protection for booth commands: the same key always returns the first result.
      CREATE TABLE idempotency (
        key        TEXT NOT NULL,
        scope      TEXT NOT NULL,
        event_id   TEXT,
        response   TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (scope, key)
      ) STRICT;

      -- ---- projections (derived; rebuildable from events) ----
      CREATE TABLE projection_state (
        name      TEXT PRIMARY KEY,
        last_seq  INTEGER NOT NULL,
        rebuilt_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE sessions (
        session_id      TEXT PRIMARY KEY,
        plate           TEXT NOT NULL,
        plate_source    TEXT NOT NULL,
        vehicle_type    TEXT NOT NULL,
        status          TEXT NOT NULL CHECK (status IN ('open', 'closed', 'voided')),
        gate_in         TEXT NOT NULL,
        gate_out        TEXT,
        entry_ts        INTEGER NOT NULL,
        exit_ts         INTEGER,
        tariff_id       TEXT NOT NULL,
        tariff_version  INTEGER NOT NULL,
        fee_pkr         INTEGER,
        duration_minutes INTEGER,
        exit_method     TEXT,
        paid_pkr        INTEGER NOT NULL DEFAULT 0,
        shift_id        TEXT NOT NULL,
        staff_id        TEXT NOT NULL,
        opened_event    TEXT NOT NULL,
        closed_event    TEXT,
        lost_ticket     INTEGER NOT NULL DEFAULT 0,
        void_reason     TEXT
      ) STRICT;
      CREATE INDEX sessions_plate_status ON sessions (plate, status);
      CREATE INDEX sessions_status_entry ON sessions (status, entry_ts);

      -- What the camera saw but no one has confirmed yet.
      CREATE TABLE pending_entries (
        sighting_id  TEXT PRIMARY KEY,
        plate        TEXT,
        plate_raw    TEXT NOT NULL,
        confidence   INTEGER NOT NULL,
        vehicle_type TEXT,
        gate_id      TEXT NOT NULL,
        camera_id    TEXT NOT NULL,
        direction    TEXT NOT NULL,
        image_ref    TEXT,
        seen_at      INTEGER NOT NULL,
        status       TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'dismissed', 'exit')),
        session_id   TEXT
      ) STRICT;
      CREATE INDEX pending_direction_status ON pending_entries (direction, status, seen_at);
      CREATE INDEX pending_plate ON pending_entries (plate, status);

      CREATE TABLE payments (
        payment_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        amount_pkr INTEGER NOT NULL,
        method     TEXT NOT NULL,
        reference  TEXT,
        staff_id   TEXT NOT NULL,
        shift_id   TEXT NOT NULL,
        paid_at    INTEGER NOT NULL,
        event_id   TEXT NOT NULL
      ) STRICT;
      CREATE INDEX payments_session ON payments (session_id);
      CREATE INDEX payments_shift ON payments (shift_id);

      CREATE TABLE shifts (
        shift_id          TEXT PRIMARY KEY,
        staff_id          TEXT NOT NULL,
        gate_id           TEXT,
        status            TEXT NOT NULL CHECK (status IN ('open', 'closed')),
        opened_at         INTEGER NOT NULL,
        closed_at         INTEGER,
        opening_float_pkr INTEGER NOT NULL,
        expected_cash_pkr INTEGER,
        counted_cash_pkr  INTEGER,
        variance_pkr      INTEGER,
        supervisor_id     TEXT
      ) STRICT;
      CREATE INDEX shifts_status ON shifts (status, opened_at);

      CREATE TABLE staff (
        staff_id  TEXT PRIMARY KEY,
        name      TEXT NOT NULL,
        role      TEXT NOT NULL,
        active    INTEGER NOT NULL,
        pin_hash  TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE devices (
        device_id     TEXT PRIMARY KEY,
        device_type   TEXT NOT NULL,
        label         TEXT NOT NULL,
        public_key    TEXT NOT NULL,
        status        TEXT NOT NULL,
        registered_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE tariffs (
        tariff_id      TEXT NOT NULL,
        version        INTEGER NOT NULL,
        name           TEXT NOT NULL,
        tariff_json    TEXT NOT NULL,
        effective_from INTEGER NOT NULL,
        published_at   INTEGER NOT NULL,
        PRIMARY KEY (tariff_id, version)
      ) STRICT;
      CREATE INDEX tariffs_effective ON tariffs (effective_from);

      CREATE TABLE device_health (
        component    TEXT NOT NULL,
        component_id TEXT NOT NULL,
        status       TEXT NOT NULL,
        detail       TEXT,
        reported_at  INTEGER NOT NULL,
        PRIMARY KEY (component, component_id)
      ) STRICT;

      -- Corrections are events; this projection just makes the latest one queryable.
      CREATE TABLE plate_corrections (
        event_id    TEXT PRIMARY KEY,
        sighting_id TEXT,
        session_id  TEXT,
        from_plate  TEXT NOT NULL,
        to_plate    TEXT NOT NULL,
        staff_id    TEXT NOT NULL,
        corrected_at INTEGER NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 2,
    name: 'booth-sessions',
    up: `
      -- Who is currently signed in at a booth.
      --
      -- Deliberately NOT an event and NOT a projection: who is holding a login token right now is
      -- operational state, not a business fact, and it must not appear in the audit log or survive
      -- a projection rebuild. It lives in the database only so that restarting the site server —
      -- for an update, after a power blip — does not throw an attendant back to the PIN pad in the
      -- middle of a rush.
      --
      -- The token itself is never stored. The row is keyed by its SHA-256, so a stolen database
      -- file yields no usable session, and the lookup is an index hit rather than a scan.
      CREATE TABLE booth_sessions (
        token_hash TEXT PRIMARY KEY,
        staff_id   TEXT NOT NULL,
        role       TEXT NOT NULL,
        name       TEXT NOT NULL,
        issued_at  INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX booth_sessions_expiry ON booth_sessions (expires_at);
    `,
  },
  {
    version: 3,
    name: 'outbox-delivery-states',
    up: `
      -- The outbox gains two terminal states it did not have when nothing consumed it.
      --
      -- 'rejected' is the important one. An event the cloud refuses for a cryptographic reason —
      -- a bad signature, a forked sequence — will be refused identically forever, and a worker that
      -- keeps retrying it is a worker that never surfaces the problem. It stops, records why, and
      -- the reconciliation report is where a human finds out.
      --
      -- SQLite cannot alter a CHECK constraint, so the table is rebuilt. It carries no data worth
      -- losing beyond delivery state, and the events it points at are untouched.
      CREATE TABLE outbox_v3 (
        event_id     TEXT PRIMARY KEY REFERENCES events (id),
        seq          INTEGER NOT NULL,
        status       TEXT NOT NULL
                     CHECK (status IN ('pending', 'sent', 'acked', 'rejected')),
        attempts     INTEGER NOT NULL DEFAULT 0,
        last_error   TEXT,
        /** Machine-readable rejection from the cloud, for the ones that will never be accepted. */
        reject_reason TEXT,
        /** When the worker may next try. Lets backoff survive a restart. */
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        delivered_at INTEGER,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      ) STRICT;

      INSERT INTO outbox_v3
        (event_id, seq, status, attempts, last_error, reject_reason, next_attempt_at, delivered_at, created_at, updated_at)
      SELECT event_id, seq, status, attempts, last_error, NULL, 0,
             CASE WHEN status = 'acked' THEN updated_at ELSE NULL END,
             created_at, updated_at
      FROM outbox;

      DROP TABLE outbox;
      ALTER TABLE outbox_v3 RENAME TO outbox;
      CREATE INDEX outbox_status_seq ON outbox (status, seq);
      CREATE INDEX outbox_ready ON outbox (next_attempt_at) WHERE status IN ('pending', 'sent');
    `,
  },
];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

/** Applies every migration the database has not seen yet. Safe to call on every start. */
export function migrate(db: Database): { from: number; to: number; applied: number[] } {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  ) STRICT;`);
  const current =
    (db.prepare('SELECT MAX(version) AS v FROM schema_version').get() as { v: number | null }).v ??
    0;
  const applied: number[] = [];
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      db.exec(migration.up);
      db.prepare('INSERT INTO schema_version (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        Date.now(),
      );
    })();
    applied.push(migration.version);
  }
  return { from: current, to: SCHEMA_VERSION, applied };
}
