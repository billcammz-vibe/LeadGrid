// The public demo's whole backend, in the browser. It stands in for the two things the real app talks to:
//   - the Supabase client (`sb`): an in-memory database seeded from fixtures.mjs, with the same
//     query-builder calls the app uses (from/select/insert/update/upsert/delete/eq/order/limit/
//     single/maybeSingle, rpc) and a fake signed-in "Demo visitor";
//   - `apiFetch`: answers every /api/* call from canned fixtures, so no paid API is ever reached.
// Nothing here touches the network: no fetch(), no WebSocket, no storage. Edits last until the page is
// reloaded. This module has no side effects on import, so builds without VITE_DEMO_MODE drop it.
import * as F from './fixtures.mjs';
import { huntStage } from './hunt.js';
import { demoFooter } from './footer.js';
import { matchSuppression, dbSuppressionToClient, normAddress, isEmail, REASONS } from '../suppress.js';

const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const sleep = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
const slug = (s) => String(s || '').toLowerCase().replace(/\s*\(sample\)\s*/g, '').replace(/[^a-z0-9]+/g, '');
const plain = (s) => String(s || '').replace(/\s*\(sample\)\s*/g, '');

/* ------------------------------------------------------------------ in-memory database */

export function seedDatabase() {
  return clone({
    reps: F.reps, leads: F.leads, events: F.events, lead_history: F.history, tasks: F.tasks,
    hunter_settings: [{ id: 'default', brief: F.brief }], workspace_settings: [],
    hunts: F.hunts, api_usage: F.usage, consent_records: F.consent, suppressions: F.suppressions,
  });
}

function project(row, cols) {
  if (!cols || cols === '*') return row;
  const keep = String(cols).split(',').map((c) => c.trim()).filter(Boolean);
  const out = {};
  keep.forEach((c) => { if (c in row) out[c] = row[c]; });
  return out;
}

let counter = 0;
const newId = () => (globalThis.crypto && crypto.randomUUID ? crypto.randomUUID() : `demo-${Date.now()}-${++counter}`);

function builder(db, name) {
  const q = { op: 'select', payload: null, cols: '*', filters: [], order: null, limit: null, single: null, returning: false };
  const api = {
    select(cols) { if (q.op === 'select') q.cols = cols || '*'; else { q.returning = true; if (cols) q.cols = cols; } return api; },
    insert(p) { q.op = 'insert'; q.payload = p; return api; },
    update(p) { q.op = 'update'; q.payload = p; return api; },
    upsert(p) { q.op = 'upsert'; q.payload = p; return api; },
    delete() { q.op = 'delete'; return api; },
    eq(c, v) { q.filters.push([c, v]); return api; },
    order(c, o) { q.order = [c, !(o && o.ascending === false)]; return api; },
    limit(n) { q.limit = n; return api; },
    maybeSingle() { q.single = 'maybe'; return api; },
    single() { q.single = 'one'; return api; },
    then(res, rej) { return Promise.resolve().then(run).then(res, rej); },
  };
  const table = () => db[name] || (db[name] = []);
  const matches = (row) => q.filters.every(([c, v]) => row[c] === v);
  const shape = (rows) => {
    const out = rows.map((r) => project(clone(r), q.cols));
    if (q.single === 'one') return out.length === 1 ? { data: out[0], error: null } : { data: null, error: { message: 'Expected one row, got ' + out.length, code: 'PGRST116' } };
    if (q.single === 'maybe') return { data: out[0] || null, error: null };
    return { data: out, error: null };
  };
  function run() {
    const t = table();
    if (q.op === 'select') {
      let rows = t.filter(matches);
      if (q.order) { const [c, asc] = q.order; rows = [...rows].sort((a, b) => (a[c] > b[c] ? 1 : a[c] < b[c] ? -1 : 0) * (asc ? 1 : -1)); }
      if (q.limit != null) rows = rows.slice(0, q.limit);
      return shape(rows);
    }
    if (q.op === 'insert') {
      const added = [];
      for (const p of [].concat(q.payload)) {
        // the real table has a unique index on leads.source_id
        if (name === 'leads' && p.source_id && t.some((r) => r.source_id === p.source_id)) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } };
        if (name === 'suppressions' && t.some((r) => r.address === p.address && !r.lifted_at)) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "suppressions_active_uniq"' } };
        const row = { id: newId(), created_at: new Date().toISOString(), owner_id: F.demoUser.id, ...clone(p) };
        t.push(row); added.push(row);
      }
      return q.returning ? shape(added) : { data: null, error: null };
    }
    if (q.op === 'update') {
      if (name === 'suppressions' && Object.keys(q.payload).some((k) => !['lifted_at', 'lifted_note'].includes(k))) return { data: null, error: { message: 'a suppression cannot be edited; lift it and add a new one' } };
      if (name === 'consent_records') return { data: [], error: null }; // append-only: no update policy
      const hit = t.filter(matches);
      hit.forEach((r) => Object.assign(r, clone(q.payload)));
      return q.returning ? shape(hit) : { data: null, error: null };
    }
    if (q.op === 'upsert') {
      const out = [];
      for (const p of [].concat(q.payload)) {
        const row = t.find((r) => r.id === p.id);
        if (row) { Object.assign(row, clone(p)); out.push(row); } else { const n = { owner_id: F.demoUser.id, created_at: new Date().toISOString(), ...clone(p) }; if (n.id == null) n.id = newId(); t.push(n); out.push(n); }
      }
      return q.returning ? shape(out) : { data: null, error: null };
    }
    if (q.op === 'delete') {
      if (name === 'suppressions' || name === 'consent_records') return { data: null, error: null }; // no delete policy
      const gone = t.filter(matches);
      db[name] = t.filter((r) => !gone.includes(r));
      return { data: q.returning ? clone(gone) : null, error: null };
    }
    return { data: null, error: { message: 'unsupported' } };
  }
  return api;
}

