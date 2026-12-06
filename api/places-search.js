const { observed } = require('../server/observe');
const { searchPlacesText } = require('../server/placesSearch');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');

module.exports = observed('places-search', async (req, res) => {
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
    await rateLimit(user.id, { route: 'places-search' }); // default; one area search fires ~9 Places calls
    const places = await searchPlacesText(body || {});
    res.status(200).json({ places });
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});
