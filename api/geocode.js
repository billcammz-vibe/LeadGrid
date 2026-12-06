const { observed } = require('../server/observe');
const { geocodeAddress } = require('../server/geocode');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');

module.exports = observed('geocode', async (req, res) => {
  let user;
  try {
    user = await requireAuth(req);
    req.obs.userId = user.id;
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
    return;
  }
  const address = (req.query && req.query.address) || '';
  try {
    await rateLimit(user.id, { route: 'geocode' }); // default; cheap lookups
    const result = await geocodeAddress(address);
    res.status(200).json(result);
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});
