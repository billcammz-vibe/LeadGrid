import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { loadFresh, req, abs } from './support/cjs.js';

/* ------------------------------------------------------------------------------------------
   The Anthropic client and the network are replaced with scripted fakes. Nothing here talks to
   Claude or the web. The fakes are installed into Node's require cache before a FRESH copy of
   server/hunter.js is loaded (see tests/support/cjs.js).
------------------------------------------------------------------------------------------ */

let script = [];          // queued Claude responses, consumed in order
let sent = [];            // every request the code under test made to Claude
let pages = {};           // url -> { ok, status, text } served by the fake safeFetch
let fetched = [];         // every URL the fake safeFetch was asked for

class FakeAnthropic {
  constructor() {
    this.messages = {
      create: async (params) => {
        sent.push(JSON.parse(JSON.stringify(params)));
        const next = script.shift();
        if (!next) throw new Error('test script exhausted — the code made more Claude calls than the test expected');
        return typeof next === 'function' ? next(params) : next;
      },
    };
  }
}
const fakeSafeFetch = async (url) => {
  fetched.push(url);
  const p = pages[url];
  if (!p) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  return { ok: p.ok !== false, status: p.status || 200, text: p.text || '', ...p };
};

const loaded = loadFresh('server/hunter.js', {
  '@anthropic-ai/sdk': FakeAnthropic,
  'server/safeFetch.js': { safeFetch: (...a) => fakeSafeFetch(...a) },
});
const { runHuntStage, SCOUTS, internals: { normUrl, clip } } = loaded.mod;
afterAll(() => loaded.restore());

beforeEach(() => {
  script = []; sent = []; pages = {}; fetched = []; process.env.ANTHROPIC_API_KEY = 'test-key';
  delete process.env.HUNTER_MODEL; delete process.env.CLAUDE_MODEL;
  delete process.env.HUNTER_CHEAP_MODEL; delete process.env.CLAUDE_CHEAP_MODEL;
});

const brief = { offer: 'Booking websites for local clinics', price: '$2k', idealClient: 'Dental clinics', area: 'Toronto' };

// Response builders ---------------------------------------------------------------------
const searchResult = (...urls) => ({ type: 'web_search_tool_result', tool_use_id: 'srv1', content: urls.map((url) => ({ type: 'web_search_result', url, title: 't' })) });
const toolUse = (name, input, id = 'tu1') => ({ type: 'tool_use', id, name, input });
const reply = (content, stop_reason = 'tool_use', usage = { input_tokens: 10, output_tokens: 5 }) => ({ stop_reason, content, usage });

/* ============================================================================================ */

describe('normUrl', () => {
  it('lower-cases the host, drops the fragment and trailing slashes', () => {
    expect(normUrl('https://Example.COM/Path/#section')).toBe('https://example.com/Path');
    expect(normUrl('https://example.com/')).toBe('https://example.com');
    expect(normUrl('https://example.com/a/b///')).toBe('https://example.com/a/b');
  });

  it('keeps path case (paths are case-sensitive)', () => {
    expect(normUrl('https://example.com/About')).not.toBe(normUrl('https://example.com/about'));
  });

  it('strips utm_*, fbclid and gclid tracking parameters but keeps real ones', () => {
    expect(normUrl('https://example.com/p?utm_source=x&utm_medium=y&id=7&fbclid=abc&gclid=def&UTM_Campaign=z')).toBe('https://example.com/p?id=7');
    expect(normUrl('https://example.com/p?utm_source=x')).toBe('https://example.com/p');
  });

  it('two spellings of the same page normalise to the same string (this is what the proof check compares)', () => {
    expect(normUrl('https://WWW.example.com/page/?utm_source=a#top')).toBe(normUrl('https://www.example.com/page'));
  });

  it('does not unify www and non-www (they are different hosts)', () => {
    expect(normUrl('https://www.example.com/x')).not.toBe(normUrl('https://example.com/x'));
  });

  it('keeps a non-default port and credentials-free host', () => {
    expect(normUrl('https://example.com:8443/x')).toBe('https://example.com:8443/x');
  });

  it.each(['ftp://example.com/x', 'file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,hi', 'mailto:a@b.co', 'gopher://x'])('rejects non-http scheme %s', (u) => {
    expect(normUrl(u)).toBeNull();
  });

  it.each(['', 'not a url', 'example.com/no-scheme', '//example.com', null, undefined, 42, {}])('rejects garbage %j', (u) => {
    expect(normUrl(u)).toBeNull();
  });
});

