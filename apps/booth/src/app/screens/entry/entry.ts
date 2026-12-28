import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { TranslocoDirective } from '@jsverse/transloco';
import { ButtonModule } from 'primeng/button';
import { SelectModule } from 'primeng/select';
import type { VehicleType } from '@controlpark/shared';
import { normalizePlate } from '@controlpark/shared/plate';
import { BoothApi } from '../../core/api';
import type { ApiError } from '../../core/api-error';
import { AuthService } from '../../core/auth';
import { Command, newAttemptId } from '../../core/command';
import { EntryService } from '../../core/entry';
import { HealthService } from '../../core/health';
import { LiveService } from '../../core/live';
import { ShiftService } from '../../core/shift';
import { SiteService } from '../../core/site';
import { clockTime } from '../../core/format';
import { ErrorBlock } from '../../ui/error-block';
import { PlateField } from '../../ui/plate-field';
import { TicketView } from '../../ui/ticket-view';
import { PendingCard } from './pending-card';
import type {
  ConfirmEntryRequest,
  ConfirmEntryResponse,
  PendingEntryRow,
  PrintResult,
} from '../../core/contract';

type Mode = 'camera' | 'manual';

/**
 * The entry screen.
 *
 * The whole screen exists to make one action fast: *this car, that plate, admit it*. So the pending
 * list is on the left and the action panel on the right, and the primary button is always in the
 * same place, always the largest thing on screen.
 *
 * Nothing in the pending list is created here. A card exists because the site server recorded a
 * `PlateSighted` event; CONFIRM sends a command and the server decides whether a session opens. If
 * the attendant changes the plate first, the server records a `PlateCorrected` event alongside the
 * session — the correction is training data, not a silent overwrite.
 */
