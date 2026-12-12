// Phase 7: read-only outreach context for one lead — the evidence panel, objective suggestions and
// duplicate-outreach warnings the drawer shows BEFORE the user asks to generate anything. No Claude
// call here (free, cheap to call often), so it gets a generous rate limit, unlike the paid
// api/outreach-draft.js below it.
const { observed } = require('../server/observe');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');
const { tokenOf } = require('../server/usage');
const { buildContextForRequest } = require('../server/outreachContextRoute');
const { duplicateWarnings } = require('../server/outreachQuality');

module.exports = observed('outreach-context', async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST only' }); return; }
  let user;
  try {
    user = await requireAuth(req);
    req.obs.userId = user.id;
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
    return;
  }
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch { body = {}; } }
  try {
    await rateLimit(user.id, { route: 'outreach-context', capacity: 60, refillPerSec: 1 });
    const { context } = await buildContextForRequest(tokenOf(req), body || {});
    res.status(200).json({ ...context, warnings: duplicateWarnings({ priorOutreach: context.priorOutreach }) });
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});
