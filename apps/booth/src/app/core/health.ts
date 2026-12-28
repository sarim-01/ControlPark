import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { BoothApi } from './api';
import type { ComponentStatus, HealthResponse } from './contract';

const POLL_MS = 5_000;

export interface SubsystemView {
  key: string;
  status: ComponentStatus;
  detail: string | null;
  /** False when this subsystem being unhealthy does not stop the gate. */
  blocking: boolean;
}

/**
 * Site health, polled from the server.
 *
 * The statuses are the server's, never inferred from whether a fetch succeeded — "my request
 * worked, so the camera must be fine" is exactly the kind of guess that makes a status bar a lie.
 * The one thing the booth judges for itself is whether the *site server* answered at all, which no
 * server-reported status could ever tell it.
 */
@Injectable({ providedIn: 'root' })
export class HealthService {
  private readonly api = inject(BoothApi);
  private readonly destroyRef = inject(DestroyRef);

  readonly health = signal<HealthResponse | null>(null);
  readonly lastCheckedAt = signal(0);
  /** Did the last poll reach the site server? This is the booth's own observation. */
  readonly siteReachable = signal(true);

  private timer: ReturnType<typeof setInterval> | null = null;

  constructor() {
    this.destroyRef.onDestroy(() => this.stop());
  }

  /**
   * The parking system itself: the server, its database and the event log. If these are healthy the
   * gate works, whatever else is broken.
   */
  readonly parkingOperational = computed(() => this.siteReachable() && this.health() !== null);

  /** Subsystems in the order the health screen shows them. */
  readonly subsystems = computed<SubsystemView[]>(() => {
    const current = this.health();
    if (!current) {
      return [
        { key: 'server', status: 'down', detail: 'no answer from the site server', blocking: true },
      ];
    }
    const c = current.components;
    return [
      { key: 'server', status: c.server.status, detail: c.server.detail ?? null, blocking: true },
      {
        key: 'database',
        status: c.database.status,
        detail: c.database.detail ?? null,
        blocking: true,
      },
      { key: 'anpr', status: c.anpr.status, detail: c.anpr.detail ?? null, blocking: false },
      { key: 'camera', status: c.camera.status, detail: c.camera.detail ?? null, blocking: false },
      {
        key: 'printer',
        status: c.printer.status,
        detail: c.printer.detail ?? null,
        blocking: false,
      },
      { key: 'cloud', status: c.cloud.status, detail: c.cloud.detail ?? null, blocking: false },
    ];
  });

  /** Camera or ANPR unusable: the entry screen offers manual entry instead of waiting for a card. */
  readonly anprUsable = computed(() => {
    const status = this.health()?.components.anpr.status;
    return status === 'ok' || status === 'degraded';
  });

  /** A printer that cannot print does not stop parking; the booth shows the digital ticket. */
  readonly printerHealthy = computed(() => this.health()?.components.printer.status === 'ok');

  readonly outboxPending = computed(() => this.health()?.outbox.pending ?? 0);

  start(): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), POLL_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async refresh(): Promise<void> {
    try {
      this.health.set(await this.api.health());
      this.siteReachable.set(true);
    } catch {
      // `/health` needs no session, so a failure here means the server really is not answering.
      this.siteReachable.set(false);
      this.health.set(null);
    } finally {
      this.lastCheckedAt.set(Date.now());
    }
  }
}
