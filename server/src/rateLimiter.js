export class RateLimiter {
  constructor(intervalMs, now = Date.now) {
    this.intervalMs = intervalMs;
    this.now = now;
    this.last = new Map();
  }

  /** 允许时返回 0，否则返回还需等待的毫秒数。 */
  tryAcquire(key) {
    if (this.intervalMs <= 0) return 0;
    const now = this.now();
    const last = this.last.get(key);
    if (last !== undefined) {
      const wait = last + this.intervalMs - now;
      if (wait > 0) return wait;
    }
    this.last.set(key, now);
    return 0;
  }

  sweep() {
    const cutoff = this.now() - this.intervalMs;
    for (const [key, ts] of this.last) {
      if (ts <= cutoff) this.last.delete(key);
    }
  }
}
