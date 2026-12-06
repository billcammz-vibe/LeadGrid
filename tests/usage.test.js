import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { loadFresh } from './support/cjs.js';

// Fake Supabase client: records how it was built and every insert.
const created = [];
let insertResult = { error: null };
let insertImpl = null;
const inserts = [];
const fakeClient = {
  from: (table) => ({
    insert: (row) => { inserts.push({ table, row }); return insertImpl ? insertImpl(row) : Promise.resolve(insertResult); },
  }),
};
const loaded = loadFresh('server/usage.js', { '@supabase/supabase-js': { createClient: (...a) => { created.push(a); return fakeClient; } } });
const { PRICES, WEB_SEARCH_PER_1000, normalizeUsage, estimateCost, createTracker, trackUsage, tokenOf } = loaded.mod;
const config = loadFresh('server/config.js').mod;
afterAll(() => { loaded.restore(); });

const near = (a, b) => expect(a).toBeCloseTo(b, 10);
const u = (o = {}) => ({ inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, webSearches: 0, ...o });

let warn;
beforeEach(() => {
  created.length = 0; inserts.length = 0; insertResult = { error: null }; insertImpl = null;
  process.env.VITE_SUPABASE_URL = 'https://proj.supabase.co';
  process.env.VITE_SUPABASE_ANON_KEY = 'anon-key';
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('normalizeUsage', () => {
  it('maps Anthropic usage fields, including cache and web search counts', () => {
    expect(normalizeUsage({ input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40, server_tool_use: { web_search_requests: 2 } }))
      .toEqual({ inputTokens: 10, outputTokens: 20, cacheWriteTokens: 30, cacheReadTokens: 40, webSearches: 2 });
  });
  it.each([[undefined], [null], [{}], ['junk'], [42]])('treats %j as zero usage', (x) => {
    expect(normalizeUsage(x)).toEqual(u());
  });
  it('coerces bad numbers to 0 and rounds fractions; never negative or NaN', () => {
    expect(normalizeUsage({ input_tokens: -5, output_tokens: 'abc', cache_creation_input_tokens: NaN, cache_read_input_tokens: Infinity, server_tool_use: {} })).toEqual(u());
    expect(normalizeUsage({ input_tokens: '12', output_tokens: 3.6 })).toMatchObject({ inputTokens: 12, outputTokens: 4 });
  });
});

describe('estimateCost', () => {
  it('prices uncached input and output per million tokens (sonnet-5-5: $2 in / $10 out)', () => {
    near(estimateCost('claude-sonnet-5-5', u({ inputTokens: 1_000_000 })), 2);
    near(estimateCost('claude-sonnet-5-5', u({ outputTokens: 1_000_000 })), 10);
    near(estimateCost('claude-sonnet-5-5', u({ inputTokens: 1000, outputTokens: 500 })), 0.002 + 0.005);
  });
  it('bills cache writes and reads at their own rates, not the input rate', () => {
    near(estimateCost('claude-sonnet-5-5', u({ cacheWriteTokens: 1_000_000 })), 2.5);
    near(estimateCost('claude-sonnet-5-5', u({ cacheReadTokens: 1_000_000 })), 0.1);
    near(estimateCost('claude-opus-5-5', u({ inputTokens: 1e6, outputTokens: 1e6, cacheWriteTokens: 1e6, cacheReadTokens: 1e6 })), 4 + 20 + 5 + 0.2);
  });
  it('adds web searches per 1,000 on top of tokens', () => {
    near(estimateCost('claude-sonnet-5-5', u({ webSearches: 3 })), 0.03);
    near(estimateCost('claude-sonnet-5-5', u({ inputTokens: 1_000_000, webSearches: 100 })), 2 + 1);
    expect(WEB_SEARCH_PER_1000).toBe(10);
  });
  it('zero usage costs exactly 0 (not null) for a priced model', () => {
    expect(estimateCost('claude-haiku-5-5', u())).toBe(0);
  });
  it('an unlisted model is null (shown as "unpriced"), never guessed', () => {
    expect(estimateCost('claude-mystery-9', u({ inputTokens: 1e6 }))).toBeNull();
    expect(estimateCost(undefined, u())).toBeNull();
    expect(estimateCost('constructor', u())).toBeNull();
  });

  describe('haiku long-prompt tier (applies above 100,000 prompt tokens)', () => {
    it('stays at the base rate at exactly the threshold', () => {
      near(estimateCost('claude-haiku-5-5', u({ inputTokens: 100_000, outputTokens: 1_000_000 })), 100_000 * 0.10 / 1e6 + 0.5);
    });
    it('switches both rates one token over', () => {
      near(estimateCost('claude-haiku-5-5', u({ inputTokens: 100_001, outputTokens: 1_000_000 })), 100_001 * 0.50 / 1e6 + 2.5);
    });
    it('counts cache tokens toward the threshold (prompt = input + cache write + cache read)', () => {
      const split = estimateCost('claude-haiku-5-5', u({ inputTokens: 50_000, cacheReadTokens: 60_000 }));
      near(split, (50_000 * 0.50 + 60_000 * 0.01) / 1e6); // input at the long rate; cache reads stay at their own
    });
    it('models without a long tier ignore size', () => {
      near(estimateCost('claude-sonnet-5-5', u({ inputTokens: 500_000 })), 1);
    });
  });
});

describe('PRICES table', () => {
  it('every model the app can select by default is priced (otherwise cost silently shows "unpriced")', () => {
    for (const m of [config.strongModel(), config.cheapModel()]) expect(PRICES[m], m).toBeDefined();
  });
  it('every entry has positive numeric rates, cache reads cheaper than input, cache writes dearer', () => {
    for (const [m, p] of Object.entries(PRICES)) {
      for (const k of ['in', 'out', 'cacheWrite', 'cacheRead']) expect(p[k], `${m}.${k}`).toBeGreaterThan(0);
      expect(p.out, m).toBeGreaterThan(p.in);
      expect(p.cacheRead, m).toBeLessThan(p.in);
      expect(p.cacheWrite, m).toBeGreaterThanOrEqual(p.in);
    }
  });
});

describe('tokenOf', () => {
  it('extracts the bearer token, any case, any header casing', () => {
    expect(tokenOf({ headers: { authorization: 'Bearer abc' } })).toBe('abc');
    expect(tokenOf({ headers: { Authorization: 'bearer   abc  ' } })).toBe('abc');
  });
  it('is empty when there is no header', () => {
    expect(tokenOf({ headers: {} })).toBe('');
    expect(tokenOf({})).toBe('');
  });
});

describe('createTracker', () => {
  const usage = (i, o, extra = {}) => ({ input_tokens: i, output_tokens: o, ...extra });

  it('sums every call made inside run(), across awaits, into totals', async () => {
    const t = createTracker({ token: 'tok', route: 'hunt', stage: 'scout', runId: 'run-1' });
    await t.run(async () => {
      trackUsage('claude-sonnet-5-5', { usage: usage(1_000_000, 0) });
      await new Promise((r) => setTimeout(r, 1));
      trackUsage('claude-sonnet-5-5', { usage: usage(0, 1_000_000, { server_tool_use: { web_search_requests: 5 } }) });
    });
    expect(t.totals).toMatchObject({ calls: 2, inputTokens: 1_000_000, outputTokens: 1_000_000, webSearches: 5, unpriced: 0 });
    near(t.totals.cost, 2 + 10 + 0.05);
  });

  it('returns the wrapped function\'s value', async () => {
    expect(await createTracker({ token: 't', route: 'r' }).run(async () => 'result')).toBe('result');
  });

  it('writes one api_usage row per call with the documented columns, in the caller\'s identity', async () => {
    const t = createTracker({ token: 'user-jwt', route: 'hunt', stage: 'judge', runId: 'run-9' });
    await t.run(async () => trackUsage('claude-haiku-5-5', { usage: usage(1000, 200, { cache_read_input_tokens: 50 }) }));
    expect(created).toHaveLength(1);
    const [url, key, opts] = created[0];
    expect(url).toBe('https://proj.supabase.co');
    expect(key).toBe('anon-key');                                   // anon key, never a service-role key
    expect(opts.global.headers.Authorization).toBe('Bearer user-jwt'); // so RLS scopes the row to this user
    expect(opts.auth).toMatchObject({ persistSession: false, autoRefreshToken: false });
    expect(inserts).toHaveLength(1);
    expect(inserts[0].table).toBe('api_usage');
    expect(inserts[0].row).toEqual({
      route: 'hunt', stage: 'judge', model: 'claude-haiku-5-5', run_id: 'run-9',
      input_tokens: 1000, output_tokens: 200, cache_write_tokens: 0, cache_read_tokens: 50,
      web_searches: 0, estimated_cost: estimateCost('claude-haiku-5-5', u({ inputTokens: 1000, outputTokens: 200, cacheReadTokens: 50 })),
    });
  });

  it('defaults stage and run_id to null', async () => {
    const t = createTracker({ token: 'tok', route: 'generate-email' });
    await t.run(async () => trackUsage('claude-sonnet-5-5', { usage: usage(1, 1) }));
    expect(inserts[0].row).toMatchObject({ stage: null, run_id: null });
  });

  it('an unpriced model is counted as unpriced, stored with a NULL cost, and warned about once', async () => {
    const t = createTracker({ token: 'tok', route: 'r' });
    await t.run(async () => { trackUsage('claude-new-model', { usage: usage(10, 10) }); trackUsage('claude-new-model', { usage: usage(10, 10) }); });
    expect(t.totals).toMatchObject({ calls: 2, unpriced: 2, cost: 0 });
    expect(inserts.every((i) => i.row.estimated_cost === null)).toBe(true);
    expect(warn.mock.calls.filter((c) => /no price for model/.test(c[0]))).toHaveLength(1);
  });

  it('priced and unpriced calls are totalled separately', async () => {
    const t = createTracker({ token: 'tok', route: 'r' });
    await t.run(async () => { trackUsage('claude-sonnet-5-5', { usage: usage(1_000_000, 0) }); trackUsage('mystery', { usage: usage(1_000_000, 0) }); });
    expect(t.totals.calls).toBe(2);
    expect(t.totals.unpriced).toBe(1);
    near(t.totals.cost, 2);
  });

  it('with no session token it still counts, saves nothing, and says so once', async () => {
    const t = createTracker({ route: 'r' });
    await t.run(async () => { trackUsage('claude-sonnet-5-5', { usage: usage(5, 5) }); trackUsage('claude-sonnet-5-5', { usage: usage(5, 5) }); });
    expect(t.totals.calls).toBe(2);
    expect(inserts).toHaveLength(0);
    expect(created).toHaveLength(0);
    expect(warn.mock.calls.filter((c) => /no Supabase session/.test(c[0]))).toHaveLength(1);
  });

  it('with Supabase unconfigured it counts but does not try to save', async () => {
    delete process.env.VITE_SUPABASE_URL;
    const t = createTracker({ token: 'tok', route: 'r' });
    await t.run(async () => trackUsage('claude-sonnet-5-5', { usage: usage(5, 5) }));
    expect(t.totals.calls).toBe(1);
    expect(inserts).toHaveLength(0);
  });

  it('a failed write (error result) never fails the work, and warns once', async () => {
    insertResult = { error: { message: 'RLS violation' } };
    const t = createTracker({ token: 'tok', route: 'r' });
    const out = await t.run(async () => { trackUsage('claude-sonnet-5-5', { usage: usage(5, 5) }); trackUsage('claude-sonnet-5-5', { usage: usage(5, 5) }); return 'fine'; });
    expect(out).toBe('fine');
    expect(warn.mock.calls.filter((c) => /could not save a usage row/.test(c[0]))).toHaveLength(1);
  });

  it('a rejected write is swallowed too', async () => {
    insertImpl = () => Promise.reject(new Error('network down'));
    const t = createTracker({ token: 'tok', route: 'r' });
    await expect(t.run(async () => trackUsage('claude-sonnet-5-5', { usage: usage(5, 5) }))).resolves.toBeUndefined();
    expect(warn.mock.calls.some((c) => /network down/.test(c[0]))).toBe(true);
  });

  it('a write that hangs is abandoned after 5 s instead of hanging the response', async () => {
    vi.useFakeTimers();
    insertImpl = () => new Promise(() => {}); // never settles
    const t = createTracker({ token: 'tok', route: 'r' });
    let done = false;
    const p = t.run(async () => trackUsage('claude-sonnet-5-5', { usage: usage(5, 5) })).then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(4999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    await p;
    expect(done).toBe(true);
    expect(warn.mock.calls.some((c) => /timed out/.test(c[0]))).toBe(true);
  });

  it('run() waits for in-flight writes before resolving (the serverless response must not outrun them)', async () => {
    let finished = false;
    insertImpl = () => new Promise((r) => setTimeout(() => { finished = true; r({ error: null }); }, 20));
    const t = createTracker({ token: 'tok', route: 'r' });
    await t.run(async () => trackUsage('claude-sonnet-5-5', { usage: usage(5, 5) }));
    expect(finished).toBe(true);
  });

  it('an error thrown by the work carries the usage spent so far, and is rethrown', async () => {
    const t = createTracker({ token: 'tok', route: 'r' });
    const boom = new Error('claude failed');
    await expect(t.run(async () => { trackUsage('claude-sonnet-5-5', { usage: usage(1_000_000, 0) }); throw boom; })).rejects.toBe(boom);
    expect(boom.usage).toMatchObject({ calls: 1, inputTokens: 1_000_000 });
    expect(inserts).toHaveLength(1); // the spend before the failure was still recorded
  });

  it('non-object throws pass through untouched', async () => {
    await expect(createTracker({ token: 't', route: 'r' }).run(async () => { throw 'a string'; })).rejects.toBe('a string');
  });

  it('the injected `db` seam bypasses client creation (and null disables saving)', async () => {
    const t = createTracker({ route: 'r', db: fakeClient });
    await t.run(async () => trackUsage('claude-sonnet-5-5', { usage: usage(1, 1) }));
    expect(created).toHaveLength(0);
    expect(inserts).toHaveLength(1);
    const t2 = createTracker({ token: 'tok', route: 'r', db: null });
    await t2.run(async () => trackUsage('claude-sonnet-5-5', { usage: usage(1, 1) }));
    expect(inserts).toHaveLength(1);
  });

  it('concurrent requests do not bleed into each other (async-local isolation)', async () => {
    const a = createTracker({ token: 'a', route: 'r' }), b = createTracker({ token: 'b', route: 'r' });
    await Promise.all([
      a.run(async () => { await new Promise((r) => setTimeout(r, 5)); trackUsage('claude-sonnet-5-5', { usage: usage(100, 0) }); }),
      b.run(async () => { trackUsage('claude-sonnet-5-5', { usage: usage(7, 0) }); await new Promise((r) => setTimeout(r, 10)); trackUsage('claude-sonnet-5-5', { usage: usage(7, 0) }); }),
    ]);
    expect(a.totals.inputTokens).toBe(100);
    expect(b.totals.inputTokens).toBe(14);
    expect(a.totals.calls).toBe(1);
    expect(b.totals.calls).toBe(2);
  });

  it('totals are exposed live (the browser shows a hunt\'s cost as it goes)', async () => {
    const t = createTracker({ token: 'tok', route: 'r' });
    await t.run(async () => { trackUsage('claude-sonnet-5-5', { usage: usage(1, 1) }); expect(t.totals.calls).toBe(1); });
  });
});

describe('trackUsage', () => {
  it('is a no-op outside any tracker', () => {
    expect(() => trackUsage('claude-sonnet-5-5', { usage: { input_tokens: 5 } })).not.toThrow();
    expect(inserts).toHaveLength(0);
  });
  it('ignores a missing message', async () => {
    const t = createTracker({ token: 'tok', route: 'r' });
    await t.run(async () => { trackUsage('claude-sonnet-5-5', undefined); trackUsage('claude-sonnet-5-5', null); });
    expect(t.totals.calls).toBe(0);
  });
  it('a message with no usage field counts as a zero-token call', async () => {
    const t = createTracker({ token: 'tok', route: 'r' });
    await t.run(async () => trackUsage('claude-sonnet-5-5', {}));
    expect(t.totals).toMatchObject({ calls: 1, inputTokens: 0, cost: 0 });
  });
  it('can never throw into the caller, even if recording blows up', async () => {
    insertImpl = () => { throw new Error('sync explosion'); };
    const t = createTracker({ token: 'tok', route: 'r' });
    await expect(t.run(async () => { trackUsage('claude-sonnet-5-5', { usage: { input_tokens: 1 } }); return 'ok'; })).resolves.toBe('ok');
  });
});
