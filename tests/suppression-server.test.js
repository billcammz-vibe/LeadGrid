// Server-side enforcement: the suppression list is read with the caller's token, drafting is refused for a
// suppressed recipient BEFORE any paid call, and an unreadable list FAILS CLOSED.
import { describe, it, expect, beforeEach } from 'vitest';
import { loadFresh } from './support/cjs.js';

let rows, error, throws, seen;
const fakeSupabase = {
  createClient: (url, key, opts) => {
    seen.client = { url, key, auth: opts.global.headers.Authorization };
    const q = { filters: {} };
    const chain = {
      select(cols) { q.cols = cols; return chain; },
      is(c, v) { q.is = [c, v]; return chain; },
      in(c, vals) { q.in = [c, vals]; return chain; },
      then(res, rej) {
        return Promise.resolve().then(() => {
          if (throws) throw new Error(throws);
          seen.query = { table: q.table, is: q.is, in: q.in };
          if (error) return { data: null, error };
          return { data: rows.filter((r) => !q.in || q.in[1].includes(r.address)), error: null };
        }).then(res, rej);
      },
    };
    return { from(t) { q.table = t; return chain; } };
  },
};
const mod = () => loadFresh('server/suppression.js', { '@supabase/supabase-js': fakeSupabase }).mod;

beforeEach(() => {
  rows = []; error = null; throws = null; seen = {};
  process.env.VITE_SUPABASE_URL = 'https://x.supabase.test'; process.env.VITE_SUPABASE_ANON_KEY = 'anon';
});
const entry = (address, reason = 'unsubscribed', created_at = '2026-11-28T09:00:00Z') => ({ address, reason, created_at });

describe('assertNotSuppressed', () => {
  it('passes when nobody matches', async () => { rows = [entry('other@x.example')]; await expect(mod().assertNotSuppressed({ token: 't', email: 'a@x.example' })).resolves.toBeUndefined(); });
  it('refuses a suppressed address with a 409 naming it, the reason and the date', async () => {
    rows = [entry('a@x.example')];
    await expect(mod().assertNotSuppressed({ token: 't', email: 'A@X.example' })).rejects.toMatchObject({ status: 409, code: 'suppressed', message: expect.stringMatching(/a@x\.example is on your suppression list \(unsubscribed on 2026-11-28\)/) });
  });
  it('refuses when the whole domain is suppressed', async () => {
    rows = [entry('@x.example', 'asked_not_to_contact')];
    await expect(mod().assertNotSuppressed({ token: 't', email: 'anyone@x.example' })).rejects.toMatchObject({ status: 409 });
  });
  it('refuses when the lead’s website domain is suppressed even with a different mailbox', async () => {
    rows = [entry('@shop.example')];
    await expect(mod().assertNotSuppressed({ token: 't', email: 'owner@gmail.example', web: 'https://www.shop.example/' })).rejects.toMatchObject({ status: 409 });
  });
  it('asks only for ACTIVE entries, with the caller’s token and the anon key (never a service key)', async () => {
    await mod().assertNotSuppressed({ token: 'user-jwt', email: 'a@x.example' });
    expect(seen.client).toEqual({ url: 'https://x.supabase.test', key: 'anon', auth: 'Bearer user-jwt' });
    expect(seen.query.table).toBe('suppressions');
    expect(seen.query.is).toEqual(['lifted_at', null]);
    expect(seen.query.in[1].sort()).toEqual(['@x.example', 'a@x.example']);
  });
  it('does nothing (and makes no query) when there is no email or website to check', async () => {
    await mod().assertNotSuppressed({ token: 't' });
    expect(seen.query).toBeUndefined();
  });
  describe('fails closed', () => {
    it('a database error → 503, nothing drafted', async () => {
      error = { message: 'boom' };
      await expect(mod().assertNotSuppressed({ token: 't', email: 'a@x.example' })).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/nothing was drafted/) });
    });
    it('a missing table → 503 that points at the migration', async () => {
      error = { message: 'relation "public.suppressions" does not exist' };
      await expect(mod().assertNotSuppressed({ token: 't', email: 'a@x.example' })).rejects.toMatchObject({ status: 503, message: expect.stringMatching(/migration/) });
    });
    it('a thrown network error → 503', async () => {
      throws = 'fetch failed';
      await expect(mod().assertNotSuppressed({ token: 't', email: 'a@x.example' })).rejects.toMatchObject({ status: 503 });
    });
    it('no token / no Supabase config → 503, not a silent pass', async () => {
      await expect(mod().assertNotSuppressed({ token: '', email: 'a@x.example' })).rejects.toMatchObject({ status: 503 });
      delete process.env.VITE_SUPABASE_URL;
      await expect(mod().assertNotSuppressed({ token: 't', email: 'a@x.example' })).rejects.toMatchObject({ status: 503 });
    });
  });
});