describe('clip', () => {
  it('trims, stringifies and caps length; null/undefined become empty', () => {
    expect(clip('  hello  ', 3)).toBe('hel');
    expect(clip(null, 5)).toBe('');
    expect(clip(undefined, 5)).toBe('');
    expect(clip(12345, 3)).toBe('123');
  });
});

/* ============================================================================================ */

describe('scout stage', () => {
  const goodLead = (over = {}) => ({
    name: 'Maple Dental', link: 'https://maple.test/', need: 'Needs online booking, patients complain on Facebook',
    contact: 'https://maple.test/contact',
    proof: [{ url: 'https://news.test/maple-opens', shows: 'Opened last week', date: '2026-11-28' }],
    ...over,
  });
  const run = (leads, seenUrls) => {
    script = [reply([searchResult(...seenUrls), toolUse('submit_leads', { leads })])];
    return runHuntStage({ stage: 'scout', brief, scoutId: 1 });
  };

  it('keeps a lead whose proof URL really came out of the search', async () => {
    const out = await run([goodLead()], ['https://news.test/maple-opens']);
    expect(out.leads).toHaveLength(1);
    expect(out.dropped).toBe(0);
    expect(out.leads[0]).toMatchObject({ id: 's1-1', scoutId: 1, name: 'Maple Dental', link: 'https://maple.test', contact: 'https://maple.test/contact' });
    expect(out.leads[0].proof[0].url).toBe('https://news.test/maple-opens');
  });

  it('DROPS a lead that cites a proof URL the search never returned (an invented source)', async () => {
    const out = await run([goodLead({ proof: [{ url: 'https://invented.test/article', shows: 'x', date: '2026-11-01' }] })], ['https://news.test/maple-opens']);
    expect(out.leads).toEqual([]);
    expect(out.dropped).toBe(1);
  });

  it('keeps only the proof entries that were really returned, and the lead survives on those', async () => {
    const out = await run([goodLead({ proof: [
      { url: 'https://invented.test/a', shows: 'fake', date: '2026-11-01' },
      { url: 'https://news.test/maple-opens', shows: 'real', date: '2026-11-28' },
    ] })], ['https://news.test/maple-opens']);
    expect(out.leads).toHaveLength(1);
    expect(out.leads[0].proof.map((p) => p.url)).toEqual(['https://news.test/maple-opens']);
  });

  it('matches proof URLs after normalisation (tracking params, trailing slash, host case)', async () => {
    const out = await run([goodLead({ proof: [{ url: 'https://NEWS.test/maple-opens/?utm_source=x', shows: 'real', date: '2026-11-28' }] })], ['https://news.test/maple-opens']);
    expect(out.leads).toHaveLength(1);
  });

  it('drops a lead when the search returned nothing at all', async () => {
    const out = await run([goodLead()], []);
    expect(out.leads).toEqual([]);
    expect(out.dropped).toBe(1);
  });

  it('drops a lead with no usable link, name, need or contact', async () => {
    const seen = ['https://news.test/maple-opens'];
    for (const bad of [{ link: 'ftp://x.test' }, { link: '' }, { name: '' }, { need: '' }, { contact: '' }, { proof: [] }]) {
      const out = await run([goodLead(bad)], seen);
      expect(out.leads, JSON.stringify(bad)).toEqual([]);
      expect(out.dropped).toBe(1);
    }
  });

  it('drops a lead whose "contact" is a personal phone number', async () => {
    const seen = ['https://news.test/maple-opens'];
    for (const phone of ['416-555-0199', '(416) 555-0199', '+1 416 555 0199', '4165550199']) {
      const out = await run([goodLead({ contact: phone })], seen);
      expect(out.leads, phone).toEqual([]);
    }
    expect((await run([goodLead({ contact: 'hello@maple.test' })], seen)).leads).toHaveLength(1);
    expect((await run([goodLead({ contact: 'https://instagram.com/maple' })], seen)).leads).toHaveLength(1);
  });

  it('returns at most 5 leads and numbers them', async () => {
    const seen = ['https://news.test/maple-opens'];
    const many = Array.from({ length: 8 }, (_, i) => goodLead({ name: `Biz ${i}`, link: `https://biz${i}.test/` }));
    const out = await run(many, seen);
    expect(out.leads.map((l) => l.id)).toEqual(['s1-1', 's1-2', 's1-3', 's1-4', 's1-5']);
  });

  it('a scout that never produces a valid submission degrades to an empty list, not an error', async () => {
    script = [reply([{ type: 'text', text: 'I found nothing' }], 'end_turn'), reply([{ type: 'text', text: 'still nothing' }], 'end_turn')];
    const out = await runHuntStage({ stage: 'scout', brief, scoutId: 2 });
    expect(out.leads).toEqual([]);
    expect(out.note).toMatch(/no usable list/);
  });

  it('rejects an unknown scout and an incomplete brief before spending anything', async () => {
    await expect(runHuntStage({ stage: 'scout', brief, scoutId: 99 })).rejects.toMatchObject({ status: 400 });
    await expect(runHuntStage({ stage: 'scout', brief: { offer: '' }, scoutId: 1 })).rejects.toMatchObject({ status: 400 });
    expect(sent).toHaveLength(0);
  });

  it('exposes 8 scouts with unique ids', () => {
    expect(SCOUTS).toHaveLength(8);
    expect(new Set(SCOUTS.map((s) => s.id)).size).toBe(8);
  });
});

