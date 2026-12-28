import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  untracked,
} from '@angular/core';
import { Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { TranslocoDirective } from '@jsverse/transloco';
import { AuthService } from './core/auth';
import { HealthService } from './core/health';
import { LiveService } from './core/live';
import { ShiftService } from './core/shift';
import { SiteService } from './core/site';
import { StatusBar } from './shell/status-bar';

interface NavItem {
  path: string;
  key: string;
  /** Single-key shortcut, so a busy attendant never has to aim at a tab. */
  shortcut: string;
}

const NAV: NavItem[] = [
  { path: '/entry', key: 'entry', shortcut: 'F1' },
  { path: '/exit', key: 'exit', shortcut: 'F2' },
  { path: '/shift', key: 'shift', shortcut: 'F3' },
  { path: '/health', key: 'health', shortcut: 'F4' },
];

/**
 * The booth shell: who is signed in, whether the system is working, and the four places to be.
 *
 * It also owns the lifecycle of the shared services — health polling and the live feed start when
 * someone signs in and stop when they sign out, so a logged-out kiosk is not quietly holding an
 * authenticated socket open all night.
 */
@Component({
  selector: 'app-root',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterOutlet, RouterLink, RouterLinkActive, StatusBar, TranslocoDirective],
  host: { class: 'booth-dark' },
  template: `
    <div class="flex h-screen flex-col" *transloco="let t">
      <header
        class="border-ink-700 bg-ink-900 flex shrink-0 items-center justify-between border-b px-6"
        style="height: var(--booth-header)"
      >
        <div class="flex items-baseline gap-4">
          <span class="text-xl font-bold tracking-[0.2em]">{{ t('app.name') }}</span>
          <span class="text-ink-400 text-sm">{{ site.lotName() }}</span>
        </div>

        <div class="flex items-center gap-6">
          <app-status-bar />
          @if (auth.signedIn()) {
            <div class="border-ink-700 border-l pl-6 text-right">
              <p class="text-base font-semibold" data-test="operator-name">{{ auth.operator() }}</p>
              <p class="text-xs" [class]="shift.isOpen() ? 'text-good-400' : 'text-warn-400'">
                {{ shift.isOpen() ? t('status.shiftActive') : t('status.shiftNone') }}
              </p>
            </div>
          }
        </div>
      </header>

      <main class="scroll-pane min-h-0 flex-1">
        <router-outlet />
      </main>

      @if (auth.signedIn()) {
        <nav
          class="border-ink-700 bg-ink-900 flex shrink-0 items-stretch border-t"
          style="height: var(--booth-nav)"
          aria-label="Booth sections"
        >
          @for (item of nav; track item.path) {
            <a
              [routerLink]="item.path"
              routerLinkActive="bg-brand-600 text-white"
              #active="routerLinkActive"
              [attr.aria-current]="active.isActive ? 'page' : null"
              [attr.data-test]="'nav-' + item.key"
              class="text-ink-200 hover:bg-ink-800 flex flex-1 flex-col items-center justify-center
                     gap-0.5 text-base font-semibold tracking-wide uppercase"
            >
              <span>{{ t('nav.' + item.key) }}</span>
              <span class="text-[0.65rem] font-normal opacity-60">{{ item.shortcut }}</span>
            </a>
          }
          <button
            type="button"
            data-test="nav-logout"
            (click)="signOut()"
            class="text-ink-400 hover:bg-ink-800 hover:text-bad-400 border-ink-700 flex flex-1
                   flex-col items-center justify-center border-l text-base font-semibold
                   tracking-wide uppercase"
          >
            {{ t('nav.logout') }}
          </button>
        </nav>
      }
    </div>
  `,
})
export class App {
  protected readonly auth = inject(AuthService);
  protected readonly site = inject(SiteService);
  protected readonly shift = inject(ShiftService);
  private readonly health = inject(HealthService);
  private readonly live = inject(LiveService);
  private readonly router = inject(Router);

  protected readonly nav = NAV;
  protected readonly demo = computed(() => this.site.demo());

  constructor() {
    // `/health` and `/site` need no session, so start them immediately: the login screen must be
    // able to say "the site server is not running" rather than silently failing on the first PIN.
    this.health.start();
    void this.site.refresh().catch(() => undefined);

    effect(() => {
      const signedIn = this.auth.signedIn();
      const token = this.auth.token();
      untracked(() => {
        if (signedIn && token) {
          this.live.start(token);
          void this.shift.refresh().catch(() => undefined);
          void this.site.refresh().catch(() => undefined);
        } else {
          this.live.stop();
          this.shift.clear();
        }
      });
    });

    // Keyboard navigation: a booth often has a keyboard and a barcode scanner but no mouse.
    document.addEventListener('keydown', (event) => this.onShortcut(event));
  }

  protected async signOut(): Promise<void> {
    await this.auth.signOut();
  }

  private onShortcut(event: KeyboardEvent): void {
    const item = NAV.find((entry) => entry.shortcut === event.key);
    if (!item || !this.auth.signedIn()) return;
    event.preventDefault();
    void this.router.navigate([item.path]);
  }
}
