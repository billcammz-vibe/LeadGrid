const { observed } = require('../server/observe');
const { generateEmailDraft } = require('../server/generateEmail');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');
const { createTracker, tokenOf } = require('../server/usage');
const { assertNotSuppressed } = require('../server/suppression');

module.exports = observed('generate-email', async (req, res) => {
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
    // Refuse (before any paid call) to draft to an address on the user's own suppression list. Fails closed.
    await assertNotSuppressed({ token: tokenOf(req), email: (body || {}).to, web: ((body || {}).lead || {}).web });
    await rateLimit(user.id, { route: 'generate-email', capacity: 20, refillPerSec: 0.5 }); // Claude call, real money
    const draft = await createTracker({ token: tokenOf(req), route: 'generate-email' }).run(() => generateEmailDraft(body || {}));
    res.status(200).json(draft);
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json(err.code === 'suppressed' ? { error: err.message, code: err.code } : { error: err.message });
  }
});
