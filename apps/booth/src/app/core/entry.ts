import { Injectable, computed, inject, signal } from '@angular/core';
import { BoothApi } from './api';
import type { ApiError } from './api-error';
import type { PendingEntryRow } from './contract';

/**
 * The queue of vehicles the camera has seen at the entry gate and nobody has decided about yet.
 *
 * Nothing in here is invented locally: a card exists because the site server has a `PlateSighted`
 * event for it, and it disappears because the server says it is no longer pending. The booth does
 * not keep its own list and reconcile — it re-reads the server's.
 */
@Injectable({ providedIn: 'root' })
export class EntryService {
  private readonly api = inject(BoothApi);

  readonly pending = signal<PendingEntryRow[]>([]);
  readonly loading = signal(false);
  readonly error = signal<ApiError | null>(null);
  readonly lastLoadedAt = signal(0);

  readonly count = computed(() => this.pending().length);
  /** Newest first: the car at the barrier is the one that just arrived. */
  readonly ordered = computed(() => [...this.pending()].sort((a, b) => b.seen_at - a.seen_at));

  private inFlight: Promise<void> | null = null;

  /**
   * Re-reads the pending list. Concurrent calls share one request: a burst of live events must not
   * become a burst of HTTP, and they would all return the same answer anyway.
   */
  refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.loading.set(true);
    this.inFlight = (async () => {
      try {
        const response = await this.api.pending('in');
        this.pending.set(response.pending);
        this.error.set(null);
        this.lastLoadedAt.set(Date.now());
      } catch (cause) {
        this.error.set(cause as ApiError);
      } finally {
        this.loading.set(false);
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  async dismiss(sightingId: string): Promise<void> {
    await this.api.dismissPending(sightingId);
    await this.refresh();
  }
}
