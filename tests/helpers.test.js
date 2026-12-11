import { describe, it, expect, afterEach } from 'vitest';
import { detectGaps, gapSummary, demandSignal, scoreFor, applyOpportunity, scorePill, opportunityLine, opportunityDims, inferCategory, complaintTheme, MIN_REVIEWS, money, isValued, esc, escAttr, safeHref, safeColor } from '../src/helpers.js';
import { SETTINGS, DEFAULT_GAP_WEIGHTS } from '../src/state.js';

// A business that qualifies as a lead: phone, enough reviews, and complaint reviews attached.
const complaint = (theme = 'no reply') => ({ rating: 1, text: 'x', theme, complaint: true });
const lead = (over = {}) => ({ phone: '416-555-0100', reviewCount: 80, rating: 4.5, status: 'OPERATIONAL', reviews: [complaint()], ...over });

afterEach(() => {
  SETTINGS.gapWeights = { weights: { ...DEFAULT_GAP_WEIGHTS.weights }, unansweredStep: DEFAULT_GAP_WEIGHTS.unansweredStep };
});

describe('complaintTheme — which complaint a review makes', () => {
  it.each([
    ['Nobody ever answers the phone', 'never answered'],
    ['No one picked up after 10 rings', 'never answered'],
    ['I called three times and they never answered', 'never answered'],
    ["Always goes straight to voicemail", 'never answered'],
    ['The line is always busy', 'never answered'],
    ["Couldn't book an appointment online", "couldn't book"],
    ['Impossible to schedule anything', "couldn't book"],
    ['Never got a reply to my email', 'no reply'],
    ['They never replied', 'no reply'],
    ['Completely unresponsive', 'no reply'],
    ['They ghosted me', 'no reply'],
    ['Zero response from the office', 'no reply'],
  ])('%j → %s', (text, theme) => {
    expect(complaintTheme(text)).toBe(theme);
  });

  it('matches the Arabic "ما يردون" (they do not answer) phrasing', () => {
    expect(complaintTheme('ما يردون على الهاتف')).toBe('no reply');
  });

  it.each([
    ['Great service, they answered right away'],
    ['Lovely staff and fast booking'],
    ['5 stars would recommend'],
    [''],
    [null],
    [undefined],
  ])('%j is not a complaint', (text) => {
    expect(complaintTheme(text)).toBeNull();
  });

  it('first matching theme wins when a review makes several', () => {
    expect(complaintTheme("Nobody answers and I couldn't book")).toBe('never answered');
  });
});

describe('detectGaps', () => {
  it('flags an operational business with phone, enough reviews and a complaint', () => {
    const g = detectGaps(lead());
    expect(g).toHaveLength(1);
    expect(g[0].type).toBe('unanswered');
    expect(g[0].tag).toBe('1 review: no reply');
  });

  it('requires a phone number', () => {
    expect(detectGaps(lead({ phone: '' }))).toEqual([]);
    expect(detectGaps(lead({ phone: null }))).toEqual([]);
    expect(detectGaps(lead({ phone: undefined }))).toEqual([]);
  });

  it(`requires at least ${MIN_REVIEWS} reviews (boundary is inclusive)`, () => {
    expect(detectGaps(lead({ reviewCount: MIN_REVIEWS - 1 }))).toEqual([]);
    expect(detectGaps(lead({ reviewCount: MIN_REVIEWS }))).toHaveLength(1);
  });

  it('zero / null / missing review counts never qualify', () => {
    for (const reviewCount of [0, null, undefined]) expect(detectGaps(lead({ reviewCount }))).toEqual([]);
  });

  it('requires an actual complaint review', () => {
    expect(detectGaps(lead({ reviews: [] }))).toEqual([]);
    expect(detectGaps(lead({ reviews: null }))).toEqual([]);
    expect(detectGaps(lead({ reviews: undefined }))).toEqual([]);
    expect(detectGaps(lead({ reviews: [{ rating: 5, text: 'great', complaint: false }] }))).toEqual([]);
  });

  it('ignores null/empty entries in the reviews array instead of throwing', () => {
    expect(() => detectGaps(lead({ reviews: [null, undefined, complaint()] }))).not.toThrow();
    expect(detectGaps(lead({ reviews: [null, undefined, complaint()] }))).toHaveLength(1);
  });

  it.each(['CLOSED_PERMANENTLY', 'CLOSED_TEMPORARILY', 'SOMETHING_ELSE'])('closed / non-operational status %s is never a lead', (status) => {
    expect(detectGaps(lead({ status }))).toEqual([]);
  });

  it('a missing status is treated as operational', () => {
    expect(detectGaps(lead({ status: undefined }))).toHaveLength(1);
  });

  it('survives a completely empty business object', () => {
    expect(detectGaps({})).toEqual([]);
  });

  it('severity starts at the base weight and grows by the step per extra complaint, capped at 1', () => {
    const sev = (n) => detectGaps(lead({ reviews: Array.from({ length: n }, () => complaint()) }))[0].sev;
    expect(sev(1)).toBeCloseTo(0.6);
    expect(sev(2)).toBeCloseTo(0.75);
    expect(sev(3)).toBeCloseTo(0.9);
    expect(sev(4)).toBe(1);
    expect(sev(20)).toBe(1);
  });

  it('uses the configured weights (Settings), not hard-coded numbers', () => {
    SETTINGS.gapWeights = { weights: { ...DEFAULT_GAP_WEIGHTS.weights, unanswered: 0.3 }, unansweredStep: 0.1 };
    const g = detectGaps(lead({ reviews: [complaint(), complaint()] }))[0];
    expect(g.sev).toBeCloseTo(0.4);
  });

  it('pluralises the tag and lists at most two distinct themes', () => {
    const g = detectGaps(lead({ reviews: [complaint('never answered'), complaint('never answered'), complaint("couldn't book"), complaint('no reply')] }))[0];
    expect(g.tag).toBe("4 reviews: never answered, couldn't book");
  });

  it('falls back to "no reply" when the complaint reviews carry no theme', () => {
    const g = detectGaps(lead({ reviews: [{ complaint: true }] }))[0];
    expect(g.tag).toBe('1 review: no reply');
  });
});

