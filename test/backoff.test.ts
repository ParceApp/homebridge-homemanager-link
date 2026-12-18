import { describe, expect, it } from 'vitest';
import { Backoff } from '../src/util/backoff.ts';

describe('Backoff', () => {
  it('doubles the delay up to the cap', () => {
    const backoff = new Backoff(1_000, 5_000);
    expect([backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next()])
      .toEqual([1_000, 2_000, 4_000, 5_000, 5_000]);
  });

  it('starts over after reset()', () => {
    const backoff = new Backoff(1_000, 5_000);
    backoff.next();
    backoff.next();
    backoff.reset();
    expect(backoff.next()).toBe(1_000);
  });

  it('is retrying from the first next() until reset()', () => {
    const backoff = new Backoff(1_000, 5_000);
    expect(backoff.retrying).toBe(false);
    backoff.next();
    expect(backoff.retrying).toBe(true);
    backoff.reset();
    expect(backoff.retrying).toBe(false);
  });
});
