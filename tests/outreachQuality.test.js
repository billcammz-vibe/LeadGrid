import { describe, it, expect, afterAll } from 'vitest';
import { loadFresh } from './support/cjs.js';

const loaded = loadFresh('server/outreachQuality.js');
const { unsupportedClaims, duplicateWarnings, identicalMessageWarning } = loaded.mod;
afterAll(() => loaded.restore());

describe('unsupportedClaims', () => {
  it('flags an invented prior conversation', () => {
    expect(unsupportedClaims('As we discussed last week, I wanted to follow up.').length).toBeGreaterThan(0);
    expect(unsupportedClaims('Per our call yesterday, here is the proposal.').length).toBeGreaterThan(0);
  });
  it('flags an unsupported competitor claim', () => {
    expect(unsupportedClaims('Your competitors are already beating you online.').length).toBeGreaterThan(0);
  });
  it('flags manufactured urgency', () => {
    expect(unsupportedClaims('Only 3 spots left this month!').length).toBeGreaterThan(0);
    expect(unsupportedClaims('This is a limited time offer.').length).toBeGreaterThan(0);
  });
  it('flags an invented statistic', () => {
    expect(unsupportedClaims('Sites like yours see a 40% increase in bookings.').length).toBeGreaterThan(0);
  });
  it('does not flag an ordinary, evidence-grounded email', () => {
    expect(unsupportedClaims('I noticed your site does not have a booking link. Would a free mockup help?')).toEqual([]);
  });
  // Phase 7.1 item 1: an internal LeadGrid score must never leak into prospect-facing text.
  it('flags a leaked internal opportunity/lead score', () => {
    expect(unsupportedClaims('Your opportunity score is 82/100, so I wanted to reach out.').length).toBeGreaterThan(0);
    expect(unsupportedClaims('We rated you 70/100 on our scale.').length).toBeGreaterThan(0);
  });
  // Phase 7.1 item 4: the model must never assert a legal-compliance guarantee.
  it('flags a fabricated legal-compliance guarantee', () => {
    expect(unsupportedClaims('This message is fully compliant with CASL.').length).toBeGreaterThan(0);
    expect(unsupportedClaims('We are 100% compliant with every email law.').length).toBeGreaterThan(0);
  });
});

describe('duplicateWarnings', () => {
  it('warns when the most recent sent outreach was within the recent-contact window', () => {
    const warnings = duplicateWarnings({ priorOutreach: [{ label: 'Marketing services', status: 'sent', sentAt: new Date().toISOString() }] });
    expect(warnings.length).toBe(1);
    expect(warnings[0]).toMatch(/already contacted this lead/i);
  });
  it('does not warn when the last contact is well outside the window', () => {
    const longAgo = new Date(Date.now() - 40 * 86400000).toISOString();
    expect(duplicateWarnings({ priorOutreach: [{ label: 'x', status: 'sent', sentAt: longAgo }] })).toEqual([]);
  });
  it('does not warn when there is no prior outreach at all', () => {
    expect(duplicateWarnings({ priorOutreach: [] })).toEqual([]);
  });
});

describe('identicalMessageWarning', () => {
  it('warns when the hash matches a previously sent message', () => {
    expect(identicalMessageWarning('abc', ['xyz', 'abc'])).toMatch(/nearly identical/i);
  });
  it('returns null when there is no match or no hash', () => {
    expect(identicalMessageWarning('abc', ['xyz'])).toBeNull();
    expect(identicalMessageWarning(null, ['abc'])).toBeNull();
  });
});