/* ------------------------------------------------------------------ fake Supabase client */

export function createDemoSupabase(db) {
  const session = { access_token: 'demo', token_type: 'bearer', expires_in: 3600, refresh_token: 'demo', user: clone(F.demoUser) };
  return {
    from: (name) => builder(db, name),
    // usage_by_route(p_since): the dashboard's spend panel
    rpc: async (fn, args) => {
      if (fn !== 'usage_by_route') return { data: null, error: { message: 'unknown function ' + fn } };
      const since = new Date(args && args.p_since).getTime() || 0;
      const by = new Map();
      db.api_usage.filter((r) => new Date(r.created_at).getTime() >= since).forEach((r) => {
        const x = by.get(r.route) || { route: r.route, calls: 0, cost: 0, unpriced: 0 };
        x.calls++; x.cost += Number(r.estimated_cost) || 0; by.set(r.route, x);
      });
      return { data: [...by.values()], error: null };
    },
    auth: {
      getSession: async () => ({ data: { session }, error: null }),
      onAuthStateChange(cb) { setTimeout(() => cb('SIGNED_IN', session), 0); return { data: { subscription: { unsubscribe() {} } } }; },
      signInWithPassword: async () => ({ data: { session }, error: null }),
      signInAnonymously: async () => ({ data: { session }, error: null }),
      signOut: async () => { if (typeof location !== 'undefined') location.reload(); return { error: null }; },
    },
  };
}

/* ------------------------------------------------------------------ fake /api/* */

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const parse = (opts) => { try { return JSON.parse((opts && opts.body) || '{}'); } catch { return {}; } };
const hashN = (s) => [...String(s)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);

function assistantAnswer(db, question) {
  const q = String(question || '').toLowerCase();
  const open = db.leads.filter((l) => !['won', 'lost'].includes(l.stage));
  const rep = (id) => (db.reps.find((r) => r.id === id) || {}).name || 'unassigned';
  if (/(rep|underload|workload|busy)/.test(q)) {
    const rows = db.reps.map((r) => ({ name: r.name, n: open.filter((l) => l.rep_id === r.id).length })).sort((a, b) => a.n - b.n);
    return { text: `**${rows[0].name}** has the lightest load with ${rows[0].n} open leads.\n${rows.map((r) => `- ${r.name}: ${r.n} open`).join('\n')}`, tools: ['get_rep_load'] };
  }
  if (/(unanswered|complain|review)/.test(q)) {
    const hit = db.leads.filter((l) => (l.gaps || []).some((g) => g.type === 'unanswered'));
    return { text: `${hit.length} leads have reviews saying calls or emails go unanswered:\n${hit.slice(0, 5).map((l) => `- **${plain(l.name)}** — ${l.gap_summary}`).join('\n')}`, tools: ['query_leads'] };
  }
  if (/(area|summar|pipeline|total|worth)/.test(q)) {
    const val = open.reduce((a, l) => a + (Number(l.value) || 0), 0);
    return { text: `You have **${open.length} open leads** worth **$${val.toLocaleString()}** where a value is set, plus ${db.leads.filter((l) => l.stage === 'won').length} won.\nAll of them are in Toronto in this demo.`, tools: ['get_pipeline_summary'] };
  }
  const top = [...open].sort((a, b) => (b.score || 0) - (a.score || 0)).slice(0, 3);
  return { text: `Here are the three leads I'd call first:\n${top.map((l) => `- **${plain(l.name)}** (score ${l.score}, ${rep(l.rep_id)}) — ${l.gap_summary}`).join('\n')}\n\nThis is the demo: answers are scripted from the sample data, not generated.`, tools: ['query_leads'] };
}

