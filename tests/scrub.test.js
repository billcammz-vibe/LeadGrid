import { describe, it, expect } from 'vitest';
import { loadFresh } from './support/cjs.js';
import * as browser from '../src/scrub.js';

// server/scrub.js (CommonJS: logger + server Sentry) and src/scrub.js (ESM: browser Sentry) are two
// copies of one policy. Every case runs through BOTH so they cannot drift apart.
const loaded = loadFresh('server/scrub.js');
const server = loaded.mod;

// Secrets are assembled at runtime so no key-shaped literal sits in the repo.
const ANTHROPIC = 'sk-ant-' + 'api03-' + 'abcDEF123456_xyz-7890';
const GOOGLE = 'AIza' + 'SyD-1234567890abcdefghijklmnopq';
const TAVILY = 'tvly-' + 'dev-AbCdEf1234567890';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiIxMjM0NTY3ODkwIn0.' + 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';

describe.each([['server/scrub.js', server], ['src/scrub.js', browser]])('%s', (_name, m) => {
  const r = (s, o) => m.redactString(s, o);

  describe('redactString', () => {
    it.each([
      ['an Anthropic key', `failed with key ${ANTHROPIC} today`, ANTHROPIC],
      ['a Google key', `GET /place?key=${GOOGLE}`, GOOGLE],
      ['a Tavily key', `auth ${TAVILY}`, TAVILY],
      ['a Supabase JWT', `session ${JWT} expired`, JWT],
      ['a bearer token', 'Authorization: Bearer abc.def-123_456', 'abc.def-123_456'],
      ['an email', 'user maple.owner+leads@maple-dental.co.uk rejected', 'maple.owner'],
      ['a North American phone', 'call (416) 555-0199 now', '555-0199'],
      ['an international phone', 'whatsapp +44 20 7946 0958', '7946'],
      ['a long opaque token', 'id 0123456789abcdef0123456789abcdef01234567', '0123456789abcdef'],
    ])('removes %s', (_label, input, secret) => {
      const out = r(input);
      expect(out).not.toContain(secret);
    });

    it('redacts credentials in query strings but keeps the rest readable', () => {
      expect(r('https://x.test/a?q=hi&api_key=SECRETVALUE&page=2')).toBe('https://x.test/a?q=hi&api_key=[redacted]&page=2');
      expect(r('?token=abc123&key=zzz')).toContain('token=[redacted]');
    });

    it('leaves ordinary diagnostic text alone', () => {
      expect(r('Cannot read properties of undefined (reading "map")')).toBe('Cannot read properties of undefined (reading "map")');
      expect(r('Request failed with status 502')).toBe('Request failed with status 502');
      expect(r('rate limit exceeded after 60 requests')).toBe('rate limit exceeded after 60 requests');
    });

    it('truncates, and tolerates null / non-strings', () => {
      expect(r('word '.repeat(100), { max: 50 })).toHaveLength(51);
      expect(r(null)).toBe('');
      expect(r(undefined)).toBe('');
      expect(r(404)).toBe('404');
    });
  });

  describe('stripQuery', () => {
    it('drops the query and fragment (where Supabase filters with lead names live)', () => {
      expect(m.stripQuery('https://p.supabase.co/rest/v1/leads?name=eq.Maple%20Dental&select=*#x')).toBe('https://p.supabase.co/rest/v1/leads');
    });
    it('is safe on junk', () => {
      expect(m.stripQuery(undefined)).toBe('');
      expect(m.stripQuery('')).toBe('');
    });
  });

  describe('scrubBreadcrumb', () => {
    it('drops console output entirely (our own code logs emails there)', () => {
      expect(m.scrubBreadcrumb({ category: 'console', message: 'rejected jane@maple.test' })).toBeNull();
    });
    it('drops click / input breadcrumbs', () => {
      expect(m.scrubBreadcrumb({ category: 'ui.click', message: 'button.lead-row' })).toBeNull();
      expect(m.scrubBreadcrumb({ category: 'ui.input', message: 'input#email' })).toBeNull();
    });
    it('keeps method / status / path of HTTP calls and nothing else', () => {
      const out = m.scrubBreadcrumb({
        category: 'fetch', type: 'http', level: 'info', timestamp: 1,
        data: { method: 'GET', status_code: 200, url: `https://p.supabase.co/rest/v1/leads?name=eq.Maple&apikey=${GOOGLE}`, request_body: '{"name":"Maple"}', response: 'secret' },
      });
      expect(out.data).toEqual({ method: 'GET', status_code: 200, url: 'https://p.supabase.co/rest/v1/leads' });
      expect(JSON.stringify(out)).not.toMatch(/Maple|request_body|secret/);
    });
    it('redacts free-text messages and drops attached data', () => {
      const out = m.scrubBreadcrumb({ category: 'custom', message: 'saved for jane@maple.test', data: { lead: 'Maple Dental' } });
      expect(out.message).toBe('saved for [email]');
      expect(out.data).toBeUndefined();
    });
    it('null in, null out', () => { expect(m.scrubBreadcrumb(null)).toBeNull(); });
  });

  describe('scrubEvent (allow-list)', () => {
    const dirty = () => ({
      event_id: 'e1', level: 'error', platform: 'node', environment: 'production', release: 'abc1234', tags: { route: 'hunt' },
      message: 'boom for jane@maple.test',
      user: { id: 'uuid-1', email: 'owner@me.test', username: 'owner', ip_address: '1.2.3.4' },
      request: {
        method: 'POST', url: `https://app.test/api/hunt?token=${TAVILY}`,
        data: { brief: { idealClient: 'Dental clinics' }, leads: [{ name: 'Maple Dental', phone: '416-555-0199' }] },
        headers: { authorization: `Bearer ${JWT}`, cookie: 'sb=1', 'x-api-key': ANTHROPIC },
        cookies: { sb: '1' }, query_string: `key=${GOOGLE}`,
      },
      extra: { reviewText: 'The owner Bob never called me back', lead: 'Maple Dental' },
      contexts: { culture: { timezone: 'x' }, device: { name: 'johns-macbook' } },
      server_name: 'johns-macbook.local',
      exception: { values: [{
        type: 'Error', value: `bad input from owner@me.test using ${ANTHROPIC}`,
        stacktrace: { frames: [{ filename: 'server/hunter.js', function: 'scoutStage', lineno: 10, colno: 2, in_app: true, vars: { lead: 'Maple Dental' }, pre_context: ['const apiKey = "x"'], context_line: 'secret()', post_context: [] }] },
      }] },
      breadcrumbs: [
        { category: 'console', message: 'owner@me.test logged in' },
        { category: 'fetch', data: { method: 'POST', status_code: 500, url: 'https://api.test/x?email=owner@me.test' } },
      ],
    });
    const out = () => m.scrubEvent(dirty());
    const json = () => JSON.stringify(out());

    it('never lets request bodies, headers, cookies or query strings through', () => {
      const o = out();
      expect(o.request).toEqual({ method: 'POST', url: 'https://app.test/api/hunt' });
    });
    it('sends only the opaque user id — not email, username or IP', () => {
      expect(out().user).toEqual({ id: 'uuid-1' });
    });
    it('drops extra, contexts, server_name and source context / local variables from stack frames', () => {
      const o = out();
      expect(o.extra).toBeUndefined();
      expect(o.contexts).toBeUndefined();
      expect(o.server_name).toBeUndefined();
      expect(o.exception.values[0].stacktrace.frames[0]).toEqual({ filename: 'server/hunter.js', function: 'scoutStage', lineno: 10, colno: 2, in_app: true });
    });
    it('keeps what is needed to debug: type, redacted message, frames, tags, release', () => {
      const o = out();
      expect(o.exception.values[0].type).toBe('Error');
      expect(o.exception.values[0].value).toBe('[message withheld]'); // free text is never sent for ordinary errors
      expect(o.tags).toEqual({ route: 'hunt' });
      expect(o.release).toBe('abc1234');
      expect(o.message).toBe('[message withheld]');
    });
    it('scrubs breadcrumbs (console dropped, HTTP query stripped)', () => {
      expect(out().breadcrumbs).toEqual([{ timestamp: undefined, type: undefined, category: 'fetch', level: undefined, data: { method: 'POST', status_code: 500, url: 'https://api.test/x' } }]);
    });
    it('the serialised event contains none of the planted PII or secrets', () => {
      const s = json();
      for (const bad of ['Maple', 'Dental clinics', '416', 'owner@me.test', 'jane@', 'Bob', 'never called', ANTHROPIC, GOOGLE, TAVILY, JWT, 'cookie', 'macbook', '1.2.3.4', 'apiKey']) {
        expect(s, `leaked: ${bad}`).not.toContain(bad);
      }
    });
    it('copes with a bare event and with null', () => {
      expect(() => m.scrubEvent({})).not.toThrow();
      expect(m.scrubEvent(null)).toBeNull();
    });
  });
});

