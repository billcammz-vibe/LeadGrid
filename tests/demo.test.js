// The public demo build swaps Supabase and every /api/* call for an in-browser fake (src/demo/).
// These tests pin the promises the demo makes: it never touches the network, it behaves like the
// real query builder where the app depends on it, it only contains fictional data, and the scripted
// Client Hunter replay holds together.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createDemoBackend, seedDatabase, createDemoSupabase } from '../src/demo/client.js';
import { huntStage, CAST } from '../src/demo/hunt.js';
import * as F from '../src/demo/fixtures.mjs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

let backend, netCalls;
beforeEach(() => {
  backend = createDemoBackend({ delay: 0 });
  netCalls = [];
  // Any attempt to reach the network from the demo backend is recorded and fails the test.
  vi.stubGlobal('fetch', (...a) => { netCalls.push(a[0]); throw new Error('network used'); });
  vi.stubGlobal('XMLHttpRequest', function () { netCalls.push('xhr'); });
  vi.stubGlobal('WebSocket', function () { netCalls.push('ws'); });
});
afterEach(() => { vi.unstubAllGlobals(); });

const call = async (path, body, method = 'POST') => {
  const res = await backend.fetch(path, { method, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, ok: res.ok, data: await res.json() };
};

describe('in-memory Supabase fake', () => {
  it('seeds from fixtures and returns copies, never the fixture objects', async () => {
    const { data } = await backend.sb.from('leads').select('*').order('created_at');
    expect(data.length).toBe(F.leads.length);
    data[0].name = 'MUTATED';
    const again = await backend.sb.from('leads').select('*').order('created_at');
    expect(again.data.find((l) => l.name === 'MUTATED')).toBeUndefined();
    expect(F.leads.find((l) => l.name === 'MUTATED')).toBeUndefined();
  });
  it('each backend starts from a fresh seed (reload = reset)', async () => {
    await backend.sb.from('leads').delete().eq('id', 'lead-1');
    const fresh = createDemoBackend({ delay: 0 });
    const { data } = await fresh.sb.from('leads').select('id').eq('id', 'lead-1');
    expect(data).toHaveLength(1);
  });
  it('order, limit, eq, column projection', async () => {
    const r = await backend.sb.from('hunts').select('id,summary').order('created_at', { ascending: false }).limit(1);
    expect(r.error).toBeNull();
    expect(Object.keys(r.data[0]).sort()).toEqual(['id', 'summary']);
    const asc = await backend.sb.from('leads').select('score').order('score', { ascending: true });
    const scores = asc.data.map((x) => x.score);
    expect(scores).toEqual([...scores].sort((a, b) => a - b));
  });
  it('single / maybeSingle', async () => {
    expect((await backend.sb.from('leads').select('*').eq('id', 'lead-2').single()).data.id).toBe('lead-2');
    expect((await backend.sb.from('leads').select('*').eq('id', 'nope').maybeSingle())).toEqual({ data: null, error: null });
    expect((await backend.sb.from('leads').select('*').eq('id', 'nope').single()).error).toBeTruthy();
    expect((await backend.sb.from('hunter_settings').select('brief').eq('id', 'default').maybeSingle()).data.brief.senderName).toBe('Alex Morgan');
  });
  it('insert returns the row with an id when .select().single() is chained, and is stored', async () => {
    const r = await backend.sb.from('events').insert({ lead_id: 'lead-1', rep_id: 'rep-1', type: 'call', starts_at: new Date().toISOString(), duration_minutes: 30 }).select().single();
    expect(r.error).toBeNull();
    expect(r.data.id).toBeTruthy();
    expect((await backend.sb.from('events').select('id').eq('id', r.data.id)).data).toHaveLength(1);
  });
  it('mimics the unique index on leads.source_id (code 23505)', async () => {
    const row = { name: 'X (sample)', source_id: 'g_1', stage: 'new' };
    expect((await backend.sb.from('leads').insert(row)).error).toBeNull();
    expect((await backend.sb.from('leads').insert(row)).error.code).toBe('23505');
  });
  it('update, upsert and delete', async () => {
    await backend.sb.from('leads').update({ stage: 'won' }).eq('id', 'lead-3');
    expect((await backend.sb.from('leads').select('stage').eq('id', 'lead-3').single()).data.stage).toBe('won');
    await backend.sb.from('workspace_settings').upsert({ id: 'default', packages: [1] });
    await backend.sb.from('workspace_settings').upsert({ id: 'default', packages: [2] });
    const ws = await backend.sb.from('workspace_settings').select('*').eq('id', 'default');
    expect(ws.data).toHaveLength(1);
    expect(ws.data[0].packages).toEqual([2]);
    await backend.sb.from('reps').delete().eq('id', 'rep-2');
    expect((await backend.sb.from('reps').select('id')).data.map((r) => r.id)).toEqual(['rep-1']);
  });
  it('rpc usage_by_route sums the fake spend per route from a start date', async () => {
    const since = new Date(Date.now() - 30 * 86400000).toISOString();
    const { data } = await backend.sb.rpc('usage_by_route', { p_since: since });
    const hunt = data.find((r) => r.route === 'hunt');
    expect(hunt.calls).toBe(3);
    expect(hunt.cost).toBeCloseTo(1.42 + 1.18 + 1.51, 5);
    const recent = await backend.sb.rpc('usage_by_route', { p_since: new Date(Date.now() + 86400000).toISOString() });
    expect(recent.data).toEqual([]);
    expect((await backend.sb.rpc('drop_everything', {})).error).toBeTruthy();
  });
  it('auth: always signed in as a clearly fake visitor', async () => {
    const { data } = await backend.sb.auth.getSession();
    expect(data.session.user.email).toMatch(/\.example$/);
    const cb = vi.fn();
    backend.sb.auth.onAuthStateChange(cb);
    await new Promise((r) => setTimeout(r, 5));
    expect(cb).toHaveBeenCalledWith('SIGNED_IN', expect.objectContaining({ user: expect.any(Object) }));
  });
  it('an unknown table behaves as empty rather than throwing', async () => {
    expect((await createDemoSupabase(seedDatabase()).from('nothing').select('*')).data).toEqual([]);
  });
});

describe('fake /api/*', () => {
  it('never uses the network, for any route or stage', async () => {
    for (const p of ['/api/places-search', '/api/site-audit', '/api/socials?name=X', '/api/summarize-reviews', '/api/generate-email', '/api/assistant', '/api/hunt', '/api/health', '/api/nonsense']) {
      await call(p, { stage: 'scout', scoutId: 1, messages: [{ role: 'user', content: 'hi' }], reviews: [{ text: 'a' }], lead: { name: 'A (sample)' } });
    }
    await backend.sb.from('leads').select('*');
    await backend.sb.from('leads').insert({ name: 'N (sample)' });
    await backend.sb.rpc('usage_by_route', { p_since: new Date().toISOString() });
    await backend.sb.auth.getSession();
    expect(netCalls).toEqual([]);
  });
  it('places search returns only sample businesses', async () => {
    const { data } = await call('/api/places-search', { textQuery: 'dentist in Toronto' });
    expect(data.places.length).toBeGreaterThan(3);
    data.places.forEach((p) => expect(p.displayName.text).toMatch(/\(sample\)$/));
  });
  it('email draft is built from the lead and the saved sender, and is deterministic per variant', async () => {
    const body = { lead: { name: 'Maple Row Dental (sample)', complaints: ['Called four times over two days and nobody ever answers the phone.'] }, variant: 1, sender: { name: 'Pat Doe', company: 'Sample Co', city: 'Toronto' } };
    const a = await call('/api/generate-email', body), b = await call('/api/generate-email', body);
    expect(a.data).toEqual(b.data);
    expect(a.data.body).toContain('Maple Row Dental');
    expect(a.data.body).not.toContain('(sample)');
    expect(a.data.body).toContain('Pat Doe');
    expect(a.data.model).toBe('demo');
    const other = await call('/api/generate-email', { ...body, variant: 2 });
    expect(other.data.subject).not.toBe(a.data.subject);
  });
  it('review summary: themes when there are reviews, empty when there are none', async () => {
    expect((await call('/api/summarize-reviews', { reviews: [{ text: 'x', rating: 2 }] })).data.themes.length).toBeGreaterThan(0);
    expect((await call('/api/summarize-reviews', { reviews: [] })).data).toMatchObject({ themes: [], reviewsUsed: 0 });
  });
  it('site audit is stable per URL and shaped like the real one', async () => {
    const a = (await call('/api/site-audit', { url: 'https://x.example' })).data, b = (await call('/api/site-audit', { url: 'https://x.example' })).data;
    expect({ ...a, checkedAt: 0 }).toEqual({ ...b, checkedAt: 0 });
    expect(a).toEqual(expect.objectContaining({ speedScore: expect.any(Number), mobileOk: expect.any(Boolean), httpsOk: true, issues: expect.any(Array) }));
  });
  it('assistant answers from the in-memory pipeline and says it is scripted', async () => {
    const top = (await call('/api/assistant', { messages: [{ role: 'user', content: 'Top leads to call today' }] })).data;
    expect(top.answer).toMatch(/demo/i);
    expect(top.toolCalls.length).toBeGreaterThan(0);
    const reps = (await call('/api/assistant', { messages: [{ role: 'user', content: 'Which rep is underloaded?' }] })).data;
    expect(reps.answer).toContain('Sam Rivera');
    await backend.sb.from('leads').delete().eq('rep_id', 'rep-1'); // answers follow the live in-memory data
    const after = (await call('/api/assistant', { messages: [{ role: 'user', content: 'Which rep is underloaded?' }] })).data;
    expect(after.answer).toContain('Alex Morgan');
  });
  it('unknown routes are 404, including the real health endpoint', async () => {
    expect((await call('/api/health', undefined, 'GET')).status).toBe(404);
    expect((await call('/api/anything-else', {})).status).toBe(404);
  });
});

describe('fixture hygiene — everything is fictional', () => {
  const everything = JSON.stringify({ leads: F.leads, reps: F.reps, events: F.events, history: F.history, hunts: F.hunts, brief: F.brief, api: F.api, cast: CAST, user: F.demoUser, consent: F.consent, suppressions: F.suppressions });
  it('every URL host is on a reserved, never-resolving name', () => {
    const hosts = [...everything.matchAll(/https?:\/\/([a-z0-9.-]+)/gi)].map((m) => m[1].toLowerCase());
    expect(hosts.length).toBeGreaterThan(30);
    hosts.forEach((h) => expect(h, h).toMatch(/\.(example|test|invalid)$/));
  });
  it('every email address is on a reserved domain', () => {
    const emails = [...everything.matchAll(/[\w.+-]+@([\w.-]+\.[a-z]+)/gi)].map((m) => m[1].toLowerCase());
    expect(emails.length).toBeGreaterThan(3);
    emails.forEach((d) => expect(d, d).toMatch(/\.(example|test|invalid)$/));
  });
  it('every phone number is in the 555-01xx range reserved for fiction', () => {
    const phones = [...everything.matchAll(/\(\d{3}\) (\d{3})-(\d{4})/g)];
    expect(phones.length).toBeGreaterThan(5);
    phones.forEach((m) => { expect(m[1]).toBe('555'); expect(m[2]).toMatch(/^01\d\d$/); });
  });
  it('every business is labelled "(sample)"', () => {
    F.leads.forEach((l) => expect(l.name).toMatch(/\(sample\)$/));
    CAST.forEach((c) => expect(c.name).toMatch(/\(sample\)$/));
    F.api.places.forEach((p) => expect(p.displayName.text).toMatch(/\(sample\)$/));
  });
  it('the owner id is a placeholder, not a real Supabase user', () => {
    expect(F.demoUser.id).toBe('demo-user');
    expect(JSON.stringify(F.leads)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  });
});

describe('scripted Client Hunter replay', () => {
  const brief = F.brief;
  // Runs the stages in the same order src/hunter.js does, using the same de-duplication and tally rules.
  async function replay() {
    const found = [];
    for (let id = 1; id <= 8; id++) found.push(...huntStage({ stage: 'scout', brief, scoutId: id }).leads.map((l) => ({ ...l, id: `r0-${l.id}` })));
    const seen = new Set(); const unique = [];
    for (const l of found) { if (seen.has(l.link)) continue; seen.add(l.link); unique.push(l); }
    const verdicts = huntStage({ stage: 'teardown', brief, leads: unique }).verdicts;
    const survivors = unique.filter((l) => verdicts.find((v) => v.id === l.id).keep);
    const points = Object.fromEntries(survivors.map((l) => [l.id, 0]));
    const voters = [...Array.from({ length: 8 }, (_, i) => ({ id: 'scout' + (i + 1), scoutId: i + 1 })), { id: 'teardown' }, { id: 'judge-budget' }, { id: 'judge-fit' }, { id: 'judge-timing' }];
    const ballots = voters.map((v) => huntStage({ stage: 'vote', brief, leads: survivors, voter: v }));
    ballots.forEach((b) => b.ranking.forEach((id, i) => { points[id] += 3 - i; }));
    return { found, unique, verdicts, survivors, ballots, voters, points };
  }
  it('13 leads come back, one is a duplicate, five are removed, seven survive', async () => {
    const r = await replay();
    expect(r.found).toHaveLength(13);
    expect(r.unique).toHaveLength(12);
    expect(r.verdicts.filter((v) => !v.keep)).toHaveLength(5);
    expect(r.survivors).toHaveLength(7);
  });
  it('every removal has one of the real codes and a reason', async () => {
    const codes = require('../server/hunter.js').REMOVAL_CODES;
    (await replay()).verdicts.filter((v) => !v.keep).forEach((v) => { expect(Object.keys(codes)).toContain(v.code); expect(v.reason.length).toBeGreaterThan(10); });
  });
  it('12 ballots, each ranking at most 3 real survivors, never a scout\'s own lead first', async () => {
    const r = await replay();
    expect(r.ballots).toHaveLength(12);
    r.ballots.forEach((b, i) => {
      expect(b.ranking.length).toBeGreaterThan(0);
      expect(b.ranking.length).toBeLessThanOrEqual(3);
      b.ranking.forEach((id) => expect(r.survivors.map((s) => s.id)).toContain(id));
      const v = r.voters[i];
      if (v.scoutId) expect(r.survivors.find((s) => s.id === b.ranking[0]).scoutId).not.toBe(v.scoutId);
    });
  });
  it('the tally picks Parkdale, Riverbend and Kingston Road', async () => {
    const r = await replay();
    const top = Object.entries(r.points).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => r.survivors.find((s) => s.id === id).name);
    expect(top.sort()).toEqual(['Kingston Road Physio (sample)', 'Parkdale Family Dental (sample)', 'Riverbend Veterinary (sample)']);
  });
  it('final check: exactly one objection, the Teardown overrules it, and drafts stay under 90 words', async () => {
    const r = await replay();
    const top = Object.entries(r.points).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id]) => r.survivors.find((s) => s.id === id));
    const answers = r.voters.map((v) => huntStage({ stage: 'final', brief, leads: top, voter: v }));
    const noes = answers.filter((a) => a.answer === 'no');
    expect(noes).toHaveLength(1);
    const rulings = huntStage({ stage: 'ruling', brief, leads: top, objections: noes.map((n) => ({ leadId: n.leadId, reason: n.reason })) }).rulings;
    expect(rulings).toHaveLength(1);
    expect(rulings[0].agree).toBe(false);
    const drafts = huntStage({ stage: 'draft', brief, leads: top }).drafts;
    expect(drafts).toHaveLength(3);
    drafts.forEach((d) => { expect(d.words).toBeLessThan(90); expect(d.message).not.toMatch(/\(sample\)/); });
  });
  it('a replay reports zero cost, so the UI cannot imply real spend', () => {
    const u = huntStage({ stage: 'scout', brief, scoutId: 1 }).usage;
    expect(u.cost).toBe(0);
    expect(u.unpriced).toBe(0);
  });
  it('an unknown stage is a 400 error, like the real endpoint', () => {
    expect(() => huntStage({ stage: 'bogus' })).toThrow(/Unknown stage/);
  });
});

