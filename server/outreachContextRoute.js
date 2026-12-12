// Phase 7: shared plumbing for the two outreach API routes (api/outreach-context.js and
// api/outreach-draft.js) — building the caller-scoped Supabase client (anon key + the caller's own
// token, same pattern as server/assistant.js's dbFor(), never the service-role key) and turning the
// browser's request body into a validated { leadId, objective, objectiveLabelText, signalId }.
const { createClient } = require('@supabase/supabase-js');
const { OBJECTIVE_KEYS, fetchOutreachContext } = require('./outreachContext');

const httpErr = (message, status) => Object.assign(new Error(message), { status });

function dbFor(token) {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) throw httpErr('Supabase not configured on the server', 500);
  return createClient(url, key, {
    global: { headers: { Authorization: `Bearer ${token}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function parseRequest(body) {
  const b = body || {};
  const leadId = String(b.leadId || '').trim().slice(0, 120);
  if (!leadId) throw httpErr('leadId is required', 400);
  const objective = String(b.objective || '').trim().slice(0, 60);
  if (!OBJECTIVE_KEYS.includes(objective)) throw httpErr(`objective must be one of ${OBJECTIVE_KEYS.join(', ')}`, 400);
  const objectiveLabelText = objective === 'custom' ? String(b.objectiveLabel || '').trim().slice(0, 120) : null;
  if (objective === 'custom' && !objectiveLabelText) throw httpErr('objectiveLabel is required for a custom objective', 400);
  const signalId = b.signalId ? String(b.signalId).trim().slice(0, 100) : null;
  return { leadId, objective, objectiveLabelText, signalId };
}

async function buildContextForRequest(token, body) {
  const input = parseRequest(body);
  const db = dbFor(token);
  const context = await fetchOutreachContext(db, input);
  if (context.notFound) throw httpErr('No lead with that id', 404);
  return { context, input, db };
}

module.exports = { dbFor, parseRequest, buildContextForRequest };
