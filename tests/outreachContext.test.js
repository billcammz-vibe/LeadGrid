import { describe, it, expect, afterAll } from 'vitest';
import { loadFresh } from './support/cjs.js';

const loaded = loadFresh('server/outreachContext.js');
const { buildOutreachContext, parseHunterNotes, suggestedObjectives, objectiveLabel, hashMessage, OBJECTIVE_KEYS } = loaded.mod;
afterAll(() => loaded.restore());

const lead = (overrides = {}) => ({
  id: 'l1', name: 'Joe\'s Plumbing', cat: 'Plumbing', city: 'Toronto', province: 'ON',
  website: true, web: 'joesplumbing.com', rating: 4.2, review_count: 18,
  site_audit: null, reviews: [], notes: '', opportunity_score: null, opportunity_breakdown: null,
  ...overrides,
});

describe('parseHunterNotes', () => {
  it('parses the exact block addHunterLead() writes', () => {
    const notes = [
      'Client Hunter — 2026-12-01',
      'Need: no online booking, losing calls',
      'Proof:',
      '- https://example.com/review — a 1-star review complains about no booking (2026-11-20)',
      '- https://example.com/site — the site has no booking link (2026-11-21)',
      'Contact route: joe@example.com',
    ].join('\n');
    const parsed = parseHunterNotes(notes);
    expect(parsed.need).toBe('no online booking, losing calls');
    expect(parsed.proof).toHaveLength(2);
    expect(parsed.proof[0]).toEqual({ url: 'https://example.com/review', shows: 'a 1-star review complains about no booking', date: '2026-11-20' });
  });

  it('returns null for an ordinary (non-Hunter) note, never throwing', () => {
    expect(parseHunterNotes('Called them Tuesday, said to call back next week.')).toBeNull();
    expect(parseHunterNotes('')).toBeNull();
    expect(parseHunterNotes(null)).toBeNull();
  });

  it('returns an empty proof array (not a crash) when the Proof: block is missing', () => {
    const parsed = parseHunterNotes('Client Hunter — 2026-12-01\nNeed: something\nContact route: x');
    expect(parsed.need).toBe('something');
    expect(parsed.proof).toEqual([]);
  });
});

describe('buildOutreachContext — evidence tagging', () => {
  it('tags detected/fetched facts as verified', () => {
    const ctx = buildOutreachContext({ lead: lead({ site_audit: { issues: ['slow on mobile'], error: null } }), objective: 'website_redesign' });
    const labels = ctx.verified.map((v) => v.label);
    expect(labels).toContain('Business');
    expect(labels).toContain('Website');
    expect(labels).toContain('Site check found');
    expect(ctx.verified.find((v) => v.label === 'Site check found').detail).toBe('slow on mobile');
  });

  it('tags a freeform CRM note as an interpretation, not verified', () => {
    const ctx = buildOutreachContext({ lead: lead({ notes: 'Seemed interested when I called.' }), objective: 'website_redesign' });
    expect(ctx.interpretations.some((v) => v.label === 'CRM note')).toBe(true);
    expect(ctx.verified.some((v) => v.label === 'CRM note')).toBe(false);
  });

  it('parses a Client-Hunter-sourced note into verified proof citations with source URLs', () => {
    const notes = 'Client Hunter — 2026-12-01\nNeed: no booking link\nProof:\n- https://ex.com/a — shows no booking (2026-11-01)\nContact route: x';
    const ctx = buildOutreachContext({ lead: lead({ notes }), objective: 'booking_capture' });
    const proofItem = ctx.verified.find((v) => v.label === 'Proof source');
    expect(proofItem).toBeTruthy();
    expect(proofItem.sourceUrl).toBe('https://ex.com/a');
    expect(ctx.verified.some((v) => v.label === 'Client Hunter found')).toBe(true);
  });

  it('lists explicit unknowns when there is no independently confirmed problem', () => {
    const ctx = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    expect(ctx.unknown.some((u) => /no independently confirmed/i.test(u))).toBe(true);
  });

  it('never fabricates evidence: a lead with nothing beyond name/website has no review/audit/signal facts', () => {
    const ctx = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    expect(ctx.verified.some((v) => v.label === 'Review signal')).toBe(false);
    expect(ctx.verified.some((v) => v.label === 'Site check found')).toBe(false);
    expect(ctx.signal).toBeNull();
  });

  it('includes the attached monitoring signal as verified evidence when signalId matches', () => {
    const signals = [{ id: 'sig1', category: 'website_down', summary: 'Their site went down', evidence: 'Check failed', source_url: 'https://ex.com', status: 'new' }];
    const ctx = buildOutreachContext({ lead: lead(), signals, objective: 'monitoring_signal', signalId: 'sig1' });
    expect(ctx.signal).toEqual({ id: 'sig1', category: 'website_down', summary: 'Their site went down', evidence: 'Check failed', sourceUrl: 'https://ex.com' });
    expect(ctx.verified.some((v) => v.label === 'Detected change' && v.sourceUrl === 'https://ex.com')).toBe(true);
  });

  it('does not attach a signal belonging to a different id', () => {
    const signals = [{ id: 'other', category: 'website_down', summary: 'x', status: 'new' }];
    const ctx = buildOutreachContext({ lead: lead(), signals, objective: 'website_redesign', signalId: 'sig1' });
    expect(ctx.signal).toBeNull();
  });

  it('surfaces prior sent outreach as both verified-history and a priorOutreach entry', () => {
    const priorDrafts = [{ objective: 'marketing_services', objective_label: null, status: 'sent', sent_at: '2026-11-01T00:00:00Z' }];
    const ctx = buildOutreachContext({ lead: lead(), priorDrafts, objective: 'website_redesign' });
    expect(ctx.priorOutreach).toHaveLength(1);
    expect(ctx.priorOutreach[0].status).toBe('sent');
    expect(ctx.unknown.some((u) => /no previous outreach/i.test(u))).toBe(false);
  });

  it('records contact info separately from evidence/prompt content', () => {
    const ctx = buildOutreachContext({ lead: lead({ email: 'joe@example.com' }), objective: 'website_redesign' });
    expect(ctx.contact).toEqual({ email: 'joe@example.com', web: 'joesplumbing.com' });
    expect(JSON.stringify(ctx.evidence)).not.toContain('joe@example.com');
  });

  it('returns an error object (not a throw) when the lead is missing', () => {
    expect(buildOutreachContext({ lead: null }).error).toBeTruthy();
  });
});

