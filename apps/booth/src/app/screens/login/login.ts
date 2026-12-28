import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import { TranslocoDirective } from '@jsverse/transloco';
import { ButtonModule } from 'primeng/button';
import { AuthService } from '../../core/auth';
import type { ApiError } from '../../core/api-error';
import { HealthService } from '../../core/health';
import { SiteService } from '../../core/site';

/**
 * The PIN pad.
 *
 * A booth has a touch monitor and often no keyboard, so the digits are buttons big enough to hit
 * without looking. The PIN is never stored, never logged and never echoed — the field shows how
 * many digits have been entered and nothing else.
 *
 * Failures are separated because the operator's next move differs: a wrong PIN means try again, a
 * lockout means wait, and an unreachable site server means the problem is not the PIN at all and no
 * amount of retyping will help.
 */
@Component({
  selector: 'app-login',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonModule, TranslocoDirective],
  // A booth usually has a keyboard next to the touch screen, and typing a PIN is faster than
  // tapping it. Listening on the document rather than focusing a hidden field keeps the keyboard
  // path working without stranding a screen reader on an invisible input.
  host: { '(document:keydown)': 'onKey($event)' },
  template: `
    <div class="flex h-full items-center justify-center p-6" *transloco="let t; prefix: 'login'">
      <div class="panel w-full max-w-md p-8">
        <h1 class="text-2xl font-semibold">{{ t('title') }}</h1>
        <p class="text-ink-400 mt-1">{{ site.lotName() }} — {{ t('subtitle') }}</p>

        <div
          class="bg-ink-950 border-ink-600 mt-6 flex h-16 items-center justify-center rounded border"
          aria-live="polite"
          [attr.aria-label]="pin().length + ' digits entered'"
        >
          <span class="plate-text text-4xl tracking-[0.5em]" data-test="pin-display">{{
            masked()
          }}</span>
        </div>

        @if (message(); as text) {
          <p class="text-bad-400 mt-4 text-base" role="alert" data-test="login-error">{{ text }}</p>
        }
        @if (!health.siteReachable()) {
          <p class="text-warn-400 mt-4 text-base" role="alert" data-test="login-site-down">
            {{ t('serverDown') }}
          </p>
        }

        <div class="mt-6 grid grid-cols-3 gap-3">
          @for (digit of digits; track digit) {
            <button
              type="button"
              class="panel-raised hover:bg-ink-800 h-16 text-2xl font-semibold"
              [attr.data-test]="'pin-' + digit"
              [disabled]="busy()"
              (click)="press(digit)"
            >
              {{ digit }}
            </button>
          }
          <button
            type="button"
            class="panel-raised hover:bg-ink-800 text-ink-400 h-16 text-base"
            data-test="pin-clear"
            [disabled]="busy()"
            (click)="clear()"
          >
            {{ t('clear') }}
          </button>
          <button
            type="button"
            class="panel-raised hover:bg-ink-800 h-16 text-2xl font-semibold"
            data-test="pin-0"
            [disabled]="busy()"
            (click)="press('0')"
          >
            0
          </button>
          <button
            type="button"
            class="panel-raised hover:bg-ink-800 text-ink-400 h-16 text-2xl"
            data-test="pin-backspace"
            aria-label="Backspace"
            [disabled]="busy()"
            (click)="backspace()"
          >
            ⌫
          </button>
        </div>

        <p-button
          styleClass="w-full touch-target mt-6 !text-lg"
          data-test="login-submit"
          [label]="busy() ? t('working') : t('submit')"
          [disabled]="pin().length < 4 || busy()"
          [loading]="busy()"
          (onClick)="submit()"
        />
      </div>
    </div>
  `,
})
export class LoginScreen {
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  protected readonly site = inject(SiteService);
  protected readonly health = inject(HealthService);

  protected readonly digits = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
  protected readonly pin = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal<ApiError | null>(null);
  protected readonly expired = signal(new URLSearchParams(location.search).has('expired'));

  protected readonly masked = computed(() => '•'.repeat(this.pin().length) || '—');

  protected readonly message = computed(() => {
    const failure = this.error();
    if (!failure) return this.expired() ? 'Your session ended. Sign in again.' : null;
    if (failure.kind === 'rate_limited') {
      const seconds = (failure.details as { retryAfterSeconds?: number })?.retryAfterSeconds ?? 30;
      return `Too many failed attempts. Try again in ${seconds} seconds.`;
    }
    if (failure.kind === 'offline')
      return 'Cannot reach the site server. Check that it is running.';
    // Never say which part was wrong; a PIN pad that distinguishes "no such operator" from "wrong
    // PIN" is a list of valid operators.
    return 'PIN not recognised.';
  });

  protected press(digit: string): void {
    if (this.pin().length >= 12) return;
    this.expired.set(false);
    this.error.set(null);
    this.pin.update((value) => value + digit);
  }

  protected backspace(): void {
    this.pin.update((value) => value.slice(0, -1));
  }

  protected clear(): void {
    this.pin.set('');
    this.error.set(null);
  }

  protected onKey(event: KeyboardEvent): void {
    if (event.key >= '0' && event.key <= '9') {
      this.press(event.key);
    } else if (event.key === 'Backspace') {
      this.backspace();
    } else if (event.key === 'Enter') {
      void this.submit();
    } else if (event.key === 'Escape') {
      this.clear();
    } else {
      return;
    }
    event.preventDefault();
  }

  protected async submit(): Promise<void> {
    if (this.pin().length < 4 || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.auth.signIn(this.pin());
      this.pin.set('');
      await this.router.navigate(['/entry']);
    } catch (cause) {
      this.error.set(cause as ApiError);
      this.pin.set('');
    } finally {
      this.busy.set(false);
    }
  }
}
