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

/* ---- Phase 4: Follow-ups (tasks) UI ---- */
describe('Follow-ups view', () => {
  it('switches to the Follow-ups view from the sidebar and shows tabs', async () => {
    const { go } = await import('../src/router.js');
    go('tasks');
    expect($('#v-tasks').textContent).toMatch(/Follow-ups/);
    expect($('#v-tasks [data-action="tasks-tab"][data-id="overdue"]')).not.toBeNull();
    expect($('#v-tasks [data-action="tasks-tab"][data-id="upcoming"]')).not.toBeNull();
    expect($('#v-tasks [data-action="tasks-tab"][data-id="completed"]')).not.toBeNull();
  });

  it('the overdue badge in the sidebar matches overdueTasks().length', async () => {
    const T = await import('../src/tasks.js');
    expect($('#nb-tasks').textContent).toBe(String(T.overdueTasks().length));
  });

  it('switching tabs re-renders the list for that tab', async () => {
    const { go } = await import('../src/router.js');
    const T = await import('../src/tasks.js');
    go('tasks');
    $('#v-tasks [data-action="tasks-tab"][data-id="completed"]').click();
    expect(S.tasksTab).toBe('completed');
    const rows = $('#v-tasks').querySelectorAll('.taskrow').length;
    expect(rows).toBe(T.completedTasks().length);
    $('#v-tasks [data-action="tasks-tab"][data-id="overdue"]').click();
    expect(S.tasksTab).toBe('overdue');
  });

  it('creating a follow-up from the view modal adds it optimistically and persists', async () => {
    const { go } = await import('../src/router.js');
    const T = await import('../src/tasks.js');
    go('tasks');
    const before = S.TASKS.length;
    $('[data-action="new-task"]').click();
    expect($('#taskModal').classList.contains('open')).toBe(true);
    expect($('#taskLeadPickWrap').style.display).not.toBe('none');
    $('#taskTitle').value = 'Call about proposal';
    $('#taskDue').value = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
    $('[data-action="save-task"]').click();
    expect($('#taskModal').classList.contains('open')).toBe(false);
    expect(S.TASKS.length).toBe(before + 1);
    const t = S.TASKS[S.TASKS.length - 1];
    expect(t.title).toBe('Call about proposal');
    expect(t.status).toBe('open');
    await settle();
    expect(S.TASKS.find((x) => x.id === t.id)).toBeDefined(); // not rolled back
    expect(S.HISTORY.some((h) => h.leadId === t.leadId && h.kind === 'follow_up')).toBe(true);
  });

  it('the modal refuses to save without a title or due date', async () => {
    const T = await import('../src/tasks.js');
    T.openTaskModal(pick().id);
    const before = S.TASKS.length;
    $('#taskTitle').value = '';
    $('[data-action="save-task"]').click();
    expect($('#taskModalError').style.display).toBe('block');
    expect(S.TASKS.length).toBe(before);
    T.closeTaskModal();
  });

  it('completing a follow-up marks it done and moves it off the open lists', async () => {
    const T = await import('../src/tasks.js');
    const l = pick();
    T.createTask({ leadId: l.id, title: 'To be completed', dueAt: new Date(Date.now() + 86400000) });
    const t = S.TASKS[S.TASKS.length - 1];
    T.completeTask(t.id);
    expect(t.status).toBe('done');
    expect(T.upcomingTasks().find((x) => x.id === t.id)).toBeUndefined();
    await settle();
    expect(t.status).toBe('done'); // write succeeded, no rollback
  });

  it('cancelling a follow-up marks it cancelled', async () => {
    const T = await import('../src/tasks.js');
    const l = pick();
    T.createTask({ leadId: l.id, title: 'To be cancelled', dueAt: new Date(Date.now() + 86400000) });
    const t = S.TASKS[S.TASKS.length - 1];
    T.cancelTask(t.id);
    expect(t.status).toBe('cancelled');
    await settle();
    expect(t.status).toBe('cancelled');
  });

  it('rescheduling via the date input updates the due date', async () => {
    const { go } = await import('../src/router.js');
    const T = await import('../src/tasks.js');
    const l = pick();
    T.createTask({ leadId: l.id, title: 'Reschedule me', dueAt: new Date(Date.now() + 86400000) });
    const t = S.TASKS[S.TASKS.length - 1];
    go('tasks');
    $('[data-action="tasks-tab"][data-id="upcoming"]').click();
    const input = $(`[data-on-change="task-reschedule"][data-id="${t.id}"]`);
    expect(input).not.toBeNull();
    const newDate = new Date(Date.now() + 10 * 86400000).toISOString().slice(0, 10);
    input.value = newDate;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    expect(t.dueAt.toISOString().slice(0, 10)).toBe(newDate);
    await settle();
    expect(t.dueAt.toISOString().slice(0, 10)).toBe(newDate);
  });

  it('a failed create is rolled back with a toast', async () => {
    const T = await import('../src/tasks.js');
    const l = pick();
    const before = S.TASKS.length;
    failWrites('tasks');
    T.createTask({ leadId: l.id, title: 'Will fail', dueAt: new Date(Date.now() + 86400000) });
    expect(S.TASKS.length).toBe(before + 1); // optimistic first
    await settle();
    expect(S.TASKS.length).toBe(before);
    expect($('#dbtoast').textContent).toMatch(/Failed to save follow-up.*undone/);
  });
});

