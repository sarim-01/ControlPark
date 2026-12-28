import {
  isRetryableRejection,
  newId,
  type ControlParkEvent,
  type SyncBatch,
  type SyncResponse,
  type SyncResult,
} from '@controlpark/shared';
import { SyncResponseSchema } from '@controlpark/shared';
import type { Database } from '../db/database.ts';
import { rowToEvent } from '../events/store.ts';

/**
 * The site's sync worker.
 *
 * Its one hard rule: **nothing is marked delivered until the cloud has said so.** Everything else —
 * batching, backoff, restart behaviour — follows from that, because an outbox that can lie about
 * delivery is worse than no outbox at all.
 *
 * Its second rule is that it must never get in the parking workflow's way. It runs on a timer,
 * holds no transaction across a network call, and a cloud that is switched off for a week costs the
 * booth nothing except a growing `pending` count on the health screen.
 *
 * Delivery states, and what moves between them:
 *
 *   pending ──send──▶ sent ──accepted / already_received──▶ acked
 *      ▲                │
 *      └── failure ─────┘   (backoff, attempts + 1, stays retryable)
 *                       │
 *                       └── permanent rejection ──▶ rejected   (stops; reconciliation explains)
 */
export interface SyncWorkerOptions {
  cloudUrl: string;
  deviceId: string;
  batchSize?: number;
  intervalMs?: number;
  token?: string;
  /** Per-request budget. A slow cloud must not stall the queue behind it. */
  requestTimeoutMs?: number;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  now?: () => number;
  onCycle?: (summary: SyncCycle) => void;
  log?: {
    info: (data: object, message: string) => void;
    warn: (data: object, message: string) => void;
  };
}

export interface SyncCycle {
  attempted: number;
  accepted: number;
  alreadyReceived: number;
  rejected: number;
  /** Set when the batch never reached the cloud. */
  error?: string;
  durationMs: number;
}

export interface OutboxStatus {
  pending: number;
  sent: number;
  acked: number;
  rejected: number;
  oldestPendingSeq: number | null;
  nextAttemptAt: number | null;
}

interface OutboxRow {
  event_id: string;
  seq: number;
  attempts: number;
}

const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

/**
 * Exponential backoff with full jitter.
 *
 * The jitter matters more than it looks: without it, several sites that lost the same network come
 * back and retry in lockstep forever, and the cloud sees a thundering herd every interval instead
 * of a spread. Full jitter (a random point in [0, window]) is the variant that spreads best.
 */
