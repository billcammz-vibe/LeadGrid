// Server-side only: gates the paid API proxies (Places, PageSpeed, Claude, Tavily, geocode) behind a
// logged-in LeadGrid user, so the owner's API keys can't be spent by anyone who just has the URL.
//
// Three checks, in order:
//   1. The bearer token is a real Supabase session (auth.getUser(jwt) validates the token itself,
//      so the anon key is enough — no service-role key needed).               -> 401 if not
//   2. The user is a real, identified account: anonymous Supabase users (which are cheap to mint
//      when anonymous sign-ins are enabled) and accounts with no email are refused.   -> 403
//   3. The user's email is on LEADGRID_ALLOWED_EMAILS (comma-separated, case-insensitive). If that
//      variable is unset or empty the check FAILS CLOSED: nobody gets through until it is set.  -> 403
const { createClient } = require('@supabase/supabase-js');
const crypto = require('node:crypto');

function fail(message, status) {
  return Object.assign(new Error(message), { status });
}

// Gates the scheduled monitoring endpoint (api/monitor-run.js), which has no logged-in user to
// check — it runs on Vercel Cron, across every owner's monitors at once. A shared secret in a
// header is the whole gate, so (like LEADGRID_ALLOWED_EMAILS) it fails closed when unset, and the
// comparison is constant-time so differing secrets can't be distinguished by response latency.
function requireCronSecret(req) {
  const configured = String(process.env.MONITOR_CRON_SECRET || '');
  if (!configured) throw fail('Server misconfigured: MONITOR_CRON_SECRET is not set, so every request is refused.', 403);
  const header = String(req.headers['x-cron-secret'] || req.headers['X-Cron-Secret'] || '');
  const a = Buffer.from(header), b = Buffer.from(configured);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw fail('Not authorized', 403);
}

// "A@x.com, b@y.com " -> Set { 'a@x.com', 'b@y.com' }. Empty entries are dropped, so a stray
// trailing comma or an all-whitespace value counts as "not configured", never as "allow everyone".
function allowedEmails() {
  return new Set(
    String(process.env.LEADGRID_ALLOWED_EMAILS || '')
      .split(',')
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean)
  );
}

async function requireAuth(req) {
  const header = req.headers.authorization || req.headers.Authorization || '';
  const token = header.replace(/^Bearer\s+/i, '').trim();
  if (!token) throw fail('Not authenticated', 401);

  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) throw fail('Supabase not configured on the server', 500);

  const supabase = createClient(url, key);
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data || !data.user) throw fail('Not authenticated', 401);
  const user = data.user;

  const email = typeof user.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (user.is_anonymous || !email) {
    console.warn(`[auth] rejected anonymous or email-less user ${user.id}`);
    throw fail('Anonymous accounts are not allowed', 403);
  }

  const allowed = allowedEmails();
  if (!allowed.size) {
    console.warn(`[auth] LEADGRID_ALLOWED_EMAILS is not set — refusing ${email} (failing closed)`);
    throw fail('Server misconfigured: LEADGRID_ALLOWED_EMAILS is not set, so every request is refused. Set it to a comma-separated list of permitted emails.', 403);
  }
  if (!allowed.has(email)) {
    console.warn(`[auth] rejected ${email}: not in LEADGRID_ALLOWED_EMAILS`);
    throw fail('This account is not authorized to use LeadGrid', 403);
  }
  return user;
}

module.exports = { requireAuth, requireCronSecret };