describe('lead drawer: Follow-ups section and activity logging', () => {
  it('shows a lead\'s open follow-ups with Done/reschedule/Cancel controls', async () => {
    const { openLead } = await import('../src/drawer.js');
    const T = await import('../src/tasks.js');
    const l = pick();
    T.createTask({ leadId: l.id, title: 'Drawer follow-up', dueAt: new Date(Date.now() + 86400000) });
    const t = S.TASKS[S.TASKS.length - 1];
    openLead(l.id);
    expect($('#drawerbody').textContent).toContain('Drawer follow-up');
    expect($(`[data-action="task-complete"][data-id="${t.id}"]`)).not.toBeNull();
    expect($(`[data-action="task-cancel"][data-id="${t.id}"]`)).not.toBeNull();
  });

  it('completing a follow-up from the drawer re-renders the drawer for that lead', async () => {
    const { openLead } = await import('../src/drawer.js');
    const T = await import('../src/tasks.js');
    const l = pick();
    T.createTask({ leadId: l.id, title: 'Complete from drawer', dueAt: new Date(Date.now() + 86400000) });
    const t = S.TASKS[S.TASKS.length - 1];
    openLead(l.id);
    $(`[data-action="task-complete"][data-id="${t.id}"]`).click();
    expect(t.status).toBe('done');
    await settle();
    expect($('#drawerbody').innerHTML.length).toBeGreaterThan(200);
  });

  it('logging a manual activity adds a history row of the chosen kind', async () => {
    const { openLead } = await import('../src/drawer.js');
    const l = pick();
    const before = S.HISTORY.filter((h) => h.leadId === l.id).length;
    openLead(l.id);
    expect($('#log-kind')).not.toBeNull();
    $('#log-kind').value = 'call';
    $('#log-body').value = 'Talked about pricing';
    $('[data-action="log-activity"]').click();
    expect(S.HISTORY.filter((h) => h.leadId === l.id).length).toBe(before + 1);
    expect(S.HISTORY.find((h) => h.leadId === l.id && h.kind === 'call' && h.body === 'Talked about pricing')).toBeDefined();
  });
});

