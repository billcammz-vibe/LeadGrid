// Server-side only: the canonical unified opportunity score. One formula, shared by every source
// (Finder's preliminary estimate mirrors it client-side in src/opportunityScore.js — kept in sync
// by hand, the same way server/researchModes.js's EXTRA_ROUNDS is mirrored into src/hunter.js).
//
// This module is deliberately a pure function of already-computed numbers: it makes no Claude call,
// no network call, and reads no secret. Callers (server/hunter.js's scoreStage, src/helpers.js for
// Finder) are responsible for turning their own verified fields into the five dimensions below —
// this file only combines them, the same way for everyone, so the final number is never something a
// caller can just assert.
//
// VERSION bumps whenever the formula changes, so a stored breakdown can be told apart from a score
// computed under an older rule set (no automatic backfill — see the Phase 2 migration).
const VERSION = 1;

// Five dimensions, weights summing to 100. These are a reasoned starting point, not a statistically
// fitted model — there is no labelled outcome data (won/lost) yet to fit against (see the Hunter
// eval-set gap in docs/LEADGRID_UPGRADE_PLAN.md). Retune once real outcomes can be measured.
//   verifiedOpportunity (25) — the strongest single predictor available: is there a real, specific,
//     fixable problem, confirmed rather than merely claimed? Weighted highest because an unverified
//     "opportunity" is worth very little regardless of how well everything else scores.
//   businessFit (20) — does this match what the user actually offers and wants to serve? A perfect
//     problem at a business outside the user's ideal client is still a weak lead for THIS user.
//   evidenceQuality (20) — equal to fit, deliberately: a confident-sounding score built on one weak,
//     unconfirmed source should not outrank a lower score built on solid, independent evidence.
//   commercialPotential (20) — can they plausibly pay? Weighted with fit/evidence rather than above
//     them, since this is the dimension most often estimated from proxies (ratings, volume, a
//     budget judge's call) rather than anything directly confirmed.
//   timingSignals (15) — freshness and urgency matter, but least of the five: a strong-fit, verified
//     problem that isn't urgent this week is still worth pursuing, just not worth over-weighting on
//     "when."
const WEIGHTS = { verifiedOpportunity: 25, businessFit: 20, evidenceQuality: 20, commercialPotential: 20, timingSignals: 15 };

const CATEGORY_BANDS = [[70, 'High'], [40, 'Medium'], [0, 'Low']];

const DIMENSION_LABEL = {
  verifiedOpportunity: 'a verified opportunity',
  businessFit: 'fit with your ideal client',
  evidenceQuality: 'the evidence behind it',
  commercialPotential: 'commercial potential',
  timingSignals: 'timing',
};

const clamp100 = (x) => Math.max(0, Math.min(100, Math.round(Number.isFinite(+x) ? +x : 0)));
const clamp01 = (x) => Math.max(0, Math.min(1, Number.isFinite(+x) ? +x : 0));

function categoryOf(score) {
  return CATEGORY_BANDS.find(([min]) => score >= min)[1];
}

// A dimension with no confidence contributes nothing either way: its adjusted value collapses to
// the neutral midpoint (50) regardless of what `value` says, so missing data can never push the
// score up OR down on its own — only genuinely confident dimensions move the needle. Lower (but
// nonzero) confidence partially flattens toward 50, which is also how contradictory evidence (a
// caller passing a reduced confidence for a disputed dimension) pulls a score back toward neutral
// instead of letting one strong-looking number dominate.
function adjust(value, confidence) {
  return 50 + (clamp100(value) - 50) * clamp01(confidence);
}

// dimensions: { <key>: { value: 0-100, confidence: 0-1, note: string } } for every key in WEIGHTS.
// A missing dimension is treated as { value: 50, confidence: 0, note: 'no data' } — neutral, inert.
function scoreOpportunity(dimensions, { preliminary = false, source = 'unknown' } = {}) {
  const breakdown = {};
  let weightedTotal = 0;
  let confWeightedTotal = 0;
  for (const [key, weight] of Object.entries(WEIGHTS)) {
    const d = (dimensions && dimensions[key]) || {};
    const value = d.value == null ? 50 : clamp100(d.value);
    const confidence = clamp01(d.confidence);
    const adjusted = adjust(value, confidence);
    weightedTotal += adjusted * weight;
    confWeightedTotal += confidence * weight;
    breakdown[key] = { value, confidence, adjusted: Math.round(adjusted), weight, note: d.note || '' };
  }
  const score = clamp100(weightedTotal / 100);
  const confidence = Math.round(clamp01(confWeightedTotal / 100) * 100) / 100;
  const category = categoryOf(score);

  const byAdjusted = Object.entries(breakdown).sort((a, b) => b[1].adjusted - a[1].adjusted);
  const [strongestKey, strongest] = byAdjusted[0];
  const [weakestKey, weakest] = byAdjusted[byAdjusted.length - 1];
  const parts = [];
  if (strongest.confidence > 0.1 && strongest.adjusted >= 55) parts.push(`driven up by ${DIMENSION_LABEL[strongestKey]}`);
  if (weakest.confidence > 0.1 && weakest.adjusted <= 45) parts.push(`held back by ${DIMENSION_LABEL[weakestKey]}`);
  if (confidence < 0.35) parts.push('limited verified evidence so far');
  let explanation = parts.length ? parts.join('; ') + '.' : 'A balanced score across all five dimensions.';
  explanation = explanation.charAt(0).toUpperCase() + explanation.slice(1);
  if (preliminary) explanation += ' Preliminary — not yet researched by Client Hunter.';

  return { score, category, confidence, breakdown, explanation, preliminary: !!preliminary, source, version: VERSION };
}

