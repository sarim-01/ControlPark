/**
 * Domain errors carry a stable machine code, an HTTP status and a message an attendant could act on.
 * The API maps them straight to structured responses, so the booth never has to parse prose.
 */
export type DomainErrorCode =
  | 'not_found'
  | 'session_not_open'
  | 'session_already_open'
  | 'session_voided'
  | 'already_paid'
  | 'payment_mismatch'
  | 'shift_not_open'
  | 'shift_already_closed'
  | 'tariff_missing'
  | 'not_authorized'
  | 'invalid_state'
  | 'invalid_input'
  | 'ticket_invalid';

const STATUS: Record<DomainErrorCode, number> = {
  not_found: 404,
  session_not_open: 409,
  session_already_open: 409,
  session_voided: 409,
  already_paid: 409,
  payment_mismatch: 422,
  shift_not_open: 409,
  shift_already_closed: 409,
  tariff_missing: 412,
  not_authorized: 403,
  invalid_state: 409,
  invalid_input: 400,
  ticket_invalid: 422,
};

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: DomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.status = STATUS[code];
    this.details = details;
  }
}

export function notFound(what: string, id: string): DomainError {
  return new DomainError('not_found', `${what} ${id} does not exist`, { id });
}
