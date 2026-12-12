// Phase 6: Opportunity Monitoring — deterministic detection + the scheduled batch runner.
//
// Design intent (see docs/LEADGRID_UPGRADE_PLAN.md's Phase 6 section for the full writeup):
//   - Every signal comes from a deterministic comparison against structured data LeadGrid already
//     fetches elsewhere (a safeFetch of the business's own site, the same booking-link regex
//     site-audit uses, extractSocials' social-profile lookup) — never an unverified AI claim.
//   - No Claude call is made anywhere in this file. The brief's own ordering ("prefer deterministic
//     checks... AI interpretation only when it materially improves confidence") is followed by
//     simply not reaching step 4 in v1: every signal type here is confident enough on its own
//     evidence that an LLM's read of it wouldn't change the significance score. If a future signal
//     type needs disambiguation, it plugs in as an extra, optional step after `diffSignals` —
//     deliberately not built now, since nothing today needs it (see "Known gaps").
//   - This module knows nothing about Supabase. `runMonitoringBatch` takes a small `repo` interface
//     (fetchDueMonitors/claimMonitor/hasRecentSignal/insertSignals/markSuccess/markFailure) so the
//     real Supabase-backed implementation (server/monitoringRepo.js) and tests can both plug in —
//     the same testing-seam shape as server/huntOrchestrator.js over server/hunter.js.
const crypto = require('node:crypto');
const { safeFetch } = require('./safeFetch');
const { BOOKING_PATTERNS } = require('./siteAudit');
const { fetchSocialsFor } = require('./extractSocials');

// Must exactly match the `lead_signals_category_check` constraint in
// supabase/migrations/20261213000000_lead_monitoring.sql.
const SIGNAL_CATEGORIES = ['website_down', 'website_recovered', 'website_changed', 'booking_link_added', 'social_profile_added'];
const DEFAULT_SIGNAL_TYPES = [...SIGNAL_CATEGORIES];

const FREQUENCY_MS = { daily: 24 * 60 * 60 * 1000, weekly: 7 * 24 * 60 * 60 * 1000 };
const MAX_BACKOFF_MS = FREQUENCY_MS.weekly;

// Strips tags/scripts/styles/comments and folds whitespace/case before hashing, so markup and
// formatting differences never register as "changed". Digits are deliberately KEPT (Phase 6.1):
// a price, phone number, address or opening-hours change is exactly the kind of meaningful content
// change this signal exists to catch, and blanket-stripping every digit (the original Phase 6
// behavior) hid all of those. The one digit pattern normalized away is a copyright year/range
// ("© 2026", "copyright 2025-2026") — the single well-known, narrowly-identifiable volatile numeric
// pattern that would otherwise false-positive on every site, every January 1st, with nothing a
// human would call a real change. A live visitor counter or similar highly volatile numeric widget
// is a known, accepted limitation (see docs/LEADGRID_UPGRADE_PLAN.md's Phase 6.1 section) — it is
// not special-cased, since doing so reliably would need page-structure analysis, which this
// deliberately deterministic, cheap check does not do.
function normalizeForHash(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .toLowerCase()
    .replace(/(?:©|\(c\)|copyright)\s*\d{4}(?:\s*[-–—]\s*\d{4})?/gi, ' copyright_year ')
    .replace(/\s+/g, ' ')
    .trim();
}
function hashContent(html) {
  return crypto.createHash('sha256').update(normalizeForHash(html)).digest('hex');
}

function normalizeUrl(url) {
  return /^https?:\/\//i.test(url) ? url : 'https://' + url;
}

// Status codes that usually mean an automated request got blocked or throttled (bot protection,
// rate limiting) — NOT that the business's site is actually down. Reporting these as "down" would
// false-positive on every site that simply doesn't like scrapers (a common, unrelated-to-the-
// business condition), so they are treated as inconclusive instead, the same as a fetch LeadGrid
// never attempted (reachable: null — never reported as a signal either way, not a false "missing").
const LIKELY_BLOCKED_STATUSES = new Set([401, 403, 429]);

