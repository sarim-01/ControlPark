import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { TranslocoDirective } from '@jsverse/transloco';
import { ago, confidencePercent } from '../../core/format';
import type { PendingEntryRow } from '../../core/contract';

/**
 * One vehicle waiting at the barrier.
 *
 * The attendant has to answer one question — *which car is this?* — so the plate takes the whole
 * card and everything else is small. Confidence is shown because it changes what the attendant
 * does: a 98% read is glanced at, a 61% read is checked against the windscreen. It is deliberately
 * the only AI internal on screen; track ids, detector scores and crop coordinates help nobody here.
 */
@Component({
  selector: 'app-pending-card',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [TranslocoDirective],
  template: `
    <button
      type="button"
      class="panel w-full p-4 text-left"
      [class]="selected() ? 'border-brand-500 bg-brand-600/10' : 'hover:border-ink-600'"
      [attr.aria-pressed]="selected()"
      [attr.data-test]="'pending-' + (entry().plate ?? 'unreadable')"
      (click)="picked.emit()"
      *transloco="let t"
    >
      <div class="flex items-baseline justify-between gap-3">
        @if (entry().plate; as plate) {
          <span class="plate-text text-3xl" data-test="pending-plate">{{ plate }}</span>
        } @else {
          <span class="text-warn-400 text-xl font-semibold">{{ t('entry.unreadable') }}</span>
        }
        <span class="text-sm" [class]="confidenceColour()" data-test="pending-confidence">
          {{ percent() }}% {{ t('entry.confidence') }}
        </span>
      </div>

      <div class="text-ink-400 mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm">
        @if (entry().vehicle_type; as type) {
          <span>{{ t('common.vehicle.' + type) }}</span>
        }
        <span>{{ t('entry.seen') }} {{ seenAgo() }}</span>
        <span>{{ t('entry.camera') }} {{ entry().camera_id }}</span>
      </div>

      @if (entry().plate !== entry().plate_raw && entry().plate) {
        <p class="text-ink-600 mt-1 font-mono text-xs">read: {{ entry().plate_raw }}</p>
      }
    </button>
  `,
})
export class PendingCard {
  readonly entry = input.required<PendingEntryRow>();
  readonly selected = input(false);
  /** Recomputed by the parent on a timer so "seen 12s ago" does not freeze. */
  readonly now = input(Date.now());
  readonly picked = output();

  protected readonly percent = computed(() => confidencePercent(this.entry().confidence));
  protected readonly seenAgo = computed(() => ago(this.entry().seen_at, this.now()));

  /** Below ~80% an attendant should look at the actual plate before confirming. */
  protected readonly confidenceColour = computed(() => {
    const value = this.percent();
    if (value >= 90) return 'text-good-400';
    if (value >= 75) return 'text-warn-400';
    return 'text-bad-400';
  });
}
