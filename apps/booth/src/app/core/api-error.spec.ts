import { describe, expect, it } from 'vitest';
import { ApiError } from './api-error';

/**
 * Turning the site server's error envelope into something a screen can act on.
 *
 * The distinction that matters most is between "you are not signed in" and "you are not allowed":
 * the server answers 403 with the same code for both, and only the first should send an operator
 * back to the PIN pad. Getting that wrong would log out an attendant every time they touched a
 * supervisor-only button.
 */
describe('ApiError', () => {
  it('separates "not signed in" from "not allowed", both of which arrive as 403', () => {
    const noSession = ApiError.fromResponse(403, {
      error: { code: 'not_authorized', message: 'sign in with a booth PIN', details: null },
    });
    expect(noSession.kind).toBe('unauthenticated');

    const wrongRole = ApiError.fromResponse(403, {
      error: {
        code: 'not_authorized',
        message: 'attendant may not void',
        details: { requires: ['supervisor', 'owner', 'admin'] },
      },
    });
    expect(wrongRole.kind).toBe('unauthorized');
  });

  it('maps each status to the answer an operator needs', () => {
    const cases: [number, string][] = [
      [400, 'invalid'],
      [404, 'not_found'],
      [409, 'conflict'],
      [412, 'unavailable'],
      [422, 'invalid'],
      [429, 'rate_limited'],
      [500, 'server'],
      [503, 'unavailable'],
    ];
    for (const [status, kind] of cases) {
      const error = ApiError.fromResponse(status, {
        error: { code: 'x', message: 'y' },
      });
      expect(error.kind, `status ${status}`).toBe(kind);
    }
  });

  it('marks only the failures that a retry could actually fix', () => {
    // A retry carries the same idempotency key, so resending is safe — but only worth doing when
    // the command may never have arrived, or when the server hit something transient.
    expect(ApiError.offline('no answer').retryable).toBe(true);
    expect(ApiError.fromResponse(500, { error: { code: 'internal', message: '' } }).retryable).toBe(
      true,
    );
    expect(
      ApiError.fromResponse(409, { error: { code: 'session_not_open', message: '' } }).retryable,
    ).toBe(false);
    expect(
      ApiError.fromResponse(403, { error: { code: 'not_authorized', message: '' } }).retryable,
    ).toBe(false);
  });

  it('carries the request id so a failure can be found in the site server log', () => {
    const error = ApiError.fromResponse(500, {
      error: { code: 'internal', message: 'internal error' },
      requestId: 'a1b2c3',
    });
    expect(error.requestId).toBe('a1b2c3');
    expect(error.message).toBe('internal error');
  });

  it('survives a response that is not the envelope it expected', () => {
    // A proxy returning HTML, or a truncated body: the booth must still show something sensible
    // rather than throwing inside its own error handler.
    const error = ApiError.fromResponse(502, '<html>bad gateway</html>');
    expect(error.kind).toBe('server');
    expect(error.code).toBe('unknown');
    expect(error.message).toContain('502');
  });
});
