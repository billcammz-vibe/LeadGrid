// Phase 7: Evidence-backed AI Outreach Engine — context assembly.
//
// This module is deliberately split the same way server/monitoring.js is split from
// server/monitoringRepo.js: `buildOutreachContext` is a pure function of already-fetched plain
// objects (no Supabase, no network, no Claude) so it can be unit-tested directly; `fetchOutreachContext`
// is the thin Supabase adapter that gathers those objects using the CALLER'S OWN token + the anon key
// (never the service role — see server/assistant.js's dbFor() for the same pattern), so row-level
// security applies exactly as it does for every other user-facing route.
//
// The whole point of this file is honesty about provenance: every fact offered to the model is tagged
// 'verified' (something LeadGrid itself detected, fetched, or the Client Hunter's Teardown stage
// already confirmed against a real page) or 'interpretation' (the user's own freeform note/next-action —
// real, but not independently checked by LeadGrid). Nothing here is ever tagged verified on the model's
// say-so; the tagging happens in code, from where the fact actually came from, before the model ever
// sees it. Unknowns are listed explicitly rather than left for the model to guess at.
const crypto = require('node:crypto');

/* ------------------------------------------------------------ outreach objectives */

// A fixed, practical set — not every LeadGrid user sells web design, so the keyword lists below only
// change which objectives are SUGGESTED FIRST in the picker (a deterministic, no-AI ranking); every
// objective stays selectable regardless, and the generated email always frames whichever one the user
// picks in terms of the user's own saved offer (see buildSystemPrompt in outreachDraft.js), not a
// guessed-at category. 'monitoring_signal' is only offered by the UI when a signal is actually attached
// (see src/monitoring.js's "Draft outreach" action); 'custom' always carries a user-typed label.
const OBJECTIVES = {
  website_redesign: { label: 'Website redesign or improvement', keywords: ['website', 'web design', 'site', 'redesign', 'rebuild', 'new site'] },
  mobile_experience: { label: 'Better mobile experience', keywords: ['mobile', 'responsive', 'phone', 'app'] },
  conversion_optimization: { label: 'Conversion optimization', keywords: ['conversion', 'funnel', 'checkout', 'landing page', 'sales page'] },
  booking_capture: { label: 'Booking or lead-capture improvements', keywords: ['booking', 'appointment', 'schedule', 'lead capture', 'form', 'calendar'] },
  marketing_services: { label: 'Marketing services', keywords: ['marketing', 'seo', 'ads', 'advertising', 'social media', 'content'] },
  business_growth: { label: 'Business growth opportunities', keywords: ['growth', 'expansion', 'scale', 'new location', 'franchise'] },
  monitoring_signal: { label: 'Responding to a detected change', keywords: [] },
  custom: { label: 'Custom objective', keywords: [] },
};
const OBJECTIVE_KEYS = Object.keys(OBJECTIVES);
const RANKABLE = OBJECTIVE_KEYS.filter((k) => k !== 'monitoring_signal' && k !== 'custom');

function objectiveLabel(objective, objectiveLabelText) {
  if (objective === 'custom') return (objectiveLabelText && String(objectiveLabelText).trim()) || 'Custom objective';
  return (OBJECTIVES[objective] && OBJECTIVES[objective].label) || objective;
}

// Deterministic, keyword-based ranking — never an AI call. Matches the user's own saved offer/problems/
// idealClient/industries text (already free text the user wrote) against each objective's keyword list,
// same substring-match technique as server/hunter.js's excludedByICP(). Objectives that match come
// first (in their fixed order), then the rest, in their fixed order — nothing is ever hidden, only
// reordered, so "avoid generating irrelevant angles just because they're in a list" is satisfied by
// steering the user toward a relevant one first without removing their choice.
function suggestedObjectives(icp) {
  const b = icp || {};
  const text = [b.offer, b.problems, b.idealClient, Array.isArray(b.industries) ? b.industries.join(' ') : ''].filter(Boolean).join(' ').toLowerCase();
  const matched = RANKABLE.filter((k) => OBJECTIVES[k].keywords.some((kw) => text.includes(kw)));
  const rest = RANKABLE.filter((k) => !matched.includes(k));
  return [...matched, ...rest];
}

