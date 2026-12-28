import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  model,
  output,
  signal,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { normalizePlate } from '@controlpark/shared/plate';
import { TICKET_PREFIX } from '../core/ticket-prefix';

/**
 * Plate entry, with the project's own Pakistani plate parser giving live feedback.
 *
 * It uses `normalizePlate` from @controlpark/shared — the same function the site server uses to
 * decide whether two readings are the same vehicle — so the booth and the server can never disagree
 * about what "mna 1234" means. (It is imported from the dependency-free `/plate` subpath, which is
 * why the booth ships the parser without shipping zod or the signing code.)
 *
 * Crucially, the parser advises; it does not veto. It says what the plate will be stored as, and it
 * warns when it cannot make sense of the text, but the operator can still press the button and let
 * the server decide. Pakistan has no single plate standard, and a booth that refused a real plate
 * because a parser had not met that format yet would simply stop the gate.
 *
 * With `acceptTicket`, the same field also takes a scanned QR. That needs care: a ticket payload is
 * base64url and therefore case-sensitive, so the upper-casing that helps a plate would destroy a
 * signature. The field recognises the CP1 prefix and stops transforming.
 */
@Component({
  selector: 'app-plate-field',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule],
  template: `
    <label class="block">
      <span class="text-ink-400 text-sm font-medium tracking-wide uppercase">{{ label() }}</span>
      <input
        #field
        type="text"
        inputmode="text"
        autocapitalize="characters"
        autocomplete="off"
        spellcheck="false"
        [attr.data-test]="testId()"
        [attr.aria-describedby]="testId() + '-hint'"
        [attr.aria-invalid]="touched() && !normalized()"
        class="plate-text bg-ink-950 border-ink-600 text-ink-50 placeholder:text-ink-600
               focus:border-brand-500 mt-1 w-full rounded border px-4 py-3 text-3xl uppercase
               outline-none"
        [ngModel]="value()"
        (ngModelChange)="onInput($event)"
        (blur)="touched.set(true)"
        (keyup.enter)="submitted.emit()"
        [placeholder]="placeholder()"
      />
    </label>

    <p [id]="testId() + '-hint'" class="mt-1 min-h-6 text-sm" aria-live="polite">
      @if (isTicket()) {
        <span class="text-good-400" data-test="ticket-scanned">Scanned ticket</span>
      } @else if (normalized(); as parsed) {
        @if (parsed !== value().trim().toUpperCase()) {
          <span class="text-ink-400">Will be stored as </span>
          <span class="plate-text text-good-400">{{ parsed }}</span>
        }
      } @else if (value().trim().length > 1 && touched()) {
        <span class="text-warn-400" data-test="plate-warning">
          Not a plate this system recognises — you can still continue.
        </span>
      }
    </p>
  `,
})
export class PlateField {
  readonly value = model.required<string>();
  readonly label = input('Plate');
  readonly placeholder = input('ABC-123');
  readonly testId = input('plate-input');
  /** Also accept a scanned CP1 ticket, which must be preserved exactly as the scanner typed it. */
  readonly acceptTicket = input(false);
  readonly submitted = output();

  protected readonly touched = signal(false);

  /** A scanned ticket rather than a typed plate. */
  protected readonly isTicket = computed(
    () => this.acceptTicket() && this.value().trim().startsWith(`${TICKET_PREFIX}.`),
  );

  /** What the server will store, or null when the parser cannot read it as a plate. */
  readonly normalized = computed(() => (this.isTicket() ? null : normalizePlate(this.value())));

  protected onInput(next: string): void {
    // A ticket is base64url: upper-casing it would break the signature it carries.
    this.value.set(next.startsWith(`${TICKET_PREFIX}.`) ? next : next.toUpperCase());
  }
}