// One fetch of the business's own site, turned into the three deterministic facts every
// website-based signal needs. Never throws for an ordinary unreachable site (that IS the
// `website_down` signal, not a check failure) — only a safeFetch SSRF/validation error (`blocked`)
// propagates, since that means the stored URL itself is invalid, not that the business is offline.
async function checkWebsite(url) {
  if (!url) return { reachable: null, contentHash: null, hasBooking: null, error: null };
  try {
    const res = await safeFetch(normalizeUrl(url), { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LeadGridBot/1.0)' }, maxBytes: 1000000 });
    if (res.ok) return { reachable: true, contentHash: hashContent(res.text), hasBooking: BOOKING_PATTERNS.test(res.text), error: null };
    if (LIKELY_BLOCKED_STATUSES.has(res.status)) return { reachable: null, contentHash: null, hasBooking: null, error: `HTTP ${res.status} (likely blocked/rate-limited, not treated as down)` };
    return { reachable: false, contentHash: null, hasBooking: null, error: `HTTP ${res.status}` };
  } catch (err) {
    if (err && err.blocked) throw err;
    // A single failed attempt (timeout, DNS hiccup, connection reset) is indistinguishable here from
    // genuine downtime — a known, accepted limitation of a one-shot deterministic check (see
    // docs/LEADGRID_UPGRADE_PLAN.md's Phase 6.1 section). A retry-before-declaring-down was
    // considered and deliberately not added: doubling the worst-case latency of every down site
    // risks the scheduled batch overrunning its own time limit, which is a worse reliability
    // trade-off than an occasional false "down" on a genuinely transient blip.
    return { reachable: false, contentHash: null, hasBooking: null, error: err.message || 'fetch failed' };
  }
}

// Compares this check's findings against the monitor's stored fingerprint (last check) and the
// lead's own saved socials (set at enrichment time, independent of monitoring) to produce candidate
// signals. Every signal needs a `fingerprint` naming exactly the condition detected, so the caller
// can suppress a repeat of the SAME condition without suppressing a genuinely new one.
//   - website_down / website_recovered / website_changed only fire once a prior fingerprint exists
//     (first-ever check establishes a baseline silently — nothing to compare it to yet).
//   - booking_link_added / social_profile_added compare against both the lead's saved baseline and
//     the monitor's own fingerprint, so a social link that was already on file at enrichment time is
//     never reported as "new".
function diffSignals({ prevFingerprint, current, leadSocials } = {}) {
  const prev = prevFingerprint || null;
  const socials = leadSocials || {};
  const out = [];

  if (current.reachable !== null) {
    if (prev && prev.reachable === true && current.reachable === false) {
      out.push({ category: 'website_down', summary: 'Their website stopped responding.', evidence: current.error ? `Check failed: ${current.error}` : 'The site did not return a successful response.', significance: 60, fingerprint: 'down' });
    } else if (prev && prev.reachable === false && current.reachable === true) {
      out.push({ category: 'website_recovered', summary: 'Their website is back online.', evidence: 'A previously unreachable site responded successfully again.', significance: 20, fingerprint: 'up:' + (current.contentHash || '') });
    } else if (prev && prev.reachable !== false && current.reachable === true && prev.contentHash && current.contentHash && prev.contentHash !== current.contentHash) {
      out.push({ category: 'website_changed', summary: 'Their website content changed.', evidence: 'The page content differs from the last check (after ignoring markup, formatting and the copyright year).', significance: 35, fingerprint: 'changed:' + current.contentHash });
    }
    if (current.hasBooking === true && (prev ? prev.hasBooking !== true : true)) {
      out.push({ category: 'booking_link_added', summary: 'An online booking link appeared on their site.', evidence: 'Found booking-related text or a known booking-provider link on the page that was not there on the previous check.', significance: 40, fingerprint: 'booking' });
    }
  }
  if (current.instagram && !socials.instagram && (!prev || prev.instagram !== current.instagram)) {
    out.push({ category: 'social_profile_added', summary: 'Found a new Instagram profile for this business.', evidence: `Instagram: ${current.instagram}`, significance: 25, fingerprint: 'instagram:' + current.instagram });
  }
  if (current.facebook && !socials.facebook && (!prev || prev.facebook !== current.facebook)) {
    out.push({ category: 'social_profile_added', summary: 'Found a new Facebook page for this business.', evidence: `Facebook: ${current.facebook}`, significance: 25, fingerprint: 'facebook:' + current.facebook });
  }
  return out;
}

// Runs one lead's check: fetches its site (always — cheap, no quota concern) and, only when the
// monitor is actually configured to watch for new social profiles, looks those up too (that path
// calls Tavily, so it is skipped entirely for monitors that don't need it).
async function checkLead({ lead, monitor } = {}) {
  const site = await checkWebsite(lead && lead.web);
  const current = { reachable: site.reachable, contentHash: site.contentHash, hasBooking: site.hasBooking, instagram: null, facebook: null };
  if ((monitor.signalTypes || []).includes('social_profile_added')) {
    const socials = await fetchSocialsFor({ url: lead.web ? normalizeUrl(lead.web) : null, name: lead.name, city: lead.city });
    current.instagram = socials.instagram || null;
    current.facebook = socials.facebook || null;
  }
  const candidates = diffSignals({ prevFingerprint: monitor.fingerprint, current, leadSocials: lead.socials });
  return { current, candidates, errorMsg: site.error };
}

function nextCheckDelayMs(frequency) {
  return FREQUENCY_MS[frequency] || FREQUENCY_MS.weekly;
}
// Exponential backoff on genuine check failures (a thrown error — SSRF/validation, a DB error —
// not an ordinary "site is down", which is itself a valid, successfully-detected signal). Capped at
// the monitor's normal interval, so a persistently broken monitor never falls further behind than
// "check every week" would already have it.
function backoffDelayMs(consecutiveFailures) {
  return Math.min(60 * 60 * 1000 * Math.pow(2, Math.max(0, consecutiveFailures - 1)), MAX_BACKOFF_MS);
}

// `repo` interface (see server/monitoringRepo.js for the real Supabase-backed implementation, and
// tests/monitoring.test.js for a fake used in unit tests):
//   fetchDueMonitors({ limit, now })              -> [{ id, ownerId, lead, fingerprint, signalTypes, minSignificance, cooldownDays, frequency, consecutiveFailures, nextCheckAt }]
//   claimMonitor(monitor, now)                     -> boolean (false if another run already claimed it)
//   hasRecentSignal({ leadId, category, fingerprint, sinceDays, now }) -> boolean
//   insertSignals({ ownerId, leadId, sourceUrl, signals, now })
//   markSuccess({ monitor, fingerprint, errorMsg, now })
//   markFailure({ monitor, error, now })
async function runMonitoringBatch(repo, { limit = 20, now = new Date() } = {}) {
  const due = await repo.fetchDueMonitors({ limit, now });
  let succeeded = 0, failed = 0, signalsCreated = 0;
  for (const monitor of due) {
    const claimed = await repo.claimMonitor(monitor, now);
    if (!claimed) continue; // another run (or a manual trigger racing the cron) already took this one
    try {
      const { current, candidates, errorMsg } = await checkLead({ lead: monitor.lead, monitor });
      const survivors = [];
      for (const c of candidates) {
        if (!(monitor.signalTypes || []).includes(c.category)) continue;
        if (c.significance < monitor.minSignificance) continue;
        const dup = await repo.hasRecentSignal({ leadId: monitor.lead.id, category: c.category, fingerprint: c.fingerprint, sinceDays: monitor.cooldownDays, now });
        if (dup) continue;
        survivors.push(c);
      }
      if (survivors.length) {
        await repo.insertSignals({ ownerId: monitor.ownerId, leadId: monitor.lead.id, sourceUrl: monitor.lead.web || null, signals: survivors, now });
        signalsCreated += survivors.length;
      }
      await repo.markSuccess({ monitor, fingerprint: { ...current, checkedAt: now.toISOString() }, errorMsg, nextCheckAt: new Date(now.getTime() + nextCheckDelayMs(monitor.frequency)), now });
      succeeded++;
    } catch (err) {
      const consecutiveFailures = (monitor.consecutiveFailures || 0) + 1;
      await repo.markFailure({ monitor, error: err, consecutiveFailures, nextCheckAt: new Date(now.getTime() + backoffDelayMs(consecutiveFailures)), now });
      failed++;
    }
  }
  return { processed: due.length, succeeded, failed, signalsCreated };
}

module.exports = {
  SIGNAL_CATEGORIES,
  DEFAULT_SIGNAL_TYPES,
  hashContent,
  normalizeForHash,
  diffSignals,
  checkWebsite,
  checkLead,
  nextCheckDelayMs,
  backoffDelayMs,
  runMonitoringBatch,
};
