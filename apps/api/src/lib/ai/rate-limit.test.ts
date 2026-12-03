import { describe, expect, it } from 'vitest';

import { createRateLimiter } from './rate-limit';

describe('createRateLimiter', () => {
  it('allows up to the limit, then says how long to wait', () => {
    let now = 1_000_000;
    const limiter = createRateLimiter(3, 60_000, () => now);

    expect(limiter.take('a')).toEqual({ ok: true });
    now += 10_000;
    expect(limiter.take('a')).toEqual({ ok: true });
    now += 10_000;
    expect(limiter.take('a')).toEqual({ ok: true });
    now += 10_000;
    // The first of the three was 30 seconds ago, so it frees up in 30 more.
    expect(limiter.take('a')).toEqual({ ok: false, retryAfterSeconds: 30 });
  });

  it('lets a turn through again once the window has moved past it', () => {
    let now = 0;
    const limiter = createRateLimiter(1, 60_000, () => now);
    expect(limiter.take('a').ok).toBe(true);
    now = 59_999;
    expect(limiter.take('a').ok).toBe(false);
    now = 60_000;
    expect(limiter.take('a').ok).toBe(true);
  });

  it('counts each person separately', () => {
    const limiter = createRateLimiter(1, 60_000, () => 0);
    expect(limiter.take('tenant1:user1').ok).toBe(true);
    expect(limiter.take('tenant1:user2').ok).toBe(true);
    expect(limiter.take('tenant2:user1').ok).toBe(true);
    expect(limiter.take('tenant1:user1').ok).toBe(false);
  });

  it('does not count a refused turn against the person', () => {
    let now = 0;
    const limiter = createRateLimiter(1, 60_000, () => now);
    limiter.take('a');
    now = 30_000;
    limiter.take('a');
    limiter.take('a');
    now = 60_000;
    // Only the first request ever counted, so the window frees at 60s, not 90s.
    expect(limiter.take('a').ok).toBe(true);
  });
});
