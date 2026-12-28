import {
  GENESIS_HASH,
  computeEventHash,
  verifyEvent,
  type ControlParkEvent,
  type SyncBatch,
  type SyncRejection,
  type SyncResponse,
  type SyncResult,
  type SyncWatermark,
} from '@controlpark/shared';
import { transact, type CloudClient, type CloudPool } from './db.ts';

/**
 * Cloud ingest: the point where a site stops being trusted.
 *
 * Every event is re-verified here from scratch, against the device's public key and the cloud's own
 * device registry. Nothing is believed because a site sent it. A site whose SQLite file has been
 * edited can produce rows that look perfect to itself; it cannot produce a signature for a key it
 * does not hold, and it cannot make this endpoint accept an event that claims a lot its device is
 * not registered to.
 *
 * The order of checks matters and is not arbitrary:
 *
 *   1. device registered and active   — without a public key there is nothing to verify against
 *   2. schema, hash, signature        — is this event internally sound and authentic?
 *   3. device / site / org ownership  — is this device allowed to say this?
 *   4. duplicate or fork              — have we already got something at this position?
 *   5. chain linkage                  — does it follow from what we already hold?
 *
 * Steps 2 and 3 come before any database write, so a forged event never touches `events`. Step 4
 * relies on `UNIQUE (device_id, seq)` rather than a prior SELECT, because two concurrent retries of
 * the same batch must not both decide they are the first.
 */

interface DeviceRow {
  device_id: string;
  org_id: string;
  lot_id: string;
  public_key: string;
  status: string;
}

interface WatermarkRow {
  contiguous_seq: number;
  contiguous_hash: string;
  highest_seq: number;
}

export interface IngestOptions {
  /** Overrides `now()` in the batch audit row. Tests only. */
  now?: () => number;
}

export async function ingestBatch(
  pool: CloudPool,
  batch: SyncBatch,
  options: IngestOptions = {},
): Promise<SyncResponse> {
  const started = performance.now();
  const now = options.now ?? Date.now;

  const response = await transact(pool, async (client) => {
    const device = await loadDevice(client, batch.deviceId);

    // No registered device means no public key, and no public key means every event in this batch
    // is unverifiable. They are quarantined rather than dropped: an unknown device sending
    // well-formed traffic is something an operator should be able to look at.
    if (!device || device.status !== 'active') {
      const reason: SyncRejection = !device ? 'unknown_device' : 'device_not_active';
      const detail = !device
        ? `device ${batch.deviceId} is not registered with this cloud`
        : `device ${batch.deviceId} is ${device.status}`;
      const results: SyncResult[] = [];
      for (const raw of batch.events) {
        await quarantine(client, batch.batchId, raw, reason, detail);
        results.push({ eventId: raw.id, seq: raw.seq, outcome: 'rejected', reason, detail });
      }
      return {
        results,
        watermark: emptyWatermark(batch.deviceId),
      };
    }

    const mark = await loadWatermark(client, device.device_id);
    let contiguousSeq = mark.contiguous_seq;
    let contiguousHash = mark.contiguous_hash;
    let highestSeq = mark.highest_seq;

    const results: SyncResult[] = [];
    for (const raw of batch.events) {
      const verdict = await ingestOne(client, batch.batchId, device, raw, {
        contiguousSeq,
        contiguousHash,
      });
      results.push(verdict.result);
      if (verdict.stored) {
        highestSeq = Math.max(highestSeq, raw.seq);
        if (verdict.extendsChain) {
          contiguousSeq = raw.seq;
          contiguousHash = raw.hash;
        }
      }
    }

    // Events that arrived early are now linkable: walk forward from the contiguous head and absorb
    // everything already stored that continues the chain. This is what closes a gap once the
    // missing event finally turns up, without needing to touch a single stored row.
    const advanced = await advanceChain(client, device.device_id, contiguousSeq, contiguousHash);
    contiguousSeq = advanced.seq;
    contiguousHash = advanced.hash;

    await client.query(
      `INSERT INTO device_watermarks (device_id, contiguous_seq, contiguous_hash, highest_seq, updated_at)
       VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (device_id) DO UPDATE SET contiguous_seq = EXCLUDED.contiguous_seq,
         contiguous_hash = EXCLUDED.contiguous_hash,
         highest_seq = GREATEST(device_watermarks.highest_seq, EXCLUDED.highest_seq),
         updated_at = now()`,
      [device.device_id, contiguousSeq, contiguousHash, highestSeq],
    );

    const gaps = await findGaps(client, device.device_id, contiguousSeq, highestSeq);
    return {
      results,
      watermark: {
        deviceId: device.device_id,
        contiguousSeq,
        contiguousHash,
        highestSeq,
        gaps,
      } satisfies SyncWatermark,
    };
  });

  const durationMs = performance.now() - started;
  const accepted = response.results.filter((row) => row.outcome === 'accepted').length;
  const alreadyReceived = response.results.filter(
    (row) => row.outcome === 'already_received',
  ).length;
  const rejected = response.results.filter((row) => row.outcome === 'rejected').length;

  // The audit row is written outside the ingest transaction on purpose: it is a record of what this
  // endpoint did, and it must survive even when the batch that produced it was rolled back.
  await pool
    .query(
      `INSERT INTO ingest_batches
         (batch_id, device_id, events, accepted, already_received, rejected, duration_ms, received_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, to_timestamp($8 / 1000.0))
       ON CONFLICT (batch_id) DO NOTHING`,
      [
        batch.batchId,
        batch.deviceId,
        batch.events.length,
        accepted,
        alreadyReceived,
        rejected,
        Math.round(durationMs),
        now(),
      ],
    )
    .catch(() => undefined);

  return {
    batchId: batch.batchId,
    results: response.results,
    accepted,
    alreadyReceived,
    rejected,
    watermark: response.watermark,
    durationMs: Number(durationMs.toFixed(2)),
  };
}

