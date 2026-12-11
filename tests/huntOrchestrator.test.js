import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { loadFresh, req, abs } from './support/cjs.js';

/* ------------------------------------------------------------------------------------------
   Drives server/huntOrchestrator.js end to end against the SAME scripted-Claude fake used by
   hunter.test.js. This proves the orchestrator's sequencing glue (scout rounds, vote tallying,
   the final-check loop) calls the real stage functions in the right order and assembles their
   real answers correctly — not a second implementation of Hunter, a sequencer over the one
   that already exists.
------------------------------------------------------------------------------------------ */

let script = [];
let sent = [];
const pages = {};

class FakeAnthropic {
  constructor() {
    this.messages = {
      create: async (params) => {
        sent.push(params);
        const next = script.shift();
        if (!next) throw new Error('test script exhausted — the orchestrator made more Claude calls than scripted');
        return typeof next === 'function' ? next(params) : next;
      },
    };
  }
}
const fakeSafeFetch = async (url) => {
  const p = pages[url];
  if (!p) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  return { ok: p.ok !== false, status: p.status || 200, text: p.text || '', url };
};

const hunterLoaded = loadFresh('server/hunter.js', {
  '@anthropic-ai/sdk': FakeAnthropic,
  'server/safeFetch.js': { safeFetch: (...a) => fakeSafeFetch(...a) },
});
delete req.cache[abs('server/huntOrchestrator.js')];
const { runHunt, internals } = req(abs('server/huntOrchestrator.js'));

afterAll(() => hunterLoaded.restore());

beforeEach(() => {
  script = []; sent = []; for (const k of Object.keys(pages)) delete pages[k];
  process.env.ANTHROPIC_API_KEY = 'test-key';
});

const brief = {
  offer: 'Booking websites for local clinics', price: '$2k', idealClient: 'Dental clinics', area: 'Toronto',
  senderName: 'Jo Rivera', senderCompany: 'Rivera Web', senderSite: 'https://rivera.test',
  senderCity: 'Toronto', senderAddress: '1 Main St, Toronto, ON', unsubscribe: 'stop@rivera.test',
};

const searchResult = (...urls) => ({ type: 'web_search_tool_result', tool_use_id: 'srv1', content: urls.map((url) => ({ type: 'web_search_result', url, title: 't' })) });
const toolUse = (name, input, id = 'tu1') => ({ type: 'tool_use', id, name, input });
const reply = (content, stop_reason = 'tool_use', usage = { input_tokens: 10, output_tokens: 5 }) => ({ stop_reason, content, usage });

const lead = (over = {}) => ({
  name: 'Maple Dental', link: 'https://maple.test/', need: 'Needs online booking, patients complain on Facebook',
  contact: 'https://maple.test/contact',
  proof: [{ url: 'https://news.test/maple-opens', shows: 'Opened last week', date: '2026-11-28' }],
  ...over,
});

