// Browser-side mirror of server/opportunityScore.js's core formula, used only for Finder's
// preliminary estimate (computed the same way Finder has always computed its score: instantly,
// client-side, from fields that already came from a trusted server proxy — see src/helpers.js).
// Hunter-sourced leads get their opportunity score from the server (server/hunter.js's new
// 'score' stage) instead, since only the server has Hunter's verified evidence.
//
// Keep WEIGHTS/CATEGORY_BANDS/scoreOpportunity() here identical to server/opportunityScore.js by
// hand — the same mirroring already used for EXTRA_ROUNDS between server/researchModes.js and
// this app's src/hunter.js. If you change one, change the other.
const VERSION = 1;
const WEIGHTS = { verifiedOpportunity: 25, businessFit: 20, evidenceQuality: 20, commercialPotential: 20, timingSignals: 15 };
const CATEGORY_BANDS = [[70, 'High'], [40, 'Medium'], [0, 'Low']];
const DIMENSION_LABEL = {
  verifiedOpportunity: 'a verified opportunity', businessFit: 'fit with your ideal client',
  evidenceQuality: 'the evidence behind it', commercialPotential: 'commercial potential', timingSignals: 'timing',
};

const clamp100 = (x) => Math.max(0, Math.min(100, Math.round(Number.isFinite(+x) ? +x : 0)));
const clamp01 = (x) => Math.max(0, Math.min(1, Number.isFinite(+x) ? +x : 0));
const categoryOf = (score) => CATEGORY_BANDS.find(([min]) => score >= min)[1];
const adjust = (value, confidence) => 50 + (clamp100(value) - 50) * clamp01(confidence);

export function scoreOpportunity(dimensions, { preliminary = false, source = 'unknown' } = {}) {
  const breakdown = {};
  let weightedTotal = 0, confWeightedTotal = 0;
  for (const [key, weight] of Object.entries(WEIGHTS)) {
    const d = (dimensions && dimensions[key]) || {};
    const value = d.value == null ? 50 : clamp100(d.value);
    const confidence = clamp01(d.confidence);
    const adjusted = adjust(value, confidence);
    weightedTotal += adjusted * weight; confWeightedTotal += confidence * weight;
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

/* ------------------------------------------------------------- Finder adapter */
// Finder has no ICP model and no independently-fetched evidence (see docs/LEADGRID_UPGRADE_PLAN.md
// Phase 0: "ICP onboarding — not found"), so businessFit and timingSignals are always reported at
// zero confidence here — unknown must never be scored as either good or bad news.
function finderDimensions(b) {
  const gaps = Array.isArray(b.gaps) ? b.gaps : [];
  const severity = gaps.length ? Math.min(gaps.reduce((s, g) => s + (g.sev || 0), 0), 1) : 0;
  const reviewCount = b.reviewCount || 0;
  const demand = b.demandSignal != null ? b.demandSignal : 0.5;
  return {
    businessFit: { value: 50, confidence: 0, note: 'Finder does not compare against an ideal-client profile — run Client Hunter for a fit score' },
    verifiedOpportunity: {
      value: severity * 100, confidence: gaps.length ? 0.5 : 0.3,
      note: gaps.length ? 'Based on public reviews naming a specific problem (not independently re-checked)' : 'No specific problem found in public reviews',
    },
    evidenceQuality: { value: Math.min(100, 20 + Math.min(reviewCount, 200) / 200 * 60), confidence: 0.4, note: `${reviewCount} public review${reviewCount === 1 ? '' : 's'} (a single, unverified source)` },
    commercialPotential: { value: demand * 100, confidence: 0.5, note: 'Estimated from public rating and review volume' },
    timingSignals: { value: 50, confidence: 0, note: 'Finder has no freshness signal — run Client Hunter to check how recent this is' },
  };
}

export function scoreFromFinder(business) {
  return scoreOpportunity(finderDimensions(business || {}), { preliminary: true, source: 'finder' });
}

export { VERSION, WEIGHTS };
