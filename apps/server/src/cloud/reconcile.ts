import type { CloudDeviceState } from '@controlpark/shared';
import type { CloudPool } from './db.ts';
import { rebuildWatermark } from './ingest.ts';

/**
 * Reconciliation: what does the cloud actually hold, and does it hang together?
 *
 * The rule this file exists to honour is that reconciliation **explains, it never repairs**. It
 * re-derives every watermark by walking the stored events and recomputing their hashes, rather than
 * trusting the watermark table it wrote earlier. If the two disagree, that disagreement is the
 * finding — it is not something to quietly correct, because the whole value of this system to an
 * owner is that its records cannot be quietly corrected.
 *
 * The distinction that makes offline-first work is between:
 *   - a device that is simply behind or switched off (`highestSeq === contiguousSeq`, no gaps), and
 *   - a device with events missing underneath ones the cloud already holds (`gaps` non-empty),
 *     which is evidence that something *was* sent and did not arrive.
 * The first is normal operation at a site with no internet. The second needs a human.
 */
export type ReconcileSeverity = 'ok' | 'waiting' | 'attention' | 'alarm';

export interface DeviceReconciliation {
  deviceId: string;
  orgId: string;
  lotId: string;
  status: string;
  severity: ReconcileSeverity;
  /** Events the cloud holds for this device. */
  events: number;
  /** Verified, hash-linked, gapless run from the device's first event. */
  contiguousSeq: number;
  /** Furthest event held, which may be beyond the contiguous run. */
  highestSeq: number;
  /** Sequence numbers below `highestSeq` that are missing: genuinely lost, not merely unsent. */
  gaps: number[];
  /** Sequence where the stored chain stops verifying, if it does. */
  brokenAt: number | null;
  /** True when the stored watermark disagrees with a fresh walk of the events. */
  watermarkDrift: boolean;
  quarantined: number;
  quarantineReasons: { reason: string; count: number }[];
  lastReceivedAt: number | null;
  /** Plain sentences an operator can act on. */
  findings: string[];
}

export async function reconcileDevice(
  pool: CloudPool,
  deviceId: string,
): Promise<DeviceReconciliation> {
  const device = await pool.query<{
    device_id: string;
    org_id: string;
    lot_id: string;
    status: string;
  }>('SELECT device_id, org_id, lot_id, status FROM devices WHERE device_id = $1', [deviceId]);
  const row = device.rows[0];
  if (!row) throw Object.assign(new Error(`unknown device ${deviceId}`), { statusCode: 404 });

  // Re-derived from the events themselves, hashes recomputed — not read from the watermark table.
  const walked = await rebuildWatermark(pool, deviceId);

  const stored = await pool.query<{ contiguous_seq: number; contiguous_hash: string }>(
    'SELECT contiguous_seq, contiguous_hash FROM device_watermarks WHERE device_id = $1',
    [deviceId],
  );
  const mark = stored.rows[0];
  const watermarkDrift =
    mark !== undefined &&
    (mark.contiguous_seq !== walked.contiguousSeq ||
      mark.contiguous_hash !== walked.contiguousHash);

  const counted = await pool.query<{ events: string; last_received: string | null }>(
    `SELECT count(*) AS events, extract(epoch from max(received_at)) * 1000 AS last_received
     FROM events WHERE device_id = $1`,
    [deviceId],
  );
  const quarantined = await pool.query<{ reason: string; count: string }>(
    'SELECT reason, count(*) AS count FROM quarantine WHERE device_id = $1 GROUP BY reason ORDER BY count DESC',
    [deviceId],
  );

  const quarantineReasons = quarantined.rows.map((q) => ({
    reason: q.reason,
    count: Number(q.count),
  }));
  const quarantineTotal = quarantineReasons.reduce((sum, q) => sum + q.count, 0);

  const findings: string[] = [];
  let severity: ReconcileSeverity = 'ok';
  const raise = (level: ReconcileSeverity): void => {
    const order: ReconcileSeverity[] = ['ok', 'waiting', 'attention', 'alarm'];
    if (order.indexOf(level) > order.indexOf(severity)) severity = level;
  };

  if (walked.brokenAt !== null) {
    findings.push(
      `The stored chain stops verifying at sequence ${walked.brokenAt}. Everything up to ${walked.contiguousSeq} is sound; nothing after it can be relied on.`,
    );
    raise('alarm');
  }
  if (walked.gaps.length > 0) {
    const shown = walked.gaps.slice(0, 10).join(', ');
    findings.push(
      `${walked.gaps.length} event${walked.gaps.length === 1 ? '' : 's'} missing beneath events the cloud already holds (${shown}${walked.gaps.length > 10 ? ', …' : ''}). The site sent later events, so these were genuinely lost rather than merely unsent.`,
    );
    raise('attention');
  }
  if (watermarkDrift) {
    findings.push(
      `The recorded watermark (seq ${mark?.contiguous_seq}) disagrees with a fresh walk of the events (seq ${walked.contiguousSeq}). Not repaired — investigate before trusting either.`,
    );
    raise('alarm');
  }
  for (const reason of quarantineReasons) {
    const serious = reason.reason === 'bad_signature' || reason.reason === 'seq_conflict';
    findings.push(
      `${reason.count} event${reason.count === 1 ? '' : 's'} quarantined as ${reason.reason}.` +
        (serious
          ? ' This is not a network problem: something produced evidence it could not sign.'
          : ''),
    );
    raise(serious ? 'alarm' : 'attention');
  }
  if (walked.highestSeq === 0) {
    findings.push('No events received from this device yet.');
    raise('waiting');
  } else if (findings.length === 0) {
    findings.push(
      `Verified without a break to sequence ${walked.contiguousSeq}. Anything after that has not been sent yet — which is what a site with no connection looks like.`,
    );
  }

  return {
    deviceId: row.device_id,
    orgId: row.org_id,
    lotId: row.lot_id,
    status: row.status,
    severity,
    events: Number(counted.rows[0]?.events ?? 0),
    contiguousSeq: walked.contiguousSeq,
    highestSeq: walked.highestSeq,
    gaps: walked.gaps,
    brokenAt: walked.brokenAt,
    watermarkDrift,
    quarantined: quarantineTotal,
    quarantineReasons,
    lastReceivedAt: counted.rows[0]?.last_received ? Number(counted.rows[0].last_received) : null,
    findings,
  };
}

