// Phase 7: deterministic outreach quality controls — code, not a second AI call ("do not add an
// elaborate AI evaluator that doubles generation costs"). Two independent checks:
//   - unsupportedClaims(body): regex patterns for the specific fabrication styles the brief calls
//     out — invented prior conversations, unsupported competitor claims, misleading urgency — checked
//     against the model's own output before it is ever shown or saved.
//   - duplicateWarnings(...): compares this attempt against the lead's own prior SENT outreach
//     (never against drafts — an unsent draft isn't "contact" yet) to warn about recent contact or
//     near-identical re-sends. Both are pure functions: no network, no Claude, no Supabase.
const PATTERNS = [
  { re: /\b(as|per|further to)\s+(we|you and i|our)\s+(discussed|talked about|mentioned|spoke|call|conversation|chat)\b/i, msg: 'implies a prior conversation that never happened' },
  { re: /\b(our|the)\s+(last|previous)\s+(call|conversation|chat|meeting)\b/i, msg: 'implies a prior conversation that never happened' },
  { re: /\b(your\s+competitors?|other\s+(businesses|companies|salons|shops|clinics)\s+like\s+yours)\b[^.?!]{0,60}\b(fail|failing|losing|worse|behind|outperform|beating)\b/i, msg: 'makes an unsupported claim about competitors' },
  { re: /\bonly\s+\d+\s+(spots?|slots?|seats?|openings?)\s+left\b/i, msg: 'creates misleading urgency with an invented scarcity figure' },
  { re: /\blimited[\s-]time\s+(offer|only|deal)\b/i, msg: 'creates misleading urgency' },
  { re: /\b\d+(\.\d+)?%\s+(more|increase|boost|growth|higher|faster)\b/i, msg: 'cites a statistic that was not given as evidence' },
  // Phase 7.1 item 1: an internal LeadGrid score/opinion must never leak into prospect-facing text —
  // this is the deterministic backstop for the [ASSESSMENT] prompt rule in outreachDraft.js.
  { re: /\b(opportunity|lead)\s+score\b|\b\d{1,3}\s*\/\s*100\b/i, msg: 'reveals an internal LeadGrid score to the recipient' },
  // Phase 7.1 item 4: the model must never claim a legal-compliance guarantee — see docs/COMPLIANCE.md.
  { re: /\b(100%|fully|legally)\s+compliant\b|\bcomplies?\s+with\s+(can-?spam|casl|gdpr)\b/i, msg: 'claims a legal-compliance guarantee that is not something to assert' },
];

// Every match, as plain strings — fed back to the model as a tool-result validation error (same
// retry shape server/generateEmail.js already uses for schema problems), so the model rewrites the
// specific sentence rather than the whole email being discarded silently.
function unsupportedClaims(body) {
  const text = String(body || '');
  return PATTERNS.filter((p) => p.re.test(text)).map((p) => p.msg);
}

const daysAgo = (iso) => Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86400000));

// `priorOutreach` is the already-built [{label, status, sentAt}] from outreachContext.js.
// `recentContactDays` (default 14) is how recently-sent counts as "recent" for the warning — a
// reasoned default, not tuned to real reply-rate data (same caveat as the monitoring cooldown's).
function duplicateWarnings({ priorOutreach = [], messageHash, recentContactDays = 14 } = {}) {
  const warnings = [];
  if (priorOutreach.length) {
    const last = priorOutreach[0]; // already sorted newest-first by the context builder
    const d = daysAgo(last.sentAt);
    if (d <= recentContactDays) {
      warnings.push(`You already contacted this lead ${d === 0 ? 'today' : d + ' day' + (d === 1 ? '' : 's') + ' ago'} (${last.label}, ${last.status}). Sending again soon risks looking repetitive.`);
    }
  }
  return warnings;
}

// Used once the message hash of a freshly generated draft is known, against the hashes of this
// lead's own previously SENT drafts (passed in as `sentHashes`) — kept separate from
// duplicateWarnings() above because the caller (api/outreach-draft.js) only has hashes for rows it
// specifically fetched with that column, and a test may want to exercise either check alone.
function identicalMessageWarning(messageHash, sentHashes = []) {
  if (!messageHash) return null;
  return sentHashes.includes(messageHash) ? 'This message is nearly identical to one you already sent to this lead.' : null;
}

module.exports = { unsupportedClaims, duplicateWarnings, identicalMessageWarning };
