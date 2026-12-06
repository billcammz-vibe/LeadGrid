// PII / secret scrubbing shared by the structured logger and Sentry (server side).
// src/scrub.js is the browser twin — tests/scrub.test.js runs the same cases through both.
//
// This is a best-effort FILTER, not a guarantee: free text that happens to contain a lead's name
// cannot be recognised by a regex. The real protection is that we never SEND bodies, headers,
// query strings, locals, console output or request data at all (see scrubEvent); regexes only
// clean the few strings that do go out (error messages, breadcrumb text).

const PATTERNS = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/g, '[jwt]'],                // JWTs (Supabase sessions)
  [/\bsk-ant-[A-Za-z0-9_-]+/g, '[anthropic-key]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, '[google-key]'],
  [/\btvly-[A-Za-z0-9_-]+/g, '[tavily-key]'],
  [/\b(sb_(?:publishable|secret)_[A-Za-z0-9_-]+)/g, '[supabase-key]'],
  [/([?&;]|\b)(api[_-]?key|key|token|access_token|apikey|secret|password|passwd|authorization|auth|sig|signature)=[^&\s"'<>]+/gi, '$1$2=[redacted]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, '[email]'],
  [/(?<![\w.])\+?\d[\d\s().-]{6,}\d(?![\w])/g, '[phone]'],                                // 7+ digits with separators
  [/\b[A-Za-z0-9_-]{40,}\b/g, '[token]'],                                                 // any long opaque string
];

// Values of secret-looking env vars, redacted literally wherever they appear (belt and braces for
// keys whose format we don't know). Computed per call so a rotated key is picked up.
function secretValues(env = process.env) {
  return Object.entries(env)
    .filter(([k, v]) => /KEY|TOKEN|SECRET|PASSWORD|DSN/i.test(k) && typeof v === 'string' && v.length >= 8)
    .map(([, v]) => v);
}

function redactString(input, { max = 300, env } = {}) {
  if (input == null) return '';
  let s = String(input);
  for (const v of secretValues(env)) s = s.split(v).join('[secret]');
  for (const [re, rep] of PATTERNS) s = s.replace(re, rep);
  return s.length > max ? s.slice(0, max) + '…' : s;
}


// Error messages are the one place free text (and therefore a lead's name or a snippet of review
// text) can slip into an event: `SyntaxError: Unexpected token 'M', "Maple Dent"... is not valid
// JSON`, or an upstream API echoing a body. A regex can't recognise a name, so the policy is
// WITHHOLD by default. The only messages kept are the engine's own TypeError / ReferenceError /
// RangeError templates ("x is not a function", "Cannot read properties of undefined (reading
// 'map')"), which contain identifiers, not data; quoted parts that aren't identifier-shaped are
// removed from those too. The request id points at the log line, which has the file and line.
const WITHHELD = '[message withheld]';
const ENGINE_ERRORS = new Set(['TypeError', 'ReferenceError', 'RangeError']);
function safeExceptionValue(type, value) {
  if (!ENGINE_ERRORS.has(type)) return WITHHELD;
  const s = String(value == null ? '' : value).replace(/(["'`])([^"'`]*)\1/g, (m, q, inner) => (/^[A-Za-z_$][\w$]*$/.test(inner) ? m : q + q));
  return redactString(s, { max: 120 });
}

// Drop the query string and fragment from a URL — that is where keys and lead names (Supabase
// filters like ?name=eq.Maple) live. Falls back to redaction for non-URLs.
function stripQuery(url) {
  const s = String(url || '');
  const cut = s.search(/[?#]/);
  return redactString(cut === -1 ? s : s.slice(0, cut), { max: 200 });
}

const HTTP_CATEGORIES = new Set(['http', 'fetch', 'xhr']);

// Breadcrumbs: console output is dropped (our own code logs emails/lead names there), UI
// click/input crumbs are dropped, HTTP crumbs keep only method / status / URL without query.
function scrubBreadcrumb(b) {
  if (!b) return null;
  if (b.category === 'console' || (b.category || '').startsWith('ui.')) return null;
  const out = { timestamp: b.timestamp, type: b.type, category: b.category, level: b.level };
  if (HTTP_CATEGORIES.has(b.category)) {
    const d = b.data || {};
    out.data = { method: d.method, status_code: d.status_code, url: stripQuery(d.url) };
  } else if (b.category === 'navigation') {
    const d = b.data || {};
    out.data = { from: stripQuery(d.from), to: stripQuery(d.to) };
  } else if (b.message) {
    out.message = redactString(b.message, { max: 200 });
  }
  return out;
}

// Final gate for everything Sentry is about to send. Allow-list, not block-list: it BUILDS the
// outgoing event from known-safe pieces instead of deleting known-bad ones.
function scrubEvent(event) {
  if (!event) return null;
  const out = {
    event_id: event.event_id,
    timestamp: event.timestamp,
    platform: event.platform,
    level: event.level,
    environment: event.environment,
    release: event.release,
    sdk: event.sdk,
    tags: event.tags,
    fingerprint: event.fingerprint,
    transaction: event.transaction ? stripQuery(event.transaction) : undefined,
  };
  if (event.message) out.message = WITHHELD; // captureMessage text is free text too
  if (event.exception && Array.isArray(event.exception.values)) {
    out.exception = {
      values: event.exception.values.map((v) => ({
        type: v.type,
        value: safeExceptionValue(v.type, v.value),
        mechanism: v.mechanism,
        // frames: file/function/line only — no source context, no local variables
        stacktrace: v.stacktrace && {
          frames: (v.stacktrace.frames || []).map((f) => ({ filename: f.filename, function: f.function, lineno: f.lineno, colno: f.colno, in_app: f.in_app })),
        },
      })),
    };
  }
  // user: the opaque Supabase user id only — never email, name or IP
  if (event.user && event.user.id) out.user = { id: String(event.user.id) };
  // request: method and the path, nothing else (no body, headers, cookies, query)
  if (event.request) out.request = { method: event.request.method, url: event.request.url ? stripQuery(event.request.url) : undefined };
  if (Array.isArray(event.breadcrumbs)) out.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb).filter(Boolean);
  return out;
}

module.exports = { safeExceptionValue, redactString, stripQuery, scrubBreadcrumb, scrubEvent, secretValues };
