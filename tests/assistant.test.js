// Tests server/assistant.js's tool `runners` directly against a small hand-rolled fake Postgrest
// query builder (no network, no real Supabase) — the same "fake the data layer, test the real
// business logic" shape tests/hunter.test.js uses for Claude. Covers Phase 4's additions
// (opportunity-score filtering/sorting, get_follow_ups, get_attention) plus a few pre-existing
// runners, to catch a regression in either without spending anything.
import { describe, it, expect } from 'vitest';
import { runners } from '../server/assistant.js';

/* ------------------------------------------------------------------------------------------
   A minimal fake of the subset of the supabase-js query builder server/assistant.js actually
   calls: select/eq/ilike/gte/lte/lt/in/is/not/contains/order/limit/range/maybeSingle, resolved
   by awaiting the builder itself (it is thenable), returning { data, count, error } like the
   real client. Tables are plain in-memory arrays of plain objects.
------------------------------------------------------------------------------------------ */
function fakeDb(tables) {
  return {
    from(name) {
      const rows = () => tables[name] || [];
      const filters = [];
      let withCount = false, ord = null, lim = null, single = null;
      const api = {
        select(_cols, opts) { if (opts && opts.count === 'exact') withCount = true; return api; },
        eq(c, v) { filters.push((r) => r[c] === v); return api; },
        ilike(c, v) { const re = new RegExp(String(v).replace(/%/g, '.*'), 'i'); return (filters.push((r) => re.test(String(r[c] ?? ''))), api); },
        gte(c, v) { filters.push((r) => r[c] != null && r[c] >= v); return api; },
        lte(c, v) { filters.push((r) => r[c] != null && r[c] <= v); return api; },
        lt(c, v) { filters.push((r) => r[c] != null && r[c] < v); return api; },
        in(c, arr) { filters.push((r) => arr.includes(r[c])); return api; },
        is(c, v) { filters.push((r) => (v === null ? r[c] == null : r[c] === v)); return api; },
        not(c, op, v) { if (op === 'is' && v === null) filters.push((r) => r[c] != null); return api; },
        contains(c, json) { const want = JSON.parse(json); filters.push((r) => Array.isArray(r[c]) && want.every((w) => r[c].some((x) => x && x.type === w.type))); return api; },
        order(c, o) { ord = [c, !(o && o.ascending === false)]; return api; },
        limit(n) { lim = n; return api; },
        range() { return api; },
        maybeSingle() { single = true; return api; },
        then(res, rej) {
          let out = rows().filter((r) => filters.every((f) => f(r)));
          const count = withCount ? out.length : null;
          if (ord) { const [c, asc] = ord; out = [...out].sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1)); }
          if (lim != null) out = out.slice(0, lim);
          const data = single ? (out[0] || null) : out;
          return Promise.resolve({ data, count, error: null }).then(res, rej);
        },
      };
      return api;
    },
  };
}

const lead = (o) => ({ id: 'l1', name: 'Biz', cat: 'Dental', city: 'Toronto', stage: 'new', rep_id: null,
  score: null, opportunity_score: null, hot: false, value: null, rating: 4.5, review_count: 80,
  gap_summary: '', gaps: [], website: true, next_action: null, next_action_at: null, created_at: '2026-01-01', ...o });