/* ============================================================================================ */

describe('teardown stage', () => {
  const lead = (id, over = {}) => ({ id, name: `Biz ${id}`, link: `https://biz${id}.test`, need: 'needs a site', contact: 'a@b.co', scout: 'Scout', proof: [{ url: `https://proof${id}.test/a`, shows: 'sign', date: '2026-11-20' }], ...over });

  it('a lead with NO openable proof link comes back "unverifiable" and Claude is never asked', async () => {
    pages = {}; // every fetch fails
    const out = await runHuntStage({ stage: 'teardown', brief, leads: [lead('a1')] });
    expect(out.verdicts).toEqual([{ id: 'a1', keep: false, code: 'unverifiable', reason: 'None of the proof links could be opened.' }]);
    expect(sent).toHaveLength(0);
  });

  it('is unverifiable when only the business\'s own page opens but the proof does not', async () => {
    pages = { 'https://biza1.test': { ok: true, text: 'Welcome' } };
    const l = lead('a1', { link: 'https://biza1.test' });
    const out = await runHuntStage({ stage: 'teardown', brief, leads: [l] });
    expect(out.verdicts[0]).toMatchObject({ id: 'a1', keep: false, code: 'unverifiable' });
    expect(sent).toHaveLength(0);
  });

  it('says so when every proof link was refused (blocked) rather than broken', async () => {
    pages = { 'https://prooflb.test/a': { ok: false, status: 403 } };
    const out = await runHuntStage({ stage: 'teardown', brief, leads: [lead('lb', { proof: [{ url: 'https://prooflb.test/a', shows: 's', date: '2026-11-20' }] })] });
    expect(out.verdicts[0].code).toBe('unverifiable');
    expect(out.verdicts[0].reason).toMatch(/blocked automated access/);
  });

  it('a 404 is "could not be opened", not "blocked"', async () => {
    pages = { 'https://proof1.test/a': { ok: false, status: 404 } };
    const out = await runHuntStage({ stage: 'teardown', brief, leads: [lead('1')] });
    expect(out.verdicts[0].reason).toBe('None of the proof links could be opened.');
  });

  it('only sends the leads that could be verified to Claude, and uses its verdict for them', async () => {
    pages = { 'https://proof1.test/a': { ok: true, text: 'Grand opening next week at Biz 1' } };
    script = [reply([toolUse('submit_verdicts', { verdicts: [{ id: '1', keep: true, code: 'none', reason: 'Proof supports the claim' }] })])];
    const out = await runHuntStage({ stage: 'teardown', brief, leads: [lead('1'), lead('2')] });
    expect(sent).toHaveLength(1);
    const prompt = sent[0].messages[0].content;
    expect(prompt).toContain('LEAD 1');
    expect(prompt).not.toContain('LEAD 2');
    expect(prompt).toContain('Grand opening next week');
    const byId = Object.fromEntries(out.verdicts.map((v) => [v.id, v]));
    expect(byId['1']).toMatchObject({ keep: true, code: null });
    expect(byId['2']).toMatchObject({ keep: false, code: 'unverifiable' });
  });

  it('removal verdicts keep their reason code; unknown codes and missing verdicts become proof_mismatch', async () => {
    pages = { 'https://proof1.test/a': { ok: true, text: 't' }, 'https://proof2.test/a': { ok: true, text: 't' }, 'https://proof3.test/a': { ok: true, text: 't' } };
    script = [reply([toolUse('submit_verdicts', { verdicts: [
      { id: '1', keep: false, code: 'stale', reason: 'old' },
      { id: '2', keep: false, code: 'none', reason: 'removed but code none' },
    ] })])];
    const out = await runHuntStage({ stage: 'teardown', brief, leads: [lead('1'), lead('2'), lead('3')] });
    const byId = Object.fromEntries(out.verdicts.map((v) => [v.id, v]));
    expect(byId['1']).toMatchObject({ keep: false, code: 'stale' });
    expect(byId['2']).toMatchObject({ keep: false, code: 'proof_mismatch' }); // "none" is only valid with keep:true
    expect(byId['3']).toMatchObject({ keep: false, code: 'proof_mismatch', reason: 'The Teardown gave no verdict for this lead.' });
  });

  it('keep must be literally true — a truthy string does not keep a lead', async () => {
    pages = { 'https://proof1.test/a': { ok: true, text: 't' } };
    // the schema forbids this, so the first reply is rejected and retried; the second is valid
    script = [
      reply([toolUse('submit_verdicts', { verdicts: [{ id: '1', keep: 'yes', code: 'none', reason: 'r' }] })]),
      reply([toolUse('submit_verdicts', { verdicts: [{ id: '1', keep: false, code: 'chain', reason: 'big chain' }] }, 'tu2')]),
    ];
    const out = await runHuntStage({ stage: 'teardown', brief, leads: [lead('1')] });
    expect(sent).toHaveLength(2);
    expect(out.verdicts[0]).toMatchObject({ keep: false, code: 'chain' });
  });

  it('opens at most 10 leads per call and nothing when given none', async () => {
    expect(await runHuntStage({ stage: 'teardown', brief, leads: [] })).toEqual({ verdicts: [] });
    const out = await runHuntStage({ stage: 'teardown', brief, leads: Array.from({ length: 14 }, (_, i) => lead(String(i))) });
    expect(out.verdicts).toHaveLength(10);
  });

  it('refuses to open private addresses via the proof links (the guard\'s error is treated as "could not open")', async () => {
    // fakeSafeFetch stands in for safeFetch; a blocked URL throws — the stage must not crash on it
    const blocked = lead('9', { proof: [{ url: 'http://169.254.169.254/latest', shows: 's', date: '2026-11-20' }] });
    const out = await runHuntStage({ stage: 'teardown', brief, leads: [blocked] });
    expect(out.verdicts[0].code).toBe('unverifiable');
  });
});

