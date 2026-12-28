import { describe, expect, it } from 'vitest';
import { LoginRateLimiter } from '../src/api/rate-limit.ts';

/** A controllable clock: lockouts are measured in minutes and tests must not wait for them. */
function clock(start = 1_700_000_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe('login rate limiting', () => {
  it('allows the configured number of wrong PINs before locking', () => {
    const time = clock();
    const limiter = new LoginRateLimiter({ attempts: 5, lockoutMs: 30_000, now: time.now });
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(limiter.check('booth-1').allowed).toBe(true);
      const verdict = limiter.fail('booth-1');
      expect(verdict.allowed).toBe(true);
      expect(verdict.remaining).toBe(5 - attempt);
    }
    const locked = limiter.fail('booth-1');
    expect(locked.allowed).toBe(false);
    expect(locked.retryAfterSeconds).toBe(30);
  });

  it('doubles the lockout for each further guess, up to a cap', () => {
    const time = clock();
    const limiter = new LoginRateLimiter({
      attempts: 1,
      lockoutMs: 10_000,
      maxLockoutMs: 40_000,
      now: time.now,
    });
    expect(limiter.fail('booth-1').retryAfterSeconds).toBe(10);
    time.advance(10_000);
    expect(limiter.fail('booth-1').retryAfterSeconds).toBe(20);
    time.advance(20_000);
    expect(limiter.fail('booth-1').retryAfterSeconds).toBe(40);
    time.advance(40_000);
    expect(limiter.fail('booth-1').retryAfterSeconds).toBe(40); // capped
  });

  it('turns a four-digit PIN walk from seconds into weeks', () => {
    const time = clock();
    const limiter = new LoginRateLimiter({ now: time.now });
    // Four digits is 10 000 PINs — a few seconds of HTTP without a limiter. Walk the whole space
    // as fast as the limiter permits and measure what it actually costs.
    let elapsed = 0;
    for (let guess = 0; guess < 10_000; guess++) {
      const verdict = limiter.check('attacker');
      if (!verdict.allowed) {
        const wait = verdict.retryAfterSeconds * 1000;
        time.advance(wait);
        elapsed += wait;
      }
      limiter.fail('attacker');
    }
    const days = elapsed / 86_400_000;
    // ~34 days to exhaust the space, so ~17 days to expect a hit. The defaults are what produce
    // this number; if someone loosens them, this test says by how much.
    expect(days).toBeGreaterThan(25);
  });

  it('clears the counter as soon as a PIN is accepted', () => {
    const time = clock();
    const limiter = new LoginRateLimiter({ attempts: 3, now: time.now });
    limiter.fail('booth-1');
    limiter.fail('booth-1');
    limiter.succeed('booth-1');
    expect(limiter.check('booth-1').remaining).toBe(3);
    expect(limiter.size).toBe(0);
  });

  it('forgets a quiet device, so yesterday cannot lock out this morning', () => {
    const time = clock();
    const limiter = new LoginRateLimiter({
      attempts: 2,
      lockoutMs: 1_000,
      windowMs: 60_000,
      now: time.now,
    });
    limiter.fail('booth-1');
    limiter.fail('booth-1');
    expect(limiter.check('booth-1').allowed).toBe(false);
    time.advance(120_000);
    expect(limiter.check('booth-1').allowed).toBe(true);
    expect(limiter.check('booth-1').remaining).toBe(2);
  });

  it('keeps devices independent', () => {
    const limiter = new LoginRateLimiter({ attempts: 1 });
    limiter.fail('gate-1');
    expect(limiter.check('gate-1').allowed).toBe(false);
    expect(limiter.check('gate-2').allowed).toBe(true);
  });
});
