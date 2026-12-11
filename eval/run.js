#!/usr/bin/env node
// Client Hunter evaluation runner — Phase 3 of docs/LEADGRID_UPGRADE_PLAN.md.
//
// Loads labelled cases from eval/cases/*.json and, for each one, runs the REAL per-lead
// qualification path (teardownStage -> judgeStage x3 -> scoreStage, all from server/hunter.js,
// unmodified) and compares its qualification decision against the case's human label. Costs real
// money and makes real Claude calls — never run from `npm test`. See docs/CLIENT_HUNTER_EVALUATION.md.
//
// Usage:
//   node eval/run.js                       run every case, mode=standard
//   node eval/run.js --mode=quick
//   node eval/run.js --compare-modes        run every case under quick, standard AND deep, compare
//   node eval/run.js --case=clinic-no-booking-01
//   node eval/run.js --repeat=3             run each case 3x to measure score consistency
//
// A case's `synthetic: true` flag controls fetching, not model calls: every case, synthetic or
// not, makes REAL calls to Claude (that is the point — this measures the real pipeline). Only the
// web fetch differs:
//   - synthetic: true  -> the case ships the exact text its proof pages contain (`fetchedPages`);
//     the runner swaps a fake in for `server/safeFetch.js` via Node's require cache (the SAME
//     technique tests/hunter.test.js already uses — reused here, not a new seam) so a synthetic
//     case never touches the network at all.
//   - synthetic: false -> the runner loads the real, unmodified server/safeFetch.js and fetches
//     the case's proof URLs for real. Only add a non-synthetic case once you have personally
//     reviewed that it is a real business and the proof URL is one you are comfortable this tool
//     fetching repeatedly.
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const req = createRequire(__filename);
const abs = (p) => req.resolve(path.join(__dirname, '..', p));
const { validateCase, verdictFromTeardown, computeMetrics, scoreConsistency } = require('./lib');

const CASES_DIR = path.join(__dirname, 'cases');
const OUT_DIR = path.join(__dirname, 'out');

function parseArgs(argv) {
  const out = { mode: 'standard', compareModes: false, repeat: 1, caseId: null };
  for (const a of argv) {
    if (a === '--compare-modes') out.compareModes = true;
    else if (a.startsWith('--mode=')) out.mode = a.slice(7);
    else if (a.startsWith('--repeat=')) out.repeat = Math.max(1, parseInt(a.slice(9), 10) || 1);
    else if (a.startsWith('--case=')) out.caseId = a.slice(7);
  }
  return out;
}

function loadCases(onlyId) {
  const files = fs.readdirSync(CASES_DIR).filter((f) => f.endsWith('.json')).sort();
  const cases = [];
  const errors = [];
  for (const f of files) {
    const full = path.join(CASES_DIR, f);
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(full, 'utf8')); } catch (e) { errors.push(`${f}: invalid JSON (${e.message})`); continue; }
    const errs = validateCase(parsed, f);
    if (errs.length) { errors.push(...errs); continue; }
    if (!onlyId || parsed.id === onlyId) cases.push(parsed);
  }
  if (errors.length) { console.error('Dataset errors:\n' + errors.map((e) => '  - ' + e).join('\n')); process.exit(1); }
  if (!cases.length) { console.error(onlyId ? `No case with id "${onlyId}"` : 'No cases found in eval/cases/'); process.exit(1); }
  return cases;
}

// Loads a FRESH, isolated copy of server/hunter.js for one case run: real Claude client always,
// and either a fake or the real server/safeFetch.js depending on the case. Fresh per call so one
// case's fetchedPages can never leak into another's, and so each gets its own usage tracker.
function loadHunterFor(caseObj) {
  const safeFetchPath = abs('server/safeFetch.js');
  const hunterPath = abs('server/hunter.js');
  const saved = req.cache[safeFetchPath];
  if (caseObj.synthetic) {
    const pages = caseObj.fetchedPages || {};
    const fakeSafeFetch = async (url) => {
      const p = pages[url];
      if (!p) throw Object.assign(new Error(`synthetic case "${caseObj.id}" has no fetchedPages entry for ${url}`), { code: 'ECONNREFUSED' });
      return { ok: p.ok !== false, status: p.status || 200, text: p.text || '', url };
    };
    req.cache[safeFetchPath] = { id: safeFetchPath, filename: safeFetchPath, loaded: true, exports: { safeFetch: fakeSafeFetch }, children: [], paths: [] };
  } else {
    delete req.cache[safeFetchPath]; // real safeFetch.js, real network
  }
  delete req.cache[hunterPath];
  const hunter = req(hunterPath);
  return {
    hunter,
    restore() { if (saved) req.cache[safeFetchPath] = saved; else delete req.cache[safeFetchPath]; delete req.cache[hunterPath]; },
  };
}