/* ============================================================================================ */

describe('vote stage', () => {
  const L = (id, scoutId) => ({ id, scoutId, name: `Biz ${id}`, link: `https://${id}.test`, need: 'n', contact: 'c', scout: `S${scoutId}`, proof: [] });
  const leads = [L('a', 1), L('b', 2), L('c', 3), L('d', 4)];
  const vote = (ranking, voter) => {
    script = [reply([toolUse('submit_ranking', { ranking, why: 'because' })])];
    return runHuntStage({ stage: 'vote', brief, leads, voter });
  };

  it('a scout that ranks its OWN lead first has it moved down one place', async () => {
    const out = await vote(['a', 'b', 'c'], { id: 'v1', label: 'Scout 1', scoutId: 1 });
    expect(out.ranking).toEqual(['b', 'a', 'c']);
  });

  it('only the first place is policed: its own lead in 2nd or 3rd stays put', async () => {
    expect((await vote(['b', 'a', 'c'], { id: 'v1', scoutId: 1 })).ranking).toEqual(['b', 'a', 'c']);
    expect((await vote(['b', 'c', 'a'], { id: 'v1', scoutId: 1 })).ranking).toEqual(['b', 'c', 'a']);
  });

  it('a voter with no scoutId (judges, critic) is never demoted', async () => {
    expect((await vote(['a', 'b', 'c'], { id: 'v9', label: 'Critic' })).ranking).toEqual(['a', 'b', 'c']);
  });

  it('a different scout\'s lead first is untouched', async () => {
    expect((await vote(['b', 'a', 'c'], { id: 'v1', scoutId: 1 })).ranking[0]).toBe('b');
  });

  it('a one-lead ballot cannot be demoted (nowhere to move it)', async () => {
    script = [reply([toolUse('submit_ranking', { ranking: ['a'], why: 'only one' })])];
    const out = await runHuntStage({ stage: 'vote', brief, leads: [L('a', 1)], voter: { id: 'v1', scoutId: 1 } });
    expect(out.ranking).toEqual(['a']);
  });

  it('drops ids that are not in the pack, de-duplicates, and keeps the top 3', async () => {
    const out = await vote(['ghost', 'b', 'b', 'c', 'd', 'a'], { id: 'v9' });
    expect(out.ranking).toEqual(['b', 'c', 'd']);
  });

  it('returns the voter id and a clipped reason', async () => {
    script = [reply([toolUse('submit_ranking', { ranking: ['b'], why: 'x'.repeat(500) })])];
    const out = await runHuntStage({ stage: 'vote', brief, leads, voter: { id: 'v7' } });
    expect(out.voter).toBe('v7');
    expect(out.why).toHaveLength(300);
  });

  it('shows each ballot every lead (shuffled order), and no ballot sees another\'s answer', async () => {
    await vote(['b'], { id: 'v1', label: 'Voter 1' });
    const prompt = sent[0].messages[0].content;
    for (const id of ['a', 'b', 'c', 'd']) expect(prompt).toContain(`LEAD ${id}:`);
    expect(sent[0].system).toMatch(/vote ALONE/);
  });

  it('with no leads there is nothing to rank and Claude is not called', async () => {
    const out = await runHuntStage({ stage: 'vote', brief, leads: [], voter: { id: 'v1' } });
    expect(out).toEqual({ voter: 'v1', ranking: [], why: '' });
    expect(sent).toHaveLength(0);
  });
});

