// Server-side configuration that used to be hard-coded. Read lazily (at call time, not import time)
// so env vars set after the module loads — e.g. by the Vite dev server copying .env.local — still apply.
//
// Models: one global knob plus a per-feature override, each falling back to a sensible default.
//   CLAUDE_MODEL            strong model for everything that isn't overridden below
//   CLAUDE_CHEAP_MODEL      cheap model for high-volume checks
//   HUNTER_MODEL / HUNTER_CHEAP_MODEL / EMAIL_MODEL / ASSISTANT_MODEL / REVIEW_SUMMARY_MODEL
// Model ids must also be priced in server/usage.js, or their calls are recorded as unpriced.
const DEFAULT_STRONG_MODEL = 'claude-sonnet-5';
const DEFAULT_CHEAP_MODEL = 'claude-haiku-5-5';

const env = (name) => (process.env[name] || '').trim();
const strongModel = (override) => (override && env(override)) || env('CLAUDE_MODEL') || DEFAULT_STRONG_MODEL;
const cheapModel = (override) => (override && env(override)) || env('CLAUDE_CHEAP_MODEL') || DEFAULT_CHEAP_MODEL;

// Fallback severity for a gap that arrives without its own `sev` (older / hand-built callers) — used
// to pick which gap an email leads with. The app sends the user's configured weights (Settings view)
// and those win; this is only the starting set. Mirrors DEFAULT_GAP_WEIGHTS in src/state.js.
const DEFAULT_GAP_WEIGHTS = { unanswered: 0.60, no_website: 0.70, odd_status: 0.60, weak_site: 0.40, low_rating: 0.28, few_reviews: 0.16 };

// Keeps only finite numbers in 0..1 for known gap types; anything else is dropped (caller falls back).
function cleanGapWeights(w) {
  const out = {};
  if (!w || typeof w !== 'object') return out;
  for (const k of Object.keys(DEFAULT_GAP_WEIGHTS)) {
    const v = Number(w[k]);
    if (w[k] != null && w[k] !== '' && Number.isFinite(v) && v >= 0 && v <= 1) out[k] = v;
  }
  return out;
}

module.exports = { strongModel, cheapModel, DEFAULT_GAP_WEIGHTS, cleanGapWeights };
