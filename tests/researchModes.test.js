import { describe, it, expect, afterAll } from 'vitest';
import { loadFresh } from './support/cjs.js';

const loaded = loadFresh('server/researchModes.js');
const { MODES, DEFAULT_MODE, resolveMode, tierFor, extraRoundsFor } = loaded.mod;
afterAll(() => loaded.restore());

describe('resolveMode', () => {
  it('accepts the three valid modes, case- and whitespace-insensitively', () => {
    expect(resolveMode('quick')).toBe('quick');
    expect(resolveMode('STANDARD')).toBe('standard');
    expect(resolveMode(' Deep ')).toBe('deep');
  });

  it('defaults to standard when the mode is omitted, empty, or not one of the three', () => {
    expect(resolveMode(undefined)).toBe(DEFAULT_MODE);
    expect(resolveMode(null)).toBe(DEFAULT_MODE);
    expect(resolveMode('')).toBe(DEFAULT_MODE);
    expect(resolveMode('bogus')).toBe(DEFAULT_MODE);
    expect(resolveMode('quick; DROP TABLE leads')).toBe(DEFAULT_MODE);
  });

  it('never throws, even on non-string input (safe handling, not rejection)', () => {
    expect(resolveMode(42)).toBe(DEFAULT_MODE);
    expect(resolveMode({})).toBe(DEFAULT_MODE);
    expect(resolveMode(['x', 'y'])).toBe(DEFAULT_MODE); // String(['x','y']) -> 'x,y', not a valid mode
  });

  it('DEFAULT_MODE is standard, and MODES lists exactly the three modes', () => {
    expect(DEFAULT_MODE).toBe('standard');
    expect(MODES).toEqual(['quick', 'standard', 'deep']);
  });
});

describe('tierFor', () => {
  it('standard matches today\'s long-standing tier assignment exactly', () => {
    expect(tierFor('standard', 'scout')).toBe('strong');
    expect(tierFor('standard', 'teardown')).toBe('cheap');
    expect(tierFor('standard', 'judge')).toBe('cheap');
    expect(tierFor('standard', 'vote')).toBe('cheap');
    expect(tierFor('standard', 'final')).toBe('cheap');
    expect(tierFor('standard', 'ruling')).toBe('strong');
    expect(tierFor('standard', 'draft')).toBe('strong');
  });

  it('quick uses the cheap tier for every stage', () => {
    for (const stage of ['scout', 'teardown', 'judge', 'vote', 'final', 'ruling', 'draft']) {
      expect(tierFor('quick', stage)).toBe('cheap');
    }
  });

  it('deep uses the strong tier for every stage', () => {
    for (const stage of ['scout', 'teardown', 'judge', 'vote', 'final', 'ruling', 'draft']) {
      expect(tierFor('deep', stage)).toBe('strong');
    }
  });

  it('an unknown mode falls back to the standard tier table', () => {
    expect(tierFor('bogus', 'teardown')).toBe(tierFor('standard', 'teardown'));
  });
});

describe('extraRoundsFor', () => {
  it('quick allows no extra scout rounds; standard and deep keep the existing cap of 2', () => {
    expect(extraRoundsFor('quick')).toBe(0);
    expect(extraRoundsFor('standard')).toBe(2);
    expect(extraRoundsFor('deep')).toBe(2);
  });

  it('an unknown mode falls back to the standard count', () => {
    expect(extraRoundsFor('bogus')).toBe(2);
    expect(extraRoundsFor(undefined)).toBe(2);
  });
});