/* ------------------------------------------------------------- Hunter adapter */
// Turns a surviving Hunter lead's already-verified fields into the five dimensions above. Nothing
// here re-does Hunter's verification — Teardown already opened every proof link and judged whether
// it supports the claim before a lead could reach this stage; these dimensions trust that work.

const hostOf = (url) => { try { return new URL(url).host.replace(/^www\./i, '').toLowerCase(); } catch { return null; } };

// Hunter's own date format (see the scout prompt in server/hunter.js): 'YYYY-MM-DD' or 'YYYY-MM'.
// Returns age in days, or null if unparseable (treated as "unknown", never as "fresh").
function proofAgeDays(dateStr) {
  const s = String(dateStr || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return (Date.now() - new Date(s + 'T00:00:00Z').getTime()) / 86400000;
  if (/^\d{4}-\d{2}$/.test(s)) return (Date.now() - new Date(s + '-15T00:00:00Z').getTime()) / 86400000;
  return null;
}

function clampJudge(n) { return Number.isFinite(+n) ? Math.max(1, Math.min(10, +n)) : null; }

// `scores` is the lead's own {budget, fit, timing} judge scores (1-10, from judgeStage — already
// server-validated); `ballot` and `disputed` come from the vote/final-check stages the browser
// already received from the server and is only relaying back, not fabricating. `proof` is the
// lead's own proof array, already provenance-checked back in the scout stage.
function hunterDimensions({ need, proof, scores, disputed }) {
  proof = Array.isArray(proof) ? proof : [];
  scores = scores || {};
  // Distinct domains, not raw proof count — citing the same source twice must not look like two
  // independent confirmations ("duplicate evidence should not inflate scores").
  const hosts = [...new Set(proof.map((p) => p && hostOf(p.url)).filter(Boolean))];
  const duplicateProof = proof.length > hosts.length;
  const ages = proof.map((p) => proofAgeDays(p && p.date)).filter((a) => a != null);
  const staleFraction = ages.length ? ages.filter((a) => a > 45).length / ages.length : null; // soft warning zone ahead of Teardown's own 60-day hard cutoff

  const fit = clampJudge(scores.fit), budget = clampJudge(scores.budget), timing = clampJudge(scores.timing);
  const needSpecific = String(need || '').trim().length >= 8;

  const evidenceValue = hosts.length >= 3 ? 90 : hosts.length === 2 ? 75 : hosts.length === 1 ? 55 : 30;
  const evidenceConfidence = hosts.length ? (ages.length === proof.length ? 0.8 : 0.6) : 0.2;

  const verifiedValue = (hosts.length ? 65 : 40) + (needSpecific ? 10 : 0) + Math.min(10, Math.max(0, hosts.length - 1) * 10);
  // A still-unresolved "no" from an earlier final-check round (see src/hunter.js's r.disagreement)
  // is contradictory evidence: it does not erase the opportunity, but it must not be scored at
  // full confidence either.
  const verifiedConfidence = (hosts.length ? 0.85 : 0.3) * (disputed ? 0.5 : 1);

  const timingValue = timing != null ? timing * 10 : 50;
  const timingConfidence = (timing != null ? 0.7 : 0) * (staleFraction != null ? 1 - 0.3 * staleFraction : 1);

  return {
    businessFit: { value: fit != null ? fit * 10 : 50, confidence: fit != null ? 0.75 : 0, note: fit != null ? `Fit judge scored ${fit}/10` : 'No fit score available' },
    verifiedOpportunity: {
      value: verifiedValue, confidence: verifiedConfidence,
      note: disputed ? 'An earlier round raised an unresolved concern about this lead' : (hosts.length ? `${hosts.length} independent source${hosts.length === 1 ? '' : 's'} confirmed by the Teardown` : 'No confirmed proof source'),
    },
    evidenceQuality: {
      value: evidenceValue, confidence: evidenceConfidence,
      note: duplicateProof ? 'Some proof links repeat the same source' : (hosts.length ? `${hosts.length} distinct source${hosts.length === 1 ? '' : 's'}` : 'No sources'),
    },
    commercialPotential: { value: budget != null ? budget * 10 : 50, confidence: budget != null ? 0.7 : 0, note: budget != null ? `Budget judge scored ${budget}/10` : 'No budget score available' },
    timingSignals: { value: timingValue, confidence: timingConfidence, note: timing != null ? `Timing judge scored ${timing}/10` : 'No timing score available' },
  };
}

function scoreFromHunter(lead) {
  return scoreOpportunity(hunterDimensions(lead || {}), { preliminary: false, source: 'hunter' });
}

module.exports = { VERSION, WEIGHTS, scoreOpportunity, scoreFromHunter, internals: { hostOf, proofAgeDays, hunterDimensions } };