/* ------------------------------------------------------------ Hunter notes parsing */

// Reverses the exact text block src/hunter.js's addHunterLead() writes into `leads.notes` when a
// Client Hunter lead is added to the CRM (there is no separate structured proof column on `leads` —
// see CLAUDE.md's "Universal ICP"/Client Hunter sections for why the lead row mirrors Hunter's own
// already-provenance-checked fields rather than storing a second copy). Never throws: a lead not
// sourced from Client Hunter, or an older note that predates this format, simply yields null, and the
// caller treats its notes as an ordinary (unverified) interpretation instead.
function parseHunterNotes(notes) {
  const lines = String(notes || '').split('\n');
  if (!lines[0] || !/^Client Hunter —/.test(lines[0])) return null;
  const needLine = lines.find((l) => l.startsWith('Need: '));
  const proofStart = lines.findIndex((l) => l.trim() === 'Proof:');
  const proof = [];
  if (proofStart >= 0) {
    for (let i = proofStart + 1; i < lines.length; i++) {
      const m = lines[i].match(/^- (.+?) — (.+?) \((.*)\)$/);
      if (!m) break;
      proof.push({ url: m[1], shows: m[2], date: m[3] });
    }
  }
  return { need: needLine ? needLine.slice('Need: '.length).trim() : '', proof };
}

/* ------------------------------------------------------------ evidence assembly */

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);
const MAX_HISTORY = 6, MAX_TASKS = 4, MAX_PRIOR_DRAFTS = 5, MAX_PROOF = 4, MAX_REVIEWS = 3;

// Paraphrases a review's theme rather than ever handing the model a verbatim quote — the same rule
// src/outreach.js's whyReachOut()/the generateEmail "unanswered" angle already enforce, kept here too
// since this is a second place reviews reach a prompt.
function reviewNote(r) {
  const theme = r && r.theme ? clip(r.theme, 60) : null;
  return theme ? `A saved review matches the theme "${theme}"` : 'A saved review reports a no-reply / can\'t-book style complaint';
}

