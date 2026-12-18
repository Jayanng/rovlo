// Per-principal call limits.
//
// Each bucket counts calls inside a one-minute window that opens
// on the bucket's first call. A call past the limit is refused
// with the seconds left in the window, so callers know when to
// retry. Buckets whose window has closed are dropped on a sweep,
// so storage tracks only principals active in the current minute.
//
// The limiter runs in this process's memory. The service runs as
// one process, so the counts are exact. A deployment running
// several processes would need a shared limiter, because each
// process would otherwise count its own share. Bucket keys are
// normalized before use, and the bucket count has a hard cap, so
// address churn cannot grow storage without bound.

const WINDOW_MS = 60_000;
const MAX_BUCKETS = 10_000;

// One canonical form per principal, so the same caller cannot
// split its allowance across spellings of one address. IPv4
// addresses arriving in IPv6 mapped form fold to the plain form.
export function normalizeBucketKey(bucketKey: string): string {
  const lowered = bucketKey.trim().toLowerCase();
  return lowered.replace("::ffff:", "");
}

interface Bucket {
  windowStartMs: number;
  count: number;
}

export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds: number;
}

export class RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private lastSweepMs = 0;

  // Counts one call against every bucket named, or none of
  // them: an aggregate bucket caps the total across classes,
  // and a class bucket stops one class spending the whole
  // aggregate. A refused call consumes no allowance anywhere,
  // so read polls cannot starve the fee-cover class.
  checkAll(
    buckets: Array<{ key: string; limitPerMinute: number }>,
    nowMs: number = Date.now(),
  ): RateLimitResult {
    this.sweep(nowMs);
    const prepared = buckets.map(({ key, limitPerMinute }) => {
      const normalized = normalizeBucketKey(key);
      const existing = this.buckets.get(normalized);
      const fresh = !existing || nowMs - existing.windowStartMs >= WINDOW_MS;
      return {
        key: normalized,
        limitPerMinute,
        bucket: fresh ? { windowStartMs: nowMs, count: 0 } : existing,
        fresh,
      };
    });
    let retryAfterSeconds = 0;
    for (const entry of prepared) {
      if (entry.bucket.count + 1 > entry.limitPerMinute) {
        const remainingMs = entry.bucket.windowStartMs + WINDOW_MS - nowMs;
        retryAfterSeconds = Math.max(
          retryAfterSeconds,
          Math.max(1, Math.ceil(remainingMs / 1000)),
        );
      }
    }
    if (retryAfterSeconds > 0) {
      return { allowed: false, retryAfterSeconds };
    }
    for (const entry of prepared) {
      if (entry.fresh) {
        if (!this.buckets.has(entry.key) && this.buckets.size >= MAX_BUCKETS) {
          const oldest = [...this.buckets.entries()].sort(
            (a, b) => a[1].windowStartMs - b[1].windowStartMs,
          );
          for (const [oldKey] of oldest.slice(0, this.buckets.size - MAX_BUCKETS + 1)) {
            this.buckets.delete(oldKey);
          }
        }
        this.buckets.set(entry.key, entry.bucket);
      }
      entry.bucket.count += 1;
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  // Counts one call against the bucket. The clock is a parameter
  // so tests can walk time forward without waiting.
  check(bucketKey: string, limitPerMinute: number, nowMs: number = Date.now()): RateLimitResult {
    this.sweep(nowMs);
    const key = normalizeBucketKey(bucketKey);
    let bucket = this.buckets.get(key);
    if (!bucket || nowMs - bucket.windowStartMs >= WINDOW_MS) {
      if (!bucket && this.buckets.size >= MAX_BUCKETS) {
        // The cap drops the oldest windows first. A principal
        // dropped here simply opens a fresh window on its next
        // call, which bounds storage without refusing service.
        const oldest = [...this.buckets.entries()].sort((a, b) => a[1].windowStartMs - b[1].windowStartMs);
        for (const [oldKey] of oldest.slice(0, this.buckets.size - MAX_BUCKETS + 1)) {
          this.buckets.delete(oldKey);
        }
      }
      bucket = { windowStartMs: nowMs, count: 0 };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count <= limitPerMinute) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const remainingMs = bucket.windowStartMs + WINDOW_MS - nowMs;
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)) };
  }

  // Drops buckets whose window has closed. Runs at most once per
  // window, on the first call after it, so the map stays bounded
  // by the principals seen in the last minute.
  private sweep(nowMs: number): void {
    if (nowMs - this.lastSweepMs < WINDOW_MS) return;
    this.lastSweepMs = nowMs;
    for (const [key, bucket] of this.buckets) {
      if (nowMs - bucket.windowStartMs >= WINDOW_MS) {
        this.buckets.delete(key);
      }
    }
  }

  get size(): number {
    return this.buckets.size;
  }
}
