import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { TranslocoDirective } from '@jsverse/transloco';
import { ButtonModule } from 'primeng/button';
import { HealthService } from '../../core/health';
import { LiveService } from '../../core/live';
import { clockTime } from '../../core/format';
import { StatusDot } from '../../ui/status-dot';

/**
 * System health, as reported by the site server.
 *
 * The screen is built around one judgement an attendant has to make in the middle of the night:
 * *can I keep letting cars in?* So each subsystem says whether it stops parking or not. A printer
 * marked DEGRADED sits next to "Does not stop parking", because the honest answer is that the gate
 * works fine and the driver gets the ticket on screen.
 *
 * Cloud sync is shown as OFFLINE and that is not a fault — cloud sync does not exist until Phase 5.
 * Reporting it as a failure would train an operator to ignore the one line that matters.
 */
@Component({
  selector: 'app-health',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonModule, StatusDot, TranslocoDirective],
  template: `
    <div class="mx-auto h-full max-w-3xl p-5" *transloco="let t; prefix: 'health'">
      <div class="flex items-baseline justify-between">
        <h1 class="text-lg font-semibold tracking-wide uppercase">{{ t('title') }}</h1>
        <p-button
          styleClass="touch-target"
          severity="secondary"
          [text]="true"
          [label]="t('refresh')"
          data-test="health-refresh"
          (onClick)="refresh()"
        />
      </div>

      @if (!health.siteReachable()) {
        <div class="panel border-bad-500/60 bg-bad-500/10 mt-4 p-6" data-test="health-site-down">
          <p class="text-bad-400 text-xl font-semibold">{{ t('siteDown') }}</p>
          <p class="text-ink-200 mt-2">{{ t('siteDownHint') }}</p>
        </div>
      }

      <div class="panel mt-4 divide-y divide-[color:var(--color-ink-700)]" data-test="health-list">
        @for (row of health.subsystems(); track row.key) {
          <div class="flex items-center gap-4 p-4" [attr.data-test]="'health-' + row.key">
            <app-status-dot [status]="row.status" [size]="1.25" />
            <div class="min-w-0 flex-1">
              <p class="text-base font-semibold">{{ t(row.key) }}</p>
              @if (row.detail) {
                <p class="text-ink-400 truncate text-sm" [title]="row.detail">{{ row.detail }}</p>
              }
            </div>
            <div class="text-right">
              <p
                class="text-sm font-bold tracking-wider"
                [class]="statusColour(row.status)"
                [attr.data-test]="'status-' + row.key"
              >
                {{ t('status.' + row.status) }}
              </p>
              <p class="text-ink-600 text-xs">
                {{ row.blocking ? t('blocking') : t('nonBlocking') }}
              </p>
            </div>
          </div>
        }
      </div>

      <!-- Degraded subsystems get a plain sentence about what still works. -->
      @if (health.health() && !health.printerHealthy()) {
        <div class="panel border-warn-500/60 bg-warn-500/10 mt-4 p-5" data-test="printer-degraded">
          <p class="text-warn-400 text-lg font-semibold">{{ t('printerDegraded') }}</p>
          <p class="text-ink-200 mt-1">{{ t('printerDegradedHint') }}</p>
        </div>
      }

      @if (health.health(); as current) {
        <div class="panel mt-4 p-5" data-test="event-log">
          <p class="text-ink-400 text-sm tracking-wide uppercase">{{ t('eventLog') }}</p>
          <dl class="mt-3 grid grid-cols-2 gap-y-2 text-base">
            <dt class="text-ink-400">{{ t('events', { count: current.events }) }}</dt>
            <dd class="plate-text text-right">{{ current.events }}</dd>
            <dt class="text-ink-400">{{ t('headSeq') }}</dt>
            <dd class="plate-text text-right">{{ current.head.seq }}</dd>
            <dt class="text-ink-400">{{ t('outboxPending') }}</dt>
            <dd class="plate-text text-right" data-test="outbox-pending">
              {{ current.outbox.pending }}
            </dd>
          </dl>
          <p class="text-ink-600 mt-3 font-mono text-xs break-all">{{ current.head.hash }}</p>
        </div>
      }

      <p class="text-ink-600 mt-4 text-center text-xs">
        {{ t('lastChecked') }} {{ lastChecked() }} · live feed
        {{ live.connected() ? 'connected' : 'reconnecting' }}
      </p>
    </div>
  `,
})
export class HealthScreen {
  protected readonly health = inject(HealthService);
  protected readonly live = inject(LiveService);

  protected readonly lastChecked = computed(() => clockTime(this.health.lastCheckedAt()));

  protected refresh(): void {
    void this.health.refresh();
  }

  protected statusColour(status: string): string {
    switch (status) {
      case 'ok':
        return 'text-good-400';
      case 'degraded':
        return 'text-warn-400';
      case 'down':
        return 'text-bad-400';
      default:
        return 'text-ink-400';
    }
  }
}