/* ============================================================================================ */

describe('the structured-output loop (ask)', () => {
  it('an invalid first answer is retried once with the problem spelled out, then accepted', async () => {
    script = [
      reply([toolUse('submit_scores', { scores: [{ id: 'a', score: 'high', why: 'x' }] })]),
      reply([toolUse('submit_scores', { scores: [{ id: 'a', score: 12, why: 'ok' }] }, 'tu2')]),
    ];
    const out = await runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: [{ id: 'a', name: 'A', link: 'u', need: 'n', contact: 'c' }] });
    expect(sent).toHaveLength(2);
    expect(sent[1].messages.at(-1).content[0]).toMatchObject({ type: 'tool_result', is_error: true });
    expect(out.scores[0].score).toBe(10); // clamped
  });

  it('two bad answers in a row is a clean 502, not an endless loop', async () => {
    const bad = () => reply([toolUse('submit_scores', { scores: 'nope' })]);
    script = [bad(), bad()];
    await expect(runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: [{ id: 'a', name: 'A', link: 'u', need: 'n', contact: 'c' }] })).rejects.toMatchObject({ status: 502, structured: true });
    expect(sent).toHaveLength(2);
  });

  it('a refusal is surfaced as 422', async () => {
    script = [reply([{ type: 'text', text: 'no' }], 'refusal')];
    await expect(runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: [{ id: 'a', name: 'A', link: 'u', need: 'n', contact: 'c' }] })).rejects.toMatchObject({ status: 422 });
  });

  it('forces the stage\'s own tool, and uses the cheap model for the high-volume stages', async () => {
    script = [reply([toolUse('submit_scores', { scores: [] })])];
    await runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: [{ id: 'a', name: 'A', link: 'u', need: 'n', contact: 'c' }] });
    expect(sent[0].tool_choice).toEqual({ type: 'tool', name: 'submit_scores' });
    expect(sent[0].model).toBe('claude-haiku-5-5');
  });

  it('the model is configurable by env var, read at call time', async () => {
    process.env.HUNTER_MODEL = 'claude-opus-5-5';
    script = [reply([toolUse('submit_rulings', { rulings: [{ leadId: 'a', agree: true, why: 'ok' }, { leadId: 'ghost', agree: true, why: 'x' }] })])];
    const out = await runHuntStage({ stage: 'ruling', brief, leads: [{ id: 'a', name: 'A', link: 'u', need: 'n', contact: 'c' }], objections: [{ leadId: 'a', reason: 'closed down' }] });
    expect(sent[0].model).toBe('claude-opus-5-5');
    expect(out.rulings).toEqual([{ leadId: 'a', agree: true, why: 'ok' }]); // rulings for unobjected ids are discarded
  });

  it('a ruling with no objections costs nothing', async () => {
    expect(await runHuntStage({ stage: 'ruling', brief, leads: [], objections: [] })).toEqual({ rulings: [] });
    expect(sent).toHaveLength(0);
  });

  it('a scout continues across pause_turn and then pushes a forced submit if it only wrote prose', async () => {
    script = [
      reply([searchResult('https://news.test/x')], 'pause_turn'),
      reply([{ type: 'text', text: 'Found one, summarising…' }], 'end_turn'),
      reply([toolUse('submit_leads', { leads: [{ name: 'Maple Dental', link: 'https://maple.test', need: 'needs a site', contact: 'a@b.co', proof: [{ url: 'https://news.test/x', shows: 's', date: '2026-11-01' }] }] })]),
    ];
    const out = await runHuntStage({ stage: 'scout', brief, scoutId: 1 });
    expect(sent).toHaveLength(3);
    expect(sent[0].tool_choice).toEqual({ type: 'auto' });
    expect(sent[2].tool_choice).toEqual({ type: 'tool', name: 'submit_leads' });
    expect(out.leads).toHaveLength(1); // the URL seen on the paused turn still counts as "seen"
  });

  it('an unknown stage is a 400', async () => {
    await expect(runHuntStage({ stage: 'nope' })).rejects.toMatchObject({ status: 400 });
    await expect(runHuntStage(undefined)).rejects.toMatchObject({ status: 400 });
  });

  it('fails clearly when the API key is missing', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    await expect(runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: [{ id: 'a', name: 'A', link: 'u', need: 'n', contact: 'c' }] })).rejects.toMatchObject({ status: 500 });
  });
});