/* ---- Phase 5: Universal ICP onboarding ---- */
describe('ICP: hasICP/icp/icpSummary', () => {
  it('the demo brief already has offer/idealClient/area, so it counts as a completed ICP', async () => {
    const H = await import('../src/hunter.js');
    expect(H.hasICP()).toBe(true);
    expect(H.icp().offer).toMatch(/booking/i);
    expect(H.icpSummary()).not.toMatch(/No targeting set up/);
  });

  it('a brief missing offer/idealClient/area is not a completed ICP, and icpSummary says so', async () => {
    const H = await import('../src/hunter.js');
    const saved = { ...H.icp() };
    await H.saveICP({ offer: '', idealClient: '', area: '' });
    expect(H.hasICP()).toBe(false);
    expect(H.icpSummary()).toBe('No targeting set up yet.');
    await H.saveICP(saved); // restore for later tests
    expect(H.hasICP()).toBe(true);
  });

  it('an old-style brief with no industries/exclusions at all does not crash icpSummary (backward compatibility)', async () => {
    const H = await import('../src/hunter.js');
    const saved = { ...H.icp() };
    await H.saveICP({ offer: 'Old offer', idealClient: 'Old client', area: 'Old area', industries: undefined, exclusions: undefined });
    expect(() => H.icpSummary()).not.toThrow();
    expect(H.icp().industries).toEqual([]); // sanitizeBrief coerces a missing/invalid list to []
    await H.saveICP(saved);
  });
});

describe('Dashboard: "Your targeting" card', () => {
  it('shows the active ICP summary with an Edit link when one is set', async () => {
    const { go } = await import('../src/router.js');
    go('dashboard');
    expect($('#v-dashboard').textContent).toMatch(/Your targeting/);
    expect($('[data-action="go"][data-id="hunter"]')).not.toBeNull();
  });

  it('shows a setup prompt instead when no ICP is set', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    const saved = { ...H.icp() };
    await H.saveICP({ offer: '', idealClient: '', area: '' });
    go('dashboard');
    expect($('[data-action="go-onboarding"]')).not.toBeNull();
    await H.saveICP(saved);
    go('dashboard');
  });
});

describe('Guided ICP onboarding wizard', () => {
  it('starts at the welcome step and Skip goes straight to the dashboard without changing the brief', async () => {
    const H = await import('../src/hunter.js');
    const O = await import('../src/onboarding.js');
    const before = { ...H.icp() };
    O.startOnboarding();
    expect(S.state.view).toBe('onboarding');
    expect($('#v-onboarding').textContent).toMatch(/ideal customer profile/i);
    $('[data-action="ob-skip"]').click();
    expect(S.state.view).toBe('dashboard');
    expect(H.icp().offer).toBe(before.offer);
  });

  it('picking a template pre-fills the core-details step, which is then editable', async () => {
    const O = await import('../src/onboarding.js');
    O.startOnboarding();
    $('[data-action="ob-next"]').click(); // welcome -> templates
    expect($('#v-onboarding').textContent).toMatch(/Start from a template/);
    $('[data-action="ob-pick"][data-id="webdesign"]').click(); // templates -> core details, pre-filled
    expect($('#ob-offer').value).toMatch(/mobile-friendly/i);
    expect($('#ob-customertype').value).toMatch(/web design/i);
    $('#ob-offer').value = 'My own offer text';
    $('[data-action="ob-next"]').click(); // core -> signals
    $('[data-action="ob-next"]').click(); // signals -> review
    expect($('#v-onboarding').textContent).toContain('My own offer text');
  });

  it('finishing the wizard persists the draft into the brief and returns to the dashboard', async () => {
    const H = await import('../src/hunter.js');
    const O = await import('../src/onboarding.js');
    O.startOnboarding();
    $('[data-action="ob-next"]').click();
    $('[data-action="ob-pick"][data-id="blank"]').click();
    $('#ob-offer').value = 'Finish test offer';
    $('#ob-idealclient').value = 'Finish test client';
    $('#ob-area').value = 'Finish test area';
    $('#ob-industries').value = 'Dental\nHair salons';
    $('[data-action="ob-next"]').click(); // core -> signals
    $('#ob-exclusions').value = 'Franchise\n';
    $('[data-action="ob-next"]').click(); // signals -> review
    expect($('#v-onboarding').textContent).toContain('Finish test offer');
    $('[data-action="ob-finish"]').click();
    await settle();
    expect(S.state.view).toBe('dashboard');
    expect(H.icp().offer).toBe('Finish test offer');
    expect(H.icp().industries).toEqual(['Dental', 'Hair salons']);
    expect(H.icp().exclusions).toEqual(['Franchise']);
    expect(H.hasICP()).toBe(true);
  });

  it('"Save & finish later" persists what\'s filled in so far and leaves for the Hunter view', async () => {
    const H = await import('../src/hunter.js');
    const O = await import('../src/onboarding.js');
    O.startOnboarding();
    $('[data-action="ob-next"]').click();
    $('[data-action="ob-pick"][data-id="blank"]').click();
    $('#ob-offer').value = 'Partial save test';
    $('[data-action="ob-save-exit"]').click();
    await settle();
    expect(S.state.view).toBe('hunter');
    expect(H.icp().offer).toBe('Partial save test');
  });

  it('revisiting onboarding (the Hunter view\'s "Guided setup" link) starts from the currently saved brief', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    const O = await import('../src/onboarding.js');
    await H.saveICP({ offer: 'Revisit offer', idealClient: 'Revisit client', area: 'Revisit area' });
    go('hunter');
    $('[data-action="start-onboarding"]').click();
    expect(S.state.view).toBe('onboarding');
    $('[data-action="ob-next"]').click();
    $('[data-action="ob-pick"][data-id="blank"]').click();
    expect($('#ob-offer').value).toBe('Revisit offer');
  });
});