export function backoffDelay(attempts: number, random: () => number = Math.random): number {
  const window = Math.min(BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
  return Math.round(random() * window);
}

export class SyncWorker {
  private readonly db: Database;
  private readonly options: Required<
    Pick<
      SyncWorkerOptions,
      'cloudUrl' | 'deviceId' | 'batchSize' | 'intervalMs' | 'requestTimeoutMs'
    >
  > &
    SyncWorkerOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private stopped = true;

  /** Observable for the health endpoint and the tests. */
  lastCycle: SyncCycle | undefined;
  lastError: string | undefined;
  lastSuccessAt = 0;

  constructor(db: Database, options: SyncWorkerOptions) {
    this.db = db;
    this.options = {
      batchSize: 200,
      intervalMs: 2_000,
      requestTimeoutMs: 30_000,
      ...options,
    };
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    // Anything left 'sent' belongs to a batch that was in flight when the process died. Its fate is
    // unknown — the cloud may have committed it — so it returns to 'pending' and is offered again.
    // The cloud's uniqueness constraint is what makes that safe.
    this.recoverInFlight();
    this.timer = setInterval(() => void this.runOnce(), this.options.intervalMs);
    this.timer.unref?.();
    void this.runOnce();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // Let an in-flight cycle finish rather than leaving rows stuck in 'sent'.
    for (let wait = 0; this.running && wait < 100; wait++) {
      await new Promise((done) => setTimeout(done, 50));
    }
  }

  /** Returns rows abandoned by a crash to the queue. */
  recoverInFlight(): number {
    const result = this.db
      .prepare(
        `UPDATE outbox SET status = 'pending', updated_at = ?
         WHERE status = 'sent'`,
      )
      .run(this.now());
    return result.changes;
  }

  status(): OutboxStatus {
    const counts = this.db
      .prepare('SELECT status, COUNT(*) AS n FROM outbox GROUP BY status')
      .all() as { status: string; n: number }[];
    const by = Object.fromEntries(counts.map((row) => [row.status, row.n]));
    const oldest = this.db
      .prepare(`SELECT MIN(seq) AS seq FROM outbox WHERE status IN ('pending', 'sent')`)
      .get() as { seq: number | null };
    const next = this.db
      .prepare(`SELECT MIN(next_attempt_at) AS at FROM outbox WHERE status IN ('pending', 'sent')`)
      .get() as { at: number | null };
    return {
      pending: by.pending ?? 0,
      sent: by.sent ?? 0,
      acked: by.acked ?? 0,
      rejected: by.rejected ?? 0,
      oldestPendingSeq: oldest.seq,
      nextAttemptAt: next.at,
    };
  }

  /**
   * One cycle: take the oldest ready events, send them, record what the cloud said.
   *
   * Re-entrancy is guarded because the timer can fire while a slow batch is still in flight; a
   * second cycle would send the same rows again, which is harmless at the cloud but wasteful here.
   */
  async runOnce(): Promise<SyncCycle> {
    if (this.running || this.stopped) {
      return { attempted: 0, accepted: 0, alreadyReceived: 0, rejected: 0, durationMs: 0 };
    }
    this.running = true;
    const started = performance.now();
    try {
      const rows = this.claim();
      if (rows.length === 0) {
        return { attempted: 0, accepted: 0, alreadyReceived: 0, rejected: 0, durationMs: 0 };
      }
      const events = this.loadEvents(rows.map((row) => row.event_id));
      const batch: SyncBatch = {
        batchId: newId(),
        deviceId: this.options.deviceId,
        events,
      };

      let response: SyncResponse;
      try {
        response = await this.post(batch);
      } catch (error) {
        const message = (error as Error).message;
        this.release(rows, message);
        this.lastError = message;
        const cycle: SyncCycle = {
          attempted: rows.length,
          accepted: 0,
          alreadyReceived: 0,
          rejected: 0,
          error: message,
          durationMs: performance.now() - started,
        };
        this.lastCycle = cycle;
        this.options.onCycle?.(cycle);
        this.options.log?.warn({ events: rows.length, error: message }, 'sync failed');
        return cycle;
      }

      const cycle = this.apply(rows, response, started);
      this.lastError = undefined;
      this.lastSuccessAt = this.now();
      this.lastCycle = cycle;
      this.options.onCycle?.(cycle);
      return cycle;
    } finally {
      this.running = false;
    }
  }

  /** Marks the next ready batch 'sent' so a concurrent cycle cannot pick the same rows. */
  private claim(): OutboxRow[] {
    const now = this.now();
    const rows = this.db
      .prepare(
        `SELECT event_id, seq, attempts FROM outbox
         WHERE status = 'pending' AND next_attempt_at <= ?
         ORDER BY seq LIMIT ?`,
      )
      .all(now, this.options.batchSize) as OutboxRow[];
    if (rows.length === 0) return rows;
    const mark = this.db.prepare(
      `UPDATE outbox SET status = 'sent', attempts = attempts + 1, updated_at = ?
       WHERE event_id = ? AND status = 'pending'`,
    );
    const claimed = this.db.transaction((batch: OutboxRow[]) => {
      for (const row of batch) mark.run(now, row.event_id);
    });
    claimed(rows);
    return rows;
  }

  private loadEvents(ids: string[]): ControlParkEvent[] {
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM events WHERE id IN (${placeholders}) ORDER BY seq`)
      .all(...ids) as Parameters<typeof rowToEvent>[0][];
    return rows.map(rowToEvent);
  }

  private async post(batch: SyncBatch): Promise<SyncResponse> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.options.requestTimeoutMs);
    try {
      const response = await this.fetchImpl(`${this.options.cloudUrl}/sync/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}),
        },
        body: JSON.stringify(batch),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`cloud answered ${response.status}`);
      }
      // Validate the answer rather than trusting it: a proxy returning an HTML error page must not
      // be read as "everything delivered".
      return SyncResponseSchema.parse(await response.json());
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Applies per-event outcomes.
   *
   * A batch is not all-or-nothing. Each event carries its own verdict, and only the ones the cloud
   * actually acknowledged become delivered — the rest go back to the queue or stop permanently.
   * Anything the cloud did not mention at all stays pending: silence is not consent.
   */
  private apply(rows: OutboxRow[], response: SyncResponse, started: number): SyncCycle {
    const now = this.now();
    const byId = new Map<string, SyncResult>(response.results.map((row) => [row.eventId, row]));

    const ack = this.db.prepare(
      `UPDATE outbox SET status = 'acked', delivered_at = ?, updated_at = ?, last_error = NULL
       WHERE event_id = ?`,
    );
    const reject = this.db.prepare(
      `UPDATE outbox SET status = 'rejected', reject_reason = ?, last_error = ?, updated_at = ?
       WHERE event_id = ?`,
    );
    const retry = this.db.prepare(
      `UPDATE outbox SET status = 'pending', last_error = ?, next_attempt_at = ?, updated_at = ?
       WHERE event_id = ?`,
    );

    let accepted = 0;
    let alreadyReceived = 0;
    let rejected = 0;

    const write = this.db.transaction(() => {
      for (const row of rows) {
        const verdict = byId.get(row.event_id);
        if (!verdict) {
          // The cloud did not mention this event. Put it back rather than assuming either way.
          retry.run('no verdict returned', now + backoffDelay(row.attempts + 1), now, row.event_id);
          continue;
        }
        if (verdict.outcome === 'accepted' || verdict.outcome === 'already_received') {
          ack.run(now, now, row.event_id);
          if (verdict.outcome === 'accepted') accepted += 1;
          else alreadyReceived += 1;
          continue;
        }
        if (isRetryableRejection(verdict.reason)) {
          retry.run(
            `${verdict.reason}: ${verdict.detail ?? ''}`.trim(),
            now + backoffDelay(row.attempts + 1),
            now,
            row.event_id,
          );
          continue;
        }
        reject.run(verdict.reason ?? 'rejected', verdict.detail ?? null, now, row.event_id);
        rejected += 1;
      }
    });
    write();

    this.options.log?.info(
      { accepted, alreadyReceived, rejected, watermark: response.watermark.contiguousSeq },
      'sync cycle',
    );
    return {
      attempted: rows.length,
      accepted,
      alreadyReceived,
      rejected,
      durationMs: performance.now() - started,
    };
  }

  /** A failed send: the rows go back to pending with a backoff that survives a restart. */
  private release(rows: OutboxRow[], error: string): void {
    const now = this.now();
    const update = this.db.prepare(
      `UPDATE outbox SET status = 'pending', last_error = ?, next_attempt_at = ?, updated_at = ?
       WHERE event_id = ?`,
    );
    const write = this.db.transaction(() => {
      for (const row of rows) {
        update.run(error.slice(0, 300), now + backoffDelay(row.attempts + 1), now, row.event_id);
      }
    });
    write();
  }
}
