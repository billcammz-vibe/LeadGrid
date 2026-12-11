// Pure, AI-free logic for the Client Hunter evaluation framework: dataset validation, how a case's
// real-stage outputs are turned into a verdict, and how a batch of graded cases is turned into
// metrics. Kept free of any Claude/network call so it can be unit-tested deterministically (see
// tests/evalHunter.test.js) and imported by the CLI runner (eval/run.js) without pulling in
// anything that costs money. Nothing here is a second implementation of Hunter's own judgment —
// it only grades the real stage outputs the runner already got from server/hunter.js.
'use strict';

const VERDICTS = ['qualified', 'not_qualified', 'insufficient_evidence'];

// A case file's required shape. See docs/CLIENT_HUNTER_EVALUATION.md for the full format and how
// to add one.
function validateCase(c, file) {
  const errs = [];
  const need = (cond, msg) => { if (!cond) errs.push(msg); };
  need(c && typeof c === 'object', 'not a JSON object');
  if (!c || typeof c !== 'object') return errs;
  need(typeof c.id === 'string' && c.id.length, 'missing "id"');
  need(typeof c.synthetic === 'boolean', '"synthetic" must be true or false — never left implicit');
  need(VERDICTS.includes(c.verdict), `"verdict" must be one of ${VERDICTS.join(', ')}`);
  need(typeof c.notes === 'string' && c.notes.length > 10, 'missing "notes" explaining why this label was chosen');
  need(c.brief && typeof c.brief === 'object' && c.brief.offer && c.brief.idealClient, 'missing "brief" (offer, idealClient, area)');
  const l = c.lead;
  need(l && typeof l === 'object', 'missing "lead"');
  if (l) {
    need(typeof l.name === 'string' && l.name.length, 'lead.name missing');
    need(typeof l.link === 'string' && /^https?:\/\//.test(l.link), 'lead.link must be an http(s) URL');
    need(typeof l.need === 'string' && l.need.length, 'lead.need missing');
    need(typeof l.contact === 'string' && l.contact.length, 'lead.contact missing');
    need(Array.isArray(l.proof) && l.proof.length > 0, 'lead.proof must be a non-empty array');
    (l.proof || []).forEach((p, i) => need(p && typeof p.url === 'string' && /^https?:\/\//.test(p.url), `lead.proof[${i}].url must be an http(s) URL`));
  }
  if (c.synthetic) {
    need(c.fetchedPages && typeof c.fetchedPages === 'object', 'synthetic cases must supply "fetchedPages" (url -> {ok, text}), since there is no live page to fetch');
    need(!/real,? verified|confirmed real business/i.test(c.notes || ''), 'a synthetic case\'s notes must not claim it is a verified real business');
  } else {
    need(!c.fetchedPages, 'non-synthetic ("real") cases are fetched live — they must not ship canned fetchedPages');
  }
  if (file) errs.forEach((e, i) => { errs[i] = `${file}: ${e}`; });
  return errs;
}

// The real teardown decision IS Hunter's qualification gate (its only job is to decide whether the
// evidence actually supports the lead), so grading maps directly onto it rather than re-deciding
// anything: kept -> qualified; removed as unverifiable (no proof could be opened/checked) ->
// insufficient_evidence; removed for any other reason (contradicted, stale, mismatched, etc.) ->
// not_qualified. Judge/vote/score stages refine priority among survivors — they do not change
// whether a lead is admitted at all, so the admission verdict does not depend on them.
function verdictFromTeardown(verdict) {
  if (!verdict) return 'insufficient_evidence';
  if (verdict.keep) return 'qualified';
  return verdict.code === 'unverifiable' ? 'insufficient_evidence' : 'not_qualified';
}

const POSITIVE = 'qualified';
const MIN_SAMPLE = 10;

// `results`: [{ id, synthetic, expected, actual, correct, provenanceValid, usage:{cost,calls}, durationMs }]
function computeMetrics(results) {
  const n = results.length;
  const tp = results.filter((r) => r.expected === POSITIVE && r.actual === POSITIVE).length;
  const fp = results.filter((r) => r.expected !== POSITIVE && r.actual === POSITIVE).length;
  const tn = results.filter((r) => r.expected !== POSITIVE && r.actual !== POSITIVE).length;
  const fn = results.filter((r) => r.expected === POSITIVE && r.actual !== POSITIVE).length;
  const insufficientActual = results.filter((r) => r.actual === 'insufficient_evidence').length;
  const insufficientExpected = results.filter((r) => r.expected === 'insufficient_evidence').length;
  const provenanceValid = results.filter((r) => r.provenanceValid).length;
  const totalCost = results.reduce((s, r) => s + (r.usage && r.usage.cost || 0), 0);
  const totalCalls = results.reduce((s, r) => s + (r.usage && r.usage.calls || 0), 0);
  const totalMs = results.reduce((s, r) => s + (r.durationMs || 0), 0);

  const enough = n >= MIN_SAMPLE;
  const rate = (num, den) => (den > 0 ? num / den : null);
  const pct = (num, den) => (enough ? rate(num, den) : null);

  return {
    sampleSize: n,
    sampleSizeWarning: enough ? null : `only ${n} case(s) graded (need ${MIN_SAMPLE}+) — precision/recall/FPR/FNR are withheld as not statistically meaningful; raw counts and cost/time figures below are still reported since they do not claim a rate.`,
    confusion: { truePositive: tp, falsePositive: fp, trueNegative: tn, falseNegative: fn },
    precision: pct(tp, tp + fp),
    recall: pct(tp, tp + fn),
    falsePositiveRate: pct(fp, fp + tn),
    falseNegativeRate: pct(fn, fn + tp),
    insufficientEvidenceRate: rate(insufficientActual, n), // always reported: a rate of "how often", not a performance claim
    insufficientEvidenceExpectedRate: rate(insufficientExpected, n),
    evidenceProvenanceValidity: rate(provenanceValid, n),
    costPerBusinessUsd: n > 0 ? totalCost / n : null,
    avgTimePerBusinessMs: n > 0 ? totalMs / n : null,
    totalCostUsd: totalCost,
    totalCalls,
  };
}

// Dispersion of the unified opportunity score across repeated runs of the SAME case (same brief +
// lead, same mode) — only meaningful when the runner was asked to repeat a case (--repeat N>1),
// since a single run has nothing to compare against.
function scoreConsistency(scoresBySameCase) {
  if (!Array.isArray(scoresBySameCase) || scoresBySameCase.length < 2) {
    return { available: false, reason: 'needs --repeat 2 or more on the same case to measure' };
  }
  const vals = scoresBySameCase.filter((v) => Number.isFinite(v));
  const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const variance = vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length;
  return { available: true, n: vals.length, mean, stdDev: Math.sqrt(variance), min: Math.min(...vals), max: Math.max(...vals) };
}

module.exports = { VERDICTS, validateCase, verdictFromTeardown, computeMetrics, scoreConsistency, MIN_SAMPLE, POSITIVE };
