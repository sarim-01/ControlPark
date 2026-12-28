import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslocoDirective } from '@jsverse/transloco';
import { ButtonModule } from 'primeng/button';
import { BoothApi } from '../../core/api';
import { AuthService } from '../../core/auth';
import { Command, newAttemptId } from '../../core/command';
import { ShiftService } from '../../core/shift';
import { SiteService } from '../../core/site';
import { clockTime, duration, minutesSince, money, signedMoney } from '../../core/format';
import { ErrorBlock } from '../../ui/error-block';
import type { ShiftResponse } from '../../core/contract';

/**
 * Shift accounting.
 *
 * The expected figure is the site server's, derived from the event log. The counted figure is the
 * operator's declaration. The booth shows both and the difference between them, and it cannot edit
 * either — an interface that let an attendant "correct" the expected cash would turn the shift
 * report from evidence into paperwork.
 *
 * Variance is presented without judgement: over, short or exact, stated plainly. Deciding what a
 * shortfall means is the owner's job, on the owner's dashboard, with the leakage report beside it.
 */
@Component({
  selector: 'app-shift',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonModule, ErrorBlock, FormsModule, TranslocoDirective],
  template: `
    <div class="mx-auto h-full max-w-3xl p-5" *transloco="let t; prefix: 'shift'">
      @if (!shift.isOpen()) {
        <!-- ── no shift ──────────────────────────────────────────────────────────────────── -->
        <div class="panel p-8" data-test="shift-closed">
          <h1 class="text-warn-400 text-2xl font-semibold">{{ t('none') }}</h1>
          <p class="text-ink-400 mt-2">{{ t('noneHint') }}</p>

          @if (lastClosed(); as closed) {
            <div class="panel-raised mt-6 p-5" data-test="shift-summary">
              <p class="text-ink-400 text-sm tracking-wide uppercase">{{ t('closed') }}</p>
              <dl class="mt-3 grid grid-cols-2 gap-y-2 text-lg">
                <dt class="text-ink-400">{{ t('expectedCash') }}</dt>
                <dd class="plate-text text-right">{{ cash(closed.expected_cash_pkr) }}</dd>
                <dt class="text-ink-400">{{ t('countedCash') }}</dt>
                <dd class="plate-text text-right">{{ cash(closed.counted_cash_pkr) }}</dd>
                <dt class="text-ink-400">{{ t('variance') }}</dt>
                <dd class="plate-text text-right" [class]="varianceColour(closed.variance_pkr)">
                  {{ variance(closed.variance_pkr) }}
                </dd>
              </dl>
              <p class="text-ink-400 mt-3 text-sm">{{ varianceWord(closed.variance_pkr, t) }}</p>
            </div>
          }

          <div class="border-ink-700 mt-8 border-t pt-8">
            <h2 class="text-lg font-semibold tracking-wide uppercase">{{ t('openTitle') }}</h2>
            <label class="mt-4 block max-w-xs">
              <span class="text-ink-400 text-sm">{{ t('openingCash') }}</span>
              <input
                type="number"
                min="0"
                inputmode="numeric"
                class="plate-text bg-ink-950 border-ink-600 mt-1 w-full rounded border px-4 py-3 text-2xl"
                data-test="opening-cash"
                [ngModel]="openingCash()"
                (ngModelChange)="openingCash.set($event)"
              />
            </label>

            @if (open$.error(); as failure) {
              <div class="mt-5 max-w-xl">
                <app-error-block
                  [error]="failure"
                  (retry)="openShift()"
                  (dismissed)="open$.dismissError()"
                />
              </div>
            }

            <p-button
              styleClass="touch-target !text-lg mt-6"
              data-test="start-shift"
              [label]="open$.busy() ? t('starting') : t('start')"
              [loading]="open$.busy()"
              [disabled]="open$.busy()"
              (onClick)="openShift()"
            />
          </div>
        </div>
      } @else {
        <!-- ── running shift ─────────────────────────────────────────────────────────────── -->
        <div class="panel p-8" data-test="shift-open">
          <div class="flex flex-wrap items-baseline justify-between gap-4">
            <h1 class="text-2xl font-semibold">{{ auth.operator() }}</h1>
            <span class="text-good-400 text-sm tracking-wide uppercase">{{ t('title') }}</span>
          </div>

          <dl class="mt-6 grid grid-cols-2 gap-x-8 gap-y-3 text-lg">
            <dt class="text-ink-400">{{ t('startedAt') }}</dt>
            <dd class="text-right">{{ startedAt() }}</dd>
            <dt class="text-ink-400">{{ t('runningFor') }}</dt>
            <dd class="text-right">{{ runningFor() }}</dd>
            <dt class="text-ink-400">{{ t('vehiclesInside') }}</dt>
            <dd class="text-right" data-test="vehicles-inside">{{ inside() }}</dd>
            <dt class="text-ink-400">{{ t('openingCash') }}</dt>
            <dd class="plate-text text-right">{{ cash(shift.openingFloatPkr()) }}</dd>
            <dt class="text-ink-400">{{ t('cashCollected') }}</dt>
            <dd class="plate-text text-right" data-test="cash-collected">
              {{ cash(shift.collectedCashPkr()) }}
            </dd>
          </dl>

          <div class="border-ink-700 mt-6 border-t pt-6">
            <div class="flex items-baseline justify-between">
              <span class="text-ink-400 text-lg tracking-wide uppercase">{{
                t('expectedCash')
              }}</span>
              <span class="plate-text text-4xl" data-test="expected-cash">{{
                cash(shift.expectedCashPkr())
              }}</span>
            </div>
            <p class="text-ink-400 mt-2 text-xs">{{ t('expectedCashHint') }}</p>
          </div>

          <div class="border-ink-700 mt-8 border-t pt-8">
            <h2 class="text-lg font-semibold tracking-wide uppercase">{{ t('closeTitle') }}</h2>
            <p class="text-ink-400 mt-1 text-sm">{{ t('countedHint') }}</p>
            <label class="mt-4 block max-w-xs">
              <span class="text-ink-400 text-sm">{{ t('countedCash') }}</span>
              <input
                type="number"
                min="0"
                inputmode="numeric"
                class="plate-text bg-ink-950 border-ink-600 mt-1 w-full rounded border px-4 py-3 text-2xl"
                data-test="counted-cash"
                [ngModel]="countedCash()"
                (ngModelChange)="countedCash.set($event)"
              />
            </label>

            @if (previewVariance() !== null) {
              <div class="panel-raised mt-4 max-w-xs p-4" data-test="variance-preview">
                <div class="flex justify-between text-sm">
                  <span class="text-ink-400">{{ t('expectedCash') }}</span>
                  <span class="plate-text">{{ cash(shift.expectedCashPkr()) }}</span>
                </div>
                <div class="mt-1 flex justify-between text-sm">
                  <span class="text-ink-400">{{ t('countedCash') }}</span>
                  <span class="plate-text">{{ cash(countedCash()) }}</span>
                </div>
                <div class="border-ink-700 mt-2 flex justify-between border-t pt-2 text-base">
                  <span class="text-ink-400">{{ t('variance') }}</span>
                  <span class="plate-text" [class]="varianceColour(previewVariance())">
                    {{ variance(previewVariance()) }}
                  </span>
                </div>
              </div>
            }

            @if (close$.error(); as failure) {
              <div class="mt-5 max-w-xl">
                <app-error-block
                  [error]="failure"
                  (retry)="closeShift()"
                  (dismissed)="close$.dismissError()"
                />
              </div>
            }

            <p-button
              styleClass="touch-target !text-lg mt-6"
              severity="secondary"
              data-test="close-shift"
              [label]="close$.busy() ? t('closing') : t('close')"
              [loading]="close$.busy()"
              [disabled]="countedCash() === null || close$.busy()"
              (onClick)="closeShift()"
            />
          </div>
        </div>
      }
    </div>
  `,
})
export class ShiftScreen {
  private readonly api = inject(BoothApi);
  private readonly site = inject(SiteService);
  protected readonly auth = inject(AuthService);
  protected readonly shift = inject(ShiftService);

