const { observed } = require('../server/observe');
const { requireAuth } = require('../server/requireAuth');
const { buildHealth } = require('../server/health');
const pkg = require('../package.json');

// Deployment sanity check: build version and which integrations are configured (true/false only).
// Behind requireAuth like every other route, so it can't be used to probe the deployment.
module.exports = observed('health', async (req, res) => {
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'GET only' });
    return;
  }
  try {
    const user = await requireAuth(req);
    req.obs.userId = user.id;
  } catch (err) {
    res.status(err.status || 401).json({ error: err.message });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json(buildHealth(pkg));
});
