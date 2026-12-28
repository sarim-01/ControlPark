import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslocoDirective } from '@jsverse/transloco';
import { ButtonModule } from 'primeng/button';
import { DialogModule } from 'primeng/dialog';
import type { PaymentMethod } from '@controlpark/shared';
import { BoothApi } from '../../core/api';
import { AuthService } from '../../core/auth';
import { Command, newAttemptId } from '../../core/command';
import { ExitService } from '../../core/exit';
import { ShiftService } from '../../core/shift';
import { SiteService } from '../../core/site';
import { clockTime, duration, minutesSince, money } from '../../core/format';
import { ErrorBlock } from '../../ui/error-block';
import { PlateField } from '../../ui/plate-field';
import type {
  CloseExitResponse,
  LostTicketResponse,
  PaymentResponse,
  SessionRow,
  VoidResponse,
} from '../../core/contract';

/**
 * The exit screen: find the vehicle, show what it owes, take the money, let it out.
 *
 * Two things this screen deliberately does not do. It does not calculate a fee — every rupee shown
 * comes from the site server, priced under the tariff version the vehicle *entered* on, so the
 * booth cannot disagree with the receipt. And it does not invent a "closed" state: after the close
 * command it shows the session exactly as the server returned it.
 *
 * The payment button disables itself the moment it is pressed and stays disabled until the server
 * answers. If the answer never comes, the error block offers RETRY — which resends the *same*
 * idempotency key, so a driver cannot be charged twice for one stay.
 */
