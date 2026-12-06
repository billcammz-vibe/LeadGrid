import { describe, it, expect, afterEach, afterAll, beforeEach, vi } from 'vitest';
import { loadFresh } from './support/cjs.js';

// extractSocials needs safeFetch (network) and cache; give it a controllable fake safeFetch.
let safeFetchImpl;
const { mod, restore } = loadFresh('server/extractSocials.js', {
  'server/safeFetch.js': { safeFetch: (...a) => safeFetchImpl(...a) },
});
const { extractFromHtml, extractFromUrl, titleMatchesName, significantTokens, resolveSocials, INSTAGRAM_SKIP, FACEBOOK_SKIP } = mod.internals;
afterAll(() => restore());

describe('significantTokens', () => {
  it('lower-cases, strips punctuation and drops stop-words', () => {
    expect(significantTokens('9 Natural Nails & Spa')).toEqual(['9', 'natural', 'nails', 'spa']);
    expect(significantTokens('The House of Pizza')).toEqual(['house', 'pizza']);
  });
  it('returns [] for empty / null names', () => {
    expect(significantTokens('')).toEqual([]);
    expect(significantTokens(null)).toEqual([]);
    expect(significantTokens('& and the')).toEqual([]);
  });
});

describe('titleMatchesName — never attach another business\'s page', () => {
  it('the documented case: searching for "9 Natural Nails & Spa" must NOT accept the "9 Nails and Spa" page', () => {
    expect(titleMatchesName('9 Nails and Spa - Facebook', '9 Natural Nails & Spa')).toBe(false); // "natural" is missing from the title
    expect(titleMatchesName('9 Natural Nails & Spa - Facebook', '9 Natural Nails & Spa')).toBe(true);
  });

  it('and the reverse: searching the SHORTER name must NOT accept the longer business\'s page', () => {
    expect(titleMatchesName('9 Natural Nails & Spa - Facebook', '9 Nails and Spa')).toBe(false); // "natural" is extra
    expect(titleMatchesName('9 Nails and Spa | Instagram', '9 Nails and Spa')).toBe(true);
  });

  it('only looks at the leading name segment, so platform suffixes and taglines do not count', () => {
    expect(titleMatchesName('Maple Dental (@mapledental) • Instagram photos and videos', 'Maple Dental')).toBe(true);
    expect(titleMatchesName('Maple Dental Clinic - Home | Facebook', 'Maple Dental')).toBe(true);
  });

  it('city words in the name segment are allowed when the city is known', () => {
    expect(titleMatchesName('Maple Dental Toronto - Facebook', 'Maple Dental', 'Toronto')).toBe(true);
    expect(titleMatchesName('Maple Dental Toronto - Facebook', 'Maple Dental')).toBe(false);
  });

  it('matches when every distinctive word of the name is in the title, in any order', () => {
    expect(titleMatchesName('Maple Dental Clinic | Instagram', 'Maple Dental')).toBe(true);
    expect(titleMatchesName('Dental, Maple — Toronto', 'Maple Dental')).toBe(true);
  });

  it('is case- and punctuation-insensitive; "&" and "and" are both ignored', () => {
    expect(titleMatchesName("JOE'S  PIZZA & PASTA", 'joe s pizza and pasta')).toBe(true);
  });

  it('rejects when any distinctive word is missing', () => {
    expect(titleMatchesName('Maple Clinic', 'Maple Dental')).toBe(false);
  });

  it('matches whole words only, not substrings', () => {
    expect(titleMatchesName('Nailsworth Spa', 'Nail Spa')).toBe(false);
    expect(titleMatchesName('Nails Spa', 'Nail Spa')).toBe(false); // singular vs plural is a different word
    expect(titleMatchesName('Nail Spa', 'Nail Spa')).toBe(true);
  });

  it('numbers are significant tokens ("9" must appear)', () => {
    expect(titleMatchesName('Natural Nails & Spa', '9 Natural Nails & Spa')).toBe(false);
  });

  it('empty or stop-word-only names never match; empty titles never match', () => {
    expect(titleMatchesName('Anything', '')).toBe(false);
    expect(titleMatchesName('Anything', 'The & And')).toBe(false);
    expect(titleMatchesName('', 'Maple Dental')).toBe(false);
    expect(titleMatchesName(null, 'Maple Dental')).toBe(false);
    expect(titleMatchesName('x', null)).toBe(false);
  });
});

