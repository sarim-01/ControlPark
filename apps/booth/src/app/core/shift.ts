import { Injectable, computed, inject, signal } from '@angular/core';
import { BoothApi } from './api';
import type { ShiftRow } from './contract';

/**
 * The operator's shift.
 *
 * Every number here is the server's. In particular `expectedCashPkr` is derived from the event log
 * — opening float plus every cash payment of the shift — and is never computed in the browser and
 * never overwritten by what the operator counted. Counted cash is a *declaration*; the difference
 * between the two is the whole point of the shift report, and a booth that could edit either side
 * of it would make the report worthless.
 */
@Injectable({ providedIn: 'root' })
export class ShiftService {
  private readonly api = inject(BoothApi);

  readonly shift = signal<ShiftRow | null>(null);
  readonly expectedCashPkr = signal<number | null>(null);
  readonly loading = signal(false);

  readonly isOpen = computed(() => this.shift()?.status === 'open');
  readonly openingFloatPkr = computed(() => this.shift()?.opening_float_pkr ?? 0);
  /** Cash taken this shift, as the server sees it: expected minus the float it started with. */
  readonly collectedCashPkr = computed(() => {
    const expected = this.expectedCashPkr();
    return expected === null ? null : expected - this.openingFloatPkr();
  });

  async refresh(): Promise<void> {
    this.loading.set(true);
    try {
      const response = await this.api.currentShift();
      this.shift.set(response.shift);
      this.expectedCashPkr.set(response.expectedCashPkr);
    } finally {
      this.loading.set(false);
    }
  }

  /** Forget everything on sign-out, so the next operator never sees the previous one's cash. */
  clear(): void {
    this.shift.set(null);
    this.expectedCashPkr.set(null);
  }
}