// Phase 7.1 item 5: the new drawer Outreach section called these two routes with nothing behind
// them in the demo (they fell through to the generic 404 below), so the feature was broken on the
// public demo deployment — an "obvious integration issue" this fix closes. A compact stand-in for
// server/outreachContext.js's evidence tagging, not a port of it: same categories (verified/
// assessments/interpretations/unknown), same rule that an opportunity score is an assessment, never
// a verified fact (see CLAUDE.md's Outreach Engine section).
function outreachContextFor(db, body) {
  const lead = db.leads.find((l) => l.id === body.leadId);
  if (!lead) return { error: 'No lead with that id' };
  const verified = [], assessments = [], interpretations = [], unknown = [];
  const push = (list, label, detail, sourceUrl) => list.push({ label, detail, sourceUrl: sourceUrl || null });
  push(verified, 'Business', `${plain(lead.name)}${lead.cat ? ' — ' + lead.cat : ''}${lead.city ? ' (' + lead.city + ')' : ''}`);
  if (lead.rating != null && lead.review_count != null) push(verified, 'Google rating', `${lead.rating}★ from ${lead.review_count} reviews`);
  push(verified, 'Website', lead.website ? (lead.web || 'has a website') : 'No website linked on their Google profile', lead.web || null);
  let found = false;
  const audit = lead.site_audit;
  if (audit && Array.isArray(audit.issues) && audit.issues.length) { push(verified, 'Site check found', audit.issues.join(', ')); found = true; }
  const complaints = (lead.reviews || []).filter((r) => r.complaint).slice(0, 3);
  complaints.forEach((r) => push(verified, 'Review signal', r.theme ? `A saved review matches the theme "${r.theme}"` : 'A saved review reports a complaint'));
  if (complaints.length) found = true;
  if (lead.notes) push(interpretations, 'CRM note', lead.notes);
  if (lead.score != null) push(assessments, 'LeadGrid internal opportunity assessment', `${lead.score}/100 — this is LeadGrid's own internal scoring of this lead, not something verified about the business`);
  else unknown.push('No unified opportunity score computed yet for this lead.');
  let signal = null;
  const sig = body.signalId ? (db.lead_signals || []).find((s) => s.id === body.signalId) : null;
  if (sig) { signal = sig; push(verified, 'Detected change', sig.summary, sig.source_url || null); found = true; }
  if (!found) unknown.push('No independently confirmed business problem or opportunity was found — personalization will be limited.');
  const priorOutreach = (db.outreach_drafts || []).filter((d) => d.lead_id === lead.id && d.sent_at)
    .map((d) => ({ objective: d.objective, label: d.objective_label || d.objective, status: d.status, sentAt: d.sent_at }));
  if (!priorOutreach.length) unknown.push('No previous outreach has been sent to this lead through LeadGrid.');
  const evidenceQuality = Math.max(0, Math.min(100, 10 + Math.min(30, complaints.length * 10) + (audit && audit.issues && audit.issues.length ? 15 : 0) + (signal ? 25 : 0)));
  return {
    leadId: lead.id, contact: { email: lead.email || null, web: lead.web || null },
    objective: body.objective, objectiveLabel: body.objectiveLabel || body.objective,
    verified, assessments, interpretations, unknown,
    evidence: [...verified.map((v) => ({ ...v, kind: 'verified' })), ...assessments.map((v) => ({ ...v, kind: 'assessment' })), ...interpretations.map((v) => ({ ...v, kind: 'interpretation' }))],
    signal: signal ? { id: signal.id, category: signal.category, summary: signal.summary, evidence: signal.evidence, sourceUrl: signal.source_url } : null,
    priorOutreach, icp: {}, evidenceQuality, suggestedObjectives: [], warnings: [],
  };
}

function emailFor(body) {
  const l = body.lead || {}, s = body.sender || {};
  const name = plain(l.name) || 'your business', v = Number(body.variant) || 0;
  const hook = (l.complaints && l.complaints[0]) ? `a recent review says "${String(l.complaints[0]).slice(0, 90).replace(/\s+\S*$/, '')}…"` : (l.gapSummary || 'a small gap on your website');
  const subjects = [`A quick idea for ${name}`, `Booking at ${name}`, `One thing I noticed about ${name}`];
  return {
    subject: subjects[v % 3],
    body: `Hi there,\n\nI was reading about ${name} and noticed ${hook}.\n\nOne small idea: a mobile-friendly booking page linked from your Google profile, so people can book without calling. I'm happy to mock one up for free so you can see it.\n\nWould it be useful if I sent that over?\n\nBest,\n${s.name || 'Alex Morgan'}\n\n${demoFooter(s)}`,
    angle: 'unanswered', model: 'demo',
  };
}