@Component({
  selector: 'app-entry',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonModule,
    ErrorBlock,
    FormsModule,
    PendingCard,
    PlateField,
    SelectModule,
    TicketView,
    TranslocoDirective,
  ],
  template: `
    <div class="grid h-full grid-cols-1 gap-5 p-5 lg:grid-cols-[minmax(20rem,26rem)_1fr]">
      <!-- ── waiting vehicles ─────────────────────────────────────────────────────────────── -->
      <section class="flex min-h-0 flex-col" *transloco="let t; prefix: 'entry'">
        <div class="mb-3 flex items-baseline justify-between">
          <h1 class="text-lg font-semibold tracking-wide uppercase">{{ t('waiting') }}</h1>
          <span class="text-ink-400 text-sm" data-test="pending-count">{{ entries.count() }}</span>
        </div>

        <div class="scroll-pane flex min-h-0 flex-1 flex-col gap-3" data-test="pending-list">
          @for (row of entries.ordered(); track row.sighting_id) {
            <app-pending-card
              [entry]="row"
              [now]="tick()"
              [selected]="selected()?.sighting_id === row.sighting_id"
              (picked)="select(row)"
            />
          } @empty {
            <div class="panel text-ink-400 p-6 text-center" data-test="pending-empty">
              @if (!health.anprUsable()) {
                <p class="text-warn-400 text-lg font-semibold">{{ t('anprDown') }}</p>
                <p class="mt-2 text-sm">{{ t('anprDownHint') }}</p>
              } @else {
                <p class="text-lg">{{ t('none') }}</p>
                <p class="mt-2 text-sm">{{ t('noneHint') }}</p>
              }
            </div>
          }
        </div>

        <p-button
          styleClass="w-full touch-target mt-3"
          severity="secondary"
          [label]="t('manual')"
          data-test="manual-entry"
          (onClick)="startManual()"
        />
      </section>

      <!-- ── action panel ─────────────────────────────────────────────────────────────────── -->
      <section class="min-h-0" *transloco="let t; prefix: 'entry'">
        @if (!shift.isOpen()) {
          <div class="panel h-full p-8 text-center" data-test="no-shift">
            <p class="text-warn-400 text-2xl font-semibold">{{ t('noShift') }}</p>
            <p class="text-ink-400 mx-auto mt-3 max-w-md">{{ t('noShiftHint') }}</p>
            <p-button
              styleClass="touch-target mt-6"
              [label]="t('openShift')"
              (onClick)="goToShift()"
            />
          </div>
        } @else if (!site.gateIn()) {
          <div class="panel h-full p-8 text-center" data-test="no-gate">
            <p class="text-warn-400 text-2xl font-semibold">{{ t('noGate') }}</p>
            <p class="text-ink-400 mx-auto mt-3 max-w-md">{{ t('noGateHint') }}</p>
          </div>
        } @else if (confirmed(); as done) {
          <!-- success state: unmistakable, and the next action is one button away -->
          <div class="panel border-good-500/60 h-full p-8 text-center" data-test="entry-success">
            <p class="text-good-400 text-2xl font-semibold tracking-wide uppercase">
              {{ t('confirmed') }}
            </p>
            <p class="plate-text mt-5 text-6xl" data-test="confirmed-plate">
              {{ done.session.plate }}
            </p>
            <p class="text-ink-400 mt-4">
              {{ t('ticket') }}
              <span class="plate-text text-ink-200">{{ done.ticket.serial }}</span>
            </p>
            <p class="text-ink-400 mt-1">{{ entryClock(done) }}</p>
            @if (!printedOnPaper(done.print)) {
              <p class="text-warn-400 mt-3 text-sm" data-test="print-fallback">
                {{ t('notPrinted') }}
              </p>
            }
            <div class="mt-8 flex justify-center gap-4">
              <p-button
                styleClass="touch-target !text-lg"
                severity="secondary"
                [label]="t('viewTicket')"
                data-test="view-ticket"
                (onClick)="showTicket.set(true)"
              />
              <p-button
                styleClass="touch-target !text-lg"
                [label]="t('newEntry')"
                data-test="new-entry"
                (onClick)="startOver()"
              />
            </div>
          </div>
        } @else if (mode() === 'manual' || selected()) {
          <div class="panel flex h-full flex-col p-6" data-test="confirm-panel">
            <header class="flex items-baseline justify-between">
              <h2 class="text-lg font-semibold tracking-wide uppercase">
                {{ mode() === 'manual' ? t('manualTitle') : t('confirm') }}
              </h2>
              <button
                type="button"
                class="text-ink-400 hover:text-ink-200 text-sm"
                data-test="cancel-entry"
                (click)="startOver()"
              >
                {{ t('cancel') }}
              </button>
            </header>

            @if (mode() === 'manual') {
              <p class="text-ink-400 mt-2 max-w-xl text-sm">{{ t('manualHint') }}</p>
            } @else if (selected(); as pick) {
              <div class="panel-raised mt-4 p-4">
                <p class="text-ink-400 text-xs tracking-widest uppercase">{{ t('aiRead') }}</p>
                <p class="plate-text mt-1 text-3xl" data-test="ai-read">
                  {{ pick.plate ?? pick.plate_raw }}
                </p>
              </div>
            }

            <div class="mt-5 max-w-md">
              <app-plate-field
                [(value)]="plate"
                [label]="t('plate')"
                testId="confirm-plate"
                (submitted)="confirm()"
              />
            </div>

            <div class="mt-4 max-w-xs">
              <span
                id="vehicle-type-label"
                class="text-ink-400 text-sm font-medium tracking-wide uppercase"
              >
                {{ t('vehicleType') }}
              </span>
              <p-select
                class="mt-1 block"
                styleClass="w-full"
                data-test="vehicle-type"
                ariaLabelledBy="vehicle-type-label"
                [options]="vehicleOptions()"
                optionLabel="label"
                optionValue="value"
                [ngModel]="vehicleType()"
                (ngModelChange)="vehicleType.set($event)"
              />
            </div>

            <!-- Catching up after the system was down: bill from when the car actually arrived,
                 not from when the attendant got round to typing it. -->
            @if (mode() === 'manual') {
              <div class="mt-4">
                <span class="text-ink-400 text-sm font-medium tracking-wide uppercase">
                  {{ t('arrived') }}
                </span>
                <div class="mt-1 flex flex-wrap gap-2">
                  @for (option of arrivalOptions; track option.minutes) {
                    <button
                      type="button"
                      class="touch-target rounded border px-4 text-base"
                      [class]="
                        arrivedMinutesAgo() === option.minutes
                          ? 'border-brand-500 bg-brand-600/20 text-white'
                          : 'border-ink-600 bg-ink-850 text-ink-200 hover:border-ink-400'
                      "
                      [attr.data-test]="'arrived-' + option.minutes"
                      (click)="arrivedMinutesAgo.set(option.minutes)"
                    >
                      {{ option.minutes === 0 ? t('arrivedNow') : option.label }}
                    </button>
                  }
                </div>
              </div>
            }

            @if (corrected()) {
              <p class="text-warn-400 mt-4 text-sm" data-test="correction-notice">
                The camera read
                <span class="plate-text">{{ selected()?.plate ?? selected()?.plate_raw }}</span
                >. Confirming will record a plate correction against this vehicle.
              </p>
            }

            @if (confirm$.error(); as failure) {
              <div class="mt-5 max-w-xl">
                @if (failure.code === 'session_already_open') {
                  <div
                    class="panel border-warn-500/60 bg-warn-500/10 p-4"
                    role="alert"
                    data-test="already-parked"
                  >
                    <p class="text-warn-400 text-lg font-semibold">{{ t('alreadyParked') }}</p>
                    <p class="text-ink-200 mt-1">
                      {{ t('alreadyParkedHint', { time: alreadyParkedAt(failure) }) }}
                    </p>
                    <p-button
                      styleClass="touch-target mt-4"
                      severity="secondary"
                      label="Go to Exit"
                      (onClick)="goToExit()"
                    />
                  </div>
                } @else {
                  <app-error-block
                    [error]="failure"
                    (retry)="confirm()"
                    (dismissed)="confirm$.dismissError()"
                  />
                }
              </div>
            }

            <div class="mt-auto flex gap-4 pt-6">
              <p-button
                styleClass="touch-target !text-xl grow"
                [label]="confirm$.busy() ? t('confirming') : t('confirm')"
                data-test="confirm-entry"
                [loading]="confirm$.busy()"
                [disabled]="!plate().trim() || confirm$.busy()"
                (onClick)="confirm()"
              />
              @if (mode() === 'camera' && selected()) {
                <p-button
                  styleClass="touch-target"
                  severity="secondary"
                  [label]="t('dismiss')"
                  data-test="dismiss-entry"
                  [disabled]="confirm$.busy()"
                  (onClick)="dismiss()"
                />
              }
            </div>
          </div>
        } @else {
          <div
            class="panel text-ink-400 flex h-full items-center justify-center p-8 text-center"
            data-test="entry-idle"
          >
            <div>
              <p class="text-xl">{{ t('none') }}</p>
              <p class="mt-2 text-sm">{{ t('noneHint') }}</p>
            </div>
          </div>
        }
      </section>
    </div>

    @if (showTicket() && confirmed(); as done) {
      <app-ticket-view
        [session]="done.session"
        [code]="done.ticket.code"
        [serial]="done.ticket.serial"
        [print]="done.print"
        [reprinting]="reprinting()"
        (reprint)="reprint(done.session.session_id)"
        (closed)="showTicket.set(false)"
      />
    }
  `,
})
export class EntryScreen {
  private readonly api = inject(BoothApi);
  private readonly auth = inject(AuthService);
  private readonly live = inject(LiveService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly entries = inject(EntryService);
  protected readonly health = inject(HealthService);
  protected readonly shift = inject(ShiftService);
  protected readonly site = inject(SiteService);

  protected readonly mode = signal<Mode>('camera');
  protected readonly selected = signal<PendingEntryRow | null>(null);
  protected readonly plate = signal('');
  protected readonly vehicleType = signal<VehicleType>('car');
  protected readonly showTicket = signal(false);
  /** Manual entry only: how long ago the vehicle actually arrived. 0 = now. */
  protected readonly arrivedMinutesAgo = signal(0);
  protected readonly arrivalOptions = [
    { minutes: 0, label: 'Now' },
    { minutes: 15, label: '15 min ago' },
    { minutes: 30, label: '30 min ago' },
    { minutes: 60, label: '1 hour ago' },
    { minutes: 120, label: '2 hours ago' },
  ];
  protected readonly reprinting = signal(false);
  /** Ticks once a second so "seen 12s ago" keeps counting. */
  protected readonly tick = signal(Date.now());

  /**
   * One attempt per vehicle. Minted when the attendant picks a card or opens the manual form, and
   * reused by every retry — so a timed-out CONFIRM pressed again returns the session the server
   * already opened instead of admitting the car twice.
   */
  private attempt = newAttemptId();

  protected readonly confirm$ = new Command<ConfirmEntryRequest, ConfirmEntryResponse>(
    (input, key) => this.api.confirmEntry(input, key),
  );

  protected readonly confirmed = computed(() =>
    this.confirm$.state() === 'success' ? this.confirm$.result() : null,
  );

  /** True when the attendant has changed what the camera read. */
  protected readonly corrected = computed(() => {
    const pick = this.selected();
    if (!pick) return false;
    const typed = normalizePlate(this.plate());
    return typed !== null && typed !== pick.plate;
  });

  protected readonly vehicleOptions = computed(() => {
    const types = this.site.vehicleTypes();
    const labels: Record<string, string> = {
      car: 'Car',
      motorcycle: 'Motorcycle',
      rickshaw: 'Rickshaw',
      van: 'Van',
      heavy: 'Heavy vehicle',
    };
    return (types.length ? types : (['car'] as VehicleType[])).map((value) => ({
      value,
      label: labels[value] ?? value,
    }));
  });

  constructor() {
    void this.entries.refresh();

    // The live feed only says "something changed". The authoritative list always comes from REST,
    // which is also what makes a reconnection after a disconnect self-healing: `revision` bumps on
    // every reconnect, so the booth re-reads instead of trusting what it did or did not receive.
    effect(() => {
      this.live.revision();
      untracked(() => void this.entries.refresh());
    });

    const timer = setInterval(() => this.tick.set(Date.now()), 1_000);
    this.destroyRef.onDestroy(() => clearInterval(timer));

    // A card the attendant is looking at can be confirmed by someone else, or expire. Keep the
    // selection honest rather than letting them press CONFIRM on a vehicle that is already in.
    effect(() => {
      const rows = this.entries.pending();
      const current = untracked(() => this.selected());
      if (!current) return;
      if (!rows.some((row) => row.sighting_id === current.sighting_id)) {
        untracked(() => {
          if (this.confirm$.state() !== 'success') this.clearSelection();
        });
      }
    });
  }

  protected select(row: PendingEntryRow): void {
    this.confirm$.reset();
    this.attempt = newAttemptId();
    this.mode.set('camera');
    this.selected.set(row);
    this.plate.set(row.plate ?? row.plate_raw);
    this.vehicleType.set(row.vehicle_type ?? 'car');
    this.showTicket.set(false);
  }

  protected startManual(): void {
    this.confirm$.reset();
    this.attempt = newAttemptId();
    this.mode.set('manual');
    this.selected.set(null);
    this.plate.set('');
    this.vehicleType.set(this.site.vehicleTypes()[0] ?? 'car');
    this.arrivedMinutesAgo.set(0);
    this.showTicket.set(false);
  }

  protected startOver(): void {
    this.confirm$.reset();
    this.clearSelection();
    this.showTicket.set(false);
    void this.entries.refresh();
  }

  protected async confirm(): Promise<void> {
    const gateId = this.site.gateIn();
    if (!gateId) return;
    const pick = this.selected();
    const backdateMinutes = pick ? 0 : this.arrivedMinutesAgo();
    const result = await this.confirm$.execute(
      {
        ...(pick ? { sightingId: pick.sighting_id } : {}),
        plate: this.plate().trim(),
        vehicleType: this.vehicleType(),
        gateId,
        ...(backdateMinutes > 0 ? { entryTs: Date.now() - backdateMinutes * 60_000 } : {}),
      },
      this.attempt,
    );
    if (result) {
      this.showTicket.set(true);
      void this.entries.refresh();
      void this.shift.refresh();
    } else {
      const failure = this.confirm$.error();
      if (failure) await this.auth.handleAuthFailure(failure);
    }
  }

  protected async dismiss(): Promise<void> {
    const pick = this.selected();
    if (!pick) return;
    await this.entries.dismiss(pick.sighting_id);
    this.clearSelection();
  }

  protected async reprint(sessionId: string): Promise<void> {
    this.reprinting.set(true);
    try {
      const print = await this.api.reprint(sessionId);
      const current = this.confirm$.result();
      if (current) this.confirm$.result.set({ ...current, print });
    } catch {
      /* the ticket is on screen regardless; the health screen reports the printer */
    } finally {
      this.reprinting.set(false);
    }
  }

  protected goToShift(): void {
    void this.router.navigate(['/shift']);
  }

  protected goToExit(): void {
    void this.router.navigate(['/exit']);
  }

  protected entryClock(done: ConfirmEntryResponse): string {
    return clockTime(done.session.entry_ts);
  }

  protected printedOnPaper(print: PrintResult | null): boolean {
    return print?.output === 'escpos';
  }

  /** `session_already_open` carries when the vehicle was admitted; the attendant needs that. */
  protected alreadyParkedAt(failure: ApiError): string {
    const entryTs = (failure.details as { entryTs?: number })?.entryTs;
    return entryTs ? clockTime(entryTs) : '—';
  }

  private clearSelection(): void {
    this.selected.set(null);
    this.mode.set('camera');
    this.plate.set('');
  }
}