export interface CloudReconciliation {
  devices: DeviceReconciliation[];
  totals: {
    devices: number;
    events: number;
    quarantined: number;
    gaps: number;
    brokenChains: number;
  };
  severity: ReconcileSeverity;
}

export async function reconcileAll(pool: CloudPool): Promise<CloudReconciliation> {
  const ids = await pool.query<{ device_id: string }>(
    'SELECT device_id FROM devices ORDER BY registered_at',
  );
  const devices: DeviceReconciliation[] = [];
  for (const row of ids.rows) devices.push(await reconcileDevice(pool, row.device_id));

  const order: ReconcileSeverity[] = ['ok', 'waiting', 'attention', 'alarm'];
  const severity = devices.reduce<ReconcileSeverity>(
    (worst, device) =>
      order.indexOf(device.severity) > order.indexOf(worst) ? device.severity : worst,
    'ok',
  );

  return {
    devices,
    totals: {
      devices: devices.length,
      events: devices.reduce((sum, d) => sum + d.events, 0),
      quarantined: devices.reduce((sum, d) => sum + d.quarantined, 0),
      gaps: devices.reduce((sum, d) => sum + d.gaps.length, 0),
      brokenChains: devices.filter((d) => d.brokenAt !== null).length,
    },
    severity,
  };
}

export async function listDevices(pool: CloudPool): Promise<CloudDeviceState[]> {
  const rows = await pool.query<{
    device_id: string;
    org_id: string;
    lot_id: string;
    status: string;
    public_key: string;
    events: string;
    contiguous_seq: number | null;
    contiguous_hash: string | null;
    highest_seq: number | null;
    quarantined: string;
    last_received: string | null;
  }>(
    `SELECT d.device_id, d.org_id, d.lot_id, d.status, d.public_key,
            (SELECT count(*) FROM events e WHERE e.device_id = d.device_id) AS events,
            w.contiguous_seq, w.contiguous_hash, w.highest_seq,
            (SELECT count(*) FROM quarantine q WHERE q.device_id = d.device_id::text) AS quarantined,
            (SELECT extract(epoch from max(received_at)) * 1000 FROM events e WHERE e.device_id = d.device_id) AS last_received
     FROM devices d LEFT JOIN device_watermarks w ON w.device_id = d.device_id
     ORDER BY d.registered_at`,
  );
  return rows.rows.map((row) => ({
    deviceId: row.device_id,
    orgId: row.org_id,
    lotId: row.lot_id,
    status: row.status,
    publicKeyHex: row.public_key,
    events: Number(row.events),
    quarantined: Number(row.quarantined),
    lastReceivedAt: row.last_received === null ? null : Number(row.last_received),
    watermark: {
      deviceId: row.device_id,
      contiguousSeq: row.contiguous_seq ?? 0,
      contiguousHash: row.contiguous_hash ?? '0'.repeat(64),
      highestSeq: row.highest_seq ?? 0,
      gaps: [],
    },
  }));
}
