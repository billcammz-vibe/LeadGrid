// @vitest-environment jsdom
// The committed jsdom harness: boots the REAL app (src/main.js + the real index.html) in demo mode, so
// the in-memory demo backend supplies the data and nothing touches the network or Supabase. Then it
// drives the real views and the optimistic-write rollback. See tests/README.md.
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
const body = html.slice(html.indexOf('<body'), html.indexOf('</body>')).replace(/<body[^>]*>/, '').replace(/<script[\s\S]*?<\/script>/g, '');

const until = async (fn, ms = 4000) => {
  const t0 = Date.now();
  for (;;) {
    try { const v = fn(); if (v) return v; } catch { /* not yet */ }
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for: ' + fn);
    await new Promise((r) => setTimeout(r, 15));
  }
};
const $ = (s) => document.querySelector(s);

let S, D, SB, H;
beforeAll(async () => {
  vi.stubEnv('VITE_DEMO_MODE', 'true');
  document.body.innerHTML = body;
  Object.defineProperty(window, 'matchMedia', { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }), configurable: true });
  window.scrollTo = () => {};
  Element.prototype.scrollIntoView = () => {};
  globalThis.fetch = () => { throw new Error('the demo must never call fetch'); };
  await import('../src/main.js');
  S = await import('../src/state.js');
  D = await import('../src/data.js');
  SB = await import('../src/sb.js');
  H = await import('../src/history.js');
  await until(() => S.LEADS.length > 0 && $('#nb-crm') && $('#nb-crm').textContent.trim() !== '0');
}, 20000);
afterEach(() => vi.restoreAllMocks());

describe('the demo app boots under jsdom', () => {
  it('shows the Demo data banner and the fake visitor, and loads seeded leads', () => {
    expect($('#demobanner').textContent).toMatch(/Demo data/);
    expect($('#sfName').textContent).toMatch(/Demo visitor/);
    expect(S.LEADS.length).toBeGreaterThan(5);
  });

  it('renders the dashboard, CRM and Compliance views', async () => {
    const { go } = await import('../src/router.js');
    go('dashboard');
    expect($('#v-dashboard').innerHTML.length).toBeGreaterThan(200);
    go('crm');
    expect($('#v-crm').innerHTML).toContain(S.LEADS[0].name.slice(0, 6));
    go('compliance');
    await until(() => /suppress/i.test($('#v-compliance').textContent));
    expect($('#v-compliance').textContent).toMatch(/consent/i);
  });

  it('opens the lead drawer with the consent block and the AI summary', async () => {
    const { openLead } = await import('../src/drawer.js');
    openLead(S.LEADS[0].id);
    expect($('#drawerbody').innerHTML.length).toBeGreaterThan(200);
    expect($('#consent-sec')).not.toBeNull();
    await until(() => $('#ai-email .emailbox textarea'));
    expect($('#ai-email .emailbox textarea').value).toMatch(/unsubscribe|removed from my list/i); // the CASL footer is on every draft
  });
});

/* ---- optimistic writes are rolled back when the database refuses them ---- */
const failing = (message) => {
  const res = Promise.resolve({ error: { message } });
  const chain = new Proxy(() => chain, { get: (_t, k) => (k === 'then' ? res.then.bind(res) : chain), apply: () => chain });
  return chain;
};
const failWrites = (table) => {
  const real = SB.sb.from.bind(SB.sb);
  return vi.spyOn(SB.sb, 'from').mockImplementation((t) => (t === table ? failing('boom') : real(t)));
};
const settle = () => new Promise((r) => setTimeout(r, 30));
const pick = () => S.LEADS.find((l) => l.stage === 'new') || S.LEADS[0];

describe('keyboard access to non-button controls', () => {
  const press = (el, key) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));

  it('sidebar links are focusable, Enter/Space switch view, and the current one is aria-current', async () => {
    const link = $('#nav a[data-view="crm"]');
    expect(link.getAttribute('tabindex')).toBe('0');
    press(link, 'Enter');
    expect(S.state.view).toBe('crm');
    expect($('#nav a[data-view="crm"]').getAttribute('aria-current')).toBe('page');
    expect($('#nav a[data-view="dashboard"]').hasAttribute('aria-current')).toBe(false);
    press($('#nav a[data-view="dashboard"]'), ' ');
    expect(S.state.view).toBe('dashboard');
  });

  it('a CRM row is focusable and Enter opens its lead', async () => {
    const { go } = await import('../src/router.js');
    go('crm');
    const row = $('#v-crm tr[data-action="open-lead"]');
    expect(row.getAttribute('tabindex')).toBe('0');
    const ev = press(row, 'Enter');
    await until(() => $('.drawer-wrap.open'));
    expect($('#drawerbody').innerHTML.length).toBeGreaterThan(200);
    expect(ev).toBe(false); // default prevented: Space must not also scroll the page
  });

  it('icon-only buttons have an accessible name and no emoji is used as an icon', () => {
    for (const sel of ['[data-action="open-ai"]', '[data-action="close-ai"]', '[data-action="ai-send"]', '[data-action="logout"]']) {
      for (const b of document.querySelectorAll(sel)) expect((b.getAttribute('aria-label') || b.getAttribute('title') || b.textContent).trim()).not.toBe('');
    }
    expect($('#v-crm').innerHTML + ($('#drawerbody') ? $('#drawerbody').innerHTML : '')).not.toContain('🔥');
  });
});

