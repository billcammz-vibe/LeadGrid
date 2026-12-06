// Shared by every paid API proxy (Places, Geocoding, PageSpeed, Claude, Tavily): a response cache and
// a per-user rate limiter.
//
// With UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN set, both live in Upstash Redis, so on
// Vercel they are shared by every serverless instance and survive cold starts:
//   - cached()    stores the JSON result under lg:cache:<key> with a per-call TTL (PX expiry).
//   - rateLimit() is a sliding-window limiter (@upstash/ratelimit) per user per route.
// Without those variables (local dev) it falls back to per-process in-memory versions and logs one
// warning. If Redis is configured but a call to it fails, the request is NOT blocked: the cache is
// skipped and the limiter degrades to the in-memory one (still per-instance, but never "no limit").
const crypto = require('node:crypto');

/* ------------------------------------------------------------------ backend selection */

let redisBackend; // undefined = not decided yet; null = not configured; otherwise { redis, Ratelimit }
const warned = new Set();
const warnOnce = (id, msg) => { if (!warned.has(id)) { warned.add(id); console.warn(`[cache] ${msg}`); } };

function backend() {
  if (redisBackend !== undefined) return redisBackend;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    warnOnce('no-redis', 'UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not set — using in-memory cache and rate limiting (per process only; fine for local dev, not a real limit on Vercel).');
    redisBackend = null;
  } else {
    const { Redis } = require('@upstash/redis');
    const { Ratelimit } = require('@upstash/ratelimit');
    redisBackend = { redis: new Redis({ url, token }), Ratelimit };
  }
  return redisBackend;
}

// Test seam: inject a fake { redis, Ratelimit } (or null to force the in-memory path).
function _setBackendForTest(b) { redisBackend = b; warned.clear(); }

/* ------------------------------------------------------------------ cache */

const store = new Map(); // in-memory fallback: key -> { value, expires }
const MAX_ENTRIES = 500;
const MAX_VALUE_BYTES = 900 * 1024; // Upstash REST requests top out around 1 MB; bigger results just aren't cached

async function memoryCached(key, ttlMs, produce) {
  const now = Date.now();
  const hit = store.get(key);
  if (hit && hit.expires > now) return hit.value;
  const value = await produce(); // a throw here propagates and is deliberately not cached
  store.set(key, { value, expires: now + ttlMs });
  if (store.size > MAX_ENTRIES) {
    // Oldest-first eviction — Map preserves insertion order, so the first keys are the stalest.
    for (const k of store.keys()) { store.delete(k); if (store.size <= MAX_ENTRIES - 100) break; }
  }
  return value;
}

const redisKey = (prefix, key) => prefix + (key.length > 200 ? crypto.createHash('sha256').update(key).digest('hex') : key);

async function cached(key, ttlMs, produce) {
  const b = backend();
  if (!b) return memoryCached(key, ttlMs, produce);
  const rk = redisKey('lg:cache:', key);
  try {
    const hit = await b.redis.get(rk);
    if (hit !== null && hit !== undefined) return hit;
  } catch (err) {
    warnOnce('redis-get', `Redis read failed (${err.message}) — computing without the shared cache.`);
  }
  const value = await produce(); // a throw here propagates and is deliberately not cached
  if (value !== undefined) {
    try {
      if (JSON.stringify(value).length <= MAX_VALUE_BYTES) await b.redis.set(rk, value, { px: Math.max(1, Math.round(ttlMs)) });
    } catch (err) {
      warnOnce('redis-set', `Redis write failed (${err.message}) — result returned but not cached.`);
    }
  }
  return value;
}

/* ------------------------------------------------------------------ rate limiting */

// The per-route limits are written as { capacity, refillPerSec }: a burst of `capacity` requests, then
// `refillPerSec` sustained. As a sliding window that is exactly "capacity requests per
// capacity / refillPerSec seconds" (the time a full bucket takes to refill), so the burst and the
// sustained rate are both preserved. Each route has its own window per user.
const buckets = new Map(); // in-memory fallback: route:userId -> { tokens, updated }

function memoryRateLimit(id, { capacity, refillPerSec }) {
  const now = Date.now();
  const b = buckets.get(id) || { tokens: capacity, updated: now };
  b.tokens = Math.min(capacity, b.tokens + ((now - b.updated) / 1000) * refillPerSec);
  b.updated = now;
  if (b.tokens < 1) {
    buckets.set(id, b);
    const retryAfterMs = Math.ceil(((1 - b.tokens) / refillPerSec) * 1000);
    throw Object.assign(new Error('Rate limit exceeded — please slow down'), { status: 429, retryAfterMs });
  }
  b.tokens -= 1;
  buckets.set(id, b);
}

const limiters = new Map(); // route|capacity|window -> Ratelimit

// Throws { status: 429, retryAfterMs } when over the limit (the api/ handlers turn that into a
// Retry-After header). `route` names the limiter so each endpoint gets its own budget.
async function rateLimit(userId, { route = 'default', capacity = 60, refillPerSec = 1 } = {}) {
  const b = backend();
  const opts = { capacity, refillPerSec };
  if (!b) return memoryRateLimit(`${route}:${userId}`, opts);
  const windowMs = Math.max(1000, Math.ceil((capacity / refillPerSec) * 1000));
  const lk = `${route}|${capacity}|${windowMs}`;
  let limiter = limiters.get(lk);
  if (!limiter) {
    limiter = new b.Ratelimit({
      redis: b.redis,
      limiter: b.Ratelimit.slidingWindow(capacity, `${windowMs} ms`),
      prefix: `lg:rl:${route}`,
      analytics: false,
    });
    limiters.set(lk, limiter);
  }
  let result;
  try {
    result = await limiter.limit(userId);
  } catch (err) {
    warnOnce('redis-rl', `Redis rate-limit call failed (${err.message}) — using the per-instance in-memory limiter.`);
    return memoryRateLimit(`${route}:${userId}`, opts);
  }
  if (!result.success) {
    const retryAfterMs = Math.max(1000, (result.reset || 0) - Date.now());
    throw Object.assign(new Error('Rate limit exceeded — please slow down'), { status: 429, retryAfterMs });
  }
}

module.exports = { cached, rateLimit, _setBackendForTest };