describe('query_leads — opportunity score (Phase 4)', () => {
  const db = fakeDb({ leads: [
    lead({ id: 'a', name: 'Alpha', score: 60, opportunity_score: 90 }),
    lead({ id: 'b', name: 'Beta', score: 80, opportunity_score: 40 }),
    lead({ id: 'c', name: 'Gamma', score: 50, opportunity_score: null }), // never re-scored
  ] });

  it('sorts by opportunity_score, independent of the legacy score', async () => {
    const out = await runners.query_leads(db, { sort: 'opportunity_score' });
    expect(out.leads.map((l) => l.id)).toEqual(['a', 'b', 'c']); // nulls last (nullsFirst:false)
  });

  it('filters by min_opportunity_score without touching min_score', async () => {
    const out = await runners.query_leads(db, { min_opportunity_score: 50 });
    expect(out.leads.map((l) => l.id)).toEqual(['a']);
  });

  it('min_score and min_opportunity_score combine as separate, independent filters', async () => {
    const out = await runners.query_leads(db, { min_score: 70, min_opportunity_score: 50 });
    expect(out.leads).toEqual([]); // b has opportunity_score 40 (fails), a has score 60 (fails min_score 70)
  });

  it('has_next_action filters leads with/without the legacy free-text field', async () => {
    const db2 = fakeDb({ leads: [lead({ id: 'x', next_action: 'Call back' }), lead({ id: 'y', next_action: null })] });
    expect((await runners.query_leads(db2, { has_next_action: true })).leads.map((l) => l.id)).toEqual(['x']);
    expect((await runners.query_leads(db2, { has_next_action: false })).leads.map((l) => l.id)).toEqual(['y']);
  });
});

describe('get_pipeline_summary — reports average_opportunity_score alongside the legacy average', () => {
  it('counts only leads that have an opportunity_score, keeping it distinct from the legacy average', async () => {
    const db = fakeDb({ leads: [
      lead({ id: 'a', score: 50, opportunity_score: 80 }),
      lead({ id: 'b', score: 70, opportunity_score: 60 }),
      lead({ id: 'c', score: 90, opportunity_score: null }),
    ] });
    const out = await runners.get_pipeline_summary(db, {});
    expect(out.average_score).toBeCloseTo(70); // (50+70+90)/3
    expect(out.average_opportunity_score).toBeCloseTo(70); // (80+60)/2 — only the 2 scored leads
    expect(out.leads_with_opportunity_score).toBe(2);
    expect(out.leads_without_opportunity_score).toBe(1);
  });
});

describe('get_follow_ups', () => {
  const now = Date.now();
  const iso = (deltaDays) => new Date(now + deltaDays * 86400000).toISOString();
  const db = fakeDb({
    leads: [lead({ id: 'l1', name: 'Overdue Co' }), lead({ id: 'l2', name: 'Soon Co' }), lead({ id: 'l3', name: 'Later Co' })],
    tasks: [
      { id: 't1', lead_id: 'l1', title: 'Call back', description: '', due_at: iso(-2), status: 'open', completed_at: null },
      { id: 't2', lead_id: 'l2', title: 'Send quote', description: '', due_at: iso(1), status: 'open', completed_at: null },
      { id: 't3', lead_id: 'l3', title: 'Far out', description: '', due_at: iso(30), status: 'open', completed_at: null },
      { id: 't4', lead_id: 'l1', title: 'Old one', description: '', due_at: iso(-10), status: 'done', completed_at: iso(-9) },
    ],
  });

  it('defaults to open follow-ups and attaches the lead name', async () => {
    const out = await runners.get_follow_ups(db, {});
    expect(out.total_matching).toBe(3); // t1, t2, t3 are open
    expect(out.follow_ups.find((f) => f.id === 't1').lead_name).toBe('Overdue Co');
  });

  it('overdue_only returns only past-due open follow-ups, flagged overdue:true', async () => {
    const out = await runners.get_follow_ups(db, { overdue_only: true });
    expect(out.follow_ups.map((f) => f.id)).toEqual(['t1']);
    expect(out.follow_ups[0].overdue).toBe(true);
  });

  it('due_within_days bounds the window (0 = due today or already overdue)', async () => {
    const out = await runners.get_follow_ups(db, { due_within_days: 2 });
    expect(out.follow_ups.map((f) => f.id).sort()).toEqual(['t1', 't2']);
  });

  it('status=done returns completed follow-ups, never mixed with open ones', async () => {
    const out = await runners.get_follow_ups(db, { status: 'done' });
    expect(out.follow_ups.map((f) => f.id)).toEqual(['t4']);
  });

  it('lead_id scopes to one lead\'s follow-ups', async () => {
    const out = await runners.get_follow_ups(db, { lead_id: 'l1' });
    expect(out.follow_ups.map((f) => f.id)).toEqual(['t1']);
  });
});