  protected readonly openingCash = signal<number | null>(0);
  protected readonly countedCash = signal<number | null>(null);
  protected readonly inside = signal(0);
  protected readonly lastClosed = signal<ShiftResponse['shift'] | null>(null);

  private attempt = newAttemptId();

  protected readonly open$ = new Command<{ float: number }, ShiftResponse>((input, key) =>
    this.api.openShift(input.float, this.site.gateIn(), key),
  );

  protected readonly close$ = new Command<{ shiftId: string; counted: number }, ShiftResponse>(
    (input, key) => this.api.closeShift(input.shiftId, input.counted, key),
  );

  protected readonly cash = money;
  protected readonly variance = signedMoney;

  protected readonly startedAt = computed(() => clockTime(this.shift.shift()?.opened_at));
  protected readonly runningFor = computed(() => {
    const opened = this.shift.shift()?.opened_at;
    return opened ? duration(minutesSince(opened)) : '—';
  });

  /** What the variance will be if the operator closes with the number they have typed. */
  protected readonly previewVariance = computed(() => {
    const counted = this.countedCash();
    const expected = this.shift.expectedCashPkr();
    if (counted === null || expected === null) return null;
    return counted - expected;
  });

  constructor() {
    void this.shift.refresh();
    void this.loadInside();
  }

  protected async openShift(): Promise<void> {
    const float = Math.max(0, Math.round(this.openingCash() ?? 0));
    const result = await this.open$.execute({ float }, this.attempt);
    if (result) {
      this.lastClosed.set(null);
      await this.shift.refresh();
      this.attempt = newAttemptId();
    }
  }

  protected async closeShift(): Promise<void> {
    const current = this.shift.shift();
    const counted = this.countedCash();
    if (!current || counted === null) return;
    const result = await this.close$.execute(
      { shiftId: current.shift_id, counted: Math.max(0, Math.round(counted)) },
      `${this.attempt}:close`,
    );
    if (result) {
      this.lastClosed.set(result.shift);
      this.countedCash.set(null);
      await this.shift.refresh();
      this.attempt = newAttemptId();
    }
  }

  protected varianceColour(value: number | null): string {
    if (value === null || value === 0) return 'text-ink-200';
    return value > 0 ? 'text-warn-400' : 'text-bad-400';
  }

  protected varianceWord(value: number | null, t: (key: string) => string): string {
    if (value === null || value === 0) return t('varianceExact');
    return value > 0 ? t('varianceOver') : t('varianceShort');
  }

  private async loadInside(): Promise<void> {
    try {
      const response = await this.api.openSessions();
      this.inside.set(response.sessions.length);
    } catch {
      /* the count is informational; the shift figures come from /shifts/current */
    }
  }
}
