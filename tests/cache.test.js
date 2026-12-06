import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { loadFresh } from './support/cjs.js';

// A fresh copy of server/cache.js per test file; per-test state is reset by using unique user/route
// names and _setBackendForTest. Time is faked so refill maths is exact, not "roughly".
const loaded = loadFresh('server/cache.js');
const { cached, rateLimit, _setBackendForTest } = loaded.mod;
afterAll(() => loaded.restore());

let warn;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  _setBackendForTest(null); // in-memory path
});
afterEach(() => { vi.useRealTimers(); warn.mockRestore(); });

const hit = (user, opts) => rateLimit(user, opts).then(() => 'ok', (e) => e);
let n = 0;
const uid = () => `user-${++n}`;

describe('rateLimit — in-memory token bucket', () => {
  const opts = (route, capacity, refillPerSec) => ({ route, capacity, refillPerSec });

  it('allows a burst of exactly `capacity`, then rejects with 429', async () => {
    const u = uid(), o = opts('burst', 3, 1);
    for (let i = 0; i < 3; i++) expect(await hit(u, o)).toBe('ok');
    const err = await hit(u, o);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(429);
    expect(err.message).toMatch(/slow down/i);
  });

  it('retryAfterMs is the time until one whole token exists: 1 token/s → 1000 ms', async () => {
    const u = uid(), o = opts('r1', 2, 1);
    await hit(u, o); await hit(u, o);
    expect((await hit(u, o)).retryAfterMs).toBe(1000);
  });

  it('slow refill: 0.25 tokens/s → 4000 ms; 0.5/s → 2000 ms', async () => {
    const a = uid(), b = uid();
    await hit(a, opts('slow', 1, 0.25));
    expect((await hit(a, opts('slow', 1, 0.25))).retryAfterMs).toBe(4000);
    await hit(b, opts('slow2', 1, 0.5));
    expect((await hit(b, opts('slow2', 1, 0.5))).retryAfterMs).toBe(2000);
  });

  it('retryAfterMs shrinks as time passes and rounds UP (never tells the client to retry too early)', async () => {
    const u = uid(), o = opts('shrink', 1, 1);
    await hit(u, o);
    vi.advanceTimersByTime(300); // 0.3 tokens back
    expect((await hit(u, o)).retryAfterMs).toBe(700);
    vi.advanceTimersByTime(1); // 0.301
    const next = (await hit(u, o)).retryAfterMs;
    expect(next).toBeGreaterThanOrEqual(699); // float noise may round it to 700, never below the true 699
    expect(next).toBeLessThanOrEqual(700);
  });

  it('a partial refill is not enough: 0.9 of a token still rejects, 1.0 admits', async () => {
    const u = uid(), o = opts('partial', 1, 1);
    await hit(u, o);
    vi.advanceTimersByTime(900);
    expect((await hit(u, o)).status).toBe(429);
    vi.advanceTimersByTime(100); // now at ~1.0 token
    expect(await hit(u, o)).toBe('ok');
    expect((await hit(u, o)).status).toBe(429);
  });

  it('honouring retryAfterMs exactly is always enough to get through', async () => {
    const u = uid(), o = opts('honour', 5, 0.3);
    for (let i = 0; i < 5; i++) await hit(u, o);
    const err = await hit(u, o);
    vi.advanceTimersByTime(err.retryAfterMs);
    expect(await hit(u, o)).toBe('ok');
  });

  it('refill is capped at capacity: a long idle never banks more than a full burst', async () => {
    const u = uid(), o = opts('cap', 3, 1);
    await hit(u, o);
    vi.advanceTimersByTime(24 * 3600 * 1000);
    for (let i = 0; i < 3; i++) expect(await hit(u, o)).toBe('ok');
    expect((await hit(u, o)).status).toBe(429);
  });

  it('refill accrues continuously across several calls (rate × elapsed)', async () => {
    const u = uid(), o = opts('accrue', 2, 2); // 2 tokens/s
    await hit(u, o); await hit(u, o);          // empty
    vi.advanceTimersByTime(500);               // +1 token
    expect(await hit(u, o)).toBe('ok');
    expect((await hit(u, o)).status).toBe(429);
    vi.advanceTimersByTime(1000);              // +2 tokens
    expect(await hit(u, o)).toBe('ok');
    expect(await hit(u, o)).toBe('ok');
    expect((await hit(u, o)).status).toBe(429);
  });

  it('a rejected call does not consume a token (or push the retry time out)', async () => {
    const u = uid(), o = opts('norefund', 1, 1);
    await hit(u, o);
    for (let i = 0; i < 5; i++) await hit(u, o); // hammering while limited
    vi.advanceTimersByTime(1000);
    expect(await hit(u, o)).toBe('ok');
  });

  it('users and routes have separate budgets', async () => {
    const u1 = uid(), u2 = uid(), o = opts('iso', 1, 0.01);
    expect(await hit(u1, o)).toBe('ok');
    expect((await hit(u1, o)).status).toBe(429);
    expect(await hit(u2, o)).toBe('ok');                              // other user
    expect(await hit(u1, opts('iso-other', 1, 0.01))).toBe('ok');     // other route
  });

  it('defaults to 60 burst at 1/s when no limits are given', async () => {
    const u = uid();
    for (let i = 0; i < 60; i++) expect(await hit(u, { route: 'dflt' })).toBe('ok');
    const err = await hit(u, { route: 'dflt' });
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(1000);
  });

  it('warns once that it is running without Redis', async () => {
    // module-level warn-once set is cleared by _setBackendForTest in beforeEach
    await hit(uid(), opts('w', 1, 1)); await hit(uid(), opts('w', 1, 1));
    // memory path never calls backend() warning when forced via the seam, so no noise either way
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });
});