describe('get_attention', () => {
  const now = Date.now();
  const daysAgo = (n) => new Date(now - n * 86400000).toISOString();
  const inDays = (n) => new Date(now + n * 86400000).toISOString();
  const db = fakeDb({
    leads: [
      lead({ id: 'hot1', name: 'Hot Overdue', stage: 'contacted', opportunity_score: 85, next_action: null }), // has an overdue task — still "has a follow-up", just a late one
      lead({ id: 'hot2', name: 'Hot But Scheduled', stage: 'contacted', opportunity_score: 90, next_action: null }), // has an open (not overdue) task below
      lead({ id: 'hot3', name: 'Hot No-Action', stage: 'new', opportunity_score: 85, next_action: null }), // no task, no next_action at all
      lead({ id: 'low', name: 'Low Score', stage: 'new', opportunity_score: 20, next_action: null }),
      lead({ id: 'stale1', name: 'Gone Quiet', stage: 'replied', opportunity_score: 50 }),
      lead({ id: 'fresh1', name: 'Fresh Lead', stage: 'new', opportunity_score: 50 }),
      lead({ id: 'wonlead', name: 'Won Deal', stage: 'won', opportunity_score: 95, next_action: null }), // excluded: not open
    ],
    tasks: [
      { id: 'ot1', lead_id: 'hot1', title: 'x', due_at: daysAgo(3), status: 'open' }, // overdue
      { id: 'ot2', lead_id: 'hot2', title: 'y', due_at: inDays(5), status: 'open' }, // open but not overdue — excludes hot2 from high_score_no_next_action
    ],
    lead_history: [
      { lead_id: 'stale1', at: daysAgo(30), kind: 'note', body: 'old note' },
      { lead_id: 'fresh1', at: daysAgo(1), kind: 'note', body: 'just talked' },
      { lead_id: 'hot1', at: daysAgo(1), kind: 'stage_change', body: 'Moved to Contacted' },
    ],
  });

  it('counts the one overdue follow-up', async () => {
    const out = await runners.get_attention(db, {});
    expect(out.overdue_follow_ups.count).toBe(1);
    expect(out.overdue_follow_ups.items[0].lead_name).toBe('Hot Overdue');
  });

  it('high_score_no_next_action excludes any lead that already has an open follow-up, overdue or not', async () => {
    const out = await runners.get_attention(db, {});
    const names = out.high_score_no_next_action.items.map((i) => i.lead_name);
    expect(names).toContain('Hot No-Action'); // no task at all
    expect(names).not.toContain('Hot Overdue'); // DOES have a follow-up — it's just late, not missing
    expect(names).not.toContain('Hot But Scheduled'); // has ot2, an open task
    expect(names).not.toContain('Low Score'); // below the default threshold (70)
    expect(names).not.toContain('Won Deal'); // not an open-pipeline stage
  });

  it('stale_leads flags only the open lead with no activity inside the window', async () => {
    const out = await runners.get_attention(db, { stale_days: 14 });
    const names = out.stale_leads.items.map((i) => i.lead_name);
    expect(names).toContain('Gone Quiet');
    expect(names).not.toContain('Fresh Lead');
  });

  it('a lead with zero history at all also counts as stale (never "never" treated as recent)', async () => {
    const out = await runners.get_attention(db, { stale_days: 14 });
    // 'Low Score' and 'Hot But Scheduled' have no lead_history rows in the fixture
    const names = out.stale_leads.items.map((i) => i.lead_name);
    expect(names).toContain('Low Score');
  });

  it('recently_moved reports stage_change history within the window, with the lead attached', async () => {
    const out = await runners.get_attention(db, { recent_move_days: 7 });
    expect(out.recently_moved.count).toBe(1);
    expect(out.recently_moved.items[0]).toMatchObject({ lead_name: 'Hot Overdue', body: 'Moved to Contacted' });
  });

  it('score_threshold is configurable', async () => {
    const out = await runners.get_attention(db, { score_threshold: 10 });
    const names = out.high_score_no_next_action.items.map((i) => i.lead_name);
    expect(names).toContain('Low Score'); // 20 >= 10 now
  });
});
