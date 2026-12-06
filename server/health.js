// What /api/health reports. Booleans only — "is it configured", never a value, a prefix or a length.
const set = (...names) => names.every((n) => String(process.env[n] || '').trim() !== '');

function buildHealth(pkg = {}) {
  const commit = process.env.VERCEL_GIT_COMMIT_SHA || null;
  return {
    status: 'ok',
    version: {
      app: pkg.version || null,
      commit: commit && commit.slice(0, 7),
      environment: process.env.VERCEL_ENV || process.env.NODE_ENV || 'development',
      region: process.env.VERCEL_REGION || null,
      node: process.version,
    },
    dependencies: {
      supabase: { configured: set('VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY') },
      google: { configured: set('GOOGLE_PLACES_API_KEY') },
      anthropic: { configured: set('ANTHROPIC_API_KEY') },
      tavily: { configured: set('TAVILY_API_KEY') },
      upstash: { configured: set('UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN') },
      sentry: { configured: set('SENTRY_DSN') },
      allowlist: { configured: set('LEADGRID_ALLOWED_EMAILS') },
    },
  };
}

module.exports = { buildHealth };