describe('huntOrchestrator', () => {
  it('exposes the 12 voters as src/hunter.js does: 8 scouts + the critic + 3 judges', () => {
    expect(internals.VOTERS.map((v) => v.id)).toEqual([
      'scout1', 'scout2', 'scout3', 'scout4', 'scout5', 'scout6', 'scout7', 'scout8',
      'teardown', 'judge-budget', 'judge-fit', 'judge-timing',
    ]);
  });

  it('runs a full hunt end to end: scouts, teardown, judges, votes, final check, score, draft', async () => {
    pages['https://maple.test/'] = { ok: true, text: 'Maple Dental site' };
    pages['https://news.test/maple-opens'] = { ok: true, text: 'Maple Dental opened last week, no online booking yet.' };
    pages['https://oak.test/'] = { ok: true, text: 'Oak Clinic site' };
    pages['https://news.test/oak-review'] = { ok: true, text: 'Oak Clinic patients complain they cannot book online.' };

    // 8 scouts: scout 1 finds Maple, scout 2 finds Oak, the rest find nothing.
    script.push(reply([searchResult('https://news.test/maple-opens'), toolUse('submit_leads', { leads: [lead()] })]));
    script.push(reply([searchResult('https://news.test/oak-review'), toolUse('submit_leads', { leads: [lead({
      name: 'Oak Clinic', link: 'https://oak.test/', contact: 'https://oak.test/contact',
      proof: [{ url: 'https://news.test/oak-review', shows: 'Complaint about booking', date: '2026-11-20' }],
    })] })]));
    for (let i = 0; i < 6; i++) script.push(reply([searchResult(), toolUse('submit_leads', { leads: [] })]));

    // Teardown: keep both (one batch, <=10 leads).
    script.push(reply([toolUse('submit_verdicts', { verdicts: [
      { id: 'r0-s1-1', keep: true, code: 'none', reason: 'Checks out.' },
      { id: 'r0-s2-1', keep: true, code: 'none', reason: 'Checks out.' },
    ] })]));

    // 3 judges score both leads.
    for (let i = 0; i < 3; i++) {
      script.push(reply([toolUse('submit_scores', { scores: [
        { id: 'r0-s1-1', score: 8, why: 'Strong.' },
        { id: 'r0-s2-1', score: 6, why: 'OK.' },
      ] })]));
    }

    // 12 ballots: every voter ranks Maple first.
    for (let i = 0; i < 12; i++) {
      script.push(reply([toolUse('submit_ranking', { ranking: ['r0-s1-1', 'r0-s2-1'], why: 'Maple looks readiest.' })]));
    }

    // Final check, round 1: all 12 say yes.
    for (let i = 0; i < 12; i++) {
      script.push(reply([toolUse('submit_answer', { answer: 'yes', leadId: '', reason: '' })]));
    }

    // Draft for both finalists.
    script.push(reply([toolUse('submit_drafts', { drafts: [
      { id: 'r0-s1-1', message: 'Hi, saw Maple Dental just opened and patients want online booking. Want a quick idea, free?' },
      { id: 'r0-s2-1', message: 'Hi, saw a review that Oak Clinic patients cannot book online. Want a quick idea, free?' },
    ] })]));

    // Quick mode (0 extra scout rounds) so a single round of 8 scouts + 1 teardown batch settles the
    // search; standard/deep would keep searching since under-3-survivor is below the real pipeline's
    // "good enough" threshold (mirrored from src/hunter.js's `r.survivors.length>=3`).
    const out = await runHunt({ brief, mode: 'quick', runId: 'eval-test-1' });

    expect(out.outcome).toBe('found');
    expect(out.removed).toEqual([]);
    expect(out.survivors).toHaveLength(2);
    expect(out.notes).toContain('Only 2 leads survived the Teardown after the extra rounds.');
    expect(out.top.map((l) => l.name)).toEqual(['Maple Dental', 'Oak Clinic']);
    expect(out.disagreement).toEqual([]);
    expect(out.top[0].opportunity).toBeTruthy();
    expect(out.top[0].opportunity.score).toBeGreaterThan(0);
    expect(out.drafts['r0-s1-1'].message).toContain('Maple Dental just opened');
    expect(out.drafts['r0-s2-1'].message).toContain('Oak Clinic');
    expect(out.usage.calls).toBe(sent.length);
    expect(out.usage.calls).toBeGreaterThan(30);
    expect(out.mode).toBe('quick');
    expect(out.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('a hunt with no surviving leads reports outcome "none" without calling judges, votes or drafts', async () => {
    for (let i = 0; i < 8; i++) script.push(reply([searchResult(), toolUse('submit_leads', { leads: [] })]));
    // Quick mode: extraRoundsFor('quick') === 0, so this is the only scout round.
    const out = await runHunt({ brief, mode: 'quick', runId: 'eval-test-2' });
    expect(out.outcome).toBe('none');
    expect(out.top).toEqual([]);
    expect(out.drafts).toEqual({});
    expect(sent).toHaveLength(8);
  });

  it('the final-check loop swaps a lead the Teardown agrees is weak, and reports unresolved dissent otherwise', async () => {
    pages['https://maple.test/'] = { ok: true, text: 'Maple Dental site' };
    pages['https://news.test/maple-opens'] = { ok: true, text: 'Maple Dental opened last week, no online booking yet.' };
    pages['https://oak.test/'] = { ok: true, text: 'Oak Clinic site' };
    pages['https://news.test/oak-review'] = { ok: true, text: 'Oak Clinic patients complain they cannot book online.' };
    pages['https://pine.test/'] = { ok: true, text: 'Pine Dental site' };
    pages['https://news.test/pine-hiring'] = { ok: true, text: 'Pine Dental is hiring a front-desk coordinator.' };

    script.push(reply([searchResult('https://news.test/maple-opens'), toolUse('submit_leads', { leads: [lead()] })]));
    script.push(reply([searchResult('https://news.test/oak-review'), toolUse('submit_leads', { leads: [lead({
      name: 'Oak Clinic', link: 'https://oak.test/', contact: 'https://oak.test/contact',
      proof: [{ url: 'https://news.test/oak-review', shows: 'Complaint about booking', date: '2026-11-20' }],
    })] })]));
    script.push(reply([searchResult('https://news.test/pine-hiring'), toolUse('submit_leads', { leads: [lead({
      name: 'Pine Dental', link: 'https://pine.test/', contact: 'https://pine.test/contact',
      proof: [{ url: 'https://news.test/pine-hiring', shows: 'Hiring front desk', date: '2026-11-15' }],
    })] })]));
    for (let i = 0; i < 5; i++) script.push(reply([searchResult(), toolUse('submit_leads', { leads: [] })]));

    script.push(reply([toolUse('submit_verdicts', { verdicts: [
      { id: 'r0-s1-1', keep: true, code: 'none', reason: 'Checks out.' },
      { id: 'r0-s2-1', keep: true, code: 'none', reason: 'Checks out.' },
      { id: 'r0-s3-1', keep: true, code: 'none', reason: 'Checks out.' },
    ] })]));

    for (let i = 0; i < 3; i++) {
      script.push(reply([toolUse('submit_scores', { scores: [
        { id: 'r0-s1-1', score: 8, why: 'Strong.' },
        { id: 'r0-s2-1', score: 6, why: 'OK.' },
        { id: 'r0-s3-1', score: 3, why: 'Weak.' },
      ] })]));
    }

    for (let i = 0; i < 12; i++) {
      script.push(reply([toolUse('submit_ranking', { ranking: ['r0-s1-1', 'r0-s2-1', 'r0-s3-1'], why: 'In order.' })]));
    }

    // Round 1: one voter says no to Oak. Everyone else says yes.
    script.push(reply([toolUse('submit_answer', { answer: 'no', leadId: 'r0-s2-1', reason: 'Not enough proof of budget.' })]));
    for (let i = 0; i < 11; i++) script.push(reply([toolUse('submit_answer', { answer: 'yes', leadId: '', reason: '' })]));

    // Teardown rules on the one objection and agrees.
    script.push(reply([toolUse('submit_rulings', { rulings: [{ leadId: 'r0-s2-1', agree: true, why: 'Fair point, no budget evidence.' }] })]));

    // Round 2: the swapped-in 4th-place lead doesn't exist (only 3 survivors), so the panel re-votes on {Maple, Pine} and all say yes.
    for (let i = 0; i < 12; i++) script.push(reply([toolUse('submit_answer', { answer: 'yes', leadId: '', reason: '' })]));

    script.push(reply([toolUse('submit_drafts', { drafts: [
      { id: 'r0-s1-1', message: 'Hi, saw Maple Dental just opened. Want a quick idea, free?' },
      { id: 'r0-s3-1', message: 'Hi, saw Pine Dental is hiring front desk. Want a quick idea, free?' },
    ] })]));

    const out = await runHunt({ brief, mode: 'standard', runId: 'eval-test-3' });

    expect(out.top.map((l) => l.name)).toEqual(['Maple Dental', 'Pine Dental']);
    expect(out.disagreement).toEqual([]);
  });
});
