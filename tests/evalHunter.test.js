import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/* ------------------------------------------------------------------------------------------
   Pure, AI-free tests for the evaluation framework's grading/metrics logic (eval/lib.js) and for
   the shape of the checked-in dataset (eval/cases/*.json). No Claude call, no network: this is
   exactly the part of eval/run.js that does NOT cost money, so it belongs in the normal suite.
------------------------------------------------------------------------------------------ */

const req = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const { validateCase, verdictFromTeardown, computeMetrics, scoreConsistency, MIN_SAMPLE } = req(path.join(root, 'eval', 'lib.js'));

describe('verdictFromTeardown', () => {
  it('a kept lead is qualified', () => {
    expect(verdictFromTeardown({ keep: true })).toBe('qualified');
  });
  it('removed as unverifiable is insufficient_evidence, not not_qualified', () => {
    expect(verdictFromTeardown({ keep: false, code: 'unverifiable' })).toBe('insufficient_evidence');
  });
  it('removed for any other reason is not_qualified', () => {
    for (const code of ['not_real', 'proof_mismatch', 'stale', 'chain', 'already_served', 'duplicate', 'cant_afford']) {
      expect(verdictFromTeardown({ keep: false, code })).toBe('not_qualified');
    }
  });
  it('no verdict at all (teardown never ran) is treated as insufficient_evidence, never a silent "qualified"', () => {
    expect(verdictFromTeardown(null)).toBe('insufficient_evidence');
    expect(verdictFromTeardown(undefined)).toBe('insufficient_evidence');
  });
});

describe('computeMetrics', () => {
  const row = (expected, actual, extra = {}) => ({ expected, actual, correct: expected === actual, provenanceValid: actual === 'qualified', usage: { cost: 0.01, calls: 4 }, durationMs: 1000, ...extra });

  it('withholds precision/recall/FPR/FNR below the minimum sample size, but still reports counts and cost', () => {
    const results = [row('qualified', 'qualified'), row('not_qualified', 'not_qualified')];
    const m = computeMetrics(results);
    expect(results.length).toBeLessThan(MIN_SAMPLE);
    expect(m.precision).toBeNull();
    expect(m.recall).toBeNull();
    expect(m.falsePositiveRate).toBeNull();
    expect(m.falseNegativeRate).toBeNull();
    expect(m.sampleSizeWarning).toMatch(/not statistically meaningful/);
    expect(m.confusion.truePositive).toBe(1);
    expect(m.costPerBusinessUsd).toBeCloseTo(0.01);
  });

  it('computes precision/recall/FPR/FNR correctly once the sample is large enough', () => {
    const results = [
      ...Array(6).fill().map(() => row('qualified', 'qualified')),         // 6 TP
      ...Array(2).fill().map(() => row('not_qualified', 'qualified')),     // 2 FP
      ...Array(1).fill().map(() => row('qualified', 'not_qualified')),     // 1 FN
      ...Array(1).fill().map(() => row('not_qualified', 'not_qualified')), // 1 TN
    ];
    const m = computeMetrics(results);
    expect(m.sampleSize).toBe(10);
    expect(m.sampleSizeWarning).toBeNull();
    expect(m.confusion).toEqual({ truePositive: 6, falsePositive: 2, trueNegative: 1, falseNegative: 1 });
    expect(m.precision).toBeCloseTo(6 / 8);
    expect(m.recall).toBeCloseTo(6 / 7);
    expect(m.falsePositiveRate).toBeCloseTo(2 / 3);
    expect(m.falseNegativeRate).toBeCloseTo(1 / 7);
  });

  it('insufficient-evidence rate is reported even with a tiny sample — it is a count, not a claimed performance rate', () => {
    const results = [row('insufficient_evidence', 'insufficient_evidence'), row('qualified', 'qualified')];
    const m = computeMetrics(results);
    expect(m.insufficientEvidenceRate).toBeCloseTo(0.5);
    expect(m.insufficientEvidenceExpectedRate).toBeCloseTo(0.5);
  });

  it('distinguishes "unavailable" (null) from an actual zero rate', () => {
    const empty = computeMetrics([]);
    expect(empty.precision).toBeNull(); // no data at all — unavailable
    expect(empty.insufficientEvidenceRate).toBeNull(); // 0/0 — unavailable, not zero

    const allWrong = computeMetrics(Array(10).fill().map(() => row('qualified', 'not_qualified')));
    expect(allWrong.recall).toBe(0); // a real, measured zero
  });
});

describe('scoreConsistency', () => {
  it('reports unavailable with fewer than 2 repeats', () => {
    expect(scoreConsistency([72])).toMatchObject({ available: false });
    expect(scoreConsistency([])).toMatchObject({ available: false });
  });
  it('computes mean/stdDev/min/max across repeats of the same case', () => {
    const c = scoreConsistency([70, 72, 74]);
    expect(c.available).toBe(true);
    expect(c.mean).toBeCloseTo(72);
    expect(c.min).toBe(70);
    expect(c.max).toBe(74);
    expect(c.stdDev).toBeGreaterThan(0);
  });
});

describe('dataset: eval/cases/*.json', () => {
  const dir = path.join(root, 'eval', 'cases');
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));

  it('is not empty', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)('%s validates against the case schema', (f) => {
    const c = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    expect(validateCase(c, f)).toEqual([]);
  });

  it('every case id is unique', () => {
    const ids = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('covers all three verdict labels', () => {
    const verdicts = new Set(files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).verdict));
    expect(verdicts).toEqual(new Set(['qualified', 'not_qualified', 'insufficient_evidence']));
  });

  it('every case so far is marked synthetic (no unverified "real" case has been added)', () => {
    const allSynthetic = files.every((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).synthetic === true);
    expect(allSynthetic).toBe(true);
  });

  it('rejects a case missing fetchedPages when marked synthetic', () => {
    expect(validateCase({
      id: 'x', synthetic: true, verdict: 'qualified', notes: 'a note long enough to pass the length check',
      brief: { offer: 'o', idealClient: 'c' },
      lead: { name: 'n', link: 'https://x.test', need: 'n', contact: 'c', proof: [{ url: 'https://x.test/a' }] },
    })).toEqual(expect.arrayContaining([expect.stringContaining('fetchedPages')]));
  });

  it('rejects a non-synthetic case that ships canned fetchedPages', () => {
    expect(validateCase({
      id: 'x', synthetic: false, verdict: 'qualified', notes: 'a note long enough to pass the length check',
      brief: { offer: 'o', idealClient: 'c' },
      lead: { name: 'n', link: 'https://x.test', need: 'n', contact: 'c', proof: [{ url: 'https://x.test/a' }] },
      fetchedPages: { 'https://x.test/a': { ok: true, text: 't' } },
    })).toEqual(expect.arrayContaining([expect.stringContaining('fetched live')]));
  });

  it('rejects an unknown verdict label', () => {
    expect(validateCase({ id: 'x', synthetic: true, verdict: 'maybe', notes: 'a note long enough to pass the length check', brief: {}, lead: {}, fetchedPages: {} }))
      .toEqual(expect.arrayContaining([expect.stringContaining('verdict')]));
  });
});