describe('demandSignal', () => {
  it('is bounded between 0.15 and 1', () => {
    expect(demandSignal({ rating: 0, reviewCount: 0 })).toBeGreaterThanOrEqual(0.15);
    expect(demandSignal({ rating: 5, reviewCount: 1e9 })).toBeCloseTo(1, 10);
    expect(demandSignal({ rating: 99, reviewCount: 1e9 })).toBeLessThanOrEqual(1);
  });

  it('zero reviews: volume contributes nothing, only the rating does', () => {
    // 0.15 + 0.85 * (0.45 * rq + 0)
    expect(demandSignal({ rating: 4.8, reviewCount: 0 })).toBeCloseTo(0.15 + 0.85 * 0.45);
    expect(demandSignal({ reviewCount: 0 })).toBeCloseTo(0.15 + 0.85 * 0.45 * 0.55);
  });

  it('a null / missing / zero rating is neutral (0.55), not a penalty', () => {
    const neutral = demandSignal({ reviewCount: 100 });
    expect(demandSignal({ rating: null, reviewCount: 100 })).toBe(neutral);
    expect(demandSignal({ rating: 0, reviewCount: 100 })).toBe(neutral);
    expect(demandSignal({ rating: undefined, reviewCount: 100 })).toBe(neutral);
  });

  it('missing reviewCount behaves like zero', () => {
    expect(demandSignal({ rating: 4 })).toBe(demandSignal({ rating: 4, reviewCount: 0 }));
    expect(demandSignal({ rating: 4, reviewCount: null })).toBe(demandSignal({ rating: 4, reviewCount: 0 }));
  });

  it('rises with rating and with review volume', () => {
    expect(demandSignal({ rating: 4.5, reviewCount: 100 })).toBeGreaterThan(demandSignal({ rating: 3, reviewCount: 100 }));
    expect(demandSignal({ rating: 4, reviewCount: 500 })).toBeGreaterThan(demandSignal({ rating: 4, reviewCount: 20 }));
  });

  it('volume saturates around 160 reviews', () => {
    const a = demandSignal({ rating: 4, reviewCount: 160 });
    const b = demandSignal({ rating: 4, reviewCount: 100000 });
    expect(b).toBeCloseTo(a, 1);
    expect(b).toBeGreaterThanOrEqual(a);
  });

  it('rating is capped at 4.8 (a 5.0 is no better than a 4.8)', () => {
    expect(demandSignal({ rating: 5, reviewCount: 50 })).toBe(demandSignal({ rating: 4.8, reviewCount: 50 }));
  });
});