describe('extractFromHtml', () => {
  const ig = (html) => extractFromHtml(html, 'instagram.com', INSTAGRAM_SKIP, false);
  const fb = (html) => extractFromHtml(html, 'facebook.com', FACEBOOK_SKIP, true);

  it('finds an Instagram handle in an href', () => {
    expect(ig('<a href="https://www.instagram.com/maple_dental/">IG</a>')).toBe('maple_dental');
    expect(ig('<a href="http://instagram.com/maple.dental">IG</a>')).toBe('maple.dental');
  });

  it('is case-insensitive about the host and keeps the handle\'s own case', () => {
    expect(ig('<a href="https://WWW.Instagram.COM/MapleDental">')).toBe('MapleDental');
  });

  it('drops Instagram query noise (?hl=en, ?igshid=…)', () => {
    expect(ig('<a href="https://instagram.com/maple?hl=en&igshid=abc">')).toBe('maple');
  });

  it('Facebook profile.php?id= keeps the id — the query IS the identity', () => {
    expect(fb('<a href="https://www.facebook.com/profile.php?id=100012345678901">')).toBe('profile.php?id=100012345678901');
  });

  it('Facebook page names work with and without a query', () => {
    expect(fb('<a href="https://facebook.com/MapleDental">')).toBe('MapleDental');
    expect(fb('<a href="https://facebook.com/MapleDental?ref=page_internal">')).toBe('MapleDental?ref=page_internal');
  });

  it('stops the query at a quote / space / angle bracket', () => {
    expect(fb('<a href="https://facebook.com/profile.php?id=123" target="_blank">')).toBe('profile.php?id=123');
    expect(fb("href='https://facebook.com/profile.php?id=9'>")).toBe('profile.php?id=9');
  });

  it('returns the first non-skipped link and ignores later ones', () => {
    const html = '<a href="https://instagram.com/first">a</a><a href="https://instagram.com/second">b</a>';
    expect(ig(html)).toBe('first');
  });

  it('skips share/utility links and carries on to the real profile', () => {
    expect(ig('<a href="https://instagram.com/explore/">x</a><a href="https://instagram.com/real_one">y</a>')).toBe('real_one');
    expect(fb('<a href="https://www.facebook.com/sharer/sharer.php?u=x">x</a><a href="https://facebook.com/RealPage">y</a>')).toBe('RealPage');
  });

  it('returns null when there is no link, or only skipped ones', () => {
    expect(ig('<p>no socials here</p>')).toBeNull();
    expect(ig('')).toBeNull();
    expect(fb('<a href="https://facebook.com/login">')).toBeNull();
  });

  it('does not treat other hosts that merely contain the name as a match', () => {
    expect(ig('<a href="https://notinstagram.com/x">')).toBeNull();
    expect(ig('<a href="https://instagram.com.evil.example/x">')).toBeNull(); // the host must end right after ".com"
  });

  describe.each([...INSTAGRAM_SKIP])('Instagram skip-list: %s', (seg) => {
    it('is never returned as a handle', () => {
      expect(ig(`<a href="https://instagram.com/${seg}/">`)).toBeNull();
      expect(ig(`<a href="https://instagram.com/${seg.toUpperCase()}/">`)).toBeNull(); // case-insensitive
    });
  });

  describe.each([...FACEBOOK_SKIP])('Facebook skip-list: %s', (seg) => {
    it('is never returned as a page', () => {
      expect(fb(`<a href="https://facebook.com/${seg}">`)).toBeNull();
      expect(fb(`<a href="https://facebook.com/${seg.toUpperCase()}">`)).toBeNull();
    });
  });
});

describe('extractFromUrl', () => {
  const ig = (u) => extractFromUrl(u, 'instagram.com', INSTAGRAM_SKIP, false);
  const fb = (u) => extractFromUrl(u, 'facebook.com', FACEBOOK_SKIP, true);

  it('returns the first path segment', () => {
    expect(ig('https://www.instagram.com/maple_dental/')).toBe('maple_dental');
    expect(ig('https://instagram.com/maple_dental/reels/')).toBe('maple_dental');
    expect(fb('https://www.facebook.com/MapleDental/posts/123')).toBe('MapleDental');
  });

  it('Facebook profile.php?id= keeps its query; Instagram drops it', () => {
    expect(fb('https://www.facebook.com/profile.php?id=100012345678901')).toBe('profile.php?id=100012345678901');
    expect(ig('https://www.instagram.com/maple?hl=en')).toBe('maple');
  });

  it('rejects URLs on other hosts, including look-alikes', () => {
    expect(ig('https://facebook.com/maple')).toBeNull();
    expect(ig('https://notinstagram.com/maple')).toBeNull();
    expect(ig('https://instagram.com.evil.example/maple')).toBeNull();
    expect(ig('https://evil.example/instagram.com/maple')).toBeNull();
  });

  it('accepts a differently-cased host and strips www.', () => {
    expect(ig('https://WWW.INSTAGRAM.COM/Maple')).toBe('Maple');
  });

  it('rejects an empty path and anything that is not a URL', () => {
    expect(ig('https://instagram.com/')).toBeNull();
    expect(ig('not a url')).toBeNull();
    expect(ig('')).toBeNull();
    expect(ig(undefined)).toBeNull();
  });

  it('checks only the FIRST segment against the skip-list', () => {
    expect(ig('https://instagram.com/reel/XYZ')).toBeNull(); // would slip through if the whole path were compared
    expect(ig('https://instagram.com/maple/reel/XYZ')).toBe('maple');
  });

  describe.each([...INSTAGRAM_SKIP])('Instagram skip-list: %s', (seg) => {
    it('returns null', () => {
      expect(ig(`https://instagram.com/${seg}/anything`)).toBeNull();
      expect(ig(`https://instagram.com/${seg.toUpperCase()}`)).toBeNull();
    });
  });

  describe.each([...FACEBOOK_SKIP])('Facebook skip-list: %s', (seg) => {
    it('returns null', () => {
      expect(fb(`https://facebook.com/${seg}`)).toBeNull();
      expect(fb(`https://facebook.com/${seg.toUpperCase()}`)).toBeNull();
    });
  });
});

