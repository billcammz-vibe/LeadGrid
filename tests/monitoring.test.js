// Phase 6: server/monitoring.js — pure detection logic (no network, no AI, no paid call of any
// kind) plus the repo-agnostic batch orchestrator, exercised with a fake in-memory repo. See
// tests/monitoringRepo.test.js for the real Supabase-backed repo, and
// tests/lead-monitoring-migration.test.js for the schema/RLS layer.
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { loadFresh } from './support/cjs.js';

let fetchImpl, socialsImpl;
const BOOKING_PATTERNS = /book(?:ing)?[\s-]*(?:an?[\s-]*)?appointment/i;
const loaded = loadFresh('server/monitoring.js', {
  'server/safeFetch.js': { safeFetch: (...a) => fetchImpl(...a) },
  'server/siteAudit.js': { BOOKING_PATTERNS },
  'server/extractSocials.js': { fetchSocialsFor: (...a) => socialsImpl(...a) },
});
const { hashContent, diffSignals, checkWebsite, checkLead, nextCheckDelayMs, backoffDelayMs, runMonitoringBatch, SIGNAL_CATEGORIES, DEFAULT_SIGNAL_TYPES } = loaded.mod;
afterAll(() => loaded.restore());

beforeEach(() => {
  fetchImpl = async () => ({ ok: true, text: '<html>Welcome to Acme</html>' });
  socialsImpl = async () => ({ instagram: null, facebook: null });
});

describe('hashContent / normalizeForHash', () => {
  it('is stable for the same content', () => {
    expect(hashContent('<p>Hello World</p>')).toBe(hashContent('<p>Hello World</p>'));
  });
  it('ignores a copyright year (and a year range) so that alone never causes a false "changed" signal', () => {
    expect(hashContent('© 2026 Acme Inc. All rights reserved.')).toBe(hashContent('© 2099 Acme Inc. All rights reserved.'));
    expect(hashContent('Copyright 2020-2026 Acme')).toBe(hashContent('Copyright 2020-2099 Acme'));
  });
  it('ignores tags, scripts, styles, comments, and is case/whitespace-insensitive', () => {
    const a = hashContent('<script>track()</script><h1>Open Now</h1><style>.x{color:red}</style><!-- build 123 -->');
    const b = hashContent('   OPEN    NOW   ');
    expect(a).toBe(b);
  });
  it('differs for genuinely different text', () => {
    expect(hashContent('We are open')).not.toBe(hashContent('We are closed'));
  });

  // Phase 6.1: the original digit-stripping normalization hid meaningful numeric changes — a
  // price, a phone number, a street address, opening hours — exactly the kind of change this
  // signal exists to catch. Digits outside the copyright-year pattern are now preserved.
  describe('Phase 6.1: meaningful numeric content is preserved', () => {
    it('detects a price change', () => {
      expect(hashContent('<p>Haircuts from $49</p>')).not.toBe(hashContent('<p>Haircuts from $59</p>'));
    });
    it('detects a phone number change', () => {
      expect(hashContent('Call us at 555-0100')).not.toBe(hashContent('Call us at 555-0199'));
    });
    it('detects an address change', () => {
      expect(hashContent('Find us at 12 Main Street')).not.toBe(hashContent('Find us at 48 Main Street'));
    });
    it('detects an opening-hours change', () => {
      expect(hashContent('Open 9am-5pm Mon-Fri')).not.toBe(hashContent('Open 9am-9pm Mon-Fri'));
    });
    it('a copyright-year bump alone, with everything else unchanged, still does not register as a change', () => {
      const a = hashContent('<footer>© 2026 Acme. Call 555-0100.</footer>');
      const b = hashContent('<footer>© 2027 Acme. Call 555-0100.</footer>');
      expect(a).toBe(b);
    });
  });
});

