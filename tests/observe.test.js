import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import http from 'node:http';
import zlib from 'node:zlib';
import { loadFresh } from './support/cjs.js';

delete process.env.SENTRY_DSN;
const loaded = loadFresh('server/observe.js');
const { observed, requestIdFor, outcomeFor } = loaded.mod;
const { log, build, locate, FIELDS } = loadFresh('server/logger.js').mod;
const { buildHealth } = loadFresh('server/health.js').mod;
afterAll(() => loaded.restore());

// A res that behaves like Vercel's helpers (status().json()), recording what was sent.
function fakeRes() {
  const res = {
    statusCode: 200, headers: {}, headersSent: false, body: undefined,
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; },
  };
  return res;
}
const mkReq = (over = {}) => ({ method: 'POST', headers: {}, ...over });

let lines;
beforeEach(() => {
  lines = [];
  vi.spyOn(console, 'log').mockImplementation((l) => lines.push(JSON.parse(l)));
  vi.spyOn(console, 'error').mockImplementation((l) => lines.push(JSON.parse(l)));
});
afterEach(() => vi.restoreAllMocks());

describe('request ids', () => {
  it('mints a uuid when nothing is supplied', () => {
    expect(requestIdFor(mkReq())).toMatch(/^[0-9a-f-]{36}$/);
  });
  it('honours x-request-id, then x-vercel-id', () => {
    expect(requestIdFor(mkReq({ headers: { 'x-request-id': 'abc-123' } }))).toBe('abc-123');
    expect(requestIdFor(mkReq({ headers: { 'x-vercel-id': 'iad1::xyz-9' } }))).toBe('iad1::xyz-9');
  });
  it('strips anything that could forge or break a log line, and caps the length', () => {
    const id = requestIdFor(mkReq({ headers: { 'x-request-id': 'a"}\n{"level":"error"' + 'z'.repeat(200) } }));
    expect(id).toMatch(/^[\w.:-]{1,64}$/);
  });
  it('falls back to a uuid if the header is nothing but junk', () => {
    expect(requestIdFor(mkReq({ headers: { 'x-request-id': '!!!' } }))).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('outcomeFor', () => {
  it.each([[200, 'ok'], [204, 'ok'], [400, 'client_error'], [404, 'client_error'], [401, 'denied'], [403, 'denied'], [429, 'rate_limited'], [500, 'server_error'], [502, 'server_error']])('%i → %s', (s, o) => {
    expect(outcomeFor(s, false)).toBe(o);
  });
  it('unhandled wins over the status', () => { expect(outcomeFor(500, true)).toBe('unhandled'); });
});

describe('structured logger', () => {
  it('writes only allow-listed fields: anything else is dropped', () => {
    const line = build({ requestId: 'r', route: 'hunt', status: 200, body: { name: 'Maple Dental' }, email: 'a@b.co', apiKey: 'sk-x', headers: { authorization: 'Bearer x' }, leads: [1] });
    expect(Object.keys(line).sort()).toEqual(['level', 'msg', 'requestId', 'route', 'status', 'ts']);
    expect(JSON.stringify(line)).not.toMatch(/Maple|a@b|sk-x|Bearer/);
  });
  it('has no free-text field: an error message passed in is dropped, not logged', () => {
    const line = build({ errorMessage: 'failed for Maple Dental owner@maple.test', message: 'x', msg2: 'y', errorName: 'Error' });
    expect(JSON.stringify(line)).not.toMatch(/Maple|owner@|failed for/);
    expect(line.errorName).toBe('Error');
  });
  it('locates an error by file:line instead of by message', () => {
    expect(locate({ stack: 'Error: x\n    at scoutStage (/var/task/server/hunter.js:212:9)\n    at x (/var/task/node_modules/y/z.js:1:1)' })).toBe('server/hunter.js:212');
    expect(locate({ stack: 'Error: nothing of ours' })).toBeUndefined();
    expect(locate(null)).toBeUndefined();
  });
  it('emits one JSON line, errors on stderr', () => {
    log({ level: 'error', route: 'x' });
    log({ route: 'y' });
    expect(lines.map((l) => l.route)).toEqual(['x', 'y']);
    expect(console.error).toHaveBeenCalledTimes(1);
  });
  it('the allow-list contains no PII-bearing field names', () => {
    expect(FIELDS).toEqual(['requestId', 'route', 'method', 'userId', 'status', 'durationMs', 'outcome', 'errorName', 'errorStatus', 'errorCode', 'errorAt', 'version']);
  });
});

describe('observed() wrapper', () => {
  it('logs request id, route, user id, duration and outcome for a normal request', async () => {
    const h = observed('hunt', async (req, res) => { req.obs.userId = 'user-1'; res.status(200).json({ ok: true }); });
    const res = fakeRes();
    await h(mkReq({ headers: { 'x-request-id': 'req-1' } }), res);
    expect(res.headers['X-Request-Id']).toBe('req-1');
    expect(res.body).toEqual({ ok: true }); // success bodies untouched
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ requestId: 'req-1', route: 'hunt', method: 'POST', userId: 'user-1', status: 200, outcome: 'ok', level: 'info' });
    expect(lines[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it('adds the request id to error responses so a report can be traced', async () => {
    const h = observed('geocode', async (req, res) => { res.status(429).json({ error: 'slow down' }); });
    const res = fakeRes();
    await h(mkReq({ headers: { 'x-request-id': 'req-2' } }), res);
    expect(res.body).toEqual({ error: 'slow down', requestId: 'req-2' });
    expect(lines[0]).toMatchObject({ status: 429, outcome: 'rate_limited' });
  });

  it('logs denied (401/403) and client errors distinctly', async () => {
    const h = observed('r', async (req, res) => { res.status(403).json({ error: 'nope' }); });
    await h(mkReq(), fakeRes());
    expect(lines[0].outcome).toBe('denied');
  });

  it('a thrown error becomes a clean 500 with the request id: no message, no stack', async () => {
    const h = observed('hunt', async () => { throw new TypeError("Cannot read properties of undefined (reading 'secretField') at /var/task/server/hunter.js:99"); });
    const res = fakeRes();
    await h(mkReq({ headers: { 'x-request-id': 'req-3' } }), res);
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({ error: 'Internal server error', requestId: 'req-3' });
    expect(JSON.stringify(res.body)).not.toMatch(/secretField|hunter\.js|at /);
    expect(lines[0]).toMatchObject({ outcome: 'unhandled', status: 500, level: 'error', errorName: 'TypeError', requestId: 'req-3' });
  });

  it('an unexpected error caught by the handler\'s own try/catch also gets a clean message', async () => {
    const h = observed('hunt', async (req, res) => {
      try { null.x; } catch (err) { req.obs.fail(err); res.status(500).json({ error: err.message }); }
    });
    const res = fakeRes();
    await h(mkReq({ headers: { 'x-request-id': 'req-4' } }), res);
    expect(res.body).toEqual({ error: 'Internal server error', requestId: 'req-4' });
    expect(lines[0].outcome).toBe('server_error');
  });

  it('a deliberate 5xx (it has a .status) keeps its useful message', async () => {
    const h = observed('hunt', async (req, res) => {
      const err = Object.assign(new Error('ANTHROPIC_API_KEY is not set on the server'), { status: 500 });
      req.obs.fail(err); res.status(err.status).json({ error: err.message });
    });
    const res = fakeRes();
    await h(mkReq(), res);
    expect(res.body.error).toBe('ANTHROPIC_API_KEY is not set on the server');
    expect(res.body.requestId).toBeTruthy();
  });

  it('does not try to answer twice if the response was already sent before the throw', async () => {
    const h = observed('r', async (req, res) => { res.status(200).json({ partial: true }); throw new Error('late'); });
    const res = fakeRes();
    await h(mkReq(), res);
    expect(res.body).toEqual({ partial: true });
  });

  it('a rejection nobody awaited, with exactly one request in flight, fails that request with a clean 500', async () => {
    let release;
    const h = observed('hunt', async (req, res) => {
      Promise.reject(new Error('floating promise blew up: owner@maple.test')); // never awaited
      await new Promise((r) => { release = r; });                               // handler would hang
      res.status(200).json({ never: true });
    });
    const res = fakeRes();
    await h(mkReq({ headers: { 'x-request-id': 'req-5' } }), res);
    release && release();
    expect(res.body).toEqual({ error: 'Internal server error', requestId: 'req-5' });
    expect(lines.some((l) => l.route === 'process' && l.outcome === 'unhandled')).toBe(true);
    expect(JSON.stringify(lines)).not.toContain('owner@maple.test');
  });

  it('with several requests in flight an unattributable rejection fails none of them', async () => {
    let r1, r2;
    const h = observed('hunt', async (req, res) => { await new Promise((r) => (req.n === 1 ? (r1 = r) : (r2 = r))); res.status(200).json({ ok: req.n }); });
    const a = fakeRes(), b = fakeRes();
    const pa = h(mkReq({ n: 1 }), a), pb = h(mkReq({ n: 2 }), b);
    await new Promise((r) => setTimeout(r, 5));
    Promise.reject(new Error('who did this'));
    await new Promise((r) => setTimeout(r, 5));
    r1(); r2();
    await Promise.all([pa, pb]);
    expect(a.body).toEqual({ ok: 1 });
    expect(b.body).toEqual({ ok: 2 });
  });

  it('sync throws and non-Error throws are handled too', async () => {
    const h = observed('r', () => { throw 'a string'; });
    const res = fakeRes();
    await h(mkReq(), res);
    expect(res.statusCode).toBe(500);
    expect(res.body.error).toBe('Internal server error');
  });
});

describe('health payload', () => {
  const KEYS = { VITE_SUPABASE_URL: 'https://secret-project.supabase.co', VITE_SUPABASE_ANON_KEY: 'anon-secret-value', GOOGLE_PLACES_API_KEY: 'AIza-secret', ANTHROPIC_API_KEY: 'sk-ant-secret', TAVILY_API_KEY: 'tvly-secret', UPSTASH_REDIS_REST_URL: 'https://secret.upstash.io', UPSTASH_REDIS_REST_TOKEN: 'upstash-secret', SENTRY_DSN: 'https://k@sentry.test/1', LEADGRID_ALLOWED_EMAILS: 'owner@me.test' };
  const saved = {};
  const setEnv = (e) => { for (const k of Object.keys(KEYS)) { saved[k] = process.env[k]; delete process.env[k]; } Object.assign(process.env, e); };
  afterEach(() => { for (const k of Object.keys(KEYS)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it('reports every dependency as unconfigured on an empty environment', () => {
    setEnv({});
    const h = buildHealth({ version: '1.2.3' });
    expect(Object.values(h.dependencies).map((d) => d.configured)).toEqual([false, false, false, false, false, false, false]);
    expect(h.version.app).toBe('1.2.3');
  });
  it('reports configured when set, and NEVER echoes a value', () => {
    setEnv(KEYS);
    const h = buildHealth({ version: '1.0.0' });
    expect(Object.values(h.dependencies).every((d) => d.configured === true)).toBe(true);
    expect(Object.keys(h.dependencies).sort()).toEqual(['allowlist', 'anthropic', 'google', 'sentry', 'supabase', 'tavily', 'upstash']);
    const s = JSON.stringify(h);
    for (const secret of Object.values(KEYS)) expect(s).not.toContain(secret);
  });
  it('a dependency needing two variables is unconfigured with only one', () => {
    setEnv({ VITE_SUPABASE_URL: 'x' });
    expect(buildHealth().dependencies.supabase.configured).toBe(false);
    setEnv({ UPSTASH_REDIS_REST_URL: 'x' });
    expect(buildHealth().dependencies.upstash.configured).toBe(false);
  });
  it('whitespace-only counts as unset', () => {
    setEnv({ ANTHROPIC_API_KEY: '   ' });
    expect(buildHealth().dependencies.anthropic.configured).toBe(false);
  });
  it('shortens the commit sha', () => {
    process.env.VERCEL_GIT_COMMIT_SHA = 'abcdef1234567890';
    expect(buildHealth().version.commit).toBe('abcdef1');
    delete process.env.VERCEL_GIT_COMMIT_SHA;
  });
});

describe('api/health.js is behind requireAuth', () => {
  const load = (auth) => loadFresh('api/health.js', { 'server/requireAuth.js': { requireAuth: auth }, 'server/observe.js': loaded.mod });
  it('refuses without a session, and sends no payload', async () => {
    const h = load(async () => { throw Object.assign(new Error('Not authenticated'), { status: 401 }); });
    const res = fakeRes();
    await h.mod({ method: 'GET', headers: {} }, res);
    h.restore();
    expect(res.statusCode).toBe(401);
    expect(res.body.dependencies).toBeUndefined();
  });
  it('returns the payload and logs the user id for an authenticated GET', async () => {
    const h = load(async () => ({ id: 'user-9' }));
    const res = fakeRes();
    await h.mod({ method: 'GET', headers: {} }, res);
    h.restore();
    expect(res.statusCode).toBe(200);
    expect(res.body.dependencies.supabase).toBeDefined();
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(lines[0]).toMatchObject({ route: 'health', userId: 'user-9', outcome: 'ok' });
  });
  it('rejects other methods', async () => {
    const h = load(async () => ({ id: 'u' }));
    const res = fakeRes();
    await h.mod({ method: 'POST', headers: {} }, res);
    h.restore();
    expect(res.statusCode).toBe(405);
  });
});

/* A real Sentry SDK pointed at a local HTTP server: proves what actually goes over the wire. */
describe('Sentry end to end (real SDK, local ingest)', () => {
  let server, port, envelopes;
  beforeEach(async () => {
    envelopes = [];
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let buf = Buffer.concat(chunks);
        if (req.headers['content-encoding'] === 'gzip') buf = zlib.gunzipSync(buf);
        envelopes.push(buf.toString());
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}');
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });
  afterEach(async () => { await new Promise((r) => server.close(r)); delete process.env.SENTRY_DSN; });

  it('sends a scrubbed error and nothing sensitive, and does nothing without a DSN', async () => {
    process.env.SENTRY_DSN = `http://publickey123@127.0.0.1:${port}/1`;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-api03-LIVE_SECRET_KEY_VALUE_1234567890';
    const o = loadFresh('server/observe.js');
    const h = o.mod.observed('hunt', async (req) => {
      req.obs.userId = 'user-7';
      throw new Error('scout failed for Maple Dental owner@maple.test key sk-ant-api03-LIVE_SECRET_KEY_VALUE_1234567890 phone 416-555-0199');
    });
    const res = fakeRes();
    await h(mkReq({ headers: { 'x-request-id': 'req-e2e', authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig12345' }, body: { leads: [{ name: 'Maple Dental', phone: '416-555-0199' }] } }), res);
    o.restore();
    delete process.env.ANTHROPIC_API_KEY;

    expect(res.body).toEqual({ error: 'Internal server error', requestId: 'req-e2e' });
    const wire = envelopes.join('\n');
    expect(wire).toContain('"type":"Error"');
    expect(wire).toContain('user-7');
    expect(wire).toContain('req-e2e');
    for (const bad of ['owner@maple.test', 'LIVE_SECRET_KEY', '416-555-0199', 'Bearer', 'eyJhbGci', 'authorization', 'Maple', 'Dental']) {
      expect(wire, `leaked over the wire: ${bad}`).not.toContain(bad);
    }
    expect(wire).toContain('[message withheld]');
    expect(wire).toContain('server/observe.js'); // the stack frame is what makes it debuggable
  });

  it('with no DSN nothing is sent', async () => {
    delete process.env.SENTRY_DSN;
    const o = loadFresh('server/observe.js');
    const h = o.mod.observed('hunt', async () => { throw new Error('x'); });
    await h(mkReq(), fakeRes());
    o.restore();
    expect(envelopes).toHaveLength(0);
  });
});

describe('demo deployment kill switch', () => {
  afterEach(() => { delete process.env.VITE_DEMO_MODE; });
  it('refuses every request before any handler code runs when VITE_DEMO_MODE=true', async () => {
    process.env.VITE_DEMO_MODE = 'true';
    const inner = vi.fn();
    const res = fakeRes();
    await observed('hunt', inner)(mkReq(), res);
    expect(inner).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ error: 'Not available in the demo' });
  });
  it('does nothing when the flag is unset or not exactly "true"', async () => {
    for (const v of [undefined, 'false', '1', 'TRUE']) {
      if (v === undefined) delete process.env.VITE_DEMO_MODE; else process.env.VITE_DEMO_MODE = v;
      const inner = vi.fn(async (req, res) => { res.status(200).json({ ok: true }); });
      const res = fakeRes();
      await observed('hunt', inner)(mkReq(), res);
      expect(inner).toHaveBeenCalledTimes(1);
      expect(res.statusCode).toBe(200);
    }
  });
});
