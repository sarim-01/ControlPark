import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { TranslocoDirective } from '@jsverse/transloco';
import { ButtonModule } from 'primeng/button';
import type { ApiError } from '../core/api-error';

/**
 * How a failure is shown to an attendant.
 *
 * Three rules, learned from what goes wrong in a booth:
 *  - say what happened in words the operator can act on, never a stack trace or a status code;
 *  - say whether the command was committed, because "did the driver already get a ticket?" is the
 *    only question they actually have;
 *  - offer RETRY only when retrying is safe — which, thanks to idempotency keys, is whenever the
 *    server could not be reached.
 *
 * The request id is shown for `server` failures only: it is useless to the attendant but it is the
 * one string that lets the operator find the exact line in the site server log.
 */
@Component({
  selector: 'app-error-block',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonModule, TranslocoDirective],
  template: `
    <div
      class="panel border-bad-500/60 bg-bad-500/10 p-4"
      role="alert"
      *transloco="let t; prefix: 'error'"
    >
      <p class="text-bad-400 text-lg font-semibold">{{ headline() }}</p>
      <p class="text-ink-200 mt-1 text-base">{{ error().message }}</p>

      @if (hint(); as extra) {
        <p class="text-ink-400 mt-2 text-sm">{{ extra }}</p>
      }
      @if (error().kind === 'server' && error().requestId) {
        <p class="text-ink-600 mt-2 font-mono text-xs">{{ error().requestId }}</p>
      }

      <div class="mt-4 flex gap-3">
        @if (error().retryable) {
          <p-button
            [label]="t('retry')"
            severity="secondary"
            styleClass="touch-target"
            (onClick)="retry.emit()"
          />
        }
        @if (dismissable()) {
          <p-button
            [label]="t('dismiss')"
            severity="secondary"
            [text]="true"
            styleClass="touch-target"
            (onClick)="dismissed.emit()"
          />
        }
      </div>
    </div>
  `,
})
export class ErrorBlock {
  readonly error = input.required<ApiError>();
  readonly dismissable = input(true);
  readonly retry = output();
  readonly dismissed = output();

  /** A short headline per failure kind; the server's own message carries the specifics. */
  protected readonly headline = computed(() => {
    switch (this.error().kind) {
      case 'offline':
        return 'Site server not responding';
      case 'unauthorized':
        return 'Not allowed';
      case 'unauthenticated':
        return 'Session ended';
      case 'conflict':
        return 'Not possible right now';
      case 'not_found':
        return 'Not found';
      case 'rate_limited':
        return 'Too many attempts';
      case 'unavailable':
        return 'Site not fully configured';
      case 'server':
        return 'Unexpected problem';
      default:
        return 'Check the values';
    }
  });

  protected readonly hint = computed(() => {
    if (this.error().kind === 'offline') {
      return 'Your last action may or may not have been saved. Retrying is safe — the server recognises a repeat and will not charge or admit twice.';
    }
    if (this.error().kind === 'server') {
      return 'The details are in the site server log under the reference below.';
    }
    return null;
  });
}