// `lead` is the raw `leads` row (snake_case DB columns) — see supabase/schema.sql. Everything else is
// already the plain array/object shape its own module hands back (dbHistoryToClient-ish, but this
// file never imports src/ — Node can't share code with the browser bundle, same reasoning as
// server/opportunityScore.js's header comment).
function buildOutreachContext({ lead, history = [], tasks = [], signals = [], priorDrafts = [], brief = {}, objective, objectiveLabelText, signalId } = {}) {
  if (!lead || !lead.id) return { error: 'No lead given' };
  // Four buckets, never three: `verified` (externally-observed/fetched facts about the business
  // itself), `assessments` (LeadGrid's OWN internal scoring/opinion of the lead — real, but about
  // LeadGrid's judgement, not about the business — never to be handed to the model as if an outside
  // party said it), `interpretations` (the user's own freeform note — real but unchecked), `unknown`.
  const verified = [], assessments = [], interpretations = [], unknown = [];
  const push = (list, label, detail, sourceUrl) => list.push({ label: clip(label, 80), detail: clip(detail, 400), sourceUrl: sourceUrl ? clip(sourceUrl, 300) : null });

  push(verified, 'Business', `${lead.name}${lead.cat ? ' — ' + lead.cat : ''}${lead.city ? ' (' + lead.city + (lead.province ? ', ' + lead.province : '') + ')' : ''}`);
  if (lead.rating != null && lead.review_count != null) {
    push(verified, 'Google rating', `${lead.rating}★ from ${lead.review_count} review${lead.review_count === 1 ? '' : 's'}`);
  }
  push(verified, 'Website', lead.website ? (lead.web || 'has a website') : 'No website linked on their Google profile', lead.web || null);

  // Tracks whether ANY fact that actually points at a real problem/opportunity (not just that the
  // business exists and has a website) was found — used below to decide whether to list an explicit
  // UNKNOWN rather than let the model infer confidence from an otherwise-plausible-looking list.
  let foundProblemSignal = false;

  const audit = lead.site_audit;
  if (audit && !audit.error && Array.isArray(audit.issues) && audit.issues.length) {
    push(verified, 'Site check found', audit.issues.join(', '));
    foundProblemSignal = true;
  }

  const reviews = Array.isArray(lead.reviews) ? lead.reviews : [];
  const complaints = reviews.filter((r) => r && r.complaint).slice(0, MAX_REVIEWS);
  for (const r of complaints) push(verified, 'Review signal', reviewNote(r));
  if (complaints.length) foundProblemSignal = true;

  const hunterNote = parseHunterNotes(lead.notes);
  if (hunterNote) {
    if (hunterNote.need) { push(verified, 'Client Hunter found', hunterNote.need + ' (confirmed by the Teardown check against its proof link(s) before this lead was added)'); foundProblemSignal = true; }
    for (const p of hunterNote.proof.slice(0, MAX_PROOF)) push(verified, 'Proof source', p.shows, p.url);
  } else if (clip(lead.notes, 1)) {
    push(interpretations, 'CRM note', lead.notes);
  }

  // An opportunity score is LeadGrid's OWN internal judgement of this lead, computed from the
  // evidence above — never an externally verified fact about the business, and never to be shown to
  // the model as though an outside party assessed it. Keeping it out of `verified` is the whole fix
  // for Phase 7.1 item 1: nothing here is allowed to let a model turn LeadGrid's internal number into
  // a claim about the prospect.
  if (lead.opportunity_score != null) {
    const ob = lead.opportunity_breakdown || {};
    push(assessments, 'LeadGrid internal opportunity assessment', `${lead.opportunity_score}/100 (${ob.category || 'unscored'})${ob.explanation ? ' — ' + ob.explanation : ''} — this is LeadGrid's own internal scoring of this lead, not something verified about the business or known to the prospect`);
  } else {
    unknown.push('No unified opportunity score computed yet for this lead.');
  }

  let signal = null;
  const bySignalId = signalId ? signals.find((s) => s.id === signalId) : null;
  if (bySignalId) {
    signal = bySignalId;
    push(verified, 'Detected change', bySignalId.summary, bySignalId.source_url || null);
    if (bySignalId.evidence) push(verified, 'Change evidence', bySignalId.evidence);
    foundProblemSignal = true;
  }
  const otherOpenSignals = signals.filter((s) => s.id !== signalId && s.status === 'new').slice(0, 3);
  for (const s of otherOpenSignals) push(verified, 'Also recently detected', s.summary, s.source_url || null);
  if (!signals.length) unknown.push('No monitoring is enabled for this lead, or nothing has been detected yet.');

  const openTasks = tasks.filter((t) => t.status === 'open').slice(0, MAX_TASKS);
  for (const t of openTasks) push(interpretations, 'Open follow-up', `${t.title} (due ${String(t.due_at).slice(0, 10)})`);

  const sortedHistory = [...history].sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, MAX_HISTORY);
  for (const h of sortedHistory) if (h.body) push(interpretations, 'Recent activity', h.body);

  const priorOutreach = [...priorDrafts]
    .filter((d) => d.sent_at)
    .sort((a, b) => new Date(b.sent_at) - new Date(a.sent_at))
    .slice(0, MAX_PRIOR_DRAFTS)
    .map((d) => ({ objective: d.objective, label: objectiveLabel(d.objective, d.objective_label), status: d.status, sentAt: d.sent_at }));
  for (const p of priorOutreach) push(interpretations, 'Previous outreach', `${p.label} — ${p.status}, sent ${String(p.sentAt).slice(0, 10)}`);
  if (!priorOutreach.length) unknown.push('No previous outreach has been sent to this lead through LeadGrid.');

  if (!foundProblemSignal) {
    unknown.push('No independently confirmed business problem or opportunity was found — personalization will be limited.');
  }

  // A rough, deterministic 0-100 confidence that there is enough REAL evidence to personalize
  // confidently — not a model's self-rating. Used only to steer tone (see outreachDraft.js), never to
  // block generation outright: the brief asks for a cautious message when evidence is weak, not a
  // refusal.
  let evidenceQuality = 10;
  evidenceQuality += Math.min(30, complaints.length * 10);
  evidenceQuality += Math.min(30, (hunterNote ? hunterNote.proof.length : 0) * 10);
  evidenceQuality += audit && !audit.error && audit.issues && audit.issues.length ? 15 : 0;
  evidenceQuality += signal ? 25 : 0;
  evidenceQuality = Math.max(0, Math.min(100, evidenceQuality));

  const icp = {
    offer: clip(brief.offer, 600), idealClient: clip(brief.idealClient, 400), area: clip(brief.area, 200),
    problems: clip(brief.problems, 400), customerType: clip(brief.customerType, 120),
    industries: Array.isArray(brief.industries) ? brief.industries.slice(0, 10) : [],
  };

  return {
    leadId: lead.id,
    // Not evidence, never shown to the model — only used by the API route for the suppression check
    // and to build the recipient line, the same way generateEmail's caller already does with `to`.
    contact: { email: lead.email || null, web: lead.web || null },
    objective, objectiveLabel: objectiveLabel(objective, objectiveLabelText),
    verified, assessments, interpretations, unknown,
    evidence: [
      ...verified.map((v) => ({ ...v, kind: 'verified' })),
      ...assessments.map((v) => ({ ...v, kind: 'assessment' })),
      ...interpretations.map((v) => ({ ...v, kind: 'interpretation' })),
    ],
    signal: signal ? { id: signal.id, category: signal.category, summary: signal.summary, evidence: signal.evidence, sourceUrl: signal.source_url } : null,
    priorOutreach, icp, evidenceQuality,
    suggestedObjectives: suggestedObjectives(icp),
  };
}

