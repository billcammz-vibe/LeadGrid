const { observed } = require('../server/observe');
const { runAssistant } = require('../server/assistant');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');
const { createTracker, tokenOf } = require('../server/usage');

module.exports = observed('assistant', async (req, res) => {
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
    // One question can trigger several Claude calls (tool-use loop), so the bucket is tighter.
    await rateLimit(user.id, { route: 'assistant', capacity: 15, refillPerSec: 0.25 }); // up to 8 Claude calls per question
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    const out = await createTracker({ token, route: 'assistant' }).run(() => runAssistant({ messages: (body || {}).messages, token }));
    res.status(200).json(out);
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});