describe('buildOutreachContext — evidence classification (Phase 7.1)', () => {
  it('tags the opportunity score as an internal assessment, never as a verified fact', () => {
    const ctx = buildOutreachContext({
      lead: lead({ opportunity_score: 72, opportunity_breakdown: { category: 'strong', explanation: 'good fit' } }),
      objective: 'website_redesign',
    });
    expect(ctx.assessments.some((v) => v.label === 'LeadGrid internal opportunity assessment')).toBe(true);
    expect(ctx.verified.some((v) => /opportunity/i.test(v.label))).toBe(false);
    expect(ctx.evidence.find((v) => v.label === 'LeadGrid internal opportunity assessment').kind).toBe('assessment');
  });

  it('never classifies an assessment item as verified in the combined evidence list', () => {
    const ctx = buildOutreachContext({ lead: lead({ opportunity_score: 50, opportunity_breakdown: {} }), objective: 'website_redesign' });
    const kinds = new Set(ctx.evidence.map((v) => v.kind));
    expect(kinds.has('assessment')).toBe(true);
    const scoreItem = ctx.evidence.find((v) => /internal opportunity assessment/i.test(v.label));
    expect(scoreItem.kind).not.toBe('verified');
  });

  it('a lead with no opportunity score yet has no assessment items and an explicit unknown', () => {
    const ctx = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    expect(ctx.assessments).toEqual([]);
    expect(ctx.unknown.some((u) => /no unified opportunity score/i.test(u))).toBe(true);
  });

  it('an opportunity score alone does not count as a confirmed problem signal', () => {
    const ctx = buildOutreachContext({ lead: lead({ opportunity_score: 90, opportunity_breakdown: { category: 'strong' } }), objective: 'website_redesign' });
    expect(ctx.unknown.some((u) => /no independently confirmed/i.test(u))).toBe(true);
  });
});

describe('buildOutreachContext — evidenceQuality', () => {
  it('is low for a lead with nothing but a name/website', () => {
    const ctx = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    expect(ctx.evidenceQuality).toBeLessThan(30);
  });
  it('rises with confirmed review complaints, a site audit, Hunter proof, and a monitoring signal', () => {
    const notes = 'Client Hunter — 2026-12-01\nNeed: x\nProof:\n- https://ex.com/a — shows x (2026-11-01)\nContact route: x';
    const signals = [{ id: 'sig1', category: 'website_down', summary: 'down', status: 'new' }];
    const ctx = buildOutreachContext({
      lead: lead({ notes, site_audit: { issues: ['slow'], error: null }, reviews: [{ complaint: true, theme: 'no reply', text: 'x' }] }),
      signals, objective: 'monitoring_signal', signalId: 'sig1',
    });
    expect(ctx.evidenceQuality).toBeGreaterThanOrEqual(70);
  });
});

describe('suggestedObjectives', () => {
  it('ranks keyword-matching objectives first, deterministically', () => {
    const order = suggestedObjectives({ offer: 'We build booking systems and online scheduling for clinics' });
    expect(order[0]).toBe('booking_capture');
  });
  it('falls back to the fixed order when nothing matches', () => {
    const order = suggestedObjectives({ offer: '' });
    expect(order).toEqual(OBJECTIVE_KEYS.filter((k) => k !== 'monitoring_signal' && k !== 'custom'));
  });
  it('never includes monitoring_signal or custom — those are offered separately', () => {
    expect(suggestedObjectives({ offer: 'marketing and ads' })).not.toContain('monitoring_signal');
    expect(suggestedObjectives({ offer: 'marketing and ads' })).not.toContain('custom');
  });
});

describe('objectiveLabel', () => {
  it('uses the user-typed label for a custom objective', () => {
    expect(objectiveLabel('custom', 'Partnership idea')).toBe('Partnership idea');
  });
  it('falls back to a generic label when a custom objective has no text', () => {
    expect(objectiveLabel('custom', '')).toBe('Custom objective');
  });
  it('uses the fixed label for a known objective', () => {
    expect(objectiveLabel('booking_capture')).toBe('Booking or lead-capture improvements');
  });
});

describe('hashMessage', () => {
  it('is deterministic and ignores case/whitespace/punctuation differences', () => {
    expect(hashMessage('Hello,   World!')).toBe(hashMessage('hello world'));
  });
  it('differs for meaningfully different text', () => {
    expect(hashMessage('Hello World')).not.toBe(hashMessage('Goodbye World'));
  });
});