/* ------------------------------------------------------------ Supabase adapter */

async function fetchOutreachContext(db, { leadId, objective, objectiveLabelText, signalId } = {}) {
  const [leadRes, histRes, taskRes, sigRes, briefRes, draftRes] = await Promise.all([
    db.from('leads').select('*').eq('id', leadId).maybeSingle(),
    db.from('lead_history').select('at,kind,body').eq('lead_id', leadId).order('at', { ascending: false }).limit(20),
    db.from('tasks').select('title,due_at,status').eq('lead_id', leadId).order('due_at', { ascending: false }).limit(20),
    db.from('lead_signals').select('id,category,summary,evidence,source_url,status').eq('lead_id', leadId).order('detected_at', { ascending: false }).limit(20),
    db.from('hunter_settings').select('brief').eq('id', 'default').maybeSingle(),
    db.from('outreach_drafts').select('objective,objective_label,status,sent_at').eq('lead_id', leadId).limit(50),
  ]);
  if (leadRes.error) throw Object.assign(new Error(leadRes.error.message), { status: 500 });
  if (!leadRes.data) return { error: 'No lead with that id', notFound: true };
  for (const r of [histRes, taskRes, sigRes, draftRes]) if (r.error) throw Object.assign(new Error(r.error.message), { status: 500 });
  const brief = (briefRes && briefRes.data && briefRes.data.brief) || {};
  return buildOutreachContext({
    lead: leadRes.data, history: histRes.data || [], tasks: taskRes.data || [],
    signals: sigRes.data || [], priorDrafts: draftRes.data || [], brief,
    objective, objectiveLabelText, signalId,
  });
}

function hashMessage(text) {
  const normalized = String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

module.exports = {
  OBJECTIVES, OBJECTIVE_KEYS, objectiveLabel, suggestedObjectives,
  parseHunterNotes, buildOutreachContext, fetchOutreachContext, hashMessage,
};