@Component({
  selector: 'app-exit',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [ExitService],
  imports: [ButtonModule, DialogModule, ErrorBlock, FormsModule, PlateField, TranslocoDirective],
  template: `
    <div class="mx-auto h-full max-w-5xl p-5" *transloco="let t; prefix: 'exit'">
      <!-- ── search ───────────────────────────────────────────────────────────────────────── -->
      @if (flow.step() === 'search' || flow.step() === 'choose') {
        <div class="panel p-6">
          <h1 class="text-lg font-semibold tracking-wide uppercase">{{ t('title') }}</h1>
          <p class="text-ink-400 mt-1 text-sm">{{ t('searchHint') }}</p>

          <div class="mt-5 flex flex-wrap items-end gap-4">
            <div class="min-w-72 grow">
              <app-plate-field
                [(value)]="term"
                [label]="t('searchLabel')"
                testId="exit-search"
                [acceptTicket]="true"
                (submitted)="search()"
              />
            </div>
            <p-button
              styleClass="touch-target !text-lg"
              data-test="exit-search-button"
              [label]="flow.searching() ? t('searching') : t('search')"
              [loading]="flow.searching()"
              [disabled]="!term().trim() || flow.searching()"
              (onClick)="search()"
            />
          </div>

          @if (flow.error(); as failure) {
            <div class="mt-5">
              @if (failure.kind === 'not_found') {
                <div class="panel border-warn-500/60 bg-warn-500/10 p-4" data-test="exit-not-found">
                  <p class="text-warn-400 text-lg font-semibold">{{ t('notFound') }}</p>
                  <div class="mt-4 flex flex-wrap gap-3">
                    <p-button
                      styleClass="touch-target"
                      severity="secondary"
                      [label]="t('searchAgain')"
                      (onClick)="clearSearch()"
                    />
                    <p-button
                      styleClass="touch-target"
                      severity="secondary"
                      data-test="browse-open"
                      [label]="t('manualLookup')"
                      (onClick)="browseOpen()"
                    />
                  </div>
                </div>
              } @else {
                <app-error-block [error]="failure" (retry)="search()" (dismissed)="clearSearch()" />
              }
            </div>
          }

          @if (flow.candidates()?.length) {
            <div class="mt-6" data-test="exit-candidates">
              <p class="text-warn-400 text-base font-semibold">{{ t('ambiguous') }}</p>
              <p class="text-ink-400 mt-1 text-sm">{{ t('ambiguousHint') }}</p>
              <div class="mt-3 grid gap-3 sm:grid-cols-2">
                @for (row of flow.candidates(); track row.session.session_id) {
                  <button
                    type="button"
                    class="panel-raised hover:border-brand-500 p-4 text-left"
                    [attr.data-test]="'candidate-' + row.session.plate"
                    (click)="choose(row.session)"
                  >
                    <span class="plate-text text-2xl">{{ row.session.plate }}</span>
                    <span class="text-ink-400 mt-2 block text-sm">
                      {{ t('entered') }} {{ time(row.session.entry_ts) }} ·
                      {{ stay(row.session) }}
                    </span>
                    @if (row.quote; as quote) {
                      <span class="text-ink-200 mt-1 block text-sm">{{ cash(quote.feePkr) }}</span>
                    }
                  </button>
                }
              </div>
            </div>
          }

          @if (browsed()) {
            <div class="mt-6" data-test="open-sessions">
              <p class="text-ink-400 text-sm tracking-wide uppercase">{{ t('openSessions') }}</p>
              @if (!openList().length) {
                <p class="text-ink-400 mt-3" data-test="no-open-sessions">
                  {{ t('noOpenSessions') }}
                </p>
              }
              <div class="mt-3 grid gap-3 sm:grid-cols-3">
                @for (row of openList(); track row.session_id) {
                  <button
                    type="button"
                    class="panel-raised hover:border-brand-500 p-3 text-left"
                    [attr.data-test]="'open-' + row.plate"
                    (click)="choose(row)"
                  >
                    <span class="plate-text text-xl">{{ row.plate }}</span>
                    <span class="text-ink-400 mt-1 block text-xs">
                      {{ t('entered') }} {{ time(row.entry_ts) }}
                    </span>
                  </button>
                }
              </div>
            </div>
          }
        </div>
      }

      <!-- ── the vehicle, its fee, and the money ──────────────────────────────────────────── -->
      @if (flow.session(); as session) {
        @if (flow.step() === 'review' || flow.step() === 'paid') {
          <div class="panel mt-5 p-6" data-test="exit-review">
            <div class="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p class="plate-text text-5xl" data-test="exit-plate">{{ session.plate }}</p>
                <p class="text-ink-400 mt-2 text-sm">
                  {{ flow.matchedBy() === 'ticket' ? t('matchedByTicket') : t('matchedByPlate') }}
                </p>
              </div>
              <dl class="grid grid-cols-2 gap-x-8 gap-y-2 text-base">
                <dt class="text-ink-400">{{ t('entered') }}</dt>
                <dd class="text-right">{{ time(session.entry_ts) }}</dd>
                <dt class="text-ink-400">{{ t('stay') }}</dt>
                <dd class="text-right" data-test="exit-duration">{{ stay(session) }}</dd>
                <dt class="text-ink-400">{{ t('ticketId') }}</dt>
                <dd class="plate-text text-right text-sm">{{ session.session_id.slice(0, 8) }}</dd>
              </dl>
            </div>

            @if (flow.lostTicket()) {
              <p class="text-warn-400 mt-4 text-sm font-semibold" data-test="lost-ticket-applied">
                {{ t('lostTicketApplied') }}
              </p>
            }

            <!-- The amount. Server-calculated, never computed here. -->
            <div class="border-ink-700 mt-6 border-t pt-6 text-center">
              @if (flow.settled()) {
                <p class="text-good-400 text-lg tracking-wide uppercase">{{ t('alreadyPaid') }}</p>
                <p class="plate-text text-good-400 mt-2 text-5xl" data-test="amount-due">
                  {{ cash(flow.feePkr()) }}
                </p>
              } @else {
                <p class="text-ink-400 text-lg tracking-wide uppercase">{{ t('amountDue') }}</p>
                <p class="plate-text mt-2 text-6xl" data-test="amount-due">
                  {{ cash(flow.amountDuePkr()) }}
                </p>
              }
            </div>

            @if (!flow.settled()) {
              <div class="mt-6">
                <p class="text-ink-400 text-sm tracking-wide uppercase">{{ t('method') }}</p>
                <div class="mt-2 grid grid-cols-3 gap-3">
                  @for (option of methods; track option.value) {
                    <button
                      type="button"
                      class="touch-target rounded border text-lg font-semibold"
                      [class]="
                        method() === option.value
                          ? 'border-brand-500 bg-brand-600/20 text-white'
                          : 'border-ink-600 bg-ink-850 text-ink-200 hover:border-ink-400'
                      "
                      [attr.data-test]="'method-' + option.value"
                      [disabled]="pay$.busy()"
                      (click)="method.set(option.value)"
                    >
                      {{ t(option.key) }}
                    </button>
                  }
                </div>
              </div>
            }

            @if (pay$.error(); as failure) {
              <div class="mt-5">
                <app-error-block
                  [error]="failure"
                  (retry)="recordPayment()"
                  (dismissed)="pay$.dismissError()"
                />
              </div>
            }
            @if (close$.error(); as failure) {
              <div class="mt-5">
                <app-error-block
                  [error]="failure"
                  (retry)="completeExit()"
                  (dismissed)="close$.dismissError()"
                />
              </div>
            }
            @if (lost$.error(); as failure) {
              <div class="mt-5">
                <app-error-block [error]="failure" (dismissed)="lost$.dismissError()" />
              </div>
            }
            @if (void$.error(); as failure) {
              <div class="mt-5">
                <app-error-block [error]="failure" (dismissed)="void$.dismissError()" />
              </div>
            }

            <div class="mt-7 flex flex-wrap gap-4">
              @if (!flow.settled()) {
                <p-button
                  styleClass="touch-target !text-xl grow"
                  data-test="record-payment"
                  [label]="pay$.busy() ? t('recording') : t('recordPayment')"
                  [loading]="pay$.busy()"
                  [disabled]="pay$.busy()"
                  (onClick)="recordPayment()"
                />
              } @else {
                <p-button
                  styleClass="touch-target !text-xl grow"
                  data-test="complete-exit"
                  [label]="close$.busy() ? t('closing') : t('close')"
                  [loading]="close$.busy()"
                  [disabled]="close$.busy()"
                  (onClick)="completeExit()"
                />
              }
              @if (!flow.lostTicket() && !flow.settled()) {
                <p-button
                  styleClass="touch-target"
                  severity="secondary"
                  data-test="lost-ticket"
                  [label]="t('lostTicket')"
                  [disabled]="pay$.busy()"
                  (onClick)="lostDialog.set(true)"
                />
              }
              <!-- Void is supervisor-only. Hiding it keeps an attendant's screen honest; the
                   server refuses it regardless of what the booth shows. -->
              @if (auth.isSupervisor()) {
                <p-button
                  styleClass="touch-target"
                  severity="danger"
                  [outlined]="true"
                  data-test="void-session"
                  [label]="t('void')"
                  (onClick)="voidDialog.set(true)"
                />
              }
              <p-button
                styleClass="touch-target"
                severity="secondary"
                [text]="true"
                data-test="exit-cancel"
                [label]="t('searchAgain')"
                (onClick)="clearSearch()"
              />
            </div>
          </div>
        }

        <!-- ── done ───────────────────────────────────────────────────────────────────────── -->
        @if (flow.step() === 'closed') {
          <div class="panel border-good-500/60 mt-5 p-10 text-center" data-test="exit-complete">
            <p class="text-good-400 text-2xl font-semibold tracking-wide uppercase">
              {{ session.status === 'voided' ? t('voided') : t('closed') }}
            </p>
            <p class="plate-text mt-5 text-6xl">{{ session.plate }}</p>
            @if (session.fee_pkr !== null) {
              <p class="plate-text text-ink-200 mt-4 text-3xl" data-test="closed-fee">
                {{ cash(session.fee_pkr) }}
              </p>
            }
            <p class="text-ink-400 mt-2">{{ duration(session.duration_minutes) }}</p>
            <p-button
              styleClass="touch-target !text-lg mt-8"
              data-test="exit-done"
              [label]="t('done')"
              (onClick)="clearSearch()"
            />
          </div>
        }
      }
    </div>

    <!-- ── lost ticket ────────────────────────────────────────────────────────────────────── -->
    @if (lostDialog()) {
      <p-dialog
        [visible]="true"
        [modal]="true"
        [closable]="false"
        [draggable]="false"
        [style]="{ width: '28rem', maxWidth: '95vw' }"
      >
        <ng-template #header>
          <h2 class="text-xl font-semibold" *transloco="let t; prefix: 'exit'">
            {{ t('lostTicketTitle') }}
          </h2>
        </ng-template>
        <div *transloco="let t; prefix: 'exit'">
          <p class="text-ink-400 text-sm">{{ t('lostTicketHint') }}</p>
          <label class="mt-4 block">
            <span class="text-ink-400 text-sm">{{ t('cnic') }}</span>
            <input
              class="bg-ink-950 border-ink-600 mt-1 w-full rounded border px-3 py-2"
              inputmode="numeric"
              maxlength="4"
              data-test="lost-cnic"
              [ngModel]="cnic()"
              (ngModelChange)="cnic.set($event)"
            />
          </label>
          <label class="mt-3 block">
            <span class="text-ink-400 text-sm">{{ t('phone') }}</span>
            <input
              class="bg-ink-950 border-ink-600 mt-1 w-full rounded border px-3 py-2"
              inputmode="tel"
              data-test="lost-phone"
              [ngModel]="phone()"
              (ngModelChange)="phone.set($event)"
            />
          </label>
        </div>
        <ng-template #footer>
          <div class="flex w-full gap-3" *transloco="let t; prefix: 'exit'">
            <p-button
              styleClass="touch-target w-full"
              severity="secondary"
              label="Cancel"
              (onClick)="lostDialog.set(false)"
            />
            <p-button
              styleClass="touch-target w-full"
              data-test="confirm-lost-ticket"
              [label]="t('resolveLostTicket')"
              [loading]="lost$.busy()"
              [disabled]="lost$.busy()"
              (onClick)="applyLostTicket()"
            />
          </div>
        </ng-template>
      </p-dialog>
    }

    <!-- ── void ───────────────────────────────────────────────────────────────────────────── -->
    @if (voidDialog()) {
      <p-dialog
        [visible]="true"
        [modal]="true"
        [closable]="false"
        [draggable]="false"
        [style]="{ width: '28rem', maxWidth: '95vw' }"
      >
        <ng-template #header>
          <h2 class="text-bad-400 text-xl font-semibold" *transloco="let t; prefix: 'exit'">
            {{ t('voidTitle') }}
          </h2>
        </ng-template>
        <div *transloco="let t; prefix: 'exit'">
          <p class="text-ink-400 text-sm">{{ t('voidHint') }}</p>
          <label class="mt-4 block">
            <span class="text-ink-400 text-sm">{{ t('voidReason') }}</span>
            <textarea
              rows="3"
              class="bg-ink-950 border-ink-600 mt-1 w-full rounded border px-3 py-2"
              data-test="void-reason"
              [ngModel]="voidReason()"
              (ngModelChange)="voidReason.set($event)"
            ></textarea>
          </label>
        </div>
        <ng-template #footer>
          <div class="flex w-full gap-3" *transloco="let t; prefix: 'exit'">
            <p-button
              styleClass="touch-target w-full"
              severity="secondary"
              label="Cancel"
              (onClick)="voidDialog.set(false)"
            />
            <p-button
              styleClass="touch-target w-full"
              severity="danger"
              data-test="confirm-void"
              [label]="t('confirmVoid')"
              [loading]="void$.busy()"
              [disabled]="voidReason().trim().length < 3 || void$.busy()"
              (onClick)="confirmVoid()"
            />
          </div>
        </ng-template>
      </p-dialog>
    }
  `,
})
export class ExitScreen {
  private readonly api = inject(BoothApi);
  private readonly site = inject(SiteService);
  private readonly shift = inject(ShiftService);
  protected readonly auth = inject(AuthService);
  protected readonly flow = inject(ExitService);