describe('resolveSocials (site scrape → search fallback)', () => {
  const html = (body) => ({ ok: true, text: body });
  beforeEach(() => { delete process.env.TAVILY_API_KEY; });
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.TAVILY_API_KEY; });
  const tavily = (results) => { process.env.TAVILY_API_KEY = 'k'; vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ results }) }))); };

  it('scrapes both from the business\'s own site and labels them source "site"', async () => {
    safeFetchImpl = async () => html('<a href="https://instagram.com/maple">i</a><a href="https://facebook.com/profile.php?id=42">f</a>');
    expect(await resolveSocials({ url: 'https://maple.test', name: 'Maple' })).toEqual({
      instagram: '@maple', facebook: '/profile.php?id=42', instagramSource: 'site', facebookSource: 'site',
    });
  });

  it('falls back to search for the missing platform only, flagging it "search"', async () => {
    safeFetchImpl = async () => html('<a href="https://instagram.com/maple">i</a>');
    tavily([{ url: 'https://facebook.com/MapleDental', title: 'Maple Dental - Facebook' }]);
    const out = await resolveSocials({ url: 'https://maple.test', name: 'Maple Dental', city: 'Toronto' });
    expect(out).toMatchObject({ instagram: '@maple', instagramSource: 'site', facebook: '/MapleDental', facebookSource: 'search' });
  });

  it('refuses a search hit whose title is a different business (the 9 Nails case)', async () => {
    safeFetchImpl = async () => html('');
    tavily([{ url: 'https://facebook.com/9NailsSpa', title: '9 Nails and Spa' }]);
    const out = await resolveSocials({ url: 'https://x.test', name: '9 Natural Nails & Spa' });
    expect(out.facebook).toBeNull();
  });

  it('skips non-matching results and takes the first matching one', async () => {
    safeFetchImpl = async () => html('');
    tavily([
      { url: 'https://facebook.com/OtherBiz', title: 'Other Biz' },
      { url: 'https://facebook.com/sharer', title: 'Maple Dental' },        // right title, skip-listed path
      { url: 'https://facebook.com/MapleDental', title: 'Maple Dental' },
    ]);
    expect((await resolveSocials({ name: 'Maple Dental' })).facebook).toBe('/MapleDental');
  });

  it('a failed site fetch (non-2xx) falls through to search', async () => {
    safeFetchImpl = async () => ({ ok: false, status: 500 });
    tavily([{ url: 'https://instagram.com/maple', title: 'Maple Dental' }]);
    expect((await resolveSocials({ url: 'https://x.test', name: 'Maple Dental' })).instagram).toBe('@maple');
  });

  it('a network error on the site is swallowed, but a BLOCKED (private) address is rethrown', async () => {
    safeFetchImpl = async () => { throw new Error('socket hang up'); };
    await expect(resolveSocials({ url: 'https://x.test' })).resolves.toMatchObject({ instagram: null });
    safeFetchImpl = async () => { throw Object.assign(new Error('That address is not allowed'), { blocked: true }); };
    await expect(resolveSocials({ url: 'http://10.0.0.1' })).rejects.toThrow('not allowed');
  });

  it('explains why there is no result when nothing can be searched', async () => {
    safeFetchImpl = async () => ({ ok: false });
    expect((await resolveSocials({ url: 'https://x.test', name: 'X' })).error).toMatch(/Could not reach their site/);
    expect((await resolveSocials({ name: 'X' })).error).toMatch(/TAVILY_API_KEY/);
  });

  it('does not search without a business name, and tolerates a Tavily failure', async () => {
    safeFetchImpl = async () => html('');
    process.env.TAVILY_API_KEY = 'k';
    const f = vi.fn(async () => { throw new Error('down'); }); vi.stubGlobal('fetch', f);
    expect(await resolveSocials({ url: 'https://x.test' })).toMatchObject({ instagram: null, facebook: null });
    expect(f).not.toHaveBeenCalled();
    expect(await resolveSocials({ url: 'https://x.test', name: 'Maple' })).toMatchObject({ instagram: null, facebook: null });
  });
});