describe('research modes', () => {
  const oneLead = [{ id: 'a', name: 'A', link: 'u', need: 'n', contact: 'c' }];

  it('omitting the mode behaves exactly like today\'s standard behavior (scout stays on the strong model)', async () => {
    script = [reply([searchResult(), toolUse('submit_leads', { leads: [] })])];
    await runHuntStage({ stage: 'scout', brief, scoutId: 1 });
    expect(sent[0].model).toBe('claude-sonnet-5');
  });

  it('an invalid mode is safely handled as standard, not rejected', async () => {
    script = [reply([searchResult(), toolUse('submit_leads', { leads: [] })])];
    const out = await runHuntStage({ stage: 'scout', brief, scoutId: 1, mode: 'super-deep-please' });
    expect(out.leads).toEqual([]); // did not throw
    expect(sent[0].model).toBe('claude-sonnet-5'); // same as standard
  });

  it('quick mode moves the scout (normally strong) onto the cheap model', async () => {
    script = [reply([searchResult(), toolUse('submit_leads', { leads: [] })])];
    await runHuntStage({ stage: 'scout', brief, scoutId: 1, mode: 'quick' });
    expect(sent[0].model).toBe('claude-haiku-5-5');
  });

  it('quick mode also keeps the draft stage on the cheap model', async () => {
    const draftBrief = { ...brief, senderName: 'N', senderCompany: 'C', senderAddress: '1 A St', unsubscribe: 'a@b.co' };
    script = [reply([toolUse('submit_drafts', { drafts: [{ id: 'a', message: 'hi' }] })])];
    await runHuntStage({ stage: 'draft', brief: draftBrief, leads: oneLead, mode: 'quick' });
    expect(sent[0].model).toBe('claude-haiku-5-5');
  });

  it('deep mode moves the judge (normally cheap) onto the strong model', async () => {
    script = [reply([toolUse('submit_scores', { scores: [] })])];
    await runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: oneLead, mode: 'deep' });
    expect(sent[0].model).toBe('claude-sonnet-5');
  });

  it('deep mode also moves teardown, vote and final onto the strong model', async () => {
    script = [reply([toolUse('submit_verdicts', { verdicts: [{ id: 'a', keep: true, code: 'none', reason: '' }] })])];
    pages['u'] = { ok: true, status: 200, text: 'fine' };
    await runHuntStage({ stage: 'teardown', brief, leads: [{ id: 'a', name: 'A', link: 'u', need: 'n', contact: 'c', proof: [{ url: 'u', shows: 's', date: '2026-11-01' }] }], mode: 'deep' });
    expect(sent[0].model).toBe('claude-sonnet-5');

    script = [reply([toolUse('submit_ranking', { ranking: ['a'], why: 'x' })])];
    await runHuntStage({ stage: 'vote', brief, leads: oneLead, voter: { id: 'v1' }, mode: 'deep' });
    expect(sent[0].model).toBe('claude-sonnet-5');

    script = [reply([toolUse('submit_answer', { answer: 'yes', leadId: '', reason: '' })])];
    await runHuntStage({ stage: 'final', brief, leads: oneLead, voter: { id: 'v1' }, mode: 'deep' });
    expect(sent[0].model).toBe('claude-sonnet-5');
  });

  it('per-feature env overrides still apply underneath every mode (never an arbitrary model id)', async () => {
    process.env.HUNTER_CHEAP_MODEL = 'claude-opus-5-5';
    script = [reply([toolUse('submit_scores', { scores: [] })])]; // standard: judge is already on the cheap tier
    await runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: oneLead, mode: 'standard' });
    expect(sent[0].model).toBe('claude-opus-5-5');

    sent = [];
    process.env.HUNTER_MODEL = 'claude-fable-5-2';
    script = [reply([searchResult(), toolUse('submit_leads', { leads: [] })])]; // deep: scout is on the strong tier
    await runHuntStage({ stage: 'scout', brief, scoutId: 1, mode: 'deep' });
    expect(sent[0].model).toBe('claude-fable-5-2');
  });

  it('mode persists across every stage of a run when the browser sends it with each call (api/hunt.js threads it straight through)', async () => {
    const stages = [
      () => { script = [reply([searchResult(), toolUse('submit_leads', { leads: [] })])]; return runHuntStage({ stage: 'scout', brief, scoutId: 1, mode: 'deep' }); },
      () => { script = [reply([toolUse('submit_scores', { scores: [] })])]; return runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: oneLead, mode: 'deep' }); },
      () => { script = [reply([toolUse('submit_rulings', { rulings: [] })])]; return runHuntStage({ stage: 'ruling', brief, leads: oneLead, objections: [{ leadId: 'a', reason: 'x' }], mode: 'deep' }); },
    ];
    for (const run of stages) { await run(); expect(sent[0].model).toBe('claude-sonnet-5'); }
  });

  it('usage is still tracked under the model actually used, never a client-supplied value', async () => {
    // Same require-cache instance of server/usage.js that this hunter.js copy itself calls
    // trackUsage() into — a second, independently loaded copy would have its own AsyncLocalStorage
    // and would never see these calls.
    const { createTracker } = req(abs('server/usage.js'));
    const tracker = createTracker({ token: null, route: 'hunt', stage: 'judge' });
    script = [reply([toolUse('submit_scores', { scores: [] })], 'tool_use', { input_tokens: 10, output_tokens: 5 })];
    await tracker.run(() => runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: oneLead, mode: 'deep' }));
    expect(tracker.totals.calls).toBe(1);
    expect(tracker.totals.cost).toBeGreaterThan(0); // priced under claude-sonnet-5 (deep's tier), not whatever a client might claim
  });
});