describe('checkWebsite', () => {
  it('no url -> everything null, no fetch attempted', async () => {
    let called = false;
    fetchImpl = async () => { called = true; return { ok: true, text: '' }; };
    const r = await checkWebsite(null);
    expect(r).toEqual({ reachable: null, contentHash: null, hasBooking: null, error: null });
    expect(called).toBe(false);
  });
  it('a successful fetch reports reachable + hash + booking', async () => {
    fetchImpl = async () => ({ ok: true, text: 'Book an appointment today' });
    const r = await checkWebsite('acme.test');
    expect(r.reachable).toBe(true);
    expect(r.hasBooking).toBe(true);
    expect(typeof r.contentHash).toBe('string');
  });
  it('a non-OK response is "down", not a thrown error', async () => {
    fetchImpl = async () => ({ ok: false, status: 503, text: '' });
    const r = await checkWebsite('acme.test');
    expect(r).toMatchObject({ reachable: false, contentHash: null, hasBooking: null });
    expect(r.error).toMatch(/503/);
  });
  it('a thrown network error is also "down", not propagated', async () => {
    fetchImpl = async () => { throw new Error('timeout'); };
    const r = await checkWebsite('acme.test');
    expect(r.reachable).toBe(false);
    expect(r.error).toBe('timeout');
  });
  it('a safeFetch SSRF/validation error (blocked) DOES propagate — that is a bad stored URL, not a flaky site', async () => {
    fetchImpl = async () => { throw Object.assign(new Error('blocked'), { blocked: true }); };
    await expect(checkWebsite('acme.test')).rejects.toMatchObject({ blocked: true });
  });

  // Phase 6.1: distinguish "the site actually appears down" (5xx, network failure) from "an
  // automated request got blocked or throttled" (401/403/429) — the latter is NOT reported as
  // down, since that would false-positive on every site with ordinary bot protection.
  describe('Phase 6.1: blocked/rate-limited is not reported as down', () => {
    it.each([401, 403, 429])('HTTP %i is inconclusive (reachable: null), not "down"', async (status) => {
      fetchImpl = async () => ({ ok: false, status, text: '' });
      const r = await checkWebsite('acme.test');
      expect(r.reachable).toBeNull();
      expect(r.error).toMatch(/blocked|rate-limited/);
    });
    it.each([500, 502, 503])('HTTP %i is still reported as down', async (status) => {
      fetchImpl = async () => ({ ok: false, status, text: '' });
      const r = await checkWebsite('acme.test');
      expect(r.reachable).toBe(false);
    });
  });
});

describe('diffSignals', () => {
  const up = (extra) => ({ reachable: true, contentHash: 'h1', hasBooking: false, ...extra });
  it('no prior fingerprint: establishes a baseline silently (no down/recovered/changed signals)', () => {
    expect(diffSignals({ prevFingerprint: null, current: up(), leadSocials: {} })).toEqual([]);
  });
  it('website_down: was up, now unreachable', () => {
    const out = diffSignals({ prevFingerprint: { reachable: true }, current: { reachable: false, contentHash: null, hasBooking: null }, leadSocials: {} });
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ category: 'website_down', fingerprint: 'down' });
  });
  it('website_recovered: was down, now reachable', () => {
    const out = diffSignals({ prevFingerprint: { reachable: false }, current: up(), leadSocials: {} });
    expect(out.map((s) => s.category)).toContain('website_recovered');
  });
  it('Phase 6.1: recovery is only recorded after a previously detected outage, not after a merely inconclusive (blocked) check', () => {
    // reachable: null means "we couldn't tell" (e.g. the last check hit a 403) — it is never a
    // confirmed outage, so a later successful check must not be reported as a "recovery".
    const out = diffSignals({ prevFingerprint: { reachable: null }, current: up(), leadSocials: {} });
    expect(out.map((s) => s.category)).not.toContain('website_recovered');
  });
  it('website_changed: hash differs from last time', () => {
    const out = diffSignals({ prevFingerprint: { reachable: true, contentHash: 'h0' }, current: up({ contentHash: 'h1' }), leadSocials: {} });
    expect(out.map((s) => s.category)).toContain('website_changed');
  });
  it('no website_changed when the hash is unchanged (the common case on every normal re-check)', () => {
    const out = diffSignals({ prevFingerprint: { reachable: true, contentHash: 'h1' }, current: up({ contentHash: 'h1' }), leadSocials: {} });
    expect(out).toEqual([]);
  });
  it('booking_link_added: appears where it previously had not', () => {
    const out = diffSignals({ prevFingerprint: { reachable: true, hasBooking: false }, current: up({ hasBooking: true }), leadSocials: {} });
    expect(out.map((s) => s.category)).toContain('booking_link_added');
  });
  it('does not re-fire booking_link_added once it is already present both times', () => {
    const out = diffSignals({ prevFingerprint: { reachable: true, hasBooking: true }, current: up({ hasBooking: true }), leadSocials: {} });
    expect(out.map((s) => s.category)).not.toContain('booking_link_added');
  });
  it('social_profile_added: only when the lead had none on file AND it is new vs. the monitor fingerprint', () => {
    const current = { reachable: null, contentHash: null, hasBooking: null, instagram: '@acme', facebook: null };
    expect(diffSignals({ prevFingerprint: null, current, leadSocials: {} }).map((s) => s.category)).toContain('social_profile_added');
    expect(diffSignals({ prevFingerprint: null, current, leadSocials: { instagram: '@acme' } })).toEqual([]);
    expect(diffSignals({ prevFingerprint: { instagram: '@acme' }, current, leadSocials: {} })).toEqual([]);
  });
  it('every signal names a category from SIGNAL_CATEGORIES and carries significance/fingerprint', () => {
    const out = diffSignals({ prevFingerprint: { reachable: true, contentHash: 'old', hasBooking: false }, current: up({ hasBooking: true, contentHash: 'new' }), leadSocials: {} });
    for (const s of out) {
      expect(SIGNAL_CATEGORIES).toContain(s.category);
      expect(typeof s.significance).toBe('number');
      expect(typeof s.fingerprint).toBe('string');
    }
  });
});

