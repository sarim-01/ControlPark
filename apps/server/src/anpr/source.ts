import { createReadStream, existsSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { PayloadSchemas, type EventPayload } from '@controlpark/shared';

/**
 * The site server consumes ANPR *evidence*, not ANPR code.
 *
 * The Python worker writes `PlateSighted` payloads to a JSON-lines outbox; this adapter turns that
 * file into observations. Anything that can produce the same payload — a replay tool, a test, a
 * different detector entirely — plugs in here. Nothing downstream knows YOLOX or ONNX exists, which
 * is what keeps the ANPR system replaceable and the business rules independent of it.
 */
export interface Observation {
  payload: EventPayload<'PlateSighted'>;
  /** Stable id from the producer, used as an idempotency key so replays do not duplicate evidence. */
  sourceId: string;
  observedAt: number;
}

export interface ANPRObservationSource {
  readonly name: string;
  start(handler: (observation: Observation) => void): Promise<void>;
  stop(): Promise<void>;
  status(): { status: 'ok' | 'degraded' | 'down'; detail?: string };
}

/** In-memory source for tests, the demo and manual mode. */
export class MemoryObservationSource implements ANPRObservationSource {
  readonly name = 'memory';
  private handler: ((observation: Observation) => void) | undefined;
  private state: 'ok' | 'down' = 'down';

  async start(handler: (observation: Observation) => void): Promise<void> {
    this.handler = handler;
    this.state = 'ok';
  }

  async stop(): Promise<void> {
    this.handler = undefined;
    this.state = 'down';
  }

  emit(payload: EventPayload<'PlateSighted'>, sourceId = crypto.randomUUID()): Observation {
    const observation: Observation = { payload, sourceId, observedAt: Date.now() };
    this.handler?.(observation);
    return observation;
  }

  status(): { status: 'ok' | 'down' } {
    return { status: this.state };
  }
}

interface OutboxRecord {
  payload: unknown;
  track_id?: number;
  first_seen_ms?: number;
  decided_at_ms?: number;
}

/**
 * Tails the ANPR worker's JSON-lines outbox (`events.jsonl`). Polling rather than watching, because
 * a file watcher on a network share or a USB disk is not reliable, and a 500 ms poll is well inside
 * the gate's reaction time. Position is tracked by byte offset; a truncated file restarts cleanly.
 */
export class JsonlObservationSource implements ANPRObservationSource {
  readonly name = 'anpr-outbox';
  private offset = 0;
  private timer: NodeJS.Timeout | undefined;
  private reading = false;
  private lastError: string | undefined;
  private lastRead = 0;

  private readonly path: string;
  private readonly pollMs: number;
  /** Skip what is already in the file on first start (a restart should not replay yesterday). */
  private readonly fromEnd: boolean;

  constructor(path: string, pollMs = 500, fromEnd = true) {
    this.path = path;
    this.pollMs = pollMs;
    this.fromEnd = fromEnd;
  }

  async start(handler: (observation: Observation) => void): Promise<void> {
    if (this.fromEnd && existsSync(this.path)) this.offset = statSync(this.path).size;
    const tick = () => {
      void this.drain(handler);
    };
    this.timer = setInterval(tick, this.pollMs);
    this.timer.unref?.();
    await this.drain(handler);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async drain(handler: (observation: Observation) => void): Promise<void> {
    if (this.reading) return;
    this.reading = true;
    try {
      if (!existsSync(this.path)) return;
      const size = statSync(this.path).size;
      if (size < this.offset) this.offset = 0; // file rotated or truncated
      if (size === this.offset) return;
      const stream = createReadStream(this.path, { start: this.offset, encoding: 'utf8' });
      let consumed = 0;
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of lines) {
        consumed += Buffer.byteLength(line, 'utf8') + 1;
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const record = JSON.parse(trimmed) as OutboxRecord;
          const payload = PayloadSchemas.PlateSighted.parse(record.payload);
          handler({
            payload,
            sourceId: `${this.path}:${this.offset + consumed}`,
            observedAt: record.decided_at_ms ?? Date.now(),
          });
        } catch (error) {
          this.lastError = (error as Error).message; // a bad line must not stop the stream
        }
      }
      this.offset += consumed;
      this.lastRead = Date.now();
    } catch (error) {
      this.lastError = (error as Error).message;
    } finally {
      this.reading = false;
    }
  }

  status(): { status: 'ok' | 'degraded' | 'down'; detail?: string } {
    if (!existsSync(this.path)) {
      return { status: 'down', detail: `${this.path} does not exist — manual entry only` };
    }
    if (this.lastError) return { status: 'degraded', detail: this.lastError };
    return { status: 'ok', ...(this.lastRead ? { detail: `last read ${this.lastRead}` } : {}) };
  }
}