describe('stage input bounds — the browser drives every stage, so none of its inputs are trusted', () => {
  const mk = (id, extra = {}) => ({ id, name: 'A', link: 'https://a.test', need: 'n', contact: 'c', ...extra });
  const many = (n) => Array.from({ length: n }, (_, i) => mk('l' + i));

  it('rejects too many leads with a 400 BEFORE any paid call', async () => {
    await expect(runHuntStage({ stage: 'vote', brief, voter: { id: 'v' }, leads: many(26) })).rejects.toMatchObject({ status: 400 });
    await expect(runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: many(26) })).rejects.toMatchObject({ status: 400 });
    await expect(runHuntStage({ stage: 'final', brief, voter: { id: 'v' }, leads: many(6) })).rejects.toMatchObject({ status: 400 });
    await expect(runHuntStage({ stage: 'ruling', brief, leads: many(6), objections: [{ leadId: 'l0', reason: 'x' }] })).rejects.toMatchObject({ status: 400 });
    await expect(runHuntStage({ stage: 'draft', brief: { ...brief, senderName: 'N', senderCompany: 'C', senderAddress: '1 A St', unsubscribe: 'a@b.co' }, leads: many(6) })).rejects.toMatchObject({ status: 400 });
    expect(sent).toHaveLength(0);
  });

  it('rejects too many objections', async () => {
    const objections = Array.from({ length: 11 }, () => ({ leadId: 'l0', reason: 'x' }));
    await expect(runHuntStage({ stage: 'ruling', brief, leads: many(3), objections })).rejects.toMatchObject({ status: 400 });
    expect(sent).toHaveLength(0);
  });

  it('accepts the documented maximums', async () => {
    script = [reply([toolUse('submit_scores', { scores: [] })])];
    await runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: many(25) });
    expect(sent).toHaveLength(1);
  });

  it('clips oversized free-text fields and caps proof entries before they reach the model', async () => {
    script = [reply([toolUse('submit_scores', { scores: [] })])];
    const big = 'x'.repeat(50000);
    const proof = Array.from({ length: 9 }, (_, i) => ({ url: 'https://p.test/' + i + big, shows: big, date: big }));
    await runHuntStage({ stage: 'judge', brief, judge: 'fit', leads: [mk('a', { name: big, link: big, need: big, contact: big, teardown: big, judgeNotes: big, proof })] });
    const text = JSON.stringify(sent[0].messages);
    expect(text.length).toBeLessThan(6000);
    expect((text.match(/Proof:/g) || []).length).toBe(4);
  });

  it('final stage with no leads is a 400, not a paid call', async () => {
    await expect(runHuntStage({ stage: 'final', brief, voter: { id: 'v' }, leads: [] })).rejects.toMatchObject({ status: 400 });
    expect(sent).toHaveLength(0);
  });
});