describe.each([['server/scrub.js', server], ['src/scrub.js', browser]])('%s safeExceptionValue', (_n, m) => {
  it('withholds the message of ordinary errors, including JSON parse snippets and upstream bodies', () => {
    expect(m.safeExceptionValue('Error', 'scout failed for Maple Dental')).toBe('[message withheld]');
    expect(m.safeExceptionValue('SyntaxError', `Unexpected token 'M', "Maple Dent"... is not valid JSON`)).toBe('[message withheld]');
    expect(m.safeExceptionValue('AnthropicError', '400 {"error":"prompt: Maple Dental review..."}')).toBe('[message withheld]');
  });
  it('keeps the engine templates that make a TypeError debuggable', () => {
    expect(m.safeExceptionValue('TypeError', "Cannot read properties of undefined (reading 'map')")).toBe("Cannot read properties of undefined (reading 'map')");
    expect(m.safeExceptionValue('ReferenceError', 'foo is not defined')).toBe('foo is not defined');
    expect(m.safeExceptionValue('TypeError', 'x.y is not a function')).toBe('x.y is not a function');
  });
  it('still redacts secrets inside the engine errors it keeps', () => {
    expect(m.safeExceptionValue('TypeError', `bad owner@me.test ${ANTHROPIC}`)).toBe('bad [email] [anthropic-key]');
  });
  it('removes quoted text that is not identifier-shaped, even inside an engine error', () => {
    expect(m.safeExceptionValue('TypeError', `Cannot read properties of undefined (reading 'Maple Dental')`)).toBe(`Cannot read properties of undefined (reading '')`);
  });
});

describe('server-only: literal env secrets', () => {
  it('redacts the actual value of secret-looking env vars wherever it appears, whatever its format', () => {
    const env = { MY_SERVICE_TOKEN: 'weird-format-99', OTHER: 'harmless-value', SHORT_KEY: 'abc' };
    const out = server.redactString('upstream said weird-format-99 is invalid; harmless-value; abc', { env });
    expect(out).toContain('[secret]');
    expect(out).not.toContain('weird-format-99');
    expect(out).toContain('harmless-value'); // not a secret-named var
    expect(out).toContain('abc');            // too short to treat as a secret
  });
  it('includes the Sentry DSN itself', () => {
    expect(server.redactString('dsn https://abcdef123456@o1.ingest.sentry.io/99', { env: { SENTRY_DSN: 'https://abcdef123456@o1.ingest.sentry.io/99' } })).not.toContain('abcdef123456');
  });
});