describe('scoreFor', () => {
  it('is 0 when nothing is flagged', () => {
    expect(scoreFor({ gaps: [] })).toBe(0);
    expect(scoreFor({ phone: '', reviewCount: 10, reviews: [] })).toBe(0);
    expect(scoreFor({})).toBe(0);
  });

  it('is severity × demand, rounded, for a flagged business', () => {
    const b = lead({ gaps: [{ type: 'unanswered', sev: 0.6 }] });
    expect(scoreFor(b)).toBe(Math.round(100 * 0.6 * demandSignal(b)));
  });

  it('derives gaps itself when none are precomputed', () => {
    const b = lead();
    expect(scoreFor(b)).toBe(scoreFor({ ...b, gaps: detectGaps(b) }));
    expect(scoreFor(b)).toBeGreaterThan(0);
  });

  it('adds severities across gaps but caps the total at 1', () => {
    const b = { rating: 4.8, reviewCount: 1000 };
    const one = scoreFor({ ...b, gaps: [{ sev: 1 }] });
    const many = scoreFor({ ...b, gaps: [{ sev: 0.9 }, { sev: 0.9 }, { sev: 0.9 }] });
    expect(many).toBe(one);
  });

  it('is clamped to 1..100 and a flagged lead is never 0', () => {
    expect(scoreFor({ gaps: [{ sev: 0.01 }], rating: 1, reviewCount: 0 })).toBeGreaterThanOrEqual(1);
    expect(scoreFor({ gaps: [{ sev: 5 }], rating: 5, reviewCount: 1e9 })).toBeLessThanOrEqual(100);
  });

  it('a busier, better-rated business outranks a thin one with the same gap', () => {
    const gaps = [{ sev: 0.6 }];
    expect(scoreFor({ gaps, rating: 4.7, reviewCount: 400 })).toBeGreaterThan(scoreFor({ gaps, rating: 3.2, reviewCount: 55 }));
  });

  it('handles a null rating and zero reviews without NaN', () => {
    const s = scoreFor({ gaps: [{ sev: 0.6 }], rating: null, reviewCount: 0 });
    expect(Number.isInteger(s)).toBe(true);
  });
});

describe('applyOpportunity', () => {
  it('sets opportunityScore and opportunity without touching the legacy score', () => {
    const b = lead({ gaps: [{ type: 'unanswered', sev: 0.6 }], score: 42 });
    applyOpportunity(b);
    expect(b.score).toBe(42); // untouched — legacy field preserved exactly
    expect(typeof b.opportunityScore).toBe('number');
    expect(b.opportunity).toMatchObject({ source: 'finder', preliminary: true });
  });

  it('is preliminary and names what Finder cannot verify (fit, timing)', () => {
    const b = lead({ gaps: [] });
    applyOpportunity(b);
    expect(b.opportunity.preliminary).toBe(true);
    expect(b.opportunity.breakdown.businessFit.confidence).toBe(0);
    expect(b.opportunity.breakdown.timingSignals.confidence).toBe(0);
  });
});

describe('scorePill / opportunityLine / opportunityDims', () => {
  it('scorePill includes an optional title attribute, escaped', () => {
    expect(scorePill(80)).not.toContain('title=');
    expect(scorePill(80, 'He said "hi"')).toContain('title="He said &quot;hi&quot;"');
  });

  it('opportunityLine is empty for no breakdown, and names the category + preliminary flag otherwise', () => {
    expect(opportunityLine(null)).toBe('');
    const b = lead({ gaps: [{ type: 'unanswered', sev: 0.6 }] });
    applyOpportunity(b);
    const line = opportunityLine(b.opportunity);
    expect(line).toContain(b.opportunity.category);
    expect(line).toContain('preliminary');
  });

  it('opportunityDims lists all five dimensions with human labels', () => {
    const b = lead({ gaps: [{ type: 'unanswered', sev: 0.6 }] });
    applyOpportunity(b);
    const dims = opportunityDims(b.opportunity);
    for (const label of ['Fit', 'Opportunity', 'Evidence', 'Commercial', 'Timing']) expect(dims).toContain(label);
  });
});

describe('gapSummary', () => {
  it('joins gap tags, rating and review count', () => {
    expect(gapSummary({ gaps: [{ tag: '2 reviews: no reply' }], rating: 4.6, reviewCount: 82 })).toBe('2 reviews: no reply · 4.6★ · 82 reviews');
  });

  it('lists every gap tag in order', () => {
    expect(gapSummary({ gaps: [{ tag: 'A' }, { tag: 'B' }], rating: 4, reviewCount: 5 })).toBe('A · B · 4★ · 5 reviews');
  });

  it('omits a missing / zero rating', () => {
    expect(gapSummary({ gaps: [{ tag: 'A' }], rating: null, reviewCount: 9 })).toBe('A · 9 reviews');
    expect(gapSummary({ gaps: [{ tag: 'A' }], rating: 0, reviewCount: 9 })).toBe('A · 9 reviews');
  });

  it('says "0 reviews" for zero / null / missing counts', () => {
    for (const reviewCount of [0, null, undefined]) expect(gapSummary({ gaps: [{ tag: 'A' }], rating: 4, reviewCount })).toBe('A · 4★ · 0 reviews');
  });

  it('derives the gaps when none are attached, and works with none at all', () => {
    expect(gapSummary(lead({ reviewCount: 80, rating: 4.5 }))).toBe('1 review: no reply · 4.5★ · 80 reviews');
    expect(gapSummary({})).toBe('0 reviews');
  });
});

