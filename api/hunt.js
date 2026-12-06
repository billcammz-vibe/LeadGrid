const { observed } = require('../server/observe');
const { runHuntStage } = require('../server/hunter');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');
const { createTracker, tokenOf } = require('../server/usage');
const { splitSuppressedLeads } = require('../server/suppression');

// Client Hunter: one stage of the pipeline per call (see api/lib/hunter.js). The browser drives
// the stages in order, so each call stays inside the serverless time limit.
module.exports = observed('hunt', async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }
  let user;
  try {
    user = await requireAuth(req);
    req.obs.userId = user.id;
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
    return;
  }
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { body = {}; }
  }
  try {
    // One hunt fires ~50 Claude calls (8 scouts, teardown, 3 judges, 12 votes, 12+ final checks…)
    await rateLimit(user.id, { route: 'hunt', capacity: 120, refillPerSec: 1 }); // a hunt is ~50 calls across stages, some with web search
    const tracker = createTracker({ token: tokenOf(req), route: 'hunt', stage: String((body || {}).stage || ''), runId: String((body || {}).runId || '').slice(0, 64) || null });
    // Drafts are never written for a lead whose contact email / website is on the user's suppression list (fails closed).
    let stageBody = body || {};
    let skipped;
    if (stageBody.stage === 'draft') {
      const split = await splitSuppressedLeads(tokenOf(req), stageBody.leads);
      stageBody = { ...stageBody, leads: split.kept };
      skipped = split.skipped;
    }
    const out = await tracker.run(() => runHuntStage(stageBody));
    res.status(200).json({ ...out, ...(skipped ? { skipped } : {}), usage: tracker.totals });
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json({ error: err.message, usage: err.usage });
  }
});