describe('failed writes are undone, not just reported', () => {
  it('setStage puts the stage and the history back and shows the error', async () => {
    const l = pick(); const from = l.stage; const hist = S.HISTORY.length;
    failWrites('leads');
    const to = from === 'contacted' ? 'replied' : 'contacted';
    D.setStage(l.id, to);
    expect(l.stage).toBe(to); // optimistic first
    await settle();
    expect(l.stage).toBe(from);
    expect(S.HISTORY.length).toBe(hist);
    expect($('#dbtoast').textContent).toMatch(/Failed to save stage change.*undone/);
  });

  it('saveLeadNotes restores the old note and the textarea', async () => {
    const l = pick(); const before = l.notes || '';
    document.body.insertAdjacentHTML('beforeend', '<textarea id="lead-notes"></textarea>');
    $('#lead-notes').value = 'a new note';
    failWrites('leads');
    D.saveLeadNotes(l.id);
    expect(l.notes).toBe('a new note');
    await settle();
    expect(l.notes || '').toBe(before);
    expect($('#lead-notes').value).toBe(before);
    $('#lead-notes').remove();
  });

  it('saveLeadValue restores the previous value', async () => {
    const l = pick(); const before = l.value ?? null;
    document.body.insertAdjacentHTML('beforeend', '<input id="lead-value"><select id="lead-pkg"><option value=""></option></select><div id="lead-value-hint"></div>');
    $('#lead-value').value = '4321';
    failWrites('leads');
    D.saveLeadValue(l.id);
    expect(l.value).toBe(4321);
    await settle();
    expect(l.value ?? null).toBe(before);
    ['#lead-value', '#lead-pkg', '#lead-value-hint'].forEach((s) => $(s).remove());
  });

  it('saveLeadNextAction restores the previous next action', async () => {
    const l = pick(); const before = l.nextAction || '';
    document.body.insertAdjacentHTML('beforeend', '<input id="lead-next"><input id="lead-next-at">');
    $('#lead-next').value = 'call them tomorrow';
    failWrites('leads');
    D.saveLeadNextAction(l.id);
    expect(l.nextAction).toBe('call them tomorrow');
    await settle();
    expect(l.nextAction || '').toBe(before);
    $('#lead-next').remove(); $('#lead-next-at').remove();
  });

  it('deleteLead brings the lead, its events and its history back', async () => {
    const l = S.LEADS.find((x) => S.HISTORY.some((h) => h.leadId === x.id)) || pick();
    const n = S.LEADS.length; const ev = S.EVENTS.filter((e) => e.leadId === l.id).length; const hs = S.HISTORY.filter((h) => h.leadId === l.id).length;
    failWrites('leads');
    D.deleteLead(l.id);
    expect(S.LEADS.length).toBe(n - 1);
    await settle();
    expect(S.LEADS.length).toBe(n);
    expect(S.LEADS.find((x) => x.id === l.id)).toBe(l);
    expect(S.EVENTS.filter((e) => e.leadId === l.id).length).toBe(ev);
    expect(S.HISTORY.filter((h) => h.leadId === l.id).length).toBe(hs);
  });

  it('saveNewLead removes the lead it optimistically added', async () => {
    const nl = { ...pick(), id: 'l_new_test', sourceId: 'place_new_test', name: 'Rollback Test Co' };
    S.LEADS.push(nl); S.addedProspects.add('place_new_test');
    failWrites('leads');
    D.saveNewLead(nl, 'place_new_test');
    await settle();
    expect(S.LEADS.find((l) => l.id === 'l_new_test')).toBeUndefined();
    expect(S.addedProspects.has('place_new_test')).toBe(false);
  });

  it('a duplicate-key error on saveNewLead is NOT a rollback (already in the CRM)', async () => {
    const nl = { ...pick(), id: 'l_dup_test', sourceId: 'place_dup_test', name: 'Dup Test Co' };
    S.LEADS.push(nl);
    const real = SB.sb.from.bind(SB.sb);
    vi.spyOn(SB.sb, 'from').mockImplementation((t) => (t === 'leads' ? { insert: () => Promise.resolve({ error: { code: '23505', message: 'dup' } }) } : real(t)));
    D.saveNewLead(nl, 'place_dup_test');
    await settle();
    expect(S.LEADS.find((l) => l.id === 'l_dup_test')).toBe(nl);
    S.LEADS.splice(S.LEADS.indexOf(nl), 1);
  });

  it('a write that succeeds keeps its change', async () => {
    const l = pick(); const to = l.stage === 'contacted' ? 'replied' : 'contacted';
    D.setStage(l.id, to);
    await settle();
    expect(l.stage).toBe(to);
  });
});
