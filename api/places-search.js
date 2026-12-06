const { searchPlacesText } = require('../server/placesSearch');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' });
    return;
  }
  let user;
  try {
    user = await requireAuth(req);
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
    res.status(err.status || 500).json({ error: err.message });
  }
};
