import pg from 'pg';
import { CLOUD_MIGRATIONS, CLOUD_SCHEMA_VERSION } from './schema.ts';

const { Pool } = pg;
export type CloudPool = pg.Pool;
export type CloudClient = pg.PoolClient;

/**
 * PostgreSQL BIGINT arrives as a string by default, because it can exceed what a JS number holds
 * safely. Sequence numbers and epoch-millisecond timestamps are both comfortably inside 2^53, so
 * parsing them as numbers is correct here and saves every caller a conversion. (A sequence would
 * have to reach nine quadrillion for this to matter; at one event per millisecond that is 285,000
 * years.)
 */
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => Number(value));

export function createPool(connectionString: string, max = 8): CloudPool {
  return new Pool({
    connectionString,
    max,
    // A local Postgres on the same laptop: fail fast rather than hanging the ingest on a dead socket.
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
}

/** Applies every migration the database has not seen yet. Safe to call on every start. */
export async function migrateCloud(
  pool: CloudPool,
): Promise<{ from: number; to: number; applied: number[] }> {
  const client = await pool.connect();
  try {
    await client.query(`CREATE TABLE IF NOT EXISTS cloud_schema_version (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    const current = await client.query<{ v: number | null }>(
      'SELECT MAX(version) AS v FROM cloud_schema_version',
    );
    const from = current.rows[0]?.v ?? 0;
    const applied: number[] = [];
    for (const migration of CLOUD_MIGRATIONS) {
      if (migration.version <= from) continue;
      await client.query('BEGIN');
      try {
        await client.query(migration.up);
        await client.query('INSERT INTO cloud_schema_version (version, name) VALUES ($1, $2)', [
          migration.version,
          migration.name,
        ]);
        await client.query('COMMIT');
        applied.push(migration.version);
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
    return { from, to: CLOUD_SCHEMA_VERSION, applied };
  } finally {
    client.release();
  }
}

/** Runs `work` inside a transaction, rolling back on any throw. */
export async function transact<T>(
  pool: CloudPool,
  work: (client: CloudClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* the connection is already broken; the original error is the interesting one */
    }
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Empties every table without dropping the schema. Tests only — it deletes from `events`, which the
 * append-only trigger forbids, so it disables the trigger for the duration. That is exactly the
 * hole described in schema.ts, demonstrated here on purpose: the guarantee is only as strong as the
 * role, which is why production must not run as the owner.
 */
export async function truncateCloud(pool: CloudPool): Promise<void> {
  await pool.query(`
    ALTER TABLE events DISABLE TRIGGER events_no_update;
    ALTER TABLE events DISABLE TRIGGER events_no_delete;
    TRUNCATE events, quarantine, ingest_batches, device_watermarks, devices, sites RESTART IDENTITY CASCADE;
    ALTER TABLE events ENABLE TRIGGER events_no_update;
    ALTER TABLE events ENABLE TRIGGER events_no_delete;
  `);
}
