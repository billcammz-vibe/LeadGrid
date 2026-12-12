import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { loadFresh } from './support/cjs.js';

let getUserResult;
const getUserCalls = [];
const clients = [];
const loaded = loadFresh('server/requireAuth.js', {
  '@supabase/supabase-js': {
    createClient: (...a) => { clients.push(a); return { auth: { getUser: async (t) => { getUserCalls.push(t); return typeof getUserResult === 'function' ? getUserResult(t) : getUserResult; } } }; },
  },
});
const { requireAuth, requireCronSecret } = loaded.mod;
afterAll(() => loaded.restore());

const good = (over = {}) => ({ data: { user: { id: 'u-1', email: 'Owner@Example.com', is_anonymous: false, ...over } }, error: null });
const reqWith = (authorization) => ({ headers: authorization === undefined ? {} : { authorization } });
const rejection = (p) => p.then(() => null, (e) => e);

let warn;
beforeEach(() => {
  getUserCalls.length = 0; clients.length = 0; getUserResult = good();
  process.env.VITE_SUPABASE_URL = 'https://proj.supabase.co';
  process.env.VITE_SUPABASE_ANON_KEY = 'anon-key';
  process.env.LEADGRID_ALLOWED_EMAILS = 'owner@example.com';
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('1. the bearer token', () => {
  it.each([[undefined], [''], ['Bearer   '], ['bearer ']])('%j → 401 without calling Supabase', async (h) => {
    const err = await rejection(requireAuth(reqWith(h)));
    expect(err).toMatchObject({ status: 401, message: 'Not authenticated' });
    expect(getUserCalls).toHaveLength(0);
  });

  it('a bare "Bearer" header (no token) is not stripped, so it is forwarded as a token, and Supabase rejects it → 401', async () => {
    getUserResult = { data: { user: null }, error: { message: 'invalid JWT' } };
    expect(await rejection(requireAuth(reqWith('Bearer')))).toMatchObject({ status: 401 });
    expect(getUserCalls).toEqual(['Bearer']); // harmless: still a 401, never a session
  });

  it('accepts "Bearer" in any case and the capitalised header name, and trims the token', async () => {
    await requireAuth(reqWith('bearer  tok-1  '));
    await requireAuth({ headers: { Authorization: 'BEARER tok-2' } });
    expect(getUserCalls).toEqual(['tok-1', 'tok-2']);
  });

  it('validates the token with Supabase using the anon key (no service-role key involved)', async () => {
    await requireAuth(reqWith('Bearer tok'));
    expect(clients[0].slice(0, 2)).toEqual(['https://proj.supabase.co', 'anon-key']);
  });

  it('a rejected token → 401', async () => {
    getUserResult = { data: { user: null }, error: { message: 'invalid JWT' } };
    expect(await rejection(requireAuth(reqWith('Bearer bad')))).toMatchObject({ status: 401, message: 'Not authenticated' });
  });
  it.each([[{ data: null, error: null }], [{ data: {}, error: null }], [{ data: { user: null }, error: null }]])('an empty Supabase answer %j → 401', async (r) => {
    getUserResult = r;
    expect(await rejection(requireAuth(reqWith('Bearer t')))).toMatchObject({ status: 401 });
  });
  it('does not leak Supabase\'s error text to the caller', async () => {
    getUserResult = { data: { user: null }, error: { message: 'JWT expired at 2026-01-01 for sub abc' } };
    const err = await rejection(requireAuth(reqWith('Bearer t')));
    expect(err.message).toBe('Not authenticated');
  });
});

describe('server configuration', () => {
  it.each(['VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY'])('missing %s → 500 (a deployment fault, not the caller\'s)', async (name) => {
    delete process.env[name];
    expect(await rejection(requireAuth(reqWith('Bearer t')))).toMatchObject({ status: 500, message: 'Supabase not configured on the server' });
    expect(getUserCalls).toHaveLength(0);
  });
});

describe('2. real, identified accounts only', () => {
  it('refuses anonymous Supabase users (403)', async () => {
    getUserResult = good({ is_anonymous: true });
    expect(await rejection(requireAuth(reqWith('Bearer t')))).toMatchObject({ status: 403, message: 'Anonymous accounts are not allowed' });
  });
  it.each([[undefined], [null], [''], ['   '], [42]])('refuses an account whose email is %j (403)', async (email) => {
    getUserResult = good({ email });
    expect(await rejection(requireAuth(reqWith('Bearer t')))).toMatchObject({ status: 403, message: 'Anonymous accounts are not allowed' });
  });
  it('anonymous is refused even if its email would be on the allow-list', async () => {
    getUserResult = good({ is_anonymous: true, email: 'owner@example.com' });
    expect(await rejection(requireAuth(reqWith('Bearer t')))).toMatchObject({ status: 403 });
  });
});

describe('3. the email allow-list', () => {
  it('lets an allowed user through and returns the Supabase user', async () => {
    const user = await requireAuth(reqWith('Bearer t'));
    expect(user).toMatchObject({ id: 'u-1', email: 'Owner@Example.com' });
  });

  it('matches case-insensitively and ignores whitespace on both sides', async () => {
    process.env.LEADGRID_ALLOWED_EMAILS = '  other@x.com ,  OWNER@EXAMPLE.COM  ';
    getUserResult = good({ email: '  owner@example.com ' });
    await expect(requireAuth(reqWith('Bearer t'))).resolves.toMatchObject({ id: 'u-1' });
  });

  it('refuses a user who is not on the list (403) and does not reveal the list', async () => {
    process.env.LEADGRID_ALLOWED_EMAILS = 'someone@else.com,third@else.com';
    const err = await rejection(requireAuth(reqWith('Bearer t')));
    expect(err).toMatchObject({ status: 403, message: 'This account is not authorized to use LeadGrid' });
    expect(err.message).not.toMatch(/someone|third/);
  });

  it('is an exact match: no substring, prefix or domain-suffix tricks', async () => {
    process.env.LEADGRID_ALLOWED_EMAILS = 'owner@example.com';
    for (const email of ['owner@example.com.evil.test', 'xowner@example.com', 'owner@example.co', 'owner@example.com ,x', 'evil+owner@example.com']) {
      getUserResult = good({ email });
      expect(await rejection(requireAuth(reqWith('Bearer t'))), email).toMatchObject({ status: 403 });
    }
  });

  describe('fails CLOSED when the list is not configured', () => {
    it.each([[undefined], [''], ['   '], [','], [' , ,, '], ['\n']])('LEADGRID_ALLOWED_EMAILS=%j refuses everyone', async (v) => {
      if (v === undefined) delete process.env.LEADGRID_ALLOWED_EMAILS; else process.env.LEADGRID_ALLOWED_EMAILS = v;
      const err = await rejection(requireAuth(reqWith('Bearer t')));
      expect(err).toMatchObject({ status: 403 });
      expect(err.message).toMatch(/LEADGRID_ALLOWED_EMAILS is not set/);
    });
    it('a stray trailing comma does not turn into "allow the empty email"', async () => {
      process.env.LEADGRID_ALLOWED_EMAILS = 'owner@example.com,';
      getUserResult = good({ email: 'someone@else.com' });
      expect(await rejection(requireAuth(reqWith('Bearer t')))).toMatchObject({ status: 403 });
    });
  });

  it('reads the list on every request, so changing the variable takes effect without a restart', async () => {
    await expect(requireAuth(reqWith('Bearer t'))).resolves.toBeTruthy();
    process.env.LEADGRID_ALLOWED_EMAILS = 'nobody@x.com';
    expect(await rejection(requireAuth(reqWith('Bearer t')))).toMatchObject({ status: 403 });
  });
});

describe('check order and logging', () => {
  it('runs the checks in order: token → Supabase → identity → allow-list', async () => {
    delete process.env.LEADGRID_ALLOWED_EMAILS;
    getUserResult = good({ is_anonymous: true });
    expect((await rejection(requireAuth(reqWith('Bearer t')))).message).toBe('Anonymous accounts are not allowed'); // identity before allow-list
    getUserResult = { data: { user: null }, error: { message: 'x' } };
    expect((await rejection(requireAuth(reqWith('Bearer t')))).status).toBe(401);                                    // token before identity
  });

  it('never writes the bearer token to the logs', async () => {
    getUserResult = good({ email: 'stranger@x.com' });
    await rejection(requireAuth(reqWith('Bearer SECRET-SESSION-TOKEN')));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET-SESSION-TOKEN');
    expect(warn).toHaveBeenCalled(); // but the refusal itself is logged
  });

  it('rejections are always Errors carrying a numeric status for the API handlers', async () => {
    for (const setup of [() => {}, () => { getUserResult = good({ is_anonymous: true }); }, () => { process.env.LEADGRID_ALLOWED_EMAILS = 'q@q.com'; getUserResult = good(); }]) {
      setup();
      const err = await rejection(requireAuth(reqWith(undefined)));
      expect(err).toBeInstanceOf(Error);
      expect(typeof err.status).toBe('number');
    }
  });
});

// Phase 6: the cron-triggered monitoring endpoint (api/monitor-run.js) has no logged-in user, so it
// is gated by a shared secret header instead of requireAuth — see server/requireAuth.js's own
// comment for why this needs to fail closed and compare in constant time, same spirit as the
// LEADGRID_ALLOWED_EMAILS checks above.
describe('requireCronSecret (the scheduled monitoring endpoint)', () => {
  const reqWithSecret = (secret) => ({ headers: secret === undefined ? {} : { 'x-cron-secret': secret } });
  beforeEach(() => { process.env.MONITOR_CRON_SECRET = 'top-secret-value'; });

  it('accepts the exact configured secret', () => {
    expect(() => requireCronSecret(reqWithSecret('top-secret-value'))).not.toThrow();
  });
  it('accepts the capitalised header name too', () => {
    expect(() => requireCronSecret({ headers: { 'X-Cron-Secret': 'top-secret-value' } })).not.toThrow();
  });
  it('rejects a missing header (403)', () => {
    expect(() => requireCronSecret(reqWithSecret(undefined))).toThrow(expect.objectContaining({ status: 403 }));
  });
  it('rejects a wrong secret (403)', () => {
    expect(() => requireCronSecret(reqWithSecret('wrong'))).toThrow(expect.objectContaining({ status: 403 }));
  });
  it('rejects a secret of a different length (no crash from timingSafeEqual)', () => {
    expect(() => requireCronSecret(reqWithSecret('short'))).toThrow(expect.objectContaining({ status: 403 }));
  });
  it('fails closed when MONITOR_CRON_SECRET is not set, even with a matching-looking header', () => {
    delete process.env.MONITOR_CRON_SECRET;
    expect(() => requireCronSecret(reqWithSecret(''))).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => requireCronSecret(reqWithSecret('anything'))).toThrow(/MONITOR_CRON_SECRET is not set/);
  });
});
