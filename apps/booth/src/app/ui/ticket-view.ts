import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { TranslocoDirective } from '@jsverse/transloco';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import { QrCode } from './qr-code';
import { SiteService } from '../core/site';
import { dateTime } from '../core/format';
import type { PrintResult, SessionRow } from '../core/contract';

/**
 * The parking slip, on screen.
 *
 * This is the *same* ticket the printer gets — not a preview of a different thing. The QR carries
 * the server's signed CP1 code verbatim, so a slip shown here can be scanned at exit and verified
 * offline exactly like a printed one. That is what makes the digital ticket a real fallback for a
 * jammed printer rather than a placeholder.
 *
 * The print outcome is reported honestly: if the printer refused and the server fell back to the
 * preview, the panel says so. It never claims a slip came out of a machine that is not there.
 */
@Component({
  selector: 'app-ticket-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonModule, DialogModule, QrCode, TranslocoDirective],
  template: `
    <p-dialog
      [visible]="true"
      [modal]="true"
      [closable]="false"
      [draggable]="false"
      [style]="{ width: '30rem', maxWidth: '95vw' }"
      *transloco="let t; prefix: 'ticket'"
    >
      <ng-template #header>
        <h2 class="text-xl font-semibold">{{ t('title') }}</h2>
      </ng-template>

      <div class="panel-raised p-5" data-test="ticket">
        <div class="text-center">
          <p class="text-ink-200 text-sm tracking-[0.3em]">CONTROLPARK</p>
          <p class="text-ink-400 text-sm">{{ site.lotName() }}</p>
          @if (site.demo()) {
            <p class="text-warn-400 mt-1 text-sm font-bold tracking-widest">*** DEMO ***</p>
          }
        </div>

        <div class="border-ink-700 my-4 border-t"></div>

        <p class="plate-text text-center text-4xl" data-test="ticket-plate">
          {{ session().plate }}
        </p>

        <dl class="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-base">
          <dt class="text-ink-400">{{ t('vehicle') }}</dt>
          <dd class="text-right">{{ session().vehicle_type }}</dd>
          <dt class="text-ink-400">{{ t('entry') }}</dt>
          <dd class="text-right">{{ entryTime() }}</dd>
          <dt class="text-ink-400">{{ t('serial') }}</dt>
          <dd class="plate-text text-right" data-test="ticket-serial">{{ serial() }}</dd>
        </dl>

        <div class="mt-5 flex justify-center">
          <app-qr-code [value]="code()" [size]="190" />
        </div>
        <p class="text-ink-400 mt-3 text-center text-xs">{{ t('qrHint') }}</p>

        @if (site.demo()) {
          <p class="text-warn-400 mt-3 text-center text-xs">{{ t('demo') }}</p>
        }
      </div>

      <p class="text-ink-400 mt-3 text-center text-sm" data-test="print-outcome">
        @if (printedOnPaper()) {
          {{ t('printedVia', { output: print()!.output }) }}
        } @else {
          {{ t('notPrinted') }}
        }
      </p>

      <ng-template #footer>
        <div class="flex w-full gap-3">
          <p-button
            [label]="t('reprint')"
            severity="secondary"
            styleClass="touch-target w-full"
            [loading]="reprinting()"
            (onClick)="reprint.emit()"
          />
          <p-button
            [label]="t('close')"
            styleClass="touch-target w-full"
            data-test="ticket-close"
            (onClick)="closed.emit()"
          />
        </div>
      </ng-template>
    </p-dialog>
  `,
})
export class TicketView {
  protected readonly site = inject(SiteService);

  readonly session = input.required<SessionRow>();
  /** The signed CP1 payload from the server. Never constructed here. */
  readonly code = input.required<string>();
  readonly serial = input.required<string>();
  readonly print = input<PrintResult | null>(null);
  readonly reprinting = input(false);

  readonly closed = output();
  readonly reprint = output();

  protected readonly entryTime = computed(() => dateTime(this.session().entry_ts));

  /**
   * Did paper actually come out? `escpos` means the bytes reached a printer. Anything else — the
   * preview output, or an escpos attempt that fell back — did not produce a slip, and saying
   * otherwise would send a driver away expecting one.
   */
  protected readonly printedOnPaper = computed(() => this.print()?.output === 'escpos');
}