// Returns a Response, like fetch. `delay` simulates network time; tests pass 0.
export function createDemoFetch(db, { delay = 450 } = {}) {
  return async function demoFetch(url, opts) {
    const u = new URL(url, 'http://demo.invalid');
    const path = u.pathname, body = parse(opts);
    const latency = (n) => sleep(delay ? n : 0);
    if (path === '/api/hunt') {
      await latency(250 + (hashN(JSON.stringify(body.voter || body.scoutId || body.stage)) % 600));
      try {
        if (body.stage === 'draft') { // like the real route: leave out leads whose contact is on the suppression list
          const list = db.suppressions.map(dbSuppressionToClient);
          const kept = [], skipped = [];
          (body.leads || []).forEach((l) => { const h = matchSuppression({ email: isEmail(normAddress(l.contact)) ? l.contact : '', web: l.link }, list); if (h) skipped.push({ id: l.id, address: h.address, reason: h.reason }); else kept.push(l); });
          return json({ ...huntStage({ ...body, leads: kept }), skipped });
        }
        return json(huntStage(body));
      } catch (e) { return json({ error: e.message }, e.status || 500); }
    }
    if (path === '/api/places-search') { await latency(700); return json({ places: F.api.places }); }
    if (path === '/api/site-audit') {
      await latency(900);
      const h = hashN(body.url || ''), speed = 28 + (h % 55), hasBooking = h % 3 === 0;
      const issues = [speed < 50 && 'slow load speed', !hasBooking && 'no online booking link', h % 5 === 0 && 'not mobile friendly'].filter(Boolean);
      return json({ url: body.url, speedScore: speed, mobileOk: h % 5 !== 0, httpsOk: true, hasBooking, issues, checkedAt: new Date().toISOString() });
    }
    if (path === '/api/socials') {
      await latency(600);
      const s = slug(u.searchParams.get('name'));
      return json(s ? { instagram: s, instagramSource: 'site', facebook: s, facebookSource: 'search' } : { error: 'No name to search for' });
    }
    if (path === '/api/summarize-reviews') {
      await latency(800);
      const n = (body.reviews || []).length;
      return json(n ? { ...clone(F.api.summary), reviewsUsed: n, model: 'demo' } : { themes: [], summary: '', reviewsUsed: 0, model: 'demo' });
    }
    if (path === '/api/generate-email') {
      await latency(900);
      const hit = matchSuppression({ email: body.to, web: body.lead && body.lead.web }, db.suppressions.map(dbSuppressionToClient));
      if (hit) return json({ error: `${hit.address} is on your suppression list (${(REASONS[hit.reason] || hit.reason).toLowerCase()}), so nothing was drafted.`, code: 'suppressed' }, 409);
      return json(emailFor(body));
    }
    if (path === '/api/outreach-context') {
      await latency(400);
      return json(outreachContextFor(db, body));
    }
    if (path === '/api/outreach-draft') {
      await latency(900);
      const ctx = outreachContextFor(db, body);
      if (ctx.error) return json({ error: ctx.error }, 404);
      const hit = matchSuppression({ email: ctx.contact.email, web: ctx.contact.web }, db.suppressions.map(dbSuppressionToClient));
      if (hit) return json({ error: `${hit.address} is on your suppression list (${(REASONS[hit.reason] || hit.reason).toLowerCase()}), so nothing was drafted.`, code: 'suppressed' }, 409);
      const lead = db.leads.find((l) => l.id === body.leadId);
      const name = plain(lead.name), senderName = (body.sender && body.sender.name) || 'Alex Morgan';
      const subject = `A quick idea for ${name}`;
      const draftBody = `Hi there,\n\nI was looking into ${name} and noticed ${ctx.verified[2] ? ctx.verified[2].detail : 'a small gap worth a quick look'}.\n\nHappy to send over a free mockup if that would help — no obligation either way.\n\nBest,\n${senderName}\n\n${demoFooter(body.sender || {})}`;
      return json({ subject, body: draftBody, model: 'demo', messageHash: 'demo' + hashN(subject + draftBody), evidence: ctx.evidence, warnings: [] });
    }
    if (path === '/api/assistant') {
      await latency(900);
      const msgs = body.messages || [];
      const a = assistantAnswer(db, (msgs[msgs.length - 1] || {}).content);
      return json({ answer: a.text, toolCalls: a.tools.map((name) => ({ name })) });
    }
    return json({ error: 'Not available in the demo' }, 404);
  };
}

/* ------------------------------------------------------------------ the whole backend */

export function createDemoBackend(opts) {
  const db = seedDatabase();
  return { db, sb: createDemoSupabase(db), fetch: createDemoFetch(db, opts) };
}