describe('checkLead', () => {
  it('skips the socials lookup (no Tavily call) unless social_profile_added is a watched signal type', async () => {
    let called = false;
    socialsImpl = async () => { called = true; return { instagram: '@x', facebook: null }; };
    await checkLead({ lead: { web: 'acme.test', socials: {} }, monitor: { fingerprint: null, signalTypes: ['website_down'] } });
    expect(called).toBe(false);
  });
  it('runs the socials lookup when the monitor watches for it', async () => {
    socialsImpl = async () => ({ instagram: '@newacme', facebook: null });
    const { candidates } = await checkLead({ lead: { web: 'acme.test', socials: {} }, monitor: { fingerprint: null, signalTypes: DEFAULT_SIGNAL_TYPES } });
    expect(candidates.map((c) => c.category)).toContain('social_profile_added');
  });
});

describe('nextCheckDelayMs / backoffDelayMs', () => {
  it('daily and weekly map to their real durations', () => {
    expect(nextCheckDelayMs('daily')).toBe(86400000);
    expect(nextCheckDelayMs('weekly')).toBe(7 * 86400000);
  });
  it('an unknown frequency falls back to weekly (never "check immediately forever")', () => {
    expect(nextCheckDelayMs('hourly')).toBe(7 * 86400000);
  });
  it('backoff grows with consecutive failures but is capped at the weekly interval', () => {
    const d1 = backoffDelayMs(1), d2 = backoffDelayMs(2), d3 = backoffDelayMs(10);
    expect(d2).toBeGreaterThan(d1);
    expect(d3).toBeLessThanOrEqual(7 * 86400000);
  });
});

function fakeRepo(overrides = {}) {
  const signals = [];
  const monitors = overrides.monitors || [];
  return {
    monitors,
    signals,
    fetchDueMonitors: vi.fn(async () => monitors),
    claimMonitor: vi.fn(async () => true),
    hasRecentSignal: vi.fn(async ({ leadId, category, fingerprint }) => signals.some((s) => s.leadId === leadId && s.category === category && s.fingerprint === fingerprint)),
    insertSignals: vi.fn(async ({ ownerId, leadId, signals: sigs }) => { for (const s of sigs) signals.push({ ownerId, leadId, ...s }); }),
    markSuccess: vi.fn(async () => {}),
    markFailure: vi.fn(async () => {}),
    ...overrides,
  };
}