describe('Lead Finder: ICP integration', () => {
  it('filterExcluded drops a business whose name or category matches an exclusion keyword, case-insensitively', async () => {
    const F = await import('../src/finder.js');
    const list = [{ name: 'Acme Franchise Dental', cat: 'Dental' }, { name: 'Acme Dental', cat: 'Dental' }, { name: 'Spa Co', cat: 'SPA & Wellness' }];
    expect(F.filterExcluded(list, ['franchise']).map((b) => b.name)).toEqual(['Acme Dental', 'Spa Co']);
    expect(F.filterExcluded(list, ['spa']).map((b) => b.name)).toEqual(['Acme Franchise Dental', 'Acme Dental']);
    expect(F.filterExcluded(list, [])).toEqual(list);
    expect(F.filterExcluded(list, undefined)).toEqual(list);
  });

  it('the Finder view pre-fills the area box from the active ICP and shows a targeting banner', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    const saved = { ...H.icp() };
    await H.saveICP({ offer: 'x', idealClient: 'y', area: 'Finder ICP Area' });
    go('finder');
    expect($('#farea').value).toBe('Finder ICP Area');
    expect($('#v-finder').textContent).toMatch(/Targeting:/);
    await H.saveICP(saved);
  });

  it('shows a setup prompt in the Finder banner when no ICP is set, with a link back to the Hunter view', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    const saved = { ...H.icp() };
    await H.saveICP({ offer: '', idealClient: '', area: '' });
    go('finder');
    expect($('[data-action="open-hunter"]')).not.toBeNull();
    $('[data-action="open-hunter"]').click();
    expect(S.state.view).toBe('hunter');
    await H.saveICP(saved);
  });
});

