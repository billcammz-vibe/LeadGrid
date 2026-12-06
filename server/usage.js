// Server-side only: what each Claude call costs.
//
// Every Claude caller (Hunter, email drafts, review summaries, the assistant) reports the `usage` of
// each response to the tracker that is active for the current request. The tracker
//   - adds it to a running total (returned to the browser, so a hunt can show its cost as it goes), and
//   - writes one row per call to `api_usage`, using the CALLER'S OWN token + anon key so the same
//     owner-scoped RLS as every other table applies (never a service-role key).
// A failed usage write is logged and ignored — it must never fail or slow down the work itself.
const { AsyncLocalStorage } = require('node:async_hooks');
const { createClient } = require('@supabase/supabase-js');

/* ------------------------------------------------------------------ PRICES */
// !! PRICES CHANGE. These are USD per million tokens, copied from Anthropic's published pricing as of
// !! 2026-11-03, and the numbers below are ESTIMATES: check https://www.anthropic.com/pricing (and your
// !! Console usage page) before trusting any dollar figure, and edit this table when they move.
// !! This is the ONLY place prices live. A model that is not listed is recorded with a NULL cost
// !! (shown as "unpriced") rather than guessed at.
//
//   in / out     per MTok, uncached input / output
//   cacheWrite   per MTok, writing to the prompt cache  (5-minute cache: 1.25x input)
//   cacheRead    per MTok, reading from the prompt cache (0.1x input)
//   longPrompt   optional: above `over` prompt tokens a different in/out rate applies
const PRICES = {
  'claude-sonnet-5':   { in: 2,    out: 10,   cacheWrite: 2.5,   cacheRead: 0.2 },  // cache rates derived (1.25x / 0.1x), not read off the price page
  'claude-sonnet-5-5': { in: 2,    out: 10,   cacheWrite: 2.5,   cacheRead: 0.1 },
  'claude-haiku-5-5':  { in: 0.10, out: 0.50, cacheWrite: 0.125, cacheRead: 0.01, longPrompt: { over: 100000, in: 0.50, out: 2.50 } },
  'claude-opus-5-5':   { in: 4,    out: 20,   cacheWrite: 5,     cacheRead: 0.2 },
  'claude-fable-5-2':  { in: 8,    out: 40,   cacheWrite: 10,    cacheRead: 0.2 },
};
// Server-side web search is billed per search ON TOP of the tokens. UNVERIFIED: $10 per 1,000
// searches was the published rate when this was written; confirm it before relying on it.
const WEB_SEARCH_PER_1000 = 10;

/* ------------------------------------------------------------------ cost maths */

const n = (v) => (Number.isFinite(+v) && +v > 0 ? Math.round(+v) : 0);

// Normalises an Anthropic `response.usage` object. `input_tokens` is UNCACHED input only; cache
// writes and reads are separate fields and are billed at their own rates.
function normalizeUsage(u) {
  u = u || {};
  return {
    inputTokens: n(u.input_tokens),
    outputTokens: n(u.output_tokens),
    cacheWriteTokens: n(u.cache_creation_input_tokens),
    cacheReadTokens: n(u.cache_read_input_tokens),
    webSearches: n(u.server_tool_use && u.server_tool_use.web_search_requests),
  };
}

// Estimated USD for one call, or null when the model has no entry in PRICES.
function estimateCost(model, u) {
  // own-property check: PRICES is a plain object, so a model named 'constructor' or 'toString' would
  // otherwise resolve to an inherited function and make the cost NaN.
  const p = Object.hasOwn(PRICES, model) ? PRICES[model] : null;
  if (!p) return null;
  const prompt = u.inputTokens + u.cacheWriteTokens + u.cacheReadTokens;
  const rate = p.longPrompt && prompt > p.longPrompt.over ? p.longPrompt : p;
  return (
    (u.inputTokens * rate.in + u.outputTokens * rate.out + u.cacheWriteTokens * p.cacheWrite + u.cacheReadTokens * p.cacheRead) / 1e6 +
    (u.webSearches * WEB_SEARCH_PER_1000) / 1000
  );
}

/* ------------------------------------------------------------------ tracker */

const als = new AsyncLocalStorage();
const WRITE_TIMEOUT_MS = 5000;

function dbFor(token) {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key || !token) return null;
  return createClient(url, key, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

const blankTotals = () => ({ calls: 0, inputTokens: 0, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 0, webSearches: 0, cost: 0, unpriced: 0 });

// One tracker per request: `await createTracker({ token, route, stage, runId }).run(fn)`.
// Everything `fn` does (including awaited async work) reports into it via recordCall().
function createTracker({ token, route, stage = null, runId = null, db } = {}) {
  const totals = blankTotals();
  const pending = [];
  const client = db === undefined ? dbFor(token) : db; // `db` is a test seam
  let warned = false;
  const warn = (msg) => { if (!warned) { warned = true; console.warn(`[usage] ${msg}`); } };

  function record(model, usage) {
    const u = normalizeUsage(usage);
    const cost = estimateCost(model, u);
    totals.calls += 1;
    totals.inputTokens += u.inputTokens; totals.outputTokens += u.outputTokens;
    totals.cacheWriteTokens += u.cacheWriteTokens; totals.cacheReadTokens += u.cacheReadTokens;
    totals.webSearches += u.webSearches;
    if (cost == null) totals.unpriced += 1; else totals.cost += cost;
    if (cost == null) warn(`no price for model "${model}" — its calls are recorded as unpriced. Add it to PRICES in server/usage.js.`);

    if (!client) { warn('no Supabase session available — usage is counted but not saved.'); return; }
    const row = {
      route, stage, model, run_id: runId,
      input_tokens: u.inputTokens, output_tokens: u.outputTokens,
      cache_write_tokens: u.cacheWriteTokens, cache_read_tokens: u.cacheReadTokens,
      web_searches: u.webSearches, estimated_cost: cost,
    };
    const write = (async () => {
      try {
        const { error } = await Promise.race([
          client.from('api_usage').insert(row),
          new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), WRITE_TIMEOUT_MS).unref()),
        ]);
        if (error) throw new Error(error.message || String(error));
      } catch (err) {
        warn(`could not save a usage row (${err && err.message ? err.message : err}) — carrying on.`);
      }
    })();
    pending.push(write);
  }

  async function run(fn) {
    try {
      return await als.run({ record }, fn);
    } catch (err) {
      if (err && typeof err === 'object') err.usage = { ...totals };
      throw err;
    } finally {
      await Promise.allSettled(pending); // writes finish before the serverless response ends
    }
  }
  return { run, totals, record };
}

// Called by every Claude caller after each response. Safe anywhere: a no-op outside a tracker, and it
// can never throw into the caller.
function trackUsage(model, msg) {
  try {
    const store = als.getStore();
    if (store && msg) store.record(model, msg.usage);
  } catch (err) {
    console.warn(`[usage] tracking failed (${err && err.message}) — carrying on.`);
  }
}

const tokenOf = (req) => String((req.headers && (req.headers.authorization || req.headers.Authorization)) || '').replace(/^Bearer\s+/i, '').trim();

module.exports = { PRICES, WEB_SEARCH_PER_1000, normalizeUsage, estimateCost, createTracker, trackUsage, tokenOf };