describe('runMonitoringBatch', () => {
  const baseMonitor = () => ({
    id: 'm1', ownerId: 'u1', lead: { id: 'lead-1', name: 'Acme', city: 'Metropolis', web: 'acme.test', socials: {} },
    fingerprint: { reachable: true, contentHash: 'old', hasBooking: false }, signalTypes: DEFAULT_SIGNAL_TYPES, minSignificance: 30, cooldownDays: 7, frequency: 'weekly', consecutiveFailures: 0, nextCheckAt: new Date(0),
  });

  it('processes every due monitor and reports counts', async () => {
    fetchImpl = async () => ({ ok: true, text: 'Book an appointment' });
    const repo = fakeRepo({ monitors: [baseMonitor()] });
    const out = await runMonitoringBatch(repo, { now: new Date() });
    expect(out.processed).toBe(1);
    expect(out.succeeded).toBe(1);
    expect(out.failed).toBe(0);
    expect(repo.markSuccess).toHaveBeenCalledTimes(1);
  });

  it('a monitor that fails to claim (already taken by a concurrent run) is skipped entirely', async () => {
    const repo = fakeRepo({ monitors: [baseMonitor()], claimMonitor: vi.fn(async () => false) });
    const out = await runMonitoringBatch(repo, { now: new Date() });
    expect(out.processed).toBe(1);
    expect(out.succeeded).toBe(0);
    expect(out.failed).toBe(0);
    expect(repo.markSuccess).not.toHaveBeenCalled();
  });

  it('drops a candidate signal whose category the monitor does not watch for', async () => {
    fetchImpl = async () => ({ ok: true, text: 'Book an appointment' }); // would trigger booking_link_added
    const m = { ...baseMonitor(), signalTypes: ['website_down'] };
    const repo = fakeRepo({ monitors: [m] });
    const out = await runMonitoringBatch(repo, { now: new Date() });
    expect(out.signalsCreated).toBe(0);
  });

  it('drops a candidate signal below the monitor\'s minimum significance', async () => {
    fetchImpl = async () => ({ ok: false, status: 500, text: '' }); // website_down, significance 60
    const m = { ...baseMonitor(), minSignificance: 90 };
    const repo = fakeRepo({ monitors: [m] });
    const out = await runMonitoringBatch(repo, { now: new Date() });
    expect(out.signalsCreated).toBe(0);
  });

  it('dedup/cooldown: does not re-insert a signal with the same fingerprint already recorded', async () => {
    fetchImpl = async () => ({ ok: false, status: 500, text: '' });
    const m = baseMonitor();
    const repo = fakeRepo({ monitors: [m], hasRecentSignal: vi.fn(async () => true) });
    const out = await runMonitoringBatch(repo, { now: new Date() });
    expect(out.signalsCreated).toBe(0);
    expect(repo.insertSignals).not.toHaveBeenCalled();
  });

  it('a genuine check failure (not "site is down") is retried with backoff, not recorded as a signal', async () => {
    fetchImpl = async () => { throw Object.assign(new Error('bad url'), { blocked: true }); };
    const m = baseMonitor();
    const repo = fakeRepo({ monitors: [m] });
    const out = await runMonitoringBatch(repo, { now: new Date() });
    expect(out.failed).toBe(1);
    expect(out.succeeded).toBe(0);
    expect(repo.markFailure).toHaveBeenCalledTimes(1);
    expect(repo.markFailure.mock.calls[0][0].consecutiveFailures).toBe(1);
  });

  it('a disabled signal type (e.g. social lookups off) never triggers the socials lookup inside a batch run', async () => {
    socialsImpl = vi.fn(async () => ({ instagram: '@x', facebook: null }));
    const m = { ...baseMonitor(), signalTypes: ['website_down', 'website_changed'] };
    const repo = fakeRepo({ monitors: [m] });
    await runMonitoringBatch(repo, { now: new Date() });
    expect(socialsImpl).not.toHaveBeenCalled();
  });

  // Phase 6.1: reliability under partial failure.
  describe('Phase 6.1: partial batch failures', () => {
    it('one monitor failing does not stop the others in the same batch from being processed', async () => {
      const failing = { ...baseMonitor(), id: 'm-fail', lead: { ...baseMonitor().lead, id: 'lead-fail', web: 'bad.test' } };
      const ok = { ...baseMonitor(), id: 'm-ok', lead: { ...baseMonitor().lead, id: 'lead-ok', web: 'good.test' } };
      fetchImpl = async (url) => {
        if (String(url).includes('bad.test')) throw Object.assign(new Error('bad url'), { blocked: true });
        return { ok: true, text: 'fine' };
      };
      const repo = fakeRepo({ monitors: [failing, ok] });
      const out = await runMonitoringBatch(repo, { now: new Date() });
      expect(out.processed).toBe(2);
      expect(out.succeeded).toBe(1);
      expect(out.failed).toBe(1);
      expect(repo.markSuccess).toHaveBeenCalledTimes(1);
      expect(repo.markFailure).toHaveBeenCalledTimes(1);
    });

    it('a failed check never calls markSuccess, so last_success_at can never be advanced by a failed run', async () => {
      fetchImpl = async () => { throw Object.assign(new Error('bad url'), { blocked: true }); };
      const repo = fakeRepo({ monitors: [baseMonitor()] });
      await runMonitoringBatch(repo, { now: new Date() });
      expect(repo.markSuccess).not.toHaveBeenCalled();
    });

    it('a cooldown only suppresses the SAME fingerprint — a genuinely different, materially new condition on the same lead still fires', async () => {
      fetchImpl = async () => ({ ok: true, text: 'Book an appointment now' }); // booking_link_added, fingerprint 'booking'
      const m = { ...baseMonitor(), fingerprint: { reachable: true, contentHash: 'old', hasBooking: false } };
      // hasRecentSignal only reports a duplicate for a DIFFERENT fingerprint than the one about to
      // be detected — i.e. some unrelated earlier signal is within cooldown, but not this one.
      const repo = fakeRepo({ monitors: [m], hasRecentSignal: vi.fn(async ({ fingerprint }) => fingerprint !== 'booking') });
      const out = await runMonitoringBatch(repo, { now: new Date() });
      expect(out.signalsCreated).toBe(1);
      expect(repo.insertSignals).toHaveBeenCalledWith(expect.objectContaining({ signals: [expect.objectContaining({ fingerprint: 'booking' })] }));
    });
  });
});