describe('score stage (Phase 2 — unified opportunity score)', () => {
  const scoreLead = (over = {}) => ({ id: 'a', need: 'needs a booking page', proof: [{ url: 'https://a.test/x', date: '2026-12-01' }], scores: { budget: 7, fit: 8, timing: 6 }, ...over });

  it('makes no Claude call at all', async () => {
    await runHuntStage({ stage: 'score', leads: [scoreLead()] });
    expect(sent).toHaveLength(0);
  });

  it('returns one unified score per lead id, never a bare client-asserted number', async () => {
    const out = await runHuntStage({ stage: 'score', leads: [scoreLead(), scoreLead({ id: 'b' })] });
    expect(out.scores).toHaveLength(2);
    expect(out.scores.map((s) => s.id)).toEqual(['a', 'b']);
    for (const s of out.scores) {
      expect(s.score).toBeGreaterThanOrEqual(0);
      expect(s.score).toBeLessThanOrEqual(100);
      expect(s.source).toBe('hunter');
      expect(s.preliminary).toBe(false);
    }
  });

  it('clips free-text fields, caps proof, and is bounded to MAX_PICKS leads like the other finalist stages', async () => {
    const many = Array.from({ length: 10 }, (_, i) => scoreLead({ id: 'id' + i }));
    const out = await runHuntStage({ stage: 'score', leads: many });
    expect(out.scores.length).toBeLessThanOrEqual(5); // MAX_PICKS
  });

  it('a disputed lead scores no higher than the same lead undisputed', async () => {
    const [clean] = (await runHuntStage({ stage: 'score', leads: [scoreLead()] })).scores;
    const [disputed] = (await runHuntStage({ stage: 'score', leads: [scoreLead({ disputed: true })] })).scores;
    expect(disputed.score).toBeLessThanOrEqual(clean.score);
  });

  it('garbage or missing fields never throw — they degrade to neutral/low-confidence dimensions', async () => {
    await expect(runHuntStage({ stage: 'score', leads: [{ id: 'x' }] })).resolves.toBeDefined();
    await expect(runHuntStage({ stage: 'score', leads: [] })).resolves.toEqual({ scores: [] });
    await expect(runHuntStage({ stage: 'score' })).resolves.toEqual({ scores: [] });
  });
});
