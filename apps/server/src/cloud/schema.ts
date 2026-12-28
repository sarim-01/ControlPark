/**
 * Cloud schema (PostgreSQL).
 *
 * The cloud holds evidence gathered from sites it does not control. Three properties follow from
 * that, and the schema enforces all three rather than leaving them to application code:
 *
 *  1. **Events are immutable.** Triggers reject UPDATE and DELETE outright, exactly as the site's
 *     SQLite does. A correction is a new event from the site, never an edit here.
 *  2. **A device occupies one sequence position exactly once.** `UNIQUE (device_id, seq)` is what
 *     makes a retry after a lost acknowledgement harmless, and what turns a fork attempt — two
 *     different events claiming the same position — into a constraint violation the ingest can name.
 *  3. **A device belongs to exactly one site.** Ownership lives in `devices`, so an event claiming a
 *     lot its device is not registered to is refused by the cloud's own records, not by the site's
 *     good behaviour.
 *
 * There is deliberately no "verified" or "linked" column on an event. Chain position is derived
 * from `device_watermarks.contiguous_seq` — an event is chain-verified exactly when its sequence
 * number is at or below it. Storing that as a flag would mean updating event rows, and an events
 * table that permits UPDATE for any reason is one that has to be argued about later. It permits
 * none.
 *
 * Note on immutability: the triggers stop the application. They do not stop the table's *owner*
 * from dropping them, and PostgreSQL gives an owner no way to tie its own hands. Running the ingest
 * as a least-privilege role holding only INSERT and SELECT is the real control, and it belongs with
 * Phase 7's provisioning work alongside backups and restore drills.
 */
export interface CloudMigration {
  version: number;
  name: string;
  up: string;
}

export const CLOUD_MIGRATIONS: readonly CloudMigration[] = [
  {
    version: 1,
    name: 'sites-devices-events',
    up: `
      CREATE TABLE sites (
        lot_id        UUID PRIMARY KEY,
        org_id        UUID NOT NULL,
        name          TEXT NOT NULL,
        registered_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      -- Device ownership. The cloud verifies signatures against public_key and nothing else; the
      -- secret half never leaves the site box.
      CREATE TABLE devices (
        device_id     UUID PRIMARY KEY,
        org_id        UUID NOT NULL,
        lot_id        UUID NOT NULL REFERENCES sites (lot_id),
        public_key    TEXT NOT NULL CHECK (public_key ~ '^[0-9a-f]{64}$'),
        label         TEXT NOT NULL DEFAULT '',
        status        TEXT NOT NULL DEFAULT 'active'
                      CHECK (status IN ('active', 'suspended', 'revoked')),
        registered_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX devices_lot ON devices (lot_id);

      CREATE TABLE events (
        event_id    UUID PRIMARY KEY,
        org_id      UUID NOT NULL,
        lot_id      UUID NOT NULL,
        device_id   UUID NOT NULL REFERENCES devices (device_id),
        seq         BIGINT NOT NULL CHECK (seq > 0),
        type        TEXT NOT NULL,
        v           INTEGER NOT NULL,
        -- The site's clock, in epoch milliseconds. Kept exactly as signed: it is inside the hash.
        ts          BIGINT NOT NULL,
        prev_hash   CHAR(64) NOT NULL,
        hash        CHAR(64) NOT NULL UNIQUE,
        sig         TEXT NOT NULL,
        payload     JSONB NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (device_id, seq)
      );
      CREATE INDEX events_lot_ts ON events (lot_id, ts);
      CREATE INDEX events_type_ts ON events (type, ts);

      CREATE FUNCTION events_are_append_only() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'cloud events are append-only: a correction is a new event from the site';
      END;
      $$ LANGUAGE plpgsql;

      CREATE TRIGGER events_no_update BEFORE UPDATE ON events
        FOR EACH ROW EXECUTE FUNCTION events_are_append_only();
      CREATE TRIGGER events_no_delete BEFORE DELETE ON events
        FOR EACH ROW EXECUTE FUNCTION events_are_append_only();

      -- How far this device's chain has been verified.
      --
      -- "contiguous_seq" is the honest number: an unbroken, individually verified, hash-linked run
      -- from the device's first event up to here. "highest_seq" is the furthest event held, which
      -- may be beyond the contiguous run when events arrived out of order. The difference between
      -- the two separates "the site has not sent it yet" from "the site sent something later, so
      -- this one is genuinely missing" — which is what offline-first operation turns on.
      --
      -- Derived: rebuildable at any time by walking "events", and "site:cloud-reconcile" does.
      CREATE TABLE device_watermarks (
        device_id       UUID PRIMARY KEY REFERENCES devices (device_id),
        contiguous_seq  BIGINT NOT NULL DEFAULT 0,
        contiguous_hash CHAR(64) NOT NULL DEFAULT repeat('0', 64),
        highest_seq     BIGINT NOT NULL DEFAULT 0,
        updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
      );

      -- Everything the cloud refused, kept exactly as it arrived.
      --
      -- Rejected evidence is still evidence. A forged signature or a forked sequence is the single
      -- most interesting thing this system can record, and discarding it would destroy the proof
      -- that it happened. Nothing here is ever rewritten into a valid event.
      CREATE TABLE quarantine (
        id          BIGSERIAL PRIMARY KEY,
        event_id    TEXT,
        device_id   TEXT,
        lot_id      TEXT,
        seq         BIGINT,
        reason      TEXT NOT NULL,
        detail      TEXT,
        raw         JSONB NOT NULL,
        batch_id    UUID,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX quarantine_device ON quarantine (device_id, received_at);
      CREATE INDEX quarantine_reason ON quarantine (reason);

      -- One row per batch, so throughput and failure rates are measurable after the fact.
      CREATE TABLE ingest_batches (
        batch_id         UUID PRIMARY KEY,
        device_id        TEXT,
        events           INTEGER NOT NULL,
        accepted         INTEGER NOT NULL,
        already_received INTEGER NOT NULL,
        rejected         INTEGER NOT NULL,
        duration_ms      INTEGER NOT NULL,
        received_at      TIMESTAMPTZ NOT NULL DEFAULT now()
      );
      CREATE INDEX ingest_batches_received ON ingest_batches (received_at);
    `,
  },
];

export const CLOUD_SCHEMA_VERSION = CLOUD_MIGRATIONS[CLOUD_MIGRATIONS.length - 1]!.version;
