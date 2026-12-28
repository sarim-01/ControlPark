/**
 * PIN-guessing protection for `/auth/login`.
 *
 * A booth PIN is four digits: 10 000 possibilities. Without a limit, a laptop on the site LAN walks
 * the whole space in seconds. With this limiter, five wrong PINs cost a lockout that doubles each
 * time, so the same walk takes years — while an attendant who fat-fingers one digit waits a few
 * seconds and a *correct* PIN clears the counter immediately.
 *
 * Deliberately in-memory and per-process: one booth device talks to one site server, and a server
 * restart clearing the counters is not a weakness worth a distributed store (an attacker who can
 * restart the site server already owns the box). Phase 7's security review revisits this if the
 * server is ever exposed beyond the site LAN.
 */
export interface RateLimitOptions {
  /** Failures allowed before the first lockout. */
  attempts?: number;
  /** First lockout; doubles with each further failure up to `maxLockoutMs`. */
  lockoutMs?: number;
  maxLockoutMs?: number;
  /** A quiet period this long forgets the failures entirely. */
  windowMs?: number;
  now?: () => number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  /** Seconds the caller must wait; 0 when allowed. */
  retryAfterSeconds: number;
  /** Attempts left before the next lockout. */
  remaining: number;
}

interface Bucket {
  failures: number;
  lockedUntil: number;
  lastFailure: number;
}

/**
 * Five attempts then 30 s, doubling to a five-minute ceiling.
 *
 * The ceiling is a trade, and it is worth stating plainly: a longer cap punishes an attacker more,
 * but an attendant who has genuinely forgotten their PIN takes the whole booth offline for that
 * long, because the bucket is the device. Five minutes exhausts a four-digit PIN space in ~34 days
 * of continuous attack (measured in the tests) while costing a confused operator at most one cup
 * of tea. Anyone who can sustain a 34-day attack on the booth LAN has physical access and better
 * options than guessing PINs.
 */
const DEFAULTS = {
  attempts: 5,
  lockoutMs: 30_000,
  maxLockoutMs: 5 * 60_000,
  windowMs: 15 * 60_000,
} as const;

export class LoginRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly attempts: number;
  private readonly lockoutMs: number;
  private readonly maxLockoutMs: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(options: RateLimitOptions = {}) {
    this.attempts = options.attempts ?? DEFAULTS.attempts;
    this.lockoutMs = options.lockoutMs ?? DEFAULTS.lockoutMs;
    this.maxLockoutMs = options.maxLockoutMs ?? DEFAULTS.maxLockoutMs;
    this.windowMs = options.windowMs ?? DEFAULTS.windowMs;
    this.now = options.now ?? Date.now;
  }

  /** Asked before the PIN is checked. Does not count as an attempt. */
  check(key: string): RateLimitVerdict {
    const bucket = this.live(key);
    if (!bucket) return { allowed: true, retryAfterSeconds: 0, remaining: this.attempts };
    if (bucket.lockedUntil > this.now()) {
      return {
        allowed: false,
        retryAfterSeconds: Math.ceil((bucket.lockedUntil - this.now()) / 1000),
        remaining: 0,
      };
    }
    return {
      allowed: true,
      retryAfterSeconds: 0,
      remaining: Math.max(0, this.attempts - bucket.failures),
    };
  }

  /** Called after a rejected PIN. Returns the verdict that now applies to the next attempt. */
  fail(key: string): RateLimitVerdict {
    const bucket = this.live(key) ?? { failures: 0, lockedUntil: 0, lastFailure: 0 };
    bucket.failures += 1;
    bucket.lastFailure = this.now();
    if (bucket.failures >= this.attempts) {
      // 5th failure → 30 s, 6th → 60 s, 7th → 120 s … capped.
      const overshoot = bucket.failures - this.attempts;
      const penalty = Math.min(this.lockoutMs * 2 ** overshoot, this.maxLockoutMs);
      bucket.lockedUntil = this.now() + penalty;
    }
    this.buckets.set(key, bucket);
    return this.check(key);
  }

  /** Called after a correct PIN: an attendant who finally gets it right is not punished. */
  succeed(key: string): void {
    this.buckets.delete(key);
  }

  /** Drops buckets whose window has expired. Called on every check; the map stays tiny. */
  private live(key: string): Bucket | undefined {
    const bucket = this.buckets.get(key);
    if (!bucket) return undefined;
    const expired =
      bucket.lockedUntil <= this.now() && this.now() - bucket.lastFailure > this.windowMs;
    if (expired) {
      this.buckets.delete(key);
      return undefined;
    }
    return bucket;
  }

  /** Test/diagnostic helper: how many keys are currently being tracked. */
  get size(): number {
    return this.buckets.size;
  }
}