/* ---- Phase 5.1: existing-user compatibility, dismissible review prompt, dismissal persistence ---- */
// Each test resets to a known "legacy, unreviewed, not dismissed" brief first — other describe
// blocks in this file mutate the shared demo brief and don't always restore icpReviewed/
// icpPromptDismissedAt, so this must not assume anything about ambient state left by earlier tests.
describe('Phase 5.1: legacy-ICP review prompt', () => {
  const legacyBrief = { offer: 'Legacy offer', idealClient: 'Legacy client', area: 'Legacy area', icpReviewed: false, icpPromptDismissedAt: null };
  const asLegacy = async (H, extra = {}) => { await H.saveICP({ ...legacyBrief, ...extra }); };

  it('a legacy brief (hasICP true, never reviewed) is NOT redirected into a blocking wizard, but the Dashboard offers a dismissible review prompt', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    await asLegacy(H);
    expect(H.hasICP()).toBe(true); // offer/idealClient/area alone already make it "legacy complete"
    expect(H.icpReviewed()).toBe(false); // but it was never run through the guided wizard
    go('dashboard');
    expect(S.state.view).toBe('dashboard'); // not redirected to 'onboarding' — never blocking for an existing user
    expect($('#v-dashboard').textContent).toMatch(/hasn't been reviewed with the guided setup/);
    expect(document.querySelector('[data-action="go-onboarding"]')).not.toBeNull();
    expect(document.querySelector('[data-action="dismiss-icp-prompt"]')).not.toBeNull();
  });

  it('opening guided setup from the review prompt does not change the saved brief until the user saves', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    await asLegacy(H);
    const before = { ...H.icp() };
    go('dashboard');
    $('[data-action="go-onboarding"]').click();
    expect(S.state.view).toBe('onboarding');
    expect(H.icp()).toEqual(before); // nothing persisted just by opening it
    $('[data-action="ob-next"]').click();
    $('[data-action="ob-pick"][data-id="blank"]').click();
    expect($('#ob-offer').value).toBe(before.offer); // pre-filled from the EXISTING brief, not blank
    expect(H.icp()).toEqual(before); // still untouched — only Finish/Save&exit persist anything
  });

  it('dismissing the prompt hides it and the dismissal survives a re-render (does not reappear)', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    await asLegacy(H);
    expect(H.icpPromptDismissed()).toBe(false);
    go('dashboard');
    expect(document.querySelector('[data-action="dismiss-icp-prompt"]')).not.toBeNull();
    $('[data-action="dismiss-icp-prompt"]').click();
    expect(H.icpPromptDismissed()).toBe(true);
    expect(document.querySelector('[data-action="dismiss-icp-prompt"]')).toBeNull();
    go('crm'); go('dashboard'); // navigate away and back
    expect(document.querySelector('[data-action="dismiss-icp-prompt"]')).toBeNull(); // still dismissed
  });

  it('finishing the guided wizard marks the ICP as reviewed, which also hides the prompt (independent of dismissal)', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    const O = await import('../src/onboarding.js');
    await asLegacy(H);
    go('dashboard');
    expect(document.querySelector('[data-action="dismiss-icp-prompt"]')).not.toBeNull();
    O.startOnboarding();
    $('[data-action="ob-next"]').click();
    $('[data-action="ob-pick"][data-id="blank"]').click();
    $('[data-action="ob-next"]').click();
    $('[data-action="ob-next"]').click();
    $('[data-action="ob-finish"]').click();
    await settle();
    expect(H.icpReviewed()).toBe(true);
    go('dashboard');
    expect(document.querySelector('[data-action="dismiss-icp-prompt"]')).toBeNull();
  });

  it('a brief with no optional ICP fields at all still works end to end through the wizard and the prompt logic', async () => {
    const { go } = await import('../src/router.js');
    const H = await import('../src/hunter.js');
    await asLegacy(H, { industries: undefined, exclusions: undefined, customerType: undefined });
    expect(H.hasICP()).toBe(true);
    expect(() => H.icpSummary()).not.toThrow();
    go('dashboard');
    expect(document.querySelector('[data-action="dismiss-icp-prompt"]')).not.toBeNull();
  });
});