describe('consent log + suppression list in the demo', () => {
  it('seeds both tables, including one lifted entry', async () => {
    expect((await backend.sb.from('consent_records').select('*')).data.length).toBe(F.consent.length);
    const sup = (await backend.sb.from('suppressions').select('*')).data;
    expect(sup.length).toBe(3);
    expect(sup.filter((s) => s.lifted_at)).toHaveLength(1);
  });
  it('drafting to a suppressed lead is refused with 409, like the real route', async () => {
    const r = await call('/api/generate-email', { to: 'info@eastside-autocare.example', lead: { name: 'Eastside Auto Care (sample)', web: 'https://eastside-autocare.example' } });
    expect(r.status).toBe(409);
    expect(r.data.code).toBe('suppressed');
  });
  it('a domain suppression blocks other mailboxes at the lead’s website domain', async () => {
    const r = await call('/api/generate-email', { to: '', lead: { name: 'X (sample)', web: 'https://www.northwind-dental.example' } });
    expect(r.status).toBe(409);
  });
  it('a clean lead still drafts, and lifted entries do not block', async () => {
    expect((await call('/api/generate-email', { to: 'owner@oldclinic.example', lead: { name: 'Old Clinic (sample)' } })).status).toBe(200);
    expect((await call('/api/generate-email', { to: 'reception@harbourfront-physio.example', lead: { name: 'H (sample)' } })).status).toBe(200);
  });
  it('adding a suppression takes effect immediately; a duplicate active one is rejected (23505)', async () => {
    expect((await backend.sb.from('suppressions').insert({ address: 'reception@harbourfront-physio.example', reason: 'unsubscribed' })).error).toBeNull();
    expect((await call('/api/generate-email', { to: 'reception@harbourfront-physio.example', lead: {} })).status).toBe(409);
    expect((await backend.sb.from('suppressions').insert({ address: 'reception@harbourfront-physio.example', reason: 'manual' })).error.code).toBe('23505');
  });
  it('mirrors the real tables: suppressions can only be lifted, never edited or deleted; the consent log is append-only', async () => {
    expect((await backend.sb.from('suppressions').update({ address: 'x@y.example' }).eq('id', 'sup-1')).error).toBeTruthy();
    expect((await backend.sb.from('suppressions').update({ lifted_at: new Date().toISOString(), lifted_note: 'ok' }).eq('id', 'sup-1')).error).toBeNull();
    await backend.sb.from('suppressions').delete().eq('id', 'sup-2');
    expect((await backend.sb.from('suppressions').select('id').eq('id', 'sup-2')).data).toHaveLength(1);
    await backend.sb.from('consent_records').update({ basis: 'exempt' }).eq('id', 'con-1');
    await backend.sb.from('consent_records').delete().eq('id', 'con-1');
    expect((await backend.sb.from('consent_records').select('basis').eq('id', 'con-1').single()).data.basis).toBe('express');
  });
  it('the Hunter draft stage leaves out a lead whose contact is suppressed, and says so', async () => {
    await backend.sb.from('suppressions').insert({ address: 'hello@riverbend-vet.example', reason: 'bounced' });
    const lead = (id, contact, link) => ({ id, name: id + ' (sample)', contact, link });
    const r = await call('/api/hunt', { stage: 'draft', brief: F.brief, leads: [lead('a', 'hello@riverbend-vet.example', 'https://riverbend-vet.example'), lead('b', 'https://k.example/contact', 'https://k.example')] });
    expect(r.data.drafts.map((d) => d.id)).toEqual(['b']);
    expect(r.data.skipped).toEqual([{ id: 'a', address: 'hello@riverbend-vet.example', reason: 'bounced' }]);
  });
});
