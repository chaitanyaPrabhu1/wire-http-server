import type { Middleware } from "../types.js";
import type { Request } from "../core/request.js";
import { HttpError } from "../core/http-error.js";

/**
 * Rate limiting with two well-known algorithms:
 *
 *   - Sliding-window counter (default): blends the current and previous fixed
 *     windows weighted by elapsed time. O(1) memory/time per key, and avoids
 *     the burst-at-the-boundary problem of a naive fixed window.
 *   - Token bucket: allows short bursts up to a capacity while enforcing a
 *     steady average rate via continuous refill.
 *
 * Limits are per-key (client IP by default) and held in an in-memory store with
 * periodic eviction of idle keys. Standard RateLimit-* headers are emitted, and
 * Retry-After is set on 429s.
 */

export interface RateLimitOptions {
  /** Window length in ms (sliding-window mode). Default 60_000. */
  windowMs?: number;
  /** Max requests per window. Default 100. */
  max?: number;
  /** Derive the limiter key. Default: client IP. */
  keyGenerator?: (req: Request) => string;
  /** Skip limiting for some requests (e.g. health checks, admins). */
  skip?: (req: Request) => boolean;
  /** Message for the 429 body. */
  message?: string;
  /** Emit RateLimit-* headers. Default true. */
  headers?: boolean;
}

interface WindowState {
  windowStart: number;
  current: number;
  previous: number;
  lastSeen: number;
}

export function rateLimit(options: RateLimitOptions = {}): Middleware {
  const windowMs = options.windowMs ?? 60_000;
  const max = options.max ?? 100;
  const keyOf = options.keyGenerator ?? ((req) => req.ip);
  const sendHeaders = options.headers ?? true;
  const message = options.message ?? "Too many requests, please try again later.";

  const store = new Map<string, WindowState>();
  startSweeper(store, windowMs * 2);

  return (req, res, next) => {
    if (options.skip?.(req)) return next();

    const key = keyOf(req);
    const now = Date.now();
    const windowStart = Math.floor(now / windowMs) * windowMs;

    let state = store.get(key);
    if (!state) {
      state = { windowStart, current: 0, previous: 0, lastSeen: now };
      store.set(key, state);
    } else if (state.windowStart !== windowStart) {
      // Roll the window. Keep the immediately-previous count for weighting.
      state.previous = state.windowStart === windowStart - windowMs ? state.current : 0;
      state.current = 0;
      state.windowStart = windowStart;
    }
    state.lastSeen = now;

    const elapsed = now - windowStart;
    const weight = (windowMs - elapsed) / windowMs;
    const estimated = state.previous * weight + state.current;

    const resetSeconds = Math.ceil((windowStart + windowMs - now) / 1000);

    if (estimated >= max) {
      if (sendHeaders) {
        res.set("RateLimit-Limit", String(max));
        res.set("RateLimit-Remaining", "0");
        res.set("RateLimit-Reset", String(resetSeconds));
        res.set("Retry-After", String(resetSeconds));
      }
      throw HttpError.tooManyRequests(message, { "Retry-After": String(resetSeconds) });
    }

    state.current++;
    if (sendHeaders) {
      const remaining = Math.max(0, Math.floor(max - estimated - 1));
      res.set("RateLimit-Limit", String(max));
      res.set("RateLimit-Remaining", String(remaining));
      res.set("RateLimit-Reset", String(resetSeconds));
    }
    return next();
  };
}

export interface TokenBucketOptions {
  /** Maximum tokens (burst size). Default 20. */
  capacity?: number;
  /** Tokens added per second. Default 5. */
  refillPerSecond?: number;
  keyGenerator?: (req: Request) => string;
  skip?: (req: Request) => boolean;
  message?: string;
}

interface Bucket {
  tokens: number;
  lastRefill: number;
}

export function tokenBucket(options: TokenBucketOptions = {}): Middleware {
  const capacity = options.capacity ?? 20;
  const refillPerSecond = options.refillPerSecond ?? 5;
  const keyOf = options.keyGenerator ?? ((req) => req.ip);
  const message = options.message ?? "Rate limit exceeded.";

  const store = new Map<string, Bucket>();
  startSweeper(store, 5 * 60_000, (b) => b.lastRefill);

  return (req, res, next) => {
    if (options.skip?.(req)) return next();

    const key = keyOf(req);
    const now = Date.now();
    let bucket = store.get(key);
    if (!bucket) {
      bucket = { tokens: capacity, lastRefill: now };
      store.set(key, bucket);
    } else {
      const elapsedSec = (now - bucket.lastRefill) / 1000;
      bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * refillPerSecond);
      bucket.lastRefill = now;
    }

    res.set("RateLimit-Limit", String(capacity));

    if (bucket.tokens < 1) {
      const waitSec = Math.ceil((1 - bucket.tokens) / refillPerSecond);
      res.set("RateLimit-Remaining", "0");
      res.set("Retry-After", String(waitSec));
      throw HttpError.tooManyRequests(message, { "Retry-After": String(waitSec) });
    }

    bucket.tokens -= 1;
    res.set("RateLimit-Remaining", String(Math.floor(bucket.tokens)));
    return next();
  };
}

/** Evict keys idle longer than `idleMs` so the store can't grow unbounded. */
function startSweeper<V>(
  store: Map<string, V>,
  idleMs: number,
  lastSeenOf: (v: V) => number = (v) => (v as { lastSeen?: number }).lastSeen ?? 0,
): void {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, value] of store) {
      if (now - lastSeenOf(value) > idleMs) store.delete(key);
    }
  }, idleMs);
  timer.unref();
}