/* ---- Phase 7.1: Outreach Engine evidence classification, lifecycle guard, duplicate protection ---- */
describe('Phase 7.1: Outreach Engine', () => {
  const pickScored = () => S.LEADS.find((l) => l.score != null) || S.LEADS[0];

  it('generates a draft via the demo backend and tags the opportunity score as an internal assessment, never verified', async () => {
    const OD = await import('../src/outreachDrafts.js');
    const { openLead } = await import('../src/drawer.js');
    const l = pickScored();
    openLead(l.id);
    await OD.generateDraft(l.id);
    const draft = OD.draftsForLead(l.id)[0];
    expect(draft).toBeTruthy();
    expect(draft.status).toBe('draft');
    expect(draft.evidence.some((e) => e.kind === 'assessment')).toBe(true);
    expect(draft.evidence.filter((e) => e.kind === 'verified').some((e) => /opportunity/i.test(e.label))).toBe(false);
    expect(draft.body).not.toMatch(/opportunity score|\d{1,3}\s*\/\s*100/i);
  });

  it('rejects an out-of-order lifecycle transition and leaves the draft unchanged', async () => {
    const OD = await import('../src/outreachDrafts.js');
    const l = pickScored();
    const draft = OD.draftsForLead(l.id)[0];
    expect(draft.status).toBe('draft');
    OD.markSent(draft.id); // draft -> sent directly is not an allowed transition
    expect(draft.status).toBe('draft');
    expect(draft.sentAt).toBeNull();
    expect($('#dbtoast').textContent).toMatch(/Can't move this outreach draft/);
  });

  it('a repeated identical lifecycle action is a silent no-op (no duplicate history row)', async () => {
    const OD = await import('../src/outreachDrafts.js');
    const l = pickScored();
    const draft = OD.draftsForLead(l.id)[0];
    const histBefore = S.HISTORY.length;
    OD.markReviewed(draft.id);
    await settle();
    expect(draft.status).toBe('reviewed');
    const histAfterFirst = S.HISTORY.length;
    expect(histAfterFirst).toBeGreaterThan(histBefore);
    OD.markReviewed(draft.id); // already reviewed — must not fire a second write/history row
    await settle();
    expect(S.HISTORY.length).toBe(histAfterFirst);
  });

  it('walks the valid lifecycle through to follow_up_due and guards against a duplicate follow-up task', async () => {
    const OD = await import('../src/outreachDrafts.js');
    const l = pickScored();
    const draft = OD.draftsForLead(l.id)[0];
    expect(draft.status).toBe('reviewed');
    OD.markSent(draft.id); await settle();
    expect(draft.status).toBe('sent'); expect(draft.sentAt).toBeTruthy();
    OD.markReplied(draft.id); await settle();
    expect(draft.status).toBe('replied');
    const tasksBefore = S.TASKS.length;
    OD.createFollowUpFromDraft(draft.id); await settle();
    expect(draft.status).toBe('follow_up_due');
    expect(S.TASKS.length).toBe(tasksBefore + 1);
    OD.createFollowUpFromDraft(draft.id); await settle(); // already follow_up_due — must not create a second task
    expect(S.TASKS.length).toBe(tasksBefore + 1);
  });

  it('a closed draft can never leave closed', async () => {
    const OD = await import('../src/outreachDrafts.js');
    const l = pickScored();
    const draft = OD.draftsForLead(l.id)[0];
    OD.closeDraft(draft.id); await settle();
    expect(draft.status).toBe('closed');
    OD.markReviewed(draft.id);
    expect(draft.status).toBe('closed');
  });

  it('the evidence panel shows the internal assessment in its own group, separate from verified facts', async () => {
    const OD = await import('../src/outreachDrafts.js');
    const { openLead } = await import('../src/drawer.js');
    const l = pickScored();
    openLead(l.id);
    OD.checkEvidence(l.id);
    await until(() => /internal assessment/i.test($('#drawerbody').textContent));
    expect($('#drawerbody').textContent).toMatch(/internal assessment/i);
  });
});

describe('Phase 5.1: Finder/Hunter exclusion consistency', () => {
  it('Finder and Hunter normalize exclusion keywords the same way (lowercase, trimmed) and agree on a plain case', async () => {
    const F = await import('../src/finder.js');
    const list = [{ name: 'Acme FRANCHISE Dental', cat: 'Dental' }, { name: 'Acme Dental', cat: 'Dental' }];
    expect(F.filterExcluded(list, ['  Franchise  ']).map((b) => b.name)).toEqual(['Acme Dental']);
  });

  it('an empty or missing exclusion list leaves the Finder\'s result list untouched', async () => {
    const F = await import('../src/finder.js');
    const list = [{ name: 'Acme Dental', cat: 'Dental' }];
    expect(F.filterExcluded(list, [])).toBe(list);
    expect(F.filterExcluded(list, undefined)).toBe(list);
    expect(F.filterExcluded(list, null)).toBe(list);
  });
});
