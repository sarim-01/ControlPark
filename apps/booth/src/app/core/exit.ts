import { Injectable, computed, inject, signal } from '@angular/core';
import { BoothApi } from './api';
import type { ApiError } from './api-error';
import type { ExitLookupResponse, FeeQuote, PaymentRow, SessionRow } from './contract';

export type ExitStep = 'search' | 'choose' | 'review' | 'paid' | 'closed';

/**
 * The exit workflow: find the vehicle, show what the server says it owes, take the money, close.
 *
 * Provided per route rather than at the root, so leaving the screen genuinely ends the interaction
 * instead of leaving a half-finished exit lying around for the next vehicle.
 *
 * The fee is never computed here. `quote` is whatever `/exit/lookup` returned, priced by the site
 * server under the tariff version the vehicle *entered* on. A booth that calculated its own fee
 * would silently disagree with the receipt the moment a tariff changed.
 */
@Injectable()
export class ExitService {
  private readonly api = inject(BoothApi);

  readonly step = signal<ExitStep>('search');
  readonly query = signal('');
  readonly session = signal<SessionRow | null>(null);
  readonly quote = signal<FeeQuote | null>(null);
  readonly payments = signal<PaymentRow[]>([]);
  readonly candidates = signal<ExitLookupResponse['candidates']>([]);
  readonly searching = signal(false);
  readonly error = signal<ApiError | null>(null);
  /** How the vehicle was found, which becomes the exit method on the closing event. */
  readonly matchedBy = signal<'plate' | 'ticket' | null>(null);

  readonly amountDuePkr = computed(() => this.quote()?.outstandingPkr ?? null);
  readonly feePkr = computed(() => this.quote()?.feePkr ?? null);
  readonly settled = computed(() => (this.quote()?.outstandingPkr ?? 1) <= 0);
  readonly lostTicket = computed(() => (this.session()?.lost_ticket ?? 0) === 1);

  /** A scanned QR starts with the CP1 prefix; anything else is someone typing a plate. */
  async search(term: string): Promise<void> {
    const trimmed = term.trim();
    if (!trimmed) return;
    this.searching.set(true);
    this.error.set(null);
    this.candidates.set([]);
    try {
      const response = trimmed.startsWith('CP1.')
        ? await this.api.lookupByTicket(trimmed)
        : await this.api.lookupByPlate(trimmed);
      this.applyLookup(response);
    } catch (cause) {
      this.error.set(cause as ApiError);
      this.session.set(null);
      this.quote.set(null);
      this.step.set('search');
    } finally {
      this.searching.set(false);
    }
  }

  /** The attendant picked one of the close matches the server offered. */
  async choose(session: SessionRow): Promise<void> {
    this.session.set(session);
    this.matchedBy.set('plate');
    this.candidates.set([]);
    await this.reload();
    this.step.set('review');
  }

  /** Re-reads the session, its payments and a fresh quote — the fee grows while the car waits. */
  async reload(): Promise<void> {
    const current = this.session();
    if (!current) return;
    const detail = await this.api.session(current.session_id);
    this.session.set(detail.session);
    this.payments.set(detail.payments);
    if (detail.session.status === 'open') {
      const refreshed = await this.api.lookupByPlate(detail.session.plate);
      if (refreshed.session?.session_id === detail.session.session_id) {
        this.quote.set(refreshed.quote);
      }
    } else {
      this.quote.set(null);
    }
  }

  reset(): void {
    this.step.set('search');
    this.query.set('');
    this.session.set(null);
    this.quote.set(null);
    this.payments.set([]);
    this.candidates.set([]);
    this.error.set(null);
    this.matchedBy.set(null);
  }

  private applyLookup(response: ExitLookupResponse): void {
    if (response.match === 'candidates') {
      // Several open plates are one keystroke away from what was typed. Showing them and stopping
      // is the point: charging the wrong car is worse than asking one question.
      this.candidates.set(response.candidates ?? []);
      this.session.set(null);
      this.quote.set(null);
      this.step.set('choose');
      return;
    }
    this.session.set(response.session);
    this.quote.set(response.quote);
    this.matchedBy.set(response.match === 'ticket' ? 'ticket' : 'plate');
    this.payments.set([]);
    this.step.set('review');
  }
}
