// Server-side enforcement of the user's suppression list (the `suppressions` table).
//
// The browser also checks the list, but the browser is not the only thing that can call /api/generate-email,
// so the route refuses to draft to a suppressed address on its own. The lookup uses the CALLER'S OWN token
// and the anon key (same owner-scoped RLS as every other table; never a service-role key), so a user can
// only ever be blocked by their own list.
//
// It FAILS CLOSED: if the list cannot be read (table missing because the migration has not been applied,
// network error, timeout) the draft is refused with a 503 rather than risking a message to someone who has
// opted out. LeadGrid never sends mail, so this gates drafting, not delivery: see docs/COMPLIANCE.md.
const { createClient } = require('@supabase/supabase-js');

const TIMEOUT_MS = 8000;
const httpErr = (message, status, extra) => Object.assign(new Error(message), { status }, extra || {});

// "Name <A@B.com>", "mailto:a@b.com", " A@B.COM " → "a@b.com"; anything that isn't one address → ''.
function normEmail(v) {
  let s = String(v == null ? '' : v).trim();
  const angle = s.match(/<([^<>]+)>/);
  if (angle) s = angle[1];
  s = s.replace(/^mailto:/i, '').trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+$/.test(s) ? s : '';
}
function hostOf(url) {
  if (url == null || String(url).trim() === '') return '';
  try { return new URL(/^[a-z][a-z0-9+.-]*:/i.test(String(url)) ? String(url) : 'https://' + String(url)).hostname.toLowerCase().replace(/\.$/, ''); } catch { return ''; }
}
// Every list entry that would cover this recipient: the address itself, its domain, and the domain of the
// business's website (with and without "www.") — a whole-company "don't contact" is written as '@example.com'.
function candidates({ email, web } = {}) {
  const out = new Set();
  const e = normEmail(email);
  if (e) { out.add(e); out.add('@' + e.split('@')[1]); }
  const h = hostOf(web);
  if (h) { out.add('@' + h); out.add('@' + h.replace(/^www\./, '')); }
  return [...out];
}

function dbFor(token) {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key || !token) return null;
  return createClient(url, key, { global: { headers: { Authorization: `Bearer ${token}` } }, auth: { persistSession: false, autoRefreshToken: false } });
}

// Active entries among `addresses` (or throws a 503: fail closed).
async function activeEntries(token, addresses) {
  if (!addresses.length) return [];
  const db = dbFor(token);
  if (!db) throw httpErr('Could not check your suppression list (not signed in to the database), so nothing was drafted.', 503);
  let res;
  try {
    res = await Promise.race([
      db.from('suppressions').select('address,reason,created_at').is('lifted_at', null).in('address', addresses),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), TIMEOUT_MS).unref()),
    ]);
  } catch (err) {
    throw httpErr('Could not check your suppression list, so nothing was drafted. Try again in a moment.', 503);
  }
  if (res.error) {
    throw httpErr('Could not read your suppression list' + (/does not exist|schema cache|relation/i.test(res.error.message || '') ? ' — has the consent/suppression migration been applied?' : '') + ', so nothing was drafted.', 503);
  }
  return res.data || [];
}

const REASON = { unsubscribed: 'unsubscribed', bounced: 'bounced', complained: 'complained', asked_not_to_contact: 'asked not to be contacted', manual: 'added manually' };
const day = (iso) => String(iso || '').slice(0, 10);

// Throws a 409 { code: 'suppressed' } when the recipient is on the user's list. No-op when there is nothing to check.
async function assertNotSuppressed({ token, email, web }) {
  const hits = await activeEntries(token, candidates({ email, web }));
  if (!hits.length) return;
  const h = hits.find((x) => !x.address.startsWith('@')) || hits[0];
  throw httpErr(`${h.address} is on your suppression list (${REASON[h.reason] || h.reason}${h.created_at ? ' on ' + day(h.created_at) : ''}), so nothing was drafted. Lift the entry on the Compliance page first if that is wrong.`, 409, { code: 'suppressed' });
}

// For batches (the Hunter draft stage): which of `items` [{ id, email, web }] are suppressed → Map(id → entry).
async function suppressedAmong(token, items) {
  const per = items.map((it) => ({ id: it.id, cands: candidates(it) }));
  const hits = await activeEntries(token, [...new Set(per.flatMap((p) => p.cands))]);
  const byAddr = new Map(hits.map((h) => [h.address, h]));
  const out = new Map();
  for (const p of per) { const hit = p.cands.map((c) => byAddr.get(c)).find(Boolean); if (hit) out.set(p.id, hit); }
  return out;
}

// Hunter draft stage: leave out leads whose contact email or website is on the list; say which and why.
async function splitSuppressedLeads(token, leads) {
  const list = Array.isArray(leads) ? leads : [];
  const hits = await suppressedAmong(token, list.map((l, i) => ({ id: i, email: normEmail(l && l.contact), web: l && l.link })));
  const kept = [], skipped = [];
  list.forEach((l, i) => {
    const h = hits.get(i);
    if (h) skipped.push({ id: l && l.id, address: h.address, reason: h.reason }); else kept.push(l);
  });
  return { kept, skipped };
}

module.exports = { splitSuppressedLeads, normEmail, hostOf, candidates, assertNotSuppressed, suppressedAmong, REASON };