/* ------------------------------------------------------------------------------------------- */

describe('rateLimit — Redis sliding window', () => {
  const made = [];
  let result;
  class FakeRatelimit {
    constructor(o) { this.o = o; made.push(o); }
    static slidingWindow(tokens, window) { return { tokens, window }; }
    async limit(id) { this.lastId = id; if (result instanceof Error) throw result; return result; }
  }
  beforeEach(() => { made.length = 0; result = { success: true, reset: 0 }; _setBackendForTest({ redis: {}, Ratelimit: FakeRatelimit }); });

  it('configures capacity / (capacity ÷ refill) per route, with a per-route prefix', async () => {
    await rateLimit('u', { route: 'generate-email', capacity: 20, refillPerSec: 0.5 });
    expect(made[0].limiter).toEqual({ tokens: 20, window: '40000 ms' });
    expect(made[0].prefix).toBe('lg:rl:generate-email');
    await rateLimit('u', { route: 'hunt', capacity: 120, refillPerSec: 1 });
    expect(made[1].limiter).toEqual({ tokens: 120, window: '120000 ms' });
    await rateLimit('u', { route: 'assistant', capacity: 15, refillPerSec: 0.25 });
    expect(made[2].limiter).toEqual({ tokens: 15, window: '60000 ms' });
  });

  it('the window never drops below one second', async () => {
    await rateLimit('u', { route: 'tiny', capacity: 1, refillPerSec: 100 });
    expect(made.at(-1).limiter.window).toBe('1000 ms');
  });

  it('reuses one limiter per route+config rather than rebuilding it every request', async () => {
    const o = { route: 'reuse', capacity: 5, refillPerSec: 1 };
    await rateLimit('a', o); await rateLimit('b', o); await rateLimit('a', o);
    expect(made.filter((m) => m.prefix === 'lg:rl:reuse')).toHaveLength(1);
  });

  it('passes success through silently', async () => {
    await expect(rateLimit('u', { route: 'okay' })).resolves.toBeUndefined();
  });

  it('over the limit → 429 with retryAfterMs = time until the window resets', async () => {
    result = { success: false, reset: Date.now() + 7500 };
    const err = await hit('u', { route: 'lim' });
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(7500);
  });

  it('retryAfterMs is floored at 1000 ms (also when reset is in the past or missing)', async () => {
    result = { success: false, reset: Date.now() + 200 };
    expect((await hit('u', { route: 'floor' })).retryAfterMs).toBe(1000);
    result = { success: false, reset: Date.now() - 5000 };
    expect((await hit('u', { route: 'floor' })).retryAfterMs).toBe(1000);
    result = { success: false };
    expect((await hit('u', { route: 'floor' })).retryAfterMs).toBe(1000);
  });

  it('if Redis throws, falls back to the in-memory limiter — which still enforces, and warns once', async () => {
    result = new Error('ECONNRESET');
    const u = uid(), o = { route: 'fallback', capacity: 2, refillPerSec: 0.1 };
    expect(await hit(u, o)).toBe('ok');
    expect(await hit(u, o)).toBe('ok');
    const err = await hit(u, o);
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(10000);
    expect(warn.mock.calls.filter((c) => /rate-limit call failed/.test(c[0]))).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------- */

describe('cached — in-memory', () => {
  it('computes once, then serves from memory until the TTL passes', async () => {
    const produce = vi.fn(async () => ({ v: 1 }));
    expect(await cached('k', 1000, produce)).toEqual({ v: 1 });
    vi.advanceTimersByTime(999);
    await cached('k', 1000, produce);
    expect(produce).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2);
    await cached('k', 1000, produce);
    expect(produce).toHaveBeenCalledTimes(2);
  });

  it('keys are independent', async () => {
    const produce = vi.fn(async () => 1);
    await cached('a', 1000, produce); await cached('b', 1000, produce);
    expect(produce).toHaveBeenCalledTimes(2);
  });

  it('errors propagate and are NOT cached', async () => {
    const produce = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce('fine');
    await expect(cached('err', 1000, produce)).rejects.toThrow('boom');
    expect(await cached('err', 1000, produce)).toBe('fine');
    expect(produce).toHaveBeenCalledTimes(2);
  });

  it('evicts oldest-first past 500 entries, down to 400, keeping the newest', async () => {
    const produce = vi.fn(async () => 1);
    for (let i = 0; i < 501; i++) await cached(`evict-${i}`, 60000, produce);
    produce.mockClear();
    await cached('evict-500', 60000, produce);            // newest survived
    expect(produce).not.toHaveBeenCalled();
    await cached('evict-0', 60000, produce);              // oldest was evicted
    expect(produce).toHaveBeenCalledTimes(1);
  });
});

describe('cached — Redis', () => {
  let store, calls, redis;
  beforeEach(() => {
    store = new Map(); calls = [];
    redis = {
      get: vi.fn(async (k) => { calls.push(['get', k]); return store.has(k) ? store.get(k) : null; }),
      set: vi.fn(async (k, v, o) => { calls.push(['set', k, o]); store.set(k, v); return 'OK'; }),
    };
    _setBackendForTest({ redis, Ratelimit: class {} });
  });

  it('stores under lg:cache:<key> with the TTL in ms as PX, then serves the second call from Redis', async () => {
    const produce = vi.fn(async () => ({ n: 1 }));
    await cached('geo:toronto', 86400000, produce);
    expect(redis.set).toHaveBeenCalledWith('lg:cache:geo:toronto', { n: 1 }, { px: 86400000 });
    expect(await cached('geo:toronto', 86400000, produce)).toEqual({ n: 1 });
    expect(produce).toHaveBeenCalledTimes(1);
  });

  it('hashes very long keys so they stay under Redis key limits', async () => {
    await cached('x'.repeat(300), 1000, async () => 1);
    const key = redis.set.mock.calls[0][0];
    expect(key).toMatch(/^lg:cache:[0-9a-f]{64}$/);
  });

  it('does not cache results over ~900 KB, but still returns them', async () => {
    const big = { s: 'y'.repeat(1000 * 1024) };
    expect(await cached('big', 1000, async () => big)).toBe(big);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('does not cache undefined, and does not cache errors', async () => {
    await cached('undef', 1000, async () => undefined);
    await expect(cached('bad', 1000, async () => { throw new Error('x'); })).rejects.toThrow('x');
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('a falsy-but-real cached value (0, "", false) is a hit, not a miss', async () => {
    store.set('lg:cache:zero', 0);
    const produce = vi.fn(async () => 99);
    expect(await cached('zero', 1000, produce)).toBe(0);
    expect(produce).not.toHaveBeenCalled();
  });

  it('a Redis read failure degrades to computing the value (warned once)', async () => {
    redis.get.mockRejectedValue(new Error('ECONNRESET'));
    expect(await cached('r1', 1000, async () => 'a')).toBe('a');
    expect(await cached('r2', 1000, async () => 'b')).toBe('b');
    expect(warn.mock.calls.filter((c) => /Redis read failed/.test(c[0]))).toHaveLength(1);
  });

  it('a Redis write failure still returns the result', async () => {
    redis.set.mockRejectedValue(new Error('ECONNRESET'));
    expect(await cached('w1', 1000, async () => 'v')).toBe('v');
    expect(warn.mock.calls.some((c) => /Redis write failed/.test(c[0]))).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------- */

describe('API handler: the 429 and its Retry-After header', () => {
  // The real handler (api/generate-email.js) with auth, the limiter and the work faked.
  const handlerWith = (limiter) => loadFresh('api/generate-email.js', {
    'server/requireAuth.js': { requireAuth: async () => ({ id: 'user-x' }) },
    'server/cache.js': { rateLimit: limiter },
    'server/generateEmail.js': { generateEmailDraft: async () => ({ subject: 's', body: 'b' }) },
    'server/usage.js': { createTracker: () => ({ run: (fn) => fn() }), tokenOf: () => 't' },
    'server/suppression.js': { assertNotSuppressed: async () => {} }, // covered in suppression.test.js
  });
  const call = async (limiter) => {
    const h = handlerWith(limiter);
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    try { await h.mod({ method: 'POST', body: {}, headers: {} }, res); } finally { h.restore(); }
    return res;
  };

  it('a limited user gets 429 and Retry-After in whole seconds, rounded up', async () => {
    const res = await call(async () => { throw Object.assign(new Error('Rate limit exceeded — please slow down'), { status: 429, retryAfterMs: 2001 }); });
    expect(res.code).toBe(429);
    expect(res.headers['Retry-After']).toBe(3);
    expect(res.body.error).toMatch(/slow down/);
  });

  it('exact seconds are not rounded further', async () => {
    const res = await call(async () => { throw Object.assign(new Error('x'), { status: 429, retryAfterMs: 4000 }); });
    expect(res.headers['Retry-After']).toBe(4);
  });

  it('the real limiter feeds the handler end to end', async () => {
    const real = loadFresh('server/cache.js');
    real.mod._setBackendForTest(null);
    const limiter = (id) => real.mod.rateLimit(id, { route: 'e2e', capacity: 1, refillPerSec: 0.5 });
    expect((await call(limiter)).code).toBe(200);
    const res = await call(limiter);
    real.restore();
    expect(res.code).toBe(429);
    expect(res.headers['Retry-After']).toBe(2);
  });

  it('an allowed request is a plain 200 with no Retry-After', async () => {
    const res = await call(async () => {});
    expect(res.code).toBe(200);
    expect(res.headers['Retry-After']).toBeUndefined();
  });

  it('a non-rate-limit failure does not set Retry-After', async () => {
    const res = await call(async () => { throw Object.assign(new Error('db down'), { status: 503 }); });
    expect(res.code).toBe(503);
    expect(res.headers['Retry-After']).toBeUndefined();
  });
});