async function runOne(caseObj, mode) {
  const t0 = Date.now();
  const { hunter, restore } = loadHunterFor(caseObj);
  const usageMod = req(abs('server/usage.js')); // same cache entry hunter.js's require() resolved to
  const tracker = usageMod.createTracker({ token: null, route: 'eval', runId: `eval-${caseObj.id}`, db: null });
  try {
    return await tracker.run(async () => {
      const lead = { id: 'c1', scoutId: 0, scout: 'eval', ...caseObj.lead };
      const tdOut = await hunter.runHuntStage({ stage: 'teardown', brief: caseObj.brief, leads: [lead], mode });
      const verdict = (tdOut.verdicts || [])[0];
      const actual = verdictFromTeardown(verdict);
      let opportunity = null;
      if (verdict && verdict.keep) {
        const scores = {};
        for (const judge of ['budget', 'fit', 'timing']) {
          const jOut = await hunter.runHuntStage({ stage: 'judge', brief: caseObj.brief, leads: [{ ...lead, teardown: verdict.reason }], judge, mode });
          const s = (jOut.scores || [])[0];
          if (s) scores[judge] = s.score;
        }
        const scOut = await hunter.runHuntStage({ stage: 'score', leads: [{ id: lead.id, need: lead.need, proof: lead.proof, scores, disputed: false }] });
        opportunity = (scOut.scores || [])[0] || null;
      }
      const provenanceValid = !!(verdict && verdict.keep); // teardown only keeps when a real proof page was actually opened
      return {
        id: caseObj.id, synthetic: caseObj.synthetic, mode, expected: caseObj.verdict, actual,
        correct: actual === caseObj.verdict, teardown: verdict, opportunity, provenanceValid,
        usage: { ...tracker.totals }, durationMs: Date.now() - t0,
      };
    });
  } finally {
    restore();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.ANTHROPIC_API_KEY) { console.error('ANTHROPIC_API_KEY is not set — the evaluation runner makes real Claude calls and needs it.'); process.exit(1); }
  const cases = loadCases(args.caseId);
  const modes = args.compareModes ? ['quick', 'standard', 'deep'] : [args.mode];
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  const byMode = {};
  for (const mode of modes) {
    console.log(`\n=== mode: ${mode} ===`);
    const results = [];
    const scoresForConsistency = {};
    for (const c of cases) {
      const runs = [];
      for (let i = 0; i < args.repeat; i++) {
        process.stdout.write(`  ${c.id}${args.repeat > 1 ? ` (run ${i + 1}/${args.repeat})` : ''}... `);
        const r = await runOne(c, mode);
        console.log(`${r.correct ? 'OK' : 'MISMATCH'} expected=${r.expected} actual=${r.actual} cost=$${r.usage.cost.toFixed(4)} ${r.durationMs}ms`);
        runs.push(r);
        if (r.opportunity) (scoresForConsistency[c.id] = scoresForConsistency[c.id] || []).push(r.opportunity.score);
      }
      results.push(runs[runs.length - 1]); // the metrics use one row per case; repeats feed consistency only
    }
    const metrics = computeMetrics(results);
    const consistency = {};
    for (const [id, scores] of Object.entries(scoresForConsistency)) consistency[id] = scoreConsistency(scores);
    byMode[mode] = { results, metrics, consistency };

    console.log(`\n-- metrics (${mode}) --`);
    if (metrics.sampleSizeWarning) console.log('  ' + metrics.sampleSizeWarning);
    console.log(`  sample size: ${metrics.sampleSize}`);
    console.log(`  precision: ${fmtPct(metrics.precision)}  recall: ${fmtPct(metrics.recall)}  FPR: ${fmtPct(metrics.falsePositiveRate)}  FNR: ${fmtPct(metrics.falseNegativeRate)}`);
    console.log(`  insufficient-evidence rate: ${fmtPct(metrics.insufficientEvidenceRate)} (expected: ${fmtPct(metrics.insufficientEvidenceExpectedRate)})`);
    console.log(`  evidence provenance validity: ${fmtPct(metrics.evidenceProvenanceValidity)}`);
    console.log(`  cost/business: $${metrics.costPerBusinessUsd.toFixed(4)}  avg time/business: ${Math.round(metrics.avgTimePerBusinessMs)}ms`);

    fs.writeFileSync(path.join(OUT_DIR, `${stamp}-${mode}.json`), JSON.stringify({ mode, results, metrics, consistency }, null, 2));
  }

  if (args.compareModes) {
    console.log('\n=== mode comparison (no mode assumed better — see docs/CLIENT_HUNTER_EVALUATION.md) ===');
    const rows = cases.map((c) => modes.map((m) => byMode[m].results.find((r) => r.id === c.id)));
    rows.forEach((row) => {
      const id = row[0].id;
      const line = row.map((r) => `${r.mode}: ${r.actual}${r.correct ? '' : '*'} $${r.usage.cost.toFixed(4)} ${r.durationMs}ms score=${r.opportunity ? r.opportunity.score : '-'}`).join(' | ');
      console.log(`  ${id}: ${line}`);
    });
    const disagreements = rows.filter((row) => new Set(row.map((r) => r.actual)).size > 1);
    console.log(`\n  ${disagreements.length} of ${rows.length} case(s) got a different verdict depending on mode.`);
    fs.writeFileSync(path.join(OUT_DIR, `${stamp}-compare.json`), JSON.stringify({ modes, byMode }, null, 2));
  }

  console.log(`\nResults saved under eval/out/${stamp}-*.json`);
}

function fmtPct(v) { return v == null ? 'n/a' : (v * 100).toFixed(0) + '%'; }

main().catch((err) => { console.error(err); process.exit(1); });
