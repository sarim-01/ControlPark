import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { TranslocoDirective } from '@jsverse/transloco';
import { HealthService } from '../core/health';
import { LiveService } from '../core/live';
import { SiteService } from '../core/site';
import { StatusDot } from '../ui/status-dot';

/**
 * The one line in the header that tells an attendant whether the system is working.
 *
 * It draws the distinction Phase 4 exists to make visible: *parking* is operational as long as the
 * site server answers, whatever the internet is doing. A plaza with a cut fibre shows "Parking
 * operational · Cloud offline" and keeps admitting cars. Only the site server going quiet is
 * reported as trouble, because only that stops commands from being committed.
 */
@Component({
  selector: 'app-status-bar',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [StatusDot, TranslocoDirective],
  template: `
    <div class="flex items-center gap-5 text-sm" *transloco="let t; prefix: 'status'">
      @if (!health.parkingOperational()) {
        <span class="text-bad-400 flex items-center gap-2 font-semibold" data-test="site-down">
          <app-status-dot status="down" />
          {{ t('siteDown') }}
        </span>
      } @else {
        <span class="flex items-center gap-2" data-test="parking-status">
          <app-status-dot [status]="parkingStatus()" />
          <span class="text-ink-200">{{ t('parkingOperational') }}</span>
        </span>
        <span class="text-ink-400 flex items-center gap-2" data-test="cloud-status">
          <app-status-dot status="offline" />
          {{ t('cloudOffline') }}
        </span>
      }

      <span class="flex items-center gap-2" [title]="liveTitle()" data-test="live-status">
        <app-status-dot [status]="live.connected() ? 'ok' : 'degraded'" />
        <span class="text-ink-400">
          {{ live.connected() ? t('live') : t('connecting') }}
        </span>
      </span>

      @if (site.demo()) {
        <span
          class="text-warn-400 border-warn-500/60 rounded border px-2 py-0.5 text-xs font-bold tracking-widest"
          data-test="demo-badge"
          >DEMO</span
        >
      }
    </div>
  `,
})
export class StatusBar {
  protected readonly health = inject(HealthService);
  protected readonly live = inject(LiveService);
  protected readonly site = inject(SiteService);

  /**
   * A dead printer or a dead camera degrades the booth; it does not stop parking. Only the server
   * and its database are fatal, and those are handled by the branch above.
   */
  protected readonly parkingStatus = computed(() => {
    const degraded = this.health
      .subsystems()
      .some((row) => !row.blocking && (row.status === 'down' || row.status === 'degraded'));
    return degraded ? ('degraded' as const) : ('ok' as const);
  });

  protected readonly liveTitle = computed(() =>
    this.live.connected()
      ? 'Live updates connected'
      : `Reconnecting to the live feed (attempt ${this.live.reconnects()})`,
  );
}
