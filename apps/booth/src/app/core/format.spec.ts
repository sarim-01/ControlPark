import { describe, expect, it } from 'vitest';
import {
  ago,
  clockTime,
  confidencePercent,
  duration,
  minutesSince,
  money,
  signedMoney,
} from './format';

/**
 * Formatting only. Every number tested here was calculated by the site server; the booth's job is
 * to make it readable from a metre away, and to never quietly change it on the way to the screen.
 */
describe('money', () => {
  it('writes whole rupees with a thousands separator', () => {
    expect(money(0)).toBe('Rs. 0');
    expect(money(50)).toBe('Rs. 50');
    expect(money(13_450)).toBe('Rs. 13,450');
  });

  it('shows a missing amount as a dash rather than zero', () => {
    // "Rs. 0" and "we do not know yet" mean very different things at a barrier.
    expect(money(null)).toBe('—');
    expect(money(undefined)).toBe('—');
  });

  it('makes the sign of a cash variance the message', () => {
    expect(signedMoney(0)).toBe('Rs. 0');
    expect(signedMoney(-250)).toBe('-Rs. 250');
    expect(signedMoney(75)).toBe('+Rs. 75');
  });
});

describe('duration', () => {
  it('reads at a glance', () => {
    expect(duration(45)).toBe('45m');
    expect(duration(60)).toBe('1h');
    expect(duration(137)).toBe('2h 17m');
    expect(duration(1_500)).toBe('1d 1h');
    expect(duration(null)).toBe('—');
  });

  it('never reports a negative stay when a clock has drifted', () => {
    const future = Date.now() + 60_000;
    expect(minutesSince(future)).toBe(0);
  });
});

describe('times', () => {
  it('shows the part of a timestamp that matters at a gate', () => {
    const at = new Date(2026, 8, 20, 20, 14, 32).getTime();
    expect(clockTime(at)).toBe('20:14');
    expect(clockTime(null)).toBe('—');
    expect(clockTime(0)).toBe('—'); // epoch zero is missing data, not midnight in 1970
  });

  it('counts how long ago the camera saw a vehicle', () => {
    const now = 1_700_000_000_000;
    expect(ago(now - 12_000, now)).toBe('12s ago');
    expect(ago(now - 3 * 60_000, now)).toBe('3m ago');
    expect(ago(now - 95 * 60_000, now)).toBe('1h 35m ago');
  });
});

describe('confidence', () => {
  it('turns the worker’s permille into the percent an attendant reads', () => {
    expect(confidencePercent(940)).toBe(94);
    expect(confidencePercent(1000)).toBe(100);
    expect(confidencePercent(617)).toBe(62);
  });
});
