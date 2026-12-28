import { describe, expect, it } from 'vitest';
import { Command, newAttemptId } from './command';
import { ApiError } from './api-error';

/**
 * The idempotency contract, from the client's side.
 *
 * Phase 3 fixed the server so that a repeated command returns its first result instead of failing.
 * That fix is worthless unless the booth sends the *same* key when it retries and a *different* one
 * for a different action — which is the entire subject of these tests, because getting it wrong
 * either admits a car twice or replays yesterday's session onto today's car.
 */
describe('Command', () => {
  it('reuses one key for every retry of the same attempt', async () => {
    const keys: string[] = [];
    let fail = true;
    const command = new Command<string, string>(async (input, key) => {
      keys.push(key);
      if (fail) {
        fail = false;
        throw ApiError.offline('timeout');
      }
      return `${input}:ok`;
    });

    const attempt = newAttemptId();
    expect(await command.execute('MNA-1234', attempt)).toBeNull();
    expect(command.state()).toBe('error');
    expect(command.retryable()).toBe(true);

    expect(await command.execute('MNA-1234', attempt)).toBe('MNA-1234:ok');
    expect(command.state()).toBe('success');
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]); // the server sees one command, attempted twice
  });

  it('mints a new key for a new attempt, even with identical input', async () => {
    // The same car can legitimately park twice in a day. If the key were derived from the plate,
    // the second entry would replay the first session and the lot would lose the fee.
    const keys: string[] = [];
    const command = new Command<string, string>(async (input, key) => {
      keys.push(key);
      return input;
    });

    await command.execute('MNA-1234', newAttemptId());
    command.reset();
    await command.execute('MNA-1234', newAttemptId());

    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('refuses to run twice at once', async () => {
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((done) => (release = done));
    const command = new Command<void, string>(async () => {
      calls += 1;
      await gate;
      return 'done';
    });

    const attempt = newAttemptId();
    const first = command.execute(undefined, attempt);
    // An attendant hammering the button must not queue a second payment behind the first.
    const second = await command.execute(undefined, attempt);
    expect(second).toBeNull();
    release();
    expect(await first).toBe('done');
    expect(calls).toBe(1);
  });

  it('keeps the key across a dismissed error, and drops it on reset', async () => {
    const keys: string[] = [];
    const command = new Command<void, string>(async (_input, key) => {
      keys.push(key);
      throw ApiError.offline('down');
    });

    const attempt = newAttemptId();
    await command.execute(undefined, attempt);
    command.dismissError(); // the operator closed the message but has not given up
    await command.execute(undefined, attempt);
    expect(keys[0]).toBe(keys[1]);

    command.reset();
    expect(command.idempotencyKey).toBe('');
    expect(command.state()).toBe('idle');
  });

  it('classifies failures so a screen knows whether retrying is safe', async () => {
    const command = new Command<void, string>(async () => {
      throw ApiError.fromResponse(409, {
        error: { code: 'session_already_open', message: 'MNA-1234 is already parked' },
      });
    });
    await command.execute(undefined, newAttemptId());

    const failure = command.error()!;
    expect(failure.kind).toBe('conflict');
    expect(failure.code).toBe('session_already_open');
    // A conflict is the world disagreeing, not a lost message: retrying would fail again.
    expect(command.retryable()).toBe(false);
  });

  it('wraps a non-API failure rather than letting it escape into the template', async () => {
    const command = new Command<void, string>(async () => {
      throw new TypeError('something in the browser broke');
    });
    await command.execute(undefined, newAttemptId());
    expect(command.state()).toBe('error');
    expect(command.error()?.kind).toBe('server');
    expect(command.error()?.message).toContain('something in the browser broke');
  });
});