describe('inferCategory (Google place types → category)', () => {
  it.each([
    [['hvac_contractor'], 'HVAC'],
    [['heating_contractor'], 'HVAC'],
    [['plumber'], 'Plumbing'],
    [['restaurant', 'food'], 'Restaurant'],
    [['cafe'], 'Restaurant'],
    [['bakery'], 'Restaurant'],
    [['meal_takeaway'], 'Restaurant'],
    [['car_repair'], 'Auto Repair'],
    [['car_wash'], 'Auto Repair'],
    [['dentist'], 'Dental'],
    [['doctor'], 'Medical'],
    [['physiotherapist'], 'Medical'],
    [['veterinary_care'], 'Veterinary'],
    [['hair_care'], 'Hair & Beauty'],
    [['barber_shop'], 'Hair & Beauty'],
    [['beauty_salon'], 'Hair & Beauty'],
    [['spa'], 'Spa'],
    [['massage'], 'Spa'],
    [['electrician'], 'Electrical'],
    [['real_estate_agency'], 'Real Estate'],
    [['lawyer'], 'Legal'],
    [['landscaper'], 'Landscaping'],
    [['gym'], 'Fitness'],
    [['fitness_center'], 'Fitness'],
    [['pet_grooming'], 'Pet Grooming'],
    [['nail_salon'], 'Nail Salon'],
  ])('%j → %s', (types, cat) => {
    expect(inferCategory(types)).toBe(cat);
  });

  it.each([[null], [undefined], [[]], [['point_of_interest', 'establishment']]])('%j → Other', (types) => {
    expect(inferCategory(types)).toBe('Other');
  });

  it('is decided by rule order when a place has several types (first matching rule wins)', () => {
    expect(inferCategory(['dentist', 'doctor', 'health'])).toBe('Dental'); // "dent" is checked before "doctor"
    expect(inferCategory(['hair_care', 'beauty_salon'])).toBe('Hair & Beauty');
    expect(inferCategory(['restaurant', 'bar'])).toBe('Restaurant');
  });

  it('"bar" only counts as a bar at a word end — a barber is not a restaurant', () => {
    expect(inferCategory(['barber_shop'])).toBe('Hair & Beauty');
    expect(inferCategory(['bar'])).toBe('Restaurant');
  });

  it('a place tagged both beauty_salon and nail_salon is a "Nail Salon"; real hair types still win', () => {
    expect(inferCategory(['beauty_salon', 'nail_salon'])).toBe('Nail Salon');
    expect(inferCategory(['hair_care', 'nail_salon'])).toBe('Hair & Beauty');
    expect(inferCategory(['nail_salon'])).toBe('Nail Salon');
  });
});

describe('small formatting / safety helpers the logic above feeds', () => {
  it('money(): null-safe, a real zero is $0', () => {
    expect(money(null)).toBe('—');
    expect(money('')).toBe('—');
    expect(money(true)).toBe('—');
    expect(money(NaN)).toBe('—');
    expect(money(0)).toBe('$0');
    expect(money('2500')).toBe('$2,500');
  });

  it('isValued(): 0 counts as valued, null/blank does not', () => {
    expect(isValued({ value: 0 })).toBe(true);
    expect(isValued({ value: null })).toBe(false);
    expect(isValued({ value: '' })).toBe(false);
    expect(isValued(null)).toBeFalsy();
  });

  it('esc / escAttr neutralise markup and quotes', () => {
    expect(esc(`<img src=x onerror="a('b')">&`)).toBe('&lt;img src=x onerror="a(&#39;b&#39;)"&gt;&amp;');
    expect(escAttr('a"b')).toBe('a&quot;b');
    expect(esc(null)).toBe('');
  });

  it('safeHref allows only http(s); safeColor only #hex', () => {
    expect(safeHref('https://a.test')).toBe('https://a.test');
    expect(safeHref('javascript:alert(1)')).toBe('');
    expect(safeHref('data:text/html,x')).toBe('');
    expect(safeColor('#ff0000')).toBe('#ff0000');
    expect(safeColor('red;background:url(x)')).toBe('#7C8AA0');
  });
});