interface OneVerdict {
  result: SyncResult;
  stored: boolean;
  extendsChain: boolean;
}

async function ingestOne(
  client: CloudClient,
  batchId: string,
  device: DeviceRow,
  raw: ControlParkEvent,
  head: { contiguousSeq: number; contiguousHash: string },
): Promise<OneVerdict> {
  const reject = async (reason: SyncRejection, detail?: string): Promise<OneVerdict> => {
    await quarantine(client, batchId, raw, reason, detail);
    return {
      result: {
        eventId: raw.id,
        seq: raw.seq,
        outcome: 'rejected',
        reason,
        ...(detail === undefined ? {} : { detail }),
      },
      stored: false,
      extendsChain: false,
    };
  };

  // ── 2. schema, hash, signature ────────────────────────────────────────────────────────────
  const check = verifyEvent(raw, device.public_key);
  if (!check.ok) return reject(check.reason, check.detail);
  const event = check.event;

  // ── 3. ownership ──────────────────────────────────────────────────────────────────────────
  // The signature proves the event came from the holder of this device's key. These checks prove
  // the device is saying something it is entitled to say. Both are needed: a real device with a
  // real key must still not be able to file events against a lot that is not its own.
  if (event.deviceId !== device.device_id) {
    return reject(
      'device_mismatch',
      `batch claims ${device.device_id}, event says ${event.deviceId}`,
    );
  }
  if (event.lotId !== device.lot_id) {
    return reject(
      'site_mismatch',
      `device belongs to lot ${device.lot_id}, event claims ${event.lotId}`,
    );
  }
  if (event.orgId !== device.org_id) {
    return reject(
      'org_mismatch',
      `device belongs to org ${device.org_id}, event claims ${event.orgId}`,
    );
  }

  // ── 5. chain linkage, decided before writing ──────────────────────────────────────────────
  // An event that continues the verified chain must link to it exactly. One that sits further out
  // is stored unlinked — that is what makes a gap visible later instead of silently swallowed.
  const extendsChain = event.seq === head.contiguousSeq + 1;
  if (extendsChain && event.prevHash !== head.contiguousHash) {
    return reject(
      'prev_hash_mismatch',
      `seq ${event.seq} should follow ${head.contiguousHash.slice(0, 12)}…, claims ${event.prevHash.slice(0, 12)}…`,
    );
  }

  // ── 4. duplicate or fork ──────────────────────────────────────────────────────────────────
  // ON CONFLICT rather than a prior SELECT: two retries of the same batch racing each other must
  // not both conclude they are the first. The constraint decides, once.
  const insert = await client.query(
    `INSERT INTO events (event_id, org_id, lot_id, device_id, seq, type, v, ts, prev_hash, hash, sig, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (device_id, seq) DO NOTHING`,
    [
      event.id,
      event.orgId,
      event.lotId,
      event.deviceId,
      event.seq,
      event.type,
      event.v,
      event.ts,
      event.prevHash,
      event.hash,
      event.sig,
      JSON.stringify(event.payload),
    ],
  );

  if (insert.rowCount === 0) {
    const existing = await client.query<{ hash: string }>(
      'SELECT hash FROM events WHERE device_id = $1 AND seq = $2',
      [event.deviceId, event.seq],
    );
    const held = existing.rows[0]?.hash;
    if (held === event.hash) {
      // The expected answer to a retry after a lost acknowledgement. Not an error.
      return {
        result: { eventId: event.id, seq: event.seq, outcome: 'already_received' },
        stored: false,
        extendsChain: false,
      };
    }
    // Two different events claiming the same position in one device's history. This is a fork, and
    // it is the most serious thing this endpoint can see: one of the two is fabricated.
    return reject(
      'seq_conflict',
      `seq ${event.seq} already holds a different event (${held?.slice(0, 12)}… vs ${event.hash.slice(0, 12)}…)`,
    );
  }

  return {
    result: { eventId: event.id, seq: event.seq, outcome: 'accepted' },
    stored: true,
    extendsChain,
  };
}

/**
 * Walks forward from the verified head, absorbing stored events that continue the chain.
 *
 * Called after every batch. Usually it does nothing, because events normally arrive in order. When
 * a gap has just been filled it is what lets the chain jump forward over everything that arrived
 * early — the hash link of each is checked against its predecessor as it goes, so nothing is taken
 * on trust simply because it is already in the table.
 */