  protected readonly term = signal('');
  protected readonly method = signal<PaymentMethod>('cash');
  protected readonly openList = signal<SessionRow[]>([]);
  /** True once the attendant has asked to see what is inside, even if the answer is "nothing". */
  protected readonly browsed = signal(false);
  protected readonly lostDialog = signal(false);
  protected readonly voidDialog = signal(false);
  protected readonly cnic = signal('');
  protected readonly phone = signal('');
  protected readonly voidReason = signal('');

  protected readonly methods = [
    { value: 'cash' as PaymentMethod, key: 'cash' },
    { value: 'raast' as PaymentMethod, key: 'raast' },
    { value: 'exempt' as PaymentMethod, key: 'exempt' },
  ];

  /** One attempt per vehicle at the barrier; every retry of that vehicle reuses its key. */
  private attempt = newAttemptId();

  protected readonly pay$ = new Command<
    { sessionId: string; amountPkr: number; method: PaymentMethod },
    PaymentResponse
  >((input, key) => this.api.recordPayment(input, key));

  protected readonly close$ = new Command<
    { sessionId: string; gateId: string; method: 'plate' | 'ticket' | 'lost' },
    CloseExitResponse
  >((input, key) => this.api.closeExit(input, key));

  protected readonly lost$ = new Command<
    { sessionId: string; cnicLast4?: string; phone?: string },
    LostTicketResponse
  >(({ sessionId, ...rest }, key) => this.api.resolveLostTicket(sessionId, rest, key));

