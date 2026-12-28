import { Injectable, computed, inject, signal } from '@angular/core';
import { BoothApi } from './api';
import type { SiteInfo } from './contract';
import type { VehicleType } from '@controlpark/shared';

/**
 * What this lot is: its name, its gates, the vehicle types it prices.
 *
 * All of it comes from the site server. The booth holds no lot configuration of its own — notably
 * no gate ids, because a gate is part of the physical site and a client that could invent one could
 * attribute a vehicle to a barrier it never passed.
 */
@Injectable({ providedIn: 'root' })
export class SiteService {
  private readonly api = inject(BoothApi);

  readonly info = signal<SiteInfo | null>(null);
  readonly loaded = computed(() => this.info() !== null);
  readonly lotName = computed(() => this.info()?.lotName ?? 'ControlPark');
  readonly demo = computed(() => this.info()?.demo ?? false);
  readonly gateIn = computed(() => this.info()?.gates.in ?? null);
  readonly gateOut = computed(() => this.info()?.gates.out ?? null);

  /** The dropdown on the entry screen: exactly what the published tariff prices. */
  readonly vehicleTypes = computed<VehicleType[]>(() => this.info()?.vehicleTypes ?? []);

  /** A site with no tariff cannot price a stay; the booth says so instead of failing at exit. */
  readonly tariffMissing = computed(() => this.loaded() && this.info()?.tariff === null);

  async refresh(): Promise<void> {
    this.info.set(await this.api.site());
  }
}
