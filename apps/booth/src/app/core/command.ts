import { computed, signal } from '@angular/core';
import { ApiError } from './api-error';

export type CommandState = 'idle' | 'loading' | 'success' | 'error';

/**
 * One in-flight operator action, with the four states every screen must show, and — the part that
 * matters — a stable idempotency key.
 *
 * ## Why the key is tied to an "attempt" and not to the command
 *
 * Phase 3 fixed a real bug where a retried confirmation was refused with "already parked" instead
 * of returning the session it had already opened. That fix only works if the *client* sends the
 * same key when it retries. So:
 *
 *  - the screen mints an attempt id when the operator *starts* an action (picks a vehicle, opens
 *    the payment panel) and passes it to every `run` of that action;
 *  - a retry — automatic or by button — reuses it, so the server replays its first answer;
 *  - the next vehicle gets a new attempt id, so it can never replay the previous one's result.
 *
 * Deriving the key from the request body instead would be wrong in a way that costs money: the same
 * car can legitimately park twice in one day, and the second entry must not return the first
 * session. The attempt id is deliberately opaque and time-of-action based.
 */
export class Command<TInput, TOutput> {
  readonly state = signal<CommandState>('idle');
  readonly error = signal<ApiError | null>(null);
  readonly result = signal<TOutput | null>(null);

  readonly busy = computed(() => this.state() === 'loading');
  /** True when the failure is worth a RETRY button rather than a new attempt. */
  readonly retryable = computed(() => this.error()?.retryable ?? false);

  private readonly run: (input: TInput, key: string) => Promise<TOutput>;
  private attemptId: string | null = null;
  private key = '';

  constructor(run: (input: TInput, idempotencyKey: string) => Promise<TOutput>) {
    this.run = run;
  }

  /** The key currently in use. Exposed for tests and for the API-usage documentation. */
  get idempotencyKey(): string {
    return this.key;
  }

  /**
   * Runs the action. `attemptId` identifies the logical operator action; the same value on a second
   * call means "this is a retry of the same action", a different value means "a new one".
   */
  async execute(input: TInput, attemptId: string): Promise<TOutput | null> {
    if (this.state() === 'loading') return null; // one command at a time per screen
    if (attemptId !== this.attemptId) {
      this.attemptId = attemptId;
      this.key = `${attemptId}:${crypto.randomUUID()}`;
    }
    this.state.set('loading');
    this.error.set(null);
    try {
      const value = await this.run(input, this.key);
      this.result.set(value);
      this.state.set('success');
      return value;
    } catch (cause) {
      const failure =
        cause instanceof ApiError
          ? cause
          : new ApiError({
              kind: 'server',
              code: 'unexpected',
              message: (cause as Error).message,
              status: 0,
            });
      this.error.set(failure);
      this.state.set('error');
      return null;
    }
  }

  /** Clears the visible state but keeps the key, so a RETRY is still the same attempt. */
  dismissError(): void {
    if (this.state() === 'error') this.state.set('idle');
    this.error.set(null);
  }

  /** Ends the attempt. The next `execute` mints a fresh key even with the same input. */
  reset(): void {
    this.attemptId = null;
    this.key = '';
    this.state.set('idle');
    this.error.set(null);
    this.result.set(null);
  }
}

/** A fresh id for one operator action. Opaque by design — see the note on `Command`. */
export function newAttemptId(): string {
  return crypto.randomUUID();
}
