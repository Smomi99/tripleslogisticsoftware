/**
 * A cap on how often one person can ask the AI for something.
 *
 * Every call spends money on a key the whole company shares, and a button is
 * easy to hold down. This is a floor under that, not a billing system: usage
 * counted per workspace belongs with the plan limits (CLAUDE.md §7B), which do
 * not exist yet.
 *
 * Held in memory, so it resets when the API restarts and is per process. That
 * is acceptable for a safety floor on one deployment; it is not a quota.
 */

export type RateTurn = { ok: true } | { ok: false; retryAfterSeconds: number };

export interface RateLimiter {
  take(key: string): RateTurn;
}

export function createRateLimiter(
  max: number,
  windowMs: number,
  now: () => number = Date.now,
): RateLimiter {
  const hits = new Map<string, number[]>();

  return {
    take(key) {
      const at = now();
      const recent = (hits.get(key) ?? []).filter((t) => at - t < windowMs);
      if (recent.length >= max) {
        hits.set(key, recent);
        return { ok: false, retryAfterSeconds: Math.ceil((recent[0]! + windowMs - at) / 1000) };
      }
      recent.push(at);
      hits.set(key, recent);

      // Forget people who have gone quiet, so the map does not grow for ever.
      if (hits.size > 1_000) {
        for (const [other, times] of hits) {
          if (times.every((t) => at - t >= windowMs)) hits.delete(other);
        }
      }
      return { ok: true };
    },
  };
}

/** Thirty messages an hour per person is more than a salesperson raises. */
export const messageReadLimiter: RateLimiter = createRateLimiter(30, 60 * 60 * 1000);

/**
 * The Assistant's own thirty an hour, so a morning of questions does not use
 * up the reads a salesperson needs for the day's messages.
 */
export const assistantLimiter: RateLimiter = createRateLimiter(30, 60 * 60 * 1000);