async function advanceChain(
  client: CloudClient,
  deviceId: string,
  fromSeq: number,
  fromHash: string,
): Promise<{ seq: number; hash: string }> {
  let seq = fromSeq;
  let hash = fromHash;
  for (;;) {
    const next = await client.query<{ seq: number; hash: string; prev_hash: string }>(
      'SELECT seq, hash, prev_hash FROM events WHERE device_id = $1 AND seq = $2',
      [deviceId, seq + 1],
    );
    const row = next.rows[0];
    if (!row || row.prev_hash !== hash) return { seq, hash };
    seq = row.seq;
    hash = row.hash;
  }
}

/** Sequence numbers at or below `highestSeq` that the cloud does not hold. */
async function findGaps(
  client: CloudClient,
  deviceId: string,
  contiguousSeq: number,
  highestSeq: number,
): Promise<number[]> {
  if (highestSeq <= contiguousSeq) return [];
  const missing = await client.query<{ seq: number }>(
    `SELECT s.seq FROM generate_series($2::bigint + 1, $3::bigint) AS s(seq)
     WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.device_id = $1 AND e.seq = s.seq)
     ORDER BY s.seq LIMIT 1000`,
    [deviceId, contiguousSeq, highestSeq],
  );
  return missing.rows.map((row) => row.seq);
}

async function loadDevice(client: CloudClient, deviceId: string): Promise<DeviceRow | undefined> {
  const found = await client.query<DeviceRow>(
    'SELECT device_id, org_id, lot_id, public_key, status FROM devices WHERE device_id = $1',
    [deviceId],
  );
  return found.rows[0];
}

async function loadWatermark(client: CloudClient, deviceId: string): Promise<WatermarkRow> {
  const found = await client.query<WatermarkRow>(
    'SELECT contiguous_seq, contiguous_hash, highest_seq FROM device_watermarks WHERE device_id = $1',
    [deviceId],
  );
  return found.rows[0] ?? { contiguous_seq: 0, contiguous_hash: GENESIS_HASH, highest_seq: 0 };
}

async function quarantine(
  client: CloudClient,
  batchId: string,
  raw: ControlParkEvent,
  reason: SyncRejection,
  detail?: string,
): Promise<void> {
  await client.query(
    `INSERT INTO quarantine (event_id, device_id, lot_id, seq, reason, detail, raw, batch_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      typeof raw?.id === 'string' ? raw.id : null,
      typeof raw?.deviceId === 'string' ? raw.deviceId : null,
      typeof raw?.lotId === 'string' ? raw.lotId : null,
      Number.isFinite(raw?.seq) ? raw.seq : null,
      reason,
      detail ?? null,
      JSON.stringify(raw),
      batchId,
    ],
  );
}

function emptyWatermark(deviceId: string): SyncWatermark {
  return {
    deviceId,
    contiguousSeq: 0,
    contiguousHash: GENESIS_HASH,
    highestSeq: 0,
    gaps: [],
  };
}

/** Re-derives a device's watermark by walking its stored events. Used by reconciliation. */
export async function rebuildWatermark(
  pool: CloudPool,
  deviceId: string,
): Promise<SyncWatermark & { brokenAt: number | null }> {
  const rows = await pool.query<{
    seq: number;
    hash: string;
    prev_hash: string;
    event_id: string;
    org_id: string;
    lot_id: string;
    device_id: string;
    type: string;
    v: number;
    ts: number;
    sig: string;
    payload: unknown;
  }>(
    `SELECT seq, hash, prev_hash, event_id, org_id, lot_id, device_id, type, v, ts, sig, payload
     FROM events WHERE device_id = $1 ORDER BY seq`,
    [deviceId],
  );

  let seq = 0;
  let hash = GENESIS_HASH;
  let brokenAt: number | null = null;
  const held = new Set<number>();
  for (const row of rows.rows) {
    held.add(row.seq);
    if (brokenAt !== null) continue;
    if (row.seq !== seq + 1) continue; // a gap: stop advancing, but keep counting what is held
    // Recompute the hash from the stored fields rather than trusting the stored hash column.
    const recomputed = computeEventHash({
      id: row.event_id,
      v: row.v,
      type: row.type,
      orgId: row.org_id,
      lotId: row.lot_id,
      deviceId: row.device_id,
      seq: row.seq,
      ts: row.ts,
      prevHash: row.prev_hash,
      payload: row.payload,
    } as Omit<ControlParkEvent, 'hash' | 'sig'>);
    if (recomputed !== row.hash || row.prev_hash !== hash) {
      brokenAt = row.seq;
      continue;
    }
    seq = row.seq;
    hash = row.hash;
  }

  const highestSeq = rows.rows.length === 0 ? 0 : rows.rows[rows.rows.length - 1]!.seq;
  const gaps: number[] = [];
  for (let candidate = seq + 1; candidate <= highestSeq && gaps.length < 1000; candidate++) {
    if (!held.has(candidate)) gaps.push(candidate);
  }
  return { deviceId, contiguousSeq: seq, contiguousHash: hash, highestSeq, gaps, brokenAt };
}