describe('splitSuppressedLeads (Hunter draft stage)', () => {
  const lead = (id, contact, link) => ({ id, contact, link });
  it('keeps clean leads, skips suppressed ones and says why', async () => {
    rows = [entry('hello@a.example', 'bounced'), entry('@c.example')];
    const { kept, skipped } = await mod().splitSuppressedLeads('t', [lead('1', 'hello@a.example', 'https://a.example'), lead('2', 'https://b.example/contact', 'https://b.example'), lead('3', 'someone@gmail.example', 'https://www.c.example')]);
    expect(kept.map((l) => l.id)).toEqual(['2']);
    expect(skipped).toEqual([{ id: '1', address: 'hello@a.example', reason: 'bounced' }, { id: '3', address: '@c.example', reason: 'unsubscribed' }]);
  });
  it('a contact that is a form URL is only checked by domain', async () => {
    rows = [entry('@b.example')];
    const { skipped } = await mod().splitSuppressedLeads('t', [lead('2', 'https://b.example/contact', 'https://b.example')]);
    expect(skipped).toHaveLength(1);
  });
  it('fails closed too', async () => {
    error = { message: 'x' };
    await expect(mod().splitSuppressedLeads('t', [lead('1', 'a@b.example', 'https://b.example')])).rejects.toMatchObject({ status: 503 });
  });
  it('no leads → no query', async () => { expect(await mod().splitSuppressedLeads('t', [])).toEqual({ kept: [], skipped: [] }); expect(seen.query).toBeUndefined(); });
});

describe('the real /api/generate-email handler', () => {
  const run = async (body, assertImpl) => {
    let drafted = 0;
    const h = loadFresh('api/generate-email.js', {
      'server/requireAuth.js': { requireAuth: async () => ({ id: 'u' }) },
      'server/cache.js': { rateLimit: async () => {} },
      'server/generateEmail.js': { generateEmailDraft: async () => { drafted++; return { subject: 's', body: 'b' }; } },
      'server/usage.js': { createTracker: () => ({ run: (fn) => fn() }), tokenOf: () => 'tok' },
      'server/suppression.js': { assertNotSuppressed: assertImpl },
    });
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    try { await h.mod({ method: 'POST', body, headers: {} }, res); } finally { h.restore(); }
    return { res, drafted };
  };
  it('passes the recipient and the lead website to the check, with the caller’s token', async () => {
    let got; const { res, drafted } = await run({ to: 'a@x.example', lead: { name: 'L', web: 'https://x.example' } }, async (a) => { got = a; });
    expect(got).toEqual({ token: 'tok', email: 'a@x.example', web: 'https://x.example' });
    expect(res.code).toBe(200); expect(drafted).toBe(1);
  });
  it('a suppressed recipient is a 409 with a code, and Claude is never called', async () => {
    const { res, drafted } = await run({ to: 'a@x.example', lead: {} }, async () => { throw Object.assign(new Error('a@x.example is on your suppression list'), { status: 409, code: 'suppressed' }); });
    expect(res.code).toBe(409); expect(res.body).toMatchObject({ error: 'a@x.example is on your suppression list', code: 'suppressed' }); expect(drafted).toBe(0);
  });
  it('an unreadable list is a 503 and nothing is drafted', async () => {
    const { res, drafted } = await run({ to: 'a@x.example', lead: {} }, async () => { throw Object.assign(new Error('Could not check'), { status: 503 }); });
    expect(res.code).toBe(503); expect(drafted).toBe(0);
  });
});
