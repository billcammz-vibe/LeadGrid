// Phase 7: generates one evidence-backed outreach draft (a paid Claude call) — see
// server/outreachDraft.js for the generation logic and server/outreachContext.js for how the
// evidence it is grounded in gets assembled. Mirrors api/generate-email.js's shape closely: the
// same suppression check before any paid call, the same per-user rate limit sizing, the same usage
// tracker. `sentHashes` (optional, from the browser's own already-loaded outreach_drafts for this
// lead) lets the "nearly identical to one you already sent" check run without a second DB round trip.
const { observed } = require('../server/observe');
const { requireAuth } = require('../server/requireAuth');
const { rateLimit } = require('../server/cache');
const { createTracker, tokenOf } = require('../server/usage');
const { assertNotSuppressed } = require('../server/suppression');
const { cleanSender } = require('../server/compliance');
const { buildContextForRequest } = require('../server/outreachContextRoute');
const { generateOutreachDraft } = require('../server/outreachDraft');
const { hashMessage } = require('../server/outreachContext');
const { duplicateWarnings, identicalMessageWarning } = require('../server/outreachQuality');

const httpErr = (message, status) => Object.assign(new Error(message), { status });

function senderFrom(sender) {
  const out = cleanSender(sender);
  if (!out.name || !out.company) {
    throw httpErr('Add your name and company first — Client Hunter → the "Your name / Company" fields — so outreach is signed correctly.', 400);
  }
  return out;
}

module.exports = observed('outreach-draft', async (req, res) => {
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
    const sender = senderFrom((body || {}).sender);
    const variant = Number.isFinite(+((body || {}).variant)) ? Math.max(0, Math.min(10, +body.variant)) : 0;
    const sentHashes = Array.isArray((body || {}).sentHashes) ? body.sentHashes.filter((h) => typeof h === 'string').slice(0, 50) : [];
    const { context } = await buildContextForRequest(tokenOf(req), body || {});
    // Refuse (before any paid call) to draft to an address on the user's own suppression list —
    // same fail-closed check api/generate-email.js already runs, reused rather than re-implemented.
    await assertNotSuppressed({ token: tokenOf(req), email: (context.contact || {}).email, web: (context.contact || {}).web });
    await rateLimit(user.id, { route: 'outreach-draft', capacity: 20, refillPerSec: 0.5 }); // Claude call, real money
    const draft = await createTracker({ token: tokenOf(req), route: 'outreach-draft' }).run(() => generateOutreachDraft({ context, sender, variant }));
    const messageHash = hashMessage(draft.subject + '\n' + draft.body);
    const warnings = [
      ...duplicateWarnings({ priorOutreach: context.priorOutreach }),
      identicalMessageWarning(messageHash, sentHashes),
    ].filter(Boolean);
    res.status(200).json({ ...draft, messageHash, evidence: context.evidence, warnings });
  } catch (err) {
    if (err.retryAfterMs) res.setHeader('Retry-After', Math.ceil(err.retryAfterMs / 1000));
    if ((err.status || 500) >= 500) req.obs.fail(err);
    res.status(err.status || 500).json(err.code === 'suppressed' ? { error: err.message, code: err.code } : { error: err.message });
  }
});
