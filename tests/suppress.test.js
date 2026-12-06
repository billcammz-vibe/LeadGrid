import { describe, it, expect } from 'vitest';
import { normAddress, candidates, matchSuppression, parseAddresses, consentFor, toCsv, hostOf, dbSuppressionToClient } from '../src/suppress.js';
import { loadFresh } from './support/cjs.js';

const server = loadFresh('server/suppression.js', { '@supabase/supabase-js': { createClient: () => ({}) } });
const S = server.mod;

const entry = (address, over = {}) => ({ id: address, address, reason: 'unsubscribed', createdAt: '2026-11-01T10:00:00Z', liftedAt: null, ...over });

describe('normAddress', () => {
  it.each([
    ['  Foo@Bar.COM ', 'foo@bar.com'], ['mailto:Foo@Bar.com', 'foo@bar.com'], ['Pat Doe <Pat@X.example>', 'pat@x.example'],
    ['@Example.COM', '@example.com'], ['not an email', ''], ['a@b@c', ''], ['', ''], [null, ''], ['@', ''],
  ])('%j → %j', (i, o) => expect(normAddress(i)).toBe(o));
});

describe('candidates / matching', () => {
  it('an address is covered by itself and by its domain', () => {
    expect(candidates({ email: 'A@Shop.example' }).sort()).toEqual(['@shop.example', 'a@shop.example']);
  });
  it('the business website domain counts too, with and without www', () => {
    expect(candidates({ web: 'https://www.shop.example/about' }).sort()).toEqual(['@shop.example', '@www.shop.example']);
    expect(candidates({ web: 'shop.example' })).toContain('@shop.example');
  });
  it('matches an exact address', () => {
    expect(matchSuppression('a@shop.example', [entry('a@shop.example')]).address).toBe('a@shop.example');
    expect(matchSuppression('b@shop.example', [entry('a@shop.example')])).toBeNull();
  });
  it('is case-insensitive about the recipient', () => { expect(matchSuppression('A@SHOP.example', [entry('a@shop.example')])).toBeTruthy(); });
  it('a domain entry covers every address at that domain, and the lead’s website domain', () => {
    const list = [entry('@shop.example')];
    expect(matchSuppression('anyone@shop.example', list)).toBeTruthy();
    expect(matchSuppression({ email: 'someone@gmail.example', web: 'https://www.shop.example' }, list)).toBeTruthy();
    expect(matchSuppression('anyone@other.example', list)).toBeNull();
  });
  it('a domain entry does not cover look-alike or sub-domains (exact domain only)', () => {
    const list = [entry('@shop.example')];
    expect(matchSuppression('a@notshop.example', list)).toBeNull();
    expect(matchSuppression('a@mail.shop.example', list)).toBeNull();
  });
  it('ignores lifted entries', () => {
    expect(matchSuppression('a@shop.example', [entry('a@shop.example', { liftedAt: '2026-11-05T00:00:00Z' })])).toBeNull();
  });
  it('prefers the exact address over a domain entry', () => {
    expect(matchSuppression('a@shop.example', [entry('@shop.example'), entry('a@shop.example')]).address).toBe('a@shop.example');
  });
  it('nothing to match → null', () => { expect(matchSuppression({}, [entry('a@b.example')])).toBeNull(); expect(matchSuppression('a@b.example', [])).toBeNull(); });
});

describe('server and browser agree on who is covered', () => {
  const cases = [
    { email: 'A@Shop.example' }, { email: 'Pat <p@x.example>' }, { web: 'https://www.shop.example/x' }, { web: 'shop.example' },
    { email: 'a@b.example', web: 'http://WWW.C.example' }, { email: 'bad' }, {}, { web: '::::' },
  ];
  it.each(cases.map((c, i) => [i, c]))('candidates #%i', (_i, c) => {
    expect(S.candidates(c).sort()).toEqual(candidates(c).sort());
  });
  it('normalises addresses the same way for plain emails', () => {
    for (const v of ['  A@B.com ', 'mailto:x@y.example', 'N <n@m.example>', 'nope']) {
      const a = S.normEmail(v), b = normAddress(v);
      expect(a).toBe(/^@/.test(b) ? '' : b);
    }
  });
  it('hostOf agrees', () => { for (const u of ['https://www.A.example/x', 'a.example', '', 'x y']) expect(S.hostOf(u)).toBe(hostOf(u)); });
});

describe('parseAddresses', () => {
  it('splits on lines, commas and semicolons; normalises; dedupes; reports junk', () => {
    const r = parseAddresses('A@x.example\nb@x.example, a@X.example; @whole.example\nnonsense  ');
    expect(r.addresses).toEqual(['a@x.example', 'b@x.example', '@whole.example']);
    expect(r.invalid).toEqual(['nonsense']);
  });
});

describe('consentFor', () => {
  const rec = (over) => ({ id: 'r', address: 'a@x.example', basis: 'express', source: 's', obtainedOn: '2026-11-01', expiresOn: null, createdAt: '2026-11-01T10:00:00Z', ...over });
  it('null when there is none (or the address is invalid)', () => { expect(consentFor('a@x.example', [])).toBeNull(); expect(consentFor('', [rec()])).toBeNull(); expect(consentFor('@x.example', [rec()])).toBeNull(); });
  it('returns the newest record for the address', () => {
    const r = consentFor('A@X.example', [rec({ id: 'old', createdAt: '2026-10-01T00:00:00Z' }), rec({ id: 'new', basis: 'exempt' })]);
    expect(r.id).toBe('new'); expect(r.basis).toBe('exempt');
  });
  it('flags a lapsed record, the whole last day counts as valid', () => {
    expect(consentFor('a@x.example', [rec({ expiresOn: '2026-12-01' })], new Date('2026-12-01T20:00:00')).expired).toBe(false);
    expect(consentFor('a@x.example', [rec({ expiresOn: '2026-12-01' })], new Date('2026-12-02T01:00:00')).expired).toBe(true);
    expect(consentFor('a@x.example', [rec()], new Date('2030-01-01')).expired).toBe(false);
  });
  it('ignores records for other addresses', () => { expect(consentFor('a@x.example', [rec({ address: 'b@x.example' })])).toBeNull(); });
});

describe('toCsv', () => {
  const cols = [{ label: 'address', get: (r) => r.a }, { label: 'note', get: (r) => r.n }];
  it('quotes, escapes quotes and keeps embedded newlines inside the cell', () => {
    expect(toCsv([{ a: 'x@y.example', n: 'said "stop"\nthanks' }], cols)).toBe('"address","note"\r\n"x@y.example","said ""stop""\nthanks"');
  });
  it('defuses spreadsheet formulas', () => {
    expect(toCsv([{ a: '=HYPERLINK("http://evil")', n: '+1' }], cols).split('\r\n')[1]).toBe('"\'=HYPERLINK(""http://evil"")","\'+1"');
  });
});

describe('row mapping', () => { it('maps a DB row', () => { expect(dbSuppressionToClient({ id: 'i', address: 'a@b.example', reason: 'manual', created_at: 't', lifted_at: null })).toMatchObject({ id: 'i', liftedAt: null, source: '' }); }); });