  protected readonly void$ = new Command<{ sessionId: string; reason: string }, VoidResponse>(
    (input, key) => this.api.voidSession(input.sessionId, input.reason, key),
  );

  protected readonly cash = money;
  protected readonly duration = duration;
  protected readonly time = clockTime;

  protected readonly closedSession = computed(() => this.close$.result()?.session ?? null);

  protected async search(): Promise<void> {
    this.resetCommands();
    this.openList.set([]);
    this.browsed.set(false);
    await this.flow.search(this.term());
  }

  protected async choose(session: SessionRow): Promise<void> {
    this.resetCommands();
    this.openList.set([]);
    this.browsed.set(false);
    await this.flow.choose(session);
  }

  protected clearSearch(): void {
    this.resetCommands();
    this.term.set('');
    this.openList.set([]);
    this.browsed.set(false);
    this.flow.reset();
  }

  protected async browseOpen(): Promise<void> {
    const response = await this.api.openSessions();
    this.openList.set(response.sessions);
    this.browsed.set(true);
    this.flow.error.set(null);
  }

  protected async recordPayment(): Promise<void> {
    const session = this.flow.session();
    const due = this.flow.amountDuePkr();
    if (!session || due === null || due <= 0) return;
    const result = await this.pay$.execute(
      { sessionId: session.session_id, amountPkr: due, method: this.method() },
      `${this.attempt}:pay`,
    );
    if (result) {
      await this.flow.reload();
      await this.shift.refresh();
    } else {
      const failure = this.pay$.error();
      if (failure) await this.auth.handleAuthFailure(failure);
    }
  }

