export interface RateLimiterOptions {
  readonly windowMs: number;
  /** The most keys remembered at once. */
  readonly maxEntries: number;
  readonly now: () => number;
}

interface Window {
  readonly count: number;
  readonly ends: number;
}

/**
 * Counts per key in fixed windows, in bounded memory. While it is full, keys it doesn't know are refused: forgetting an
 * old key instead would let a flood of new ones reset somebody's count.
 */
export class RateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(private readonly options: RateLimiterOptions) {}

  get size(): number {
    return this.windows.size;
  }

  /** Count one call. 0 when it may go on, else how many ms to wait. */
  hit(key: string, limit: number): number {
    const now = this.options.now();
    const seen = this.windows.get(key);
    if (seen !== undefined && seen.ends > now) {
      if (seen.count >= limit) {
        return seen.ends - now;
      }
      this.windows.set(key, { ...seen, count: seen.count + 1 });
      return 0;
    }
    this.windows.delete(key);
    if (this.windows.size >= this.options.maxEntries) {
      this.dropEnded(now);
    }
    if (this.windows.size >= this.options.maxEntries) {
      return this.options.windowMs;
    }
    this.windows.set(key, { count: 1, ends: now + this.options.windowMs });
    return 0;
  }

  private dropEnded(now: number): void {
    for (const [key, w] of this.windows) {
      if (w.ends <= now) {
        this.windows.delete(key);
      }
    }
  }
}
