const { observed } = require('../server/observe');
const { fetchSocialsFor } = require('../server/extractSocials');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');

module.exports = observed('socials', async (req, res) => {
  let user;
  try {
    user = await requireAuth(req);
    req.obs.userId = user.id;
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
    return;
  }
  const { url, name, city } = req.query || {};
  if (!url && !name) {
    res.status(400).json({ error: 'Missing url or name parameter' });
    return;
  }
  try {
    await rateLimit(user.id, { route: 'socials' }); // default; Tavily search is cheap
    const result = await fetchSocialsFor({ url: url || '', name: name || '', city: city || '' });
    res.status(200).json(result);
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json({ error: err.message });
  }
});
