import { Injectable } from '@angular/core';
import type { Translation, TranslocoLoader } from '@jsverse/transloco';

/**
 * Loads a catalog from the app's own assets.
 *
 * A relative URL, like every other request the booth makes: the kiosk may be served from a path
 * that is not the domain root, and it must never reach for a translation host on the internet — the
 * booth is expected to work with the fibre cut.
 */
@Injectable({ providedIn: 'root' })
export class BoothTranslocoLoader implements TranslocoLoader {
  async getTranslation(lang: string): Promise<Translation> {
    const response = await fetch(`i18n/${lang}.json`);
    if (!response.ok) throw new Error(`missing translation catalog: ${lang}`);
    return (await response.json()) as Translation;
  }
}