  protected async completeExit(): Promise<void> {
    const session = this.flow.session();
    const gateId = this.site.gateOut() ?? this.site.gateIn();
    if (!session || !gateId) return;
    const result = await this.close$.execute(
      {
        sessionId: session.session_id,
        gateId,
        method: this.flow.lostTicket() ? 'lost' : (this.flow.matchedBy() ?? 'plate'),
      },
      `${this.attempt}:close`,
    );
    if (result) {
      // The closed state is the server's, not a local flag.
      this.flow.session.set(result.session);
      this.flow.step.set('closed');
      await this.shift.refresh();
    }
  }

  protected async applyLostTicket(): Promise<void> {
    const session = this.flow.session();
    if (!session) return;
    const result = await this.lost$.execute(
      {
        sessionId: session.session_id,
        ...(this.cnic().trim().length === 4 ? { cnicLast4: this.cnic().trim() } : {}),
        ...(this.phone().trim() ? { phone: this.phone().trim() } : {}),
      },
      `${this.attempt}:lost`,
    );
    if (result) {
      this.lostDialog.set(false);
      this.cnic.set('');
      this.phone.set('');
      await this.flow.reload();
    }
  }

  protected async confirmVoid(): Promise<void> {
    const session = this.flow.session();
    if (!session) return;
    const result = await this.void$.execute(
      { sessionId: session.session_id, reason: this.voidReason().trim() },
      `${this.attempt}:void`,
    );
    if (result) {
      this.voidDialog.set(false);
      this.voidReason.set('');
      this.flow.session.set(result.session);
      this.flow.step.set('closed');
    }
  }

  protected stay(session: SessionRow): string {
    return session.duration_minutes !== null
      ? duration(session.duration_minutes)
      : duration(minutesSince(session.entry_ts));
  }

  private resetCommands(): void {
    this.attempt = newAttemptId();
    this.pay$.reset();
    this.close$.reset();
    this.lost$.reset();
    this.void$.reset();
  }
}
