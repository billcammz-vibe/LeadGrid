const { observed } = require('../server/observe');
const { summarizeReviews } = require('../server/summarizeReviews');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');
const { createTracker, tokenOf } = require('../server/usage');

module.exports = observed('summarize-reviews', async (req, res) => {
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
    await rateLimit(user.id, { route: 'summarize-reviews', capacity: 20, refillPerSec: 0.5 }); // Claude call, real money
    const out = await createTracker({ token: tokenOf(req), route: 'summarize-reviews' }).run(() => summarizeReviews(body || {}));
    res.status(200).json(out);
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});
