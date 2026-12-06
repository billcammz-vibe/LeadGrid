import { fileURLToPath } from 'node:url';
import { defineConfig, loadEnv } from 'vite';
import { fetchSocialsFor } from './server/extractSocials.js';
import { searchPlacesText } from './server/placesSearch.js';
import { geocodeAddress } from './server/geocode.js';
import { generateEmailDraft } from './server/generateEmail.js';
import { summarizeReviews } from './server/summarizeReviews.js';
import { runAssistant } from './server/assistant.js';
import { assertNotSuppressed, splitSuppressedLeads } from './server/suppression.js';
import { auditSite } from './server/siteAudit.js';
import { runHuntStage } from './server/hunter.js';
import { requireAuth } from './server/requireAuth.js';
import { rateLimit } from './server/cache.js';
import { createTracker, tokenOf } from './server/usage.js';
import { buildHealth } from './server/health.js';
import { readFileSync } from 'node:fs';

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); }
    });
  });
}

// Mirrors api/socials.js and api/places-search.js (the Vercel serverless functions used in
// production) so `npm run dev` has working /api/* endpoints too, without needing `vercel dev`.
function backendApiPlugin() {
  return {
    name: 'leadgrid-backend-api',
    configureServer(server) {
      server.middlewares.use('/api/socials', async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        let user;
        try {
          user = await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const params = new URL(req.url, 'http://localhost').searchParams;
        const url = params.get('url') || '';
        const name = params.get('name') || '';
        const city = params.get('city') || '';
        try {
          await rateLimit(user.id, { route: 'socials' }); // default; Tavily search is cheap
          const result = await fetchSocialsFor({ url, name, city });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.statusCode = err.status || 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });

      server.middlewares.use('/api/places-search', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'POST only' }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        let user;
        try {
          user = await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const body = await readJsonBody(req);
        try {
          await rateLimit(user.id, { route: 'places-search' }); // default; one area search fires ~9 Places calls
          const places = await searchPlacesText(body);
          res.end(JSON.stringify({ places }));
        } catch (err) {
          res.statusCode = err.status || 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });

      server.middlewares.use('/api/generate-email', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'POST only' }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        let user;
        try {
          user = await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const body = await readJsonBody(req);
        try {
          await assertNotSuppressed({ token: tokenOf(req), email: (body || {}).to, web: ((body || {}).lead || {}).web }); // user's suppression list, fails closed
          await rateLimit(user.id, { route: 'generate-email', capacity: 20, refillPerSec: 0.5 }); // Claude call, real money
          const draft = await createTracker({ token: tokenOf(req), route: 'generate-email' }).run(() => generateEmailDraft(body));
          res.end(JSON.stringify(draft));
        } catch (err) {
          res.statusCode = err.status || 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });

      server.middlewares.use('/api/summarize-reviews', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'POST only' }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        let user;
        try {
          user = await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const body = await readJsonBody(req);
        try {
          await rateLimit(user.id, { route: 'summarize-reviews', capacity: 20, refillPerSec: 0.5 }); // Claude call, real money
          const out = await createTracker({ token: tokenOf(req), route: 'summarize-reviews' }).run(() => summarizeReviews(body));
          res.end(JSON.stringify(out));
        } catch (err) {
          res.statusCode = err.status || 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });

      server.middlewares.use('/api/assistant', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'POST only' }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        let user;
        try {
          user = await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const body = await readJsonBody(req);
        try {
          await rateLimit(user.id, { route: 'assistant', capacity: 15, refillPerSec: 0.25 }); // up to 8 Claude calls per question
          const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
          const out = await createTracker({ token, route: 'assistant' }).run(() => runAssistant({ messages: body.messages, token }));
          res.end(JSON.stringify(out));
        } catch (err) {
          res.statusCode = err.status || 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });

      server.middlewares.use('/api/hunt', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'POST only' }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        let user;
        try {
          user = await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const body = await readJsonBody(req);
        try {
          await rateLimit(user.id, { route: 'hunt', capacity: 120, refillPerSec: 1 }); // a hunt is ~50 calls across stages, some with web search
          const tracker = createTracker({ token: tokenOf(req), route: 'hunt', stage: String((body || {}).stage || ''), runId: String((body || {}).runId || '').slice(0, 64) || null });
          let stageBody = body || {};
          let skipped;
          if (stageBody.stage === 'draft') { // never draft to a suppressed contact (fails closed)
            const split = await splitSuppressedLeads(tokenOf(req), stageBody.leads);
            stageBody = { ...stageBody, leads: split.kept };
            skipped = split.skipped;
          }
          const out = await tracker.run(() => runHuntStage(stageBody));
          res.end(JSON.stringify({ ...out, ...(skipped ? { skipped } : {}), usage: tracker.totals }));
        } catch (err) {
          res.statusCode = err.status || 500;
          res.end(JSON.stringify({ error: err.message, usage: err.usage }));
        }
      });

      server.middlewares.use('/api/site-audit', async (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end(JSON.stringify({ error: 'POST only' }));
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        let user;
        try {
          user = await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const body = await readJsonBody(req);
        try {
          await rateLimit(user.id, { route: 'site-audit', capacity: 30, refillPerSec: 1 }); // PageSpeed is slow per call but cheap to burst
          const audit = await auditSite(body);
          res.end(JSON.stringify(audit));
        } catch (err) {
          res.statusCode = err.status || 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });

      server.middlewares.use('/api/health', async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        try {
          await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        res.end(JSON.stringify(buildHealth(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')))));
      });

      server.middlewares.use('/api/geocode', async (req, res) => {
        res.setHeader('Content-Type', 'application/json');
        let user;
        try {
          user = await requireAuth(req);
        } catch (err) {
          res.statusCode = err.status || 401;
          res.end(JSON.stringify({ error: err.message }));
          return;
        }
        const params = new URL(req.url, 'http://localhost').searchParams;
        try {
          await rateLimit(user.id, { route: 'geocode' }); // default; cheap lookups
          const result = await geocodeAddress(params.get('address') || '');
          res.end(JSON.stringify(result));
        } catch (err) {
          res.statusCode = err.status || 500;
          res.end(JSON.stringify({ error: err.message }));
        }
      });
    },
  };
}

export default defineConfig(({ mode }) => {
  // Node's own process.env isn't populated from .env.local by Vite automatically for anything
  // our server-side middleware reads — VITE_-prefixed vars only auto-reach import.meta.env in the
  // client bundle, and non-prefixed ones (deliberately server-only, must never reach the browser)
  // aren't auto-exposed anywhere. Both need an explicit loadEnv() copy into process.env here.
  const env = loadEnv(mode, process.cwd(), '');
  if (env.SENTRY_DSN) process.env.SENTRY_DSN = env.SENTRY_DSN; // only /api/health reports it in dev; handlers are not wrapped by the dev middleware
  if (env.TAVILY_API_KEY) process.env.TAVILY_API_KEY = env.TAVILY_API_KEY;
  if (env.ANTHROPIC_API_KEY) process.env.ANTHROPIC_API_KEY = env.ANTHROPIC_API_KEY;
  if (env.UPSTASH_REDIS_REST_URL) process.env.UPSTASH_REDIS_REST_URL = env.UPSTASH_REDIS_REST_URL;
  if (env.UPSTASH_REDIS_REST_TOKEN) process.env.UPSTASH_REDIS_REST_TOKEN = env.UPSTASH_REDIS_REST_TOKEN;
  if (env.GOOGLE_PLACES_API_KEY) process.env.GOOGLE_PLACES_API_KEY = env.GOOGLE_PLACES_API_KEY;
  if (env.VITE_GOOGLE_API_KEY) process.env.VITE_GOOGLE_API_KEY = env.VITE_GOOGLE_API_KEY;
  if (env.VITE_SUPABASE_URL) process.env.VITE_SUPABASE_URL = env.VITE_SUPABASE_URL;
  if (env.VITE_SUPABASE_ANON_KEY) process.env.VITE_SUPABASE_ANON_KEY = env.VITE_SUPABASE_ANON_KEY;
  if (env.LEADGRID_ALLOWED_EMAILS) process.env.LEADGRID_ALLOWED_EMAILS = env.LEADGRID_ALLOWED_EMAILS; // read by server/requireAuth.js

  // Public demo build: VITE_DEMO_MODE=true swaps Supabase and every /api/* call for an in-browser fake
  // (src/demo/). In every other build ./demo/client.js is aliased to an empty stub so the fake backend and
  // its fixtures are not in the real app's bundle at all (a runtime flag alone would still ship them).
  const demo = (process.env.VITE_DEMO_MODE || env.VITE_DEMO_MODE) === 'true';
  return {
    plugins: [backendApiPlugin()],
    resolve: demo ? {} : { alias: [{ find: /^\.\/demo\/client\.js$/, replacement: fileURLToPath(new URL('./src/demo/off.js', import.meta.url)) }] },
  };
});
