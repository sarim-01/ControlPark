import type { ApiErrorBody } from './contract';

/**
 * One error type for everything that can go wrong between the booth and the site server, so a
 * screen never has to inspect a status code or parse prose.
 *
 * `kind` answers the only question an attendant's screen really asks: *can I do anything about
 * this?* A `conflict` means the vehicle's state is not what the booth thought and the attendant
 * should look again. An `offline` means the command never reached the server and may be retried
 * safely — the idempotency key makes that harmless even if it did arrive.
 */
export type ApiErrorKind =
  | 'offline' // the site server could not be reached at all
  | 'unauthenticated' // 401: no session
  | 'unauthorized' // 403: this role may not do this
  | 'invalid' // 400/422: the request or the domain rejected the values
  | 'conflict' // 409: the world is not in the state this command needs
  | 'not_found' // 404
  | 'rate_limited' // 429
  | 'unavailable' // 503 or 412: a dependency the server needs is missing
  | 'server'; // 500: a bug, already logged server-side under requestId

export class ApiError extends Error {
  readonly kind: ApiErrorKind;
  readonly code: string;
  readonly status: number;
  readonly details: unknown;
  readonly requestId: string | undefined;

  constructor(init: {
    kind: ApiErrorKind;
    code: string;
    message: string;
    status: number;
    details?: unknown;
    requestId?: string;
  }) {
    super(init.message);
    this.name = 'ApiError';
    this.kind = init.kind;
    this.code = init.code;
    this.status = init.status;
    this.details = init.details;
    this.requestId = init.requestId;
  }

  /** Can this command simply be sent again? Retries carry the same idempotency key. */
  get retryable(): boolean {
    return this.kind === 'offline' || this.kind === 'server';
  }

  /** The site server is unreachable — a different situation from the cloud being unreachable. */
  static offline(detail: string): ApiError {
    return new ApiError({
      kind: 'offline',
      code: 'site_unreachable',
      message: detail,
      status: 0,
    });
  }

  static fromResponse(status: number, body: unknown): ApiError {
    const parsed = body as Partial<ApiErrorBody>;
    const code = parsed?.error?.code ?? 'unknown';
    const message = parsed?.error?.message ?? `request failed (${status})`;
    const details = parsed?.error?.details;
    return new ApiError({
      kind: kindFor(status, details),
      code,
      message,
      status,
      details,
      ...(parsed?.requestId === undefined ? {} : { requestId: parsed.requestId }),
    });
  }
}

function kindFor(status: number, details: unknown): ApiErrorKind {
  switch (status) {
    case 400:
    case 422:
      return 'invalid';
    case 401:
      return 'unauthenticated';
    case 403:
      // The site server answers 403 with `not_authorized` both for "no session" and for "this role
      // may not do that", and the booth must react differently: the first sends the operator to the
      // login screen, the second must not. Role refusals carry the roles that would have been
      // allowed, which is the reliable way to tell them apart.
      return hasRequires(details) ? 'unauthorized' : 'unauthenticated';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 412:
    case 503:
      return 'unavailable';
    case 429:
      return 'rate_limited';
    default:
      return status >= 500 ? 'server' : 'invalid';
  }
}

function hasRequires(details: unknown): boolean {
  return (
    typeof details === 'object' &&
    details !== null &&
    Array.isArray((details as { requires?: unknown }).requires)
  );
}
