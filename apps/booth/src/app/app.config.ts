import {
  provideBrowserGlobalErrorListeners,
  provideZonelessChangeDetection,
  type ApplicationConfig,
} from '@angular/core';
import { provideRouter, withComponentInputBinding } from '@angular/router';
import { providePrimeNG } from 'primeng/config';
import Aura from '@primeuix/themes/aura';
import { provideTransloco } from '@jsverse/transloco';
import { routes } from './app.routes';
import { BoothTranslocoLoader } from './core/transloco-loader';

/**
 * Application wiring.
 *
 * Zoneless: the booth's state is signals end to end, so there is no reason to patch the browser's
 * async APIs and re-render on every timer tick. It also makes the WebSocket feed cheap — a live
 * event updates one signal and Angular re-renders exactly what depends on it.
 *
 * No animations provider: PrimeNG v19 onwards animates in CSS, and the booth has no animation of
 * its own worth the dependency. `prefers-reduced-motion` is honoured in styles.css.
 */
export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideZonelessChangeDetection(),
    provideRouter(routes, withComponentInputBinding()),
    providePrimeNG({
      theme: {
        preset: Aura,
        options: {
          darkModeSelector: '.booth-dark',
          // Keep PrimeNG in its own cascade layer between Tailwind's base and utilities, so a
          // utility class always wins without `!important` (see styles.css).
          cssLayer: { name: 'primeng', order: 'tailwind-base, primeng, tailwind-utilities' },
        },
      },
      ripple: false,
    }),
    provideTransloco({
      config: {
        availableLangs: ['en'],
        defaultLang: 'en',
        fallbackLang: 'en',
        reRenderOnLangChange: true,
        // Development mode logs missing keys; in a booth a missing key must never be a blank label.
        prodMode: true,
        missingHandler: { useFallbackTranslation: true, logMissingKey: false },
      },
      loader: BoothTranslocoLoader,
    }),
  ],
};
