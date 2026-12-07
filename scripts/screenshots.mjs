// Regenerates docs/screenshots/*.png for the README from FICTIONAL sample data.
//
//   npm run screenshots
//
// It starts a throw-away Vite dev server pointed at a fake Supabase URL, drives the real app in
// headless Chrome, and answers every Supabase / api/* request from src/demo/fixtures.mjs.
// Nothing real is contacted: any request that isn't the local server, the fake Supabase host or a
// font file is aborted. Needs Google Chrome (or set CHROME_PATH).
import { spawn } from 'node:child_process';
import { mkdirSync, existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import * as F from '../src/demo/fixtures.mjs';

const PORT = 5199;
const SB = 'https://demo.supabase.test';
const OUT = new URL('../docs/screenshots/', import.meta.url).pathname;
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}; set CHROME_PATH`);
mkdirSync(OUT, { recursive: true });

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const exp = Math.floor(Date.now() / 1000) + 3600;
const jwt = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: 'demo-user', role: 'authenticated', aud: 'authenticated', email: 'demo@example.com', exp })}.sig`;
const user = { id: 'demo-user', aud: 'authenticated', role: 'authenticated', email: 'demo@example.com', app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() };
const session = { access_token: jwt, token_type: 'bearer', expires_in: 3600, expires_at: exp, refresh_token: 'demo-refresh', user };

const tables = {
  reps: F.reps, leads: F.leads, events: F.events, lead_history: F.history,
  hunter_settings: [{ id: 'default', brief: F.brief }], workspace_settings: [],
  hunts: F.hunts, api_usage: [],
};

const server = spawn('npx', ['vite', '--port', String(PORT), '--strictPort'], {
  env: { ...process.env, VITE_SUPABASE_URL: SB, VITE_SUPABASE_ANON_KEY: 'demo-anon-key', VITE_DEV_EMAIL: 'demo@example.com', VITE_DEV_PASSWORD: 'demo' },
  stdio: 'ignore',
});
const stop = () => { try { server.kill(); } catch { /* already gone */ } };
process.on('exit', stop);

async function up() {
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`http://localhost:${PORT}/`)).ok) return; } catch { /* not yet */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('dev server did not start');
}

const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' }, body: JSON.stringify(body) });

try {
  await up();
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, deviceScaleFactor: 1.5 });
  const blocked = [];
  await ctx.route('**/*', async (route) => {
    const req = route.request(); const url = new URL(req.url());
    if (url.origin === SB) {
      if (req.method() === 'OPTIONS') return json(route, {});
      if (url.pathname.startsWith('/auth/v1/token')) return json(route, session);
      if (url.pathname.startsWith('/auth/v1/user')) return json(route, user);
      const m = url.pathname.match(/^\/rest\/v1\/(\w+)/);
      if (m && req.method() === 'GET') {
        let rows = tables[m[1]] || [];
        const sel = url.searchParams.get('select') || '*';
        if (m[1] === 'hunts') { const full = /result/.test(sel); rows = rows.map((h) => full ? { result: h.result, brief: h.brief } : { id: h.id, created_at: h.created_at, summary: h.summary, status: h.status, cost: h.cost, cost_unpriced: h.cost_unpriced }); }
        if (m[1] === 'hunter_settings') rows = rows.map((r) => ({ brief: r.brief }));
        const single = /pgrst\.object/.test(req.headers().accept || '');
        return json(route, single ? (rows[0] || {}) : rows);
      }
      return json(route, [], 201);
    }
    if (url.origin === `http://localhost:${PORT}`) {
      if (url.pathname === '/api/places-search') return json(route, { places: F.api.places });
      if (url.pathname === '/api/summarize-reviews') return json(route, F.api.summary);
      if (url.pathname === '/api/generate-email') return json(route, F.api.email);
      if (url.pathname.startsWith('/api/')) return json(route, { error: 'not mocked' }, 404);
      return route.continue();
    }
    if (/fonts\.(googleapis|gstatic)\.com$/.test(url.hostname)) return route.continue();
    blocked.push(req.url()); return route.abort();
  });

  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log('pageerror:', e.message));
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForSelector('#nb-crm', { timeout: 15000 });
  await page.waitForFunction(() => document.querySelector('#nb-crm').textContent.trim() !== '0', null, { timeout: 15000 });
  const shot = async (name, opts = {}) => { await page.waitForTimeout(500); await page.screenshot({ path: `${OUT}${name}.png`, ...opts }); console.log('wrote', name); };
  const nav = async (view) => { await page.click(`#nav a[data-view="${view}"]`); await page.waitForTimeout(400); };

  // 1. Find
  await nav('finder');
  await page.fill('#farea', 'Toronto, ON');
  await page.click('#findbtn');
  await page.waitForSelector('#finderresults .lrow, #finderresults tr, #finderresults [data-action="open-prospect"], #finderresults .card', { timeout: 15000 });
  await shot('1-find');

  // 2. Enrich + 3. Engage (the lead drawer)
  await nav('crm');
  await page.click('[data-action="open-lead"][data-id="lead-1"] td:first-child');
  await page.waitForSelector('#ai-review .themelist', { timeout: 15000 });
  await page.waitForSelector('#ai-email .emailbox textarea', { timeout: 15000 });
  const drawer = page.locator('#drawerbody');
  await shot('2-enrich', { clip: await boxOf(page, '#drawerbody') });
  await page.evaluate(() => { const d = document.querySelector('#drawerbody'); d.scrollTop = d.scrollHeight; });
  await shot('2b-enrich-details', { clip: await boxOf(page, '#drawerbody') });
  await page.evaluate(() => { const d = document.querySelector('#drawerbody'); const e = document.querySelector('#ai-email'); d.scrollTop = e.offsetTop - 80; });
  await shot('3-engage', { clip: await boxOf(page, '#drawerbody') });
  await page.click('[data-action="close-drawer"]');

  // 4. Track
  await nav('crm');
  await page.getByText('Pipeline', { exact: true }).first().click();
  await page.waitForTimeout(400);
  await shot('4-track', { clip: { x: 0, y: 0, width: 1360, height: 560 } });

  // 5. Client Hunter
  await nav('hunter');
  await page.click('[data-action="open-hunt"][data-id="hunt-1"]');
  await page.waitForSelector('.hcard', { timeout: 15000 });
  await page.evaluate(() => document.querySelector('#hunterrun').scrollIntoView({ block: 'start' }));
  await shot('5-hunter');

  console.log('aborted external requests:', blocked.length ? [...new Set(blocked.map((u) => new URL(u).origin))].join(', ') : 'none');
  await browser.close();
} finally { stop(); }

async function boxOf(page, sel) { const b = await page.locator(sel).first().boundingBox(); return { x: Math.max(0, b.x), y: Math.max(0, b.y), width: b.width, height: Math.min(b.height, 860) }; }
