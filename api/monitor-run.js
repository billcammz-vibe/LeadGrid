const { createClient } = require('@supabase/supabase-js');
const { observed } = require('../server/observe');
const { requireCronSecret } = require('../server/requireAuth');
const { runMonitoringBatch } = require('../server/monitoring');
const { createSupabaseMonitoringRepo } = require('../server/monitoringRepo');

// Phase 6: the scheduled Opportunity Monitoring check (see vercel.json's `crons` entry and
// docs/LEADGRID_UPGRADE_PLAN.md's Phase 6 section). GET-only (Vercel Cron always issues GET), gated
// by a shared secret header rather than a user session — there is no signed-in user behind a cron
// trigger. Processes a bounded batch per invocation (not every due monitor at once) to stay well
// inside the function's time limit; any monitors left over are simply still due next time this
// fires, since `next_check_at` was never advanced for them.
const BATCH_LIMIT = 20;

module.exports = observed('monitor-run', async (req, res) => {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'GET only' });
    return;
  }
  try {
    requireCronSecret(req);
  } catch (err) {
    res.status(err.status || 403).json({ error: err.message });
    return;
  }
  const url = process.env.VITE_SUPABASE_URL;
  // The service role key — never the anon key — because this one request legitimately spans every
  // owner's monitors. It is read only here, stays server-side, and must never be exposed to the
  // browser (see CLAUDE.md's security table and docs/LEADGRID_UPGRADE_PLAN.md's deployment notes).
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    res.status(500).json({ error: 'Server misconfigured: SUPABASE_SERVICE_ROLE_KEY is not set.' });
    return;
  }
  try {
    const supabase = createClient(url, key, { auth: { persistSession: false } });
    const repo = createSupabaseMonitoringRepo(supabase);
    const result = await runMonitoringBatch(repo, { limit: BATCH_LIMIT, now: new Date() });
    res.status(200).json(result);
  } catch (err) {
    req.obs.fail(err);
    res.status(500).json({ error: 'Monitoring run failed' });
  }
});
