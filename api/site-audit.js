const { auditSite } = require('../server/siteAudit');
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
    await rateLimit(user.id, { route: 'site-audit', capacity: 30, refillPerSec: 1 }); // PageSpeed is slow per call but cheap to burst
    const audit = await auditSite(body || {});
    res.status(200).json(audit);
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    res.status(err.status || 500).json({ error: err.message });
  }
};
