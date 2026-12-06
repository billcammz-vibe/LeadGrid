// Observability for the api/ serverless functions: request ids, one structured log line per
// request, Sentry for 5xx/unhandled errors, and a global safety net so a crash returns a clean
// 500 with a request id instead of a stack trace.
//
//   module.exports = observed('hunt', async (req, res) => { ...; req.obs.userId = user.id; ... });
//
// Sentry is initialised only when SENTRY_DSN is set; without it every Sentry call is a no-op, so
// local dev and tests are unaffected.
const crypto = require('node:crypto');
const { log, locate } = require('./logger');
const { scrubEvent, scrubBreadcrumb } = require('./scrub');

/* ------------------------------------------------------------------ Sentry (optional) */

let Sentry = null;
function initSentry() {
  const dsn = process.env.SENTRY_DSN;
  if (!dsn) return null;
  try {
    const S = require('@sentry/node');
    S.init({
      dsn,
      environment: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
      release: process.env.VERCEL_GIT_COMMIT_SHA || undefined,
      sendDefaultPii: false,
      tracesSampleRate: 0,            // errors only: no performance spans (they carry outbound URLs)
      maxBreadcrumbs: 20,
      skipOpenTelemetrySetup: true,   // no auto-instrumentation of http / fetch / the Anthropic SDK
      // An explicit minimal set instead of the defaults: the defaults include integrations that
      // can record request bodies, console output and LLM prompts/responses.
      defaultIntegrations: false,
      integrations: [S.eventFiltersIntegration(), S.dedupeIntegration(), S.linkedErrorsIntegration()],
      beforeSend: scrubEvent,
      beforeBreadcrumb: scrubBreadcrumb,
    });
    return S;
  } catch (err) {
    console.warn(`[observe] Sentry failed to initialise (${err.name}) — continuing without it.`);
    return null;
  }
}
Sentry = initSentry();

async function report(err, ctx) {
  if (!Sentry) return;
  try {
    Sentry.withScope((scope) => {
      scope.setTag('route', ctx.route);
      scope.setTag('request_id', ctx.requestId);
      if (err && err.status) scope.setTag('error_status', String(err.status));
      if (locate(err)) scope.setTag('error_at', locate(err));
      if (ctx.userId) scope.setUser({ id: ctx.userId });
      scope.setLevel('error');
      Sentry.captureException(err);
    });
    await Sentry.flush(2000); // serverless: the process may freeze right after we respond
  } catch { /* observability must never break a request */ }
}

/* ------------------------------------------------------------------ request ids */

// Honour an incoming id (after stripping anything that isn't safe to put in a log line), then
// Vercel's own id so our logs line up with theirs, else mint one.
function requestIdFor(req) {
  const h = (req && req.headers) || {};
  const pick = (v) => { const s = String(Array.isArray(v) ? v[0] : v || '').replace(/[^\w.:-]/g, '').slice(0, 64); return s || null; };
  return pick(h['x-request-id']) || pick(h['x-vercel-id']) || crypto.randomUUID();
}

function outcomeFor(status, unhandled) {
  if (unhandled) return 'unhandled';
  if (status === 429) return 'rate_limited';
  if (status === 401 || status === 403) return 'denied';
  if (status >= 500) return 'server_error';
  if (status >= 400) return 'client_error';
  return 'ok';
}

/* ------------------------------------------------------------------ unhandled rejections */

// A rejection nobody awaited has no request attached to it, so it can't be answered directly. The
// best we can do honestly: if exactly ONE request is in flight on this instance, it is almost
// certainly the culprit and gets failed with a clean 500; with several we only log + report (we
// won't fail an innocent request). The listener also stops Node from tearing the process down.
const inflight = new Set();
const HOOK = Symbol.for('leadgrid.observe.onRejection');
globalThis[HOOK] = (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  log({ level: 'error', route: 'process', outcome: 'unhandled', errorName: err.name, errorCode: err.code, errorAt: locate(err) });
  if (inflight.size === 1) [...inflight][0].fail(err);
  else report(err, { route: 'process', requestId: null });
};
if (!process[Symbol.for('leadgrid.observe.installed')]) {
  process[Symbol.for('leadgrid.observe.installed')] = true;
  process.on('unhandledRejection', (reason) => globalThis[HOOK](reason));
}

/* ------------------------------------------------------------------ the wrapper */

function observed(route, handler) {
  return async function observedHandler(req, res) {
    // The public demo project (VITE_DEMO_MODE=true) serves only the static demo. If its serverless
    // functions are reachable anyway they refuse everything before any auth, key or database code runs.
    if (process.env.VITE_DEMO_MODE === 'true') {
      res.status(404).json({ error: 'Not available in the demo' });
      return;
    }
    const started = Date.now();
    const requestId = requestIdFor(req);
    const obs = { requestId, route, userId: null, error: null, unhandled: false, fail(err) { this.error = err; } };
    req.obs = obs;
    try { res.setHeader('X-Request-Id', requestId); } catch { /* headers already sent */ }

    // Every error response carries the request id so a user report can be matched to a log line.
    if (typeof res.json === 'function') {
      const json = res.json.bind(res);
      res.json = (body) => {
        if (res.statusCode < 400 || !body || typeof body !== 'object' || Array.isArray(body)) return json(body);
        const out = { ...body, requestId };
        // An unexpected error (a TypeError, a library throw: no deliberate .status) must not leak its
        // message to the client. Deliberate ones (rate limit, bad input, "key not set") keep theirs.
        if (res.statusCode >= 500 && obs.error && !obs.error.status) out.error = 'Internal server error';
        return json(out);
      };
    }

    let abort;
    const aborted = new Promise((_, reject) => { abort = reject; });
    const entry = { fail: (err) => { obs.unhandled = true; abort(err); } };
    inflight.add(entry);
    aborted.catch(() => {}); // the race below handles it; this just prevents a second "unhandled" report

    try {
      await Promise.race([Promise.resolve().then(() => handler(req, res)), aborted]);
    } catch (err) {
      obs.error = err;
      obs.unhandled = true;
      // clean 500: no message, no stack — the id is the handle
      if (!res.headersSent) {
        try { res.status(500).json({ error: 'Internal server error' }); } catch { /* socket gone */ }
      }
    } finally {
      inflight.delete(entry);
    }

    const status = res.statusCode || 200;
    const err = obs.error;
    log({
      level: status >= 500 ? 'error' : 'info',
      requestId, route, method: req.method, userId: obs.userId, status,
      durationMs: Date.now() - started,
      outcome: outcomeFor(status, obs.unhandled),
      errorName: err && err.name, errorStatus: err && err.status, errorCode: err && typeof err.code === 'string' ? err.code : undefined, errorAt: locate(err),
      version: (process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || undefined,
    });
    if (err && (status >= 500 || obs.unhandled)) await report(err, { route, requestId, userId: obs.userId });
  };
}

module.exports = { observed, requestIdFor, outcomeFor, _inflight: inflight };
