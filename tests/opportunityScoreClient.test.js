import { describe, it, expect } from 'vitest';
import { scoreOpportunity, scoreFromFinder, WEIGHTS, VERSION } from '../src/opportunityScore.js';

describe('src/opportunityScore.js mirrors server/opportunityScore.js', () => {
  it('has the same weights, summing to 100', () => {
    expect(Object.values(WEIGHTS).reduce((a, b) => a + b, 0)).toBe(100);
    expect(WEIGHTS).toEqual({ verifiedOpportunity: 25, businessFit: 20, evidenceQuality: 20, commercialPotential: 20, timingSignals: 15 });
  });

  it('scoreOpportunity behaves identically for a representative case', () => {
    const r = scoreOpportunity({ businessFit: { value: 80, confidence: 1 }, verifiedOpportunity: { value: 80, confidence: 1 }, evidenceQuality: { value: 80, confidence: 1 }, commercialPotential: { value: 80, confidence: 1 }, timingSignals: { value: 80, confidence: 1 } });
    expect(r.score).toBe(80);
    expect(r.category).toBe('High');
  });
});

describe('scoreFromFinder', () => {
  const lead = (extra = {}) => ({ gaps: [{ type: 'unanswered', tag: 'no reply', sev: 0.6 }], reviewCount: 80, rating: 4.2, demandSignal: 0.7, ...extra });

  it('is always preliminary, sourced as "finder", and versioned', () => {
    const r = scoreFromFinder(lead());
    expect(r.preliminary).toBe(true);
    expect(r.source).toBe('finder');
    expect(r.version).toBe(VERSION);
    expect(r.explanation).toContain('Preliminary');
  });

  it('businessFit and timingSignals are always reported with zero confidence (Finder has no ICP or freshness signal)', () => {
    const r = scoreFromFinder(lead());
    expect(r.breakdown.businessFit.confidence).toBe(0);
    expect(r.breakdown.timingSignals.confidence).toBe(0);
  });

  it('a lead with no detected gap scores low verifiedOpportunity but is not penalized to zero confidence', () => {
    const withGap = scoreFromFinder(lead());
    const withoutGap = scoreFromFinder(lead({ gaps: [] }));
    expect(withoutGap.breakdown.verifiedOpportunity.value).toBe(0);
    expect(withoutGap.breakdown.verifiedOpportunity.confidence).toBeGreaterThan(0);
    expect(withoutGap.score).toBeLessThan(withGap.score);
  });

  it('missing reviewCount/demandSignal are treated as neutral, not as a bonus or a penalty', () => {
    const r = scoreFromFinder({ gaps: [] });
    expect(r.breakdown.commercialPotential.value).toBe(50); // demandSignal defaults to 0.5
    expect(r.breakdown.evidenceQuality.value).toBeGreaterThanOrEqual(20); // reviewCount 0 -> the floor, not negative
  });

  it('more reviews score higher evidence quality than fewer, all else equal', () => {
    const few = scoreFromFinder(lead({ reviewCount: 5 }));
    const many = scoreFromFinder(lead({ reviewCount: 200 }));
    expect(many.breakdown.evidenceQuality.value).toBeGreaterThan(few.breakdown.evidenceQuality.value);
  });
});
