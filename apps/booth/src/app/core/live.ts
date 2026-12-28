import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type { LiveMessage } from './contract';

export type LiveState = 'connecting' | 'live' | 'offline';

/** Event types that change something the booth is showing. */
const INTERESTING = new Set([
  'PlateSighted',
  'SessionOpened',
  'SessionClosed',
  'SessionVoided',
  'PaymentRecorded',
  'PlateCorrected',
  'LostTicketResolved',
  'ShiftOpened',
  'ShiftClosed',
  'DeviceHealth',
]);

/**
 * The live feed from the site server.
 *
 * Three rules, and the third is the one that keeps the booth correct:
 *
 *  1. The socket is authenticated before any business data flows — the token goes in the first
 *     message, never in the URL, so it cannot land in a log or the browser's history.
 *  2. A missed message is not a lost fact. Everything the feed carries is also in REST.
 *  3. Therefore the feed never *carries* state into the booth. It only bumps `revision`, and the
 *     screens re-read the authoritative state from REST. A reconnection bumps it too, which is
 *     exactly the resynchronisation a disconnect requires — without the booth needing to know what
 *     it missed, or that it missed anything.
 *
 * The cost of rule 3 is one localhost round trip per event, which is roughly a millisecond. The
 * benefit is that there is no second copy of the truth in the browser to drift.
 */
@Injectable({ providedIn: 'root' })
export class LiveService {
  private readonly destroyRef = inject(DestroyRef);

  readonly state = signal<LiveState>('offline');
  /** Increments whenever the booth should re-read state: on any event, and on every reconnect. */
  readonly revision = signal(0);
  readonly lastMessageAt = signal(0);
  readonly reconnects = signal(0);

  readonly connected = computed(() => this.state() === 'live');

  private socket: WebSocket | null = null;
  private token: string | null = null;
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private closing = false;

  constructor() {
    this.destroyRef.onDestroy(() => this.stop());
  }

  /** Connects (or reconnects with a new token). Safe to call repeatedly. */
  start(token: string): void {
    if (this.token === token && this.socket) return;
    this.token = token;
    this.closing = false;
    this.open();
  }

  stop(): void {
    this.closing = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.socket?.close();
    this.socket = null;
    this.token = null;
    this.state.set('offline');
  }

  private open(): void {
    if (!this.token) return;
    this.socket?.close();
    this.state.set('connecting');
    const protocol = location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${protocol}://${location.host}/live`);
    this.socket = socket;

    socket.addEventListener('message', (event) => {
      this.lastMessageAt.set(Date.now());
      let message: LiveMessage;
      try {
        message = JSON.parse(String(event.data)) as LiveMessage;
      } catch {
        return; // a malformed frame is not worth dropping the connection over
      }
      if (message.type === 'hello') {
        socket.send(JSON.stringify({ type: 'auth', token: this.token }));
        return;
      }
      if (message.type === 'ready') {
        this.attempt = 0;
        this.state.set('live');
        // Re-read everything: this is either the first connection or a recovery from a gap.
        this.revision.update((value) => value + 1);
        return;
      }
      if (message.type === 'event' && INTERESTING.has(message.event.type)) {
        this.revision.update((value) => value + 1);
      }
    });

    socket.addEventListener('close', () => {
      if (this.socket === socket) this.socket = null;
      this.state.set('offline');
      this.scheduleReconnect();
    });
    socket.addEventListener('error', () => socket.close());
  }

  private scheduleReconnect(): void {
    if (this.closing || !this.token || this.retry) return;
    // 0.5 s, 1 s, 2 s … capped at 5 s. A booth must come back quickly after a server restart, and
    // the server is on the same machine, so there is nothing to be gentle with.
    const delay = Math.min(500 * 2 ** this.attempt, 5_000);
    this.attempt += 1;
    this.reconnects.update((value) => value + 1);
    this.retry = setTimeout(() => {
      this.retry = null;
      this.open();
    }, delay);
  }
}
