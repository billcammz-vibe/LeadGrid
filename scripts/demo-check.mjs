// Drives the built PUBLIC DEMO in headless Chrome and proves its promises, with the network locked down:
//   npm run demo:check                      (or DEMO_URL=https://your-demo.example npm run demo:check)
// It builds the demo (VITE_DEMO_MODE=true) into dist-demo/, serves it with `vite preview`, then
// aborts every request that is not the local static server. The run fails if the page tried to call
// /api/*, Supabase or anything else, or if the banner, the lead drawer (summary + email) or the hunt
// replay do not render. It also checks the normal build contains no demo code. Needs Chrome (or CHROME_PATH).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { chromium } from 'playwright-core';

// DEMO_URL=https://… checks an already-deployed demo instead of building and serving one locally.
const PORT = 5198;
const LIVE = process.env.DEMO_URL ? process.env.DEMO_URL.replace(/\/$/, '') : '';
const ORIGIN = LIVE || `http://localhost:${PORT}`;
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
if (!existsSync(CHROME)) throw new Error(`Chrome not found at ${CHROME}; set CHROME_PATH`);

const sh = (cmd, args, env) => { const r = spawnSync(cmd, args, { stdio: 'inherit', env: { ...process.env, ...env } }); if (r.status) throw new Error(`${cmd} ${args.join(' ')} failed`); };
if (!LIVE) sh('npx', ['vite', 'build', '--outDir', 'dist-demo', '--emptyOutDir'], { VITE_DEMO_MODE: 'true', VITE_SUPABASE_URL: '', VITE_SUPABASE_ANON_KEY: '' });

const fails = [];
const check = (name, ok, extra = '') => { console.log(ok ? 'PASS' : 'FAIL', name, ok ? '' : extra); if (!ok) fails.push(name); };

// the normal build must not contain the demo backend or its fixtures
if (!LIVE && existsSync('dist/assets')) {
  const js = readdirSync('dist/assets').filter((f) => f.endsWith('.js')).map((f) => readFileSync(`dist/assets/${f}`, 'utf8')).join('\n');
  check('normal build (npm run build) has no demo fixtures', !/Parkdale Family Dental|Maple Row Dental|Demo visitor/.test(js));
} else console.log('SKIP normal-build check (run npm run build first)');

const server = LIVE ? { kill() {} } : spawn('npx', ['vite', 'preview', '--outDir', 'dist-demo', '--port', String(PORT), '--strictPort'], { stdio: 'ignore' });
const stop = () => { try { server.kill(); } catch { /* gone */ } };
process.on('exit', stop);
for (let i = 0; i < 60 && !LIVE; i++) { try { if ((await fetch(ORIGIN)).ok) break; } catch { /* not yet */ } await new Promise((r) => setTimeout(r, 250)); }

try {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
  const seen = []; const blocked = [];
  await ctx.route('**/*', (route) => {
    const u = route.request().url(); seen.push(u);
    if (u.startsWith(ORIGIN)) return route.continue();
    if (/fonts\.(googleapis|gstatic)\.com/.test(u)) return route.continue();
    blocked.push(u); return route.abort();
  });
  const page = await ctx.newPage();
  const errors = []; page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(ORIGIN);

  await page.waitForSelector('#demobanner', { timeout: 15000 });
  check('"Demo data" banner is visible', /Demo data/.test(await page.textContent('#demobanner')) && await page.isVisible('#demobanner'));
  await page.waitForFunction(() => document.querySelector('#nb-crm') && document.querySelector('#nb-crm').textContent.trim() !== '0', null, { timeout: 15000 });
  check('seeded leads load', true);
  check('sidebar shows the fake visitor, not a real account', /Demo visitor/.test(await page.textContent('#sfName')) && /leadgrid\.example/.test(await page.textContent('#sfEmail')));
  await page.screenshot({ path: '/tmp/demo-dashboard.png' });

  // Enrich + Engage: lead drawer
  await page.click('#nav a[data-view="crm"]');
  await page.click('[data-action="open-lead"][data-id="lead-1"] td:first-child');
  await page.waitForSelector('#ai-review .themelist', { timeout: 15000 });
  await page.waitForSelector('#ai-email .emailbox textarea', { timeout: 15000 });
  const email = await page.inputValue('#ai-email .emailbox textarea');
  check('drawer renders the review summary and an outreach email from fixtures', /Maple Row Dental/.test(email) && !/\(sample\)/.test(email), email.slice(0, 120));
  check('drawer shows the recorded consent basis for a lead with a consent record', /Express consent/.test(await page.textContent('#consent-sec')));
  await page.click('[data-action="close-drawer"]');

  // a suppressed lead: no draft, no send buttons
  await page.click('[data-action="open-lead"][data-id="lead-4"] td:first-child');
  await page.waitForSelector('#ai-email .supbox', { timeout: 15000 });
  check('a suppressed lead is not drafted to and shows do-not-contact', /Not drafted/.test(await page.textContent('#ai-email')) && await page.locator('#ai-email [data-action="send-gmail"]').count() === 0 && /Do not contact/.test(await page.textContent('#consent-sec')));
  await page.screenshot({ path: '/tmp/demo-suppressed.png' });
  await page.click('[data-action="close-drawer"]');

  // the Compliance view
  await page.click('#nav a[data-view="compliance"]');
  await page.waitForSelector('#v-compliance .suprow');
  const cv = await page.textContent('#v-compliance');
  check('Compliance page lists the suppression list and consent log', /info@eastside-autocare\.example/.test(cv) && /@northwind-dental\.example/.test(cv) && /Express consent/.test(cv));
  await page.screenshot({ path: '/tmp/demo-compliance.png' });
  await page.click('#nav a[data-view="crm"]');

  // Client Hunter: replay
  await page.click('#nav a[data-view="hunter"]');
  await page.click('[data-action="start-hunt"]');
  await page.waitForSelector('.hcard', { timeout: 90000 });
  const hcards = await page.locator('.hcard').count();
  const text = await page.textContent('#hunterrun');
  check('hunt replay finishes with 3 picks', hcards === 3, String(hcards));
  check('replay shows the three expected businesses', ['Parkdale Family Dental', 'Riverbend Veterinary', 'Kingston Road Physio'].every((n) => text.includes(n)));
  check('replay shows the dissenting vote', /receptionist ad might mean/.test(text));
  await page.screenshot({ path: '/tmp/demo-hunt.png', fullPage: false });

  // Reset demo
  await Promise.all([page.waitForNavigation(), page.click('[data-action="reset-demo"]')]);
  await page.waitForSelector('#demobanner');
  check('"Reset demo" reloads into the seeded state', true);

  const api = seen.filter((u) => /\/api\//.test(u));
  const supa = seen.filter((u) => /supabase/i.test(u));
  check('no /api/* request was made', api.length === 0, api.join(', '));
  check('no Supabase request was made', supa.length === 0, supa.join(', '));
  check('nothing left the local server except fonts', blocked.length === 0, blocked.join(', '));
  check('no page errors', errors.length === 0, errors.join(' | '));
  await browser.close();
} finally { stop(); }
console.log(fails.length ? `${fails.length} FAILED` : 'ALL PASSED');
process.exit(fails.length ? 1 : 0);
