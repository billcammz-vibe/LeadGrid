import { describe, it, expect, afterAll, vi } from 'vitest';
import { loadFresh } from './support/cjs.js';

const loaded = loadFresh('server/opportunityScore.js');
const { VERSION, WEIGHTS, scoreOpportunity, scoreFromHunter, internals } = loaded.mod;
afterAll(() => loaded.restore());

const full = (value) => ({ value, confidence: 1 });
const allDims = (overrides = {}) => ({
  businessFit: full(70), verifiedOpportunity: full(70), evidenceQuality: full(70),
  commercialPotential: full(70), timingSignals: full(70), ...overrides,
});

describe('scoreOpportunity — weights', () => {
  it('the five weights sum to exactly 100', () => {
    expect(Object.values(WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
  });

  it('all dimensions at the same confident value score that value (weight normalization)', () => {
    expect(scoreOpportunity(allDims({ businessFit: full(80), verifiedOpportunity: full(80), evidenceQuality: full(80), commercialPotential: full(80), timingSignals: full(80) })).score).toBe(80);
  });

  it('every dimension at full confidence and 0 contributes exactly 0', () => {
    const r = scoreOpportunity(allDims({ businessFit: full(0), verifiedOpportunity: full(0), evidenceQuality: full(0), commercialPotential: full(0), timingSignals: full(0) }));
    expect(r.score).toBe(0);
  });

  it('a single dimension moves the score by roughly its own weight share', () => {
    const base = scoreOpportunity(allDims()).score; // all dims at 70 -> score 70
    const withHigherFit = scoreOpportunity(allDims({ businessFit: full(100) })).score;
    // businessFit is 20/100 of the weight; raising it from 70->100 (+30) should move the total by ~30*0.20=6
    expect(withHigherFit - base).toBeCloseTo(6, 0);
  });
});

describe('scoreOpportunity — missing and low-confidence information', () => {
  it('a dimension with confidence 0 is scored as neutral (50) regardless of its value, in both directions', () => {
    const high = scoreOpportunity(allDims({ verifiedOpportunity: { value: 100, confidence: 0 } }));
    const low = scoreOpportunity(allDims({ verifiedOpportunity: { value: 0, confidence: 0 } }));
    expect(high.score).toBe(low.score); // the value is ignored either way
    expect(high.breakdown.verifiedOpportunity.adjusted).toBe(50);
  });

  it('missing data never produces a maximum score even if every other dimension is maxed out', () => {
    const r = scoreOpportunity({ businessFit: full(100), verifiedOpportunity: full(100), evidenceQuality: full(100), commercialPotential: full(100) }); // timingSignals omitted entirely
    expect(r.score).toBeLessThan(100);
    expect(r.breakdown.timingSignals).toEqual(expect.objectContaining({ value: 50, confidence: 0 }));
  });

  it('omitting every dimension scores exactly 50 (fully neutral) with 0 confidence', () => {
    const r = scoreOpportunity({});
    expect(r.score).toBe(50);
    expect(r.confidence).toBe(0);
  });

  it('low (but nonzero) confidence partially flattens a dimension toward neutral', () => {
    const r = scoreOpportunity(allDims({ verifiedOpportunity: { value: 100, confidence: 0.2 } }));
    expect(r.breakdown.verifiedOpportunity.adjusted).toBeGreaterThan(50);
    expect(r.breakdown.verifiedOpportunity.adjusted).toBeLessThan(100);
  });

  it('a low-confidence overall result notes "limited verified evidence" in the explanation', () => {
    const r = scoreOpportunity({ verifiedOpportunity: { value: 90, confidence: 0.1 } });
    expect(r.confidence).toBeLessThan(0.35);
    expect(r.explanation.toLowerCase()).toContain('limited verified evidence');
  });
});

describe('scoreOpportunity — contradictory evidence (via scoreFromHunter)', () => {
  const lead = (extra = {}) => ({ need: 'needs a booking page', proof: [{ url: 'https://a.test/x', date: '2026-12-01' }], scores: { budget: 7, fit: 8, timing: 6 }, ...extra });

  it('a disputed lead (an unresolved "no" from the final check) scores verifiedOpportunity with lower confidence than an undisputed one', () => {
    const clean = scoreFromHunter(lead());
    const disputed = scoreFromHunter(lead({ disputed: true }));
    expect(disputed.breakdown.verifiedOpportunity.confidence).toBeLessThan(clean.breakdown.verifiedOpportunity.confidence);
    expect(disputed.score).toBeLessThanOrEqual(clean.score);
  });
});

describe('scoreOpportunity — duplicate evidence (via scoreFromHunter)', () => {
  it('citing the same source twice scores no higher than citing it once, and is noted', () => {
    const once = scoreFromHunter({ need: 'x', proof: [{ url: 'https://a.test/page', date: '2026-12-01' }], scores: {} });
    const twice = scoreFromHunter({ need: 'x', proof: [{ url: 'https://a.test/page', date: '2026-12-01' }, { url: 'https://a.test/page?utm_source=x', date: '2026-12-01' }], scores: {} });
    // same host cited twice (one with a tracking param) must not look like two independent sources
    expect(twice.breakdown.evidenceQuality.value).toBe(once.breakdown.evidenceQuality.value);
  });

  it('two genuinely distinct sources score evidence quality higher than one', () => {
    const one = scoreFromHunter({ need: 'x', proof: [{ url: 'https://a.test/x', date: '2026-12-01' }], scores: {} });
    const two = scoreFromHunter({ need: 'x', proof: [{ url: 'https://a.test/x', date: '2026-12-01' }, { url: 'https://b.test/y', date: '2026-12-01' }], scores: {} });
    expect(two.breakdown.evidenceQuality.value).toBeGreaterThan(one.breakdown.evidenceQuality.value);
  });
});

describe('scoreOpportunity — low-quality / unverifiable evidence (via scoreFromHunter)', () => {
  it('no proof at all scores evidence quality low and with low confidence', () => {
    const r = scoreFromHunter({ need: 'x', proof: [], scores: {} });
    expect(r.breakdown.evidenceQuality.value).toBeLessThanOrEqual(30);
    expect(r.breakdown.evidenceQuality.confidence).toBeLessThanOrEqual(0.2);
  });

  it('a proof date that cannot be parsed lowers evidence confidence relative to a dated one', () => {
    const dated = scoreFromHunter({ need: 'x', proof: [{ url: 'https://a.test/x', date: '2026-12-01' }], scores: {} });
    const undated = scoreFromHunter({ need: 'x', proof: [{ url: 'https://a.test/x', date: '' }], scores: {} });
    expect(undated.breakdown.evidenceQuality.confidence).toBeLessThan(dated.breakdown.evidenceQuality.confidence);
  });
});

describe('scoreFromHunter — judge scores map to the right dimensions', () => {
  it('the fit/budget/timing judge scores feed businessFit/commercialPotential/timingSignals respectively, not each other', () => {
    const r = scoreFromHunter({ need: 'a specific fixable problem', proof: [{ url: 'https://a.test/x', date: '2026-12-01' }], scores: { fit: 10, budget: 1, timing: 1 } });
    expect(r.breakdown.businessFit.value).toBe(100);
    expect(r.breakdown.commercialPotential.value).toBe(10);
    expect(r.breakdown.timingSignals.value).toBe(10);
  });

  it('a judge score outside 1-10 is clamped, not trusted verbatim', () => {
    const r = scoreFromHunter({ need: 'x', proof: [], scores: { fit: 999, budget: -5 } });
    expect(r.breakdown.businessFit.value).toBe(100); // clamped to 10 -> *10
    expect(r.breakdown.commercialPotential.value).toBe(10); // clamped to 1 -> *10
  });

  it('every scoreFromHunter result is never preliminary and is tagged with its source and version', () => {
    const r = scoreFromHunter({ need: 'x', proof: [], scores: {} });
    expect(r.preliminary).toBe(false);
    expect(r.source).toBe('hunter');
    expect(r.version).toBe(VERSION);
  });
});

describe('scoreOpportunity — category bands and output shape', () => {
  it.each([[85, 'High'], [70, 'High'], [69, 'Medium'], [40, 'Medium'], [39, 'Low'], [0, 'Low']])('score %i categorizes as %s', (score, category) => {
    const r = scoreOpportunity({ businessFit: full(score), verifiedOpportunity: full(score), evidenceQuality: full(score), commercialPotential: full(score), timingSignals: full(score) });
    expect(r.score).toBe(score);
    expect(r.category).toBe(category);
  });

  it('never allows an out-of-range value or confidence to escape the 0-100 / 0-1 clamps', () => {
    const r = scoreOpportunity({ businessFit: { value: 9999, confidence: 50 }, verifiedOpportunity: { value: -50, confidence: -5 } });
    expect(r.score).toBeGreaterThanOrEqual(0);
    expect(r.score).toBeLessThanOrEqual(100);
    expect(r.confidence).toBeGreaterThanOrEqual(0);
    expect(r.confidence).toBeLessThanOrEqual(1);
  });

  it('returns a breakdown entry for every one of the five dimensions, always', () => {
    const r = scoreOpportunity({});
    expect(Object.keys(r.breakdown).sort()).toEqual(Object.keys(WEIGHTS).sort());
  });
});

describe('internals.proofAgeDays', () => {
  it('parses YYYY-MM-DD and YYYY-MM, and returns null for anything else', () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-11T00:00:00Z'));
    expect(internals.proofAgeDays('2026-12-01')).toBeCloseTo(10, 0);
    expect(internals.proofAgeDays('2026-11')).toBeGreaterThan(10);
    expect(internals.proofAgeDays('')).toBeNull();
    expect(internals.proofAgeDays('not a date')).toBeNull();
    vi.useRealTimers();
  });
});
