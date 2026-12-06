import { describe, it, expect } from 'vitest';
import { loadFresh } from './support/cjs.js';
const { isPrivateIp, assertPublicUrl, guardedLookup } = loadFresh('server/safeFetch.js').mod;

// NOTE: isPrivateIp lives in server/safeFetch.js (the SSRF guard), not server/hunter.js.

describe('isPrivateIp — IPv4', () => {
  it.each([
    // 10.0.0.0/8
    '10.0.0.0', '10.0.0.1', '10.255.255.255',
    // 127.0.0.0/8 loopback
    '127.0.0.1', '127.1.2.3', '127.255.255.255',
    // 169.254.0.0/16 link-local (cloud metadata lives at 169.254.169.254)
    '169.254.0.1', '169.254.169.254', '169.254.255.255',
    // 172.16.0.0/12 → 172.16 – 172.31
    '172.16.0.0', '172.16.0.1', '172.20.10.5', '172.31.255.255',
    // 192.168.0.0/16
    '192.168.0.1', '192.168.255.255',
    // 100.64.0.0/10 carrier-grade NAT → 100.64 – 100.127
    '100.64.0.0', '100.100.100.100', '100.127.255.255',
    // other non-routable ranges the guard lists
    '0.0.0.0', '0.1.2.3', '192.0.2.1', '198.18.0.1', '198.19.255.255', '198.51.100.7', '203.0.113.9', '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
  ])('%s is private', (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it.each([
    // just OUTSIDE each private range — the boundaries are where off-by-one bugs live
    '9.255.255.255', '11.0.0.0',
    '126.255.255.255', '128.0.0.1',
    '169.253.255.255', '169.255.0.0',
    '172.15.255.255', '172.32.0.0',
    '192.167.255.255', '192.169.0.0',
    '100.63.255.255', '100.128.0.0',
    // ordinary public addresses
    '8.8.8.8', '1.1.1.1', '93.184.216.34', '151.101.1.69', '142.250.80.46', '223.255.255.255',
  ])('%s is public', (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });
});

describe('isPrivateIp — IPv6', () => {
  it.each([
    '::1',                       // loopback
    '::',                        // unspecified
    '0:0:0:0:0:0:0:1',           // loopback, long form
    '0000:0000:0000:0000:0000:0000:0000:0001',
    'fc00::1', 'fcff:ffff::1',   // fc00::/7 unique-local …
    'fd00::1', 'fdab:cdef:1234::5', // … which includes fd00::/8
    'fe80::1', 'fe80::abcd:1', 'FE80::1', // fe80::/10 link-local
    'febf::1',                   // top of fe80::/10
    'ff02::1', 'ff00::',         // multicast
    '2001:db8::1',               // documentation
    '64:ff9b::1.2.3.4',          // NAT64
  ])('%s is private', (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it.each([
    '::ffff:10.0.0.1', '::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:172.16.0.1', '::ffff:172.31.9.9', '::ffff:192.168.1.1', '::ffff:100.64.0.1', // dotted form
    '::ffff:7f00:1', '::ffff:a00:1', '::ffff:a9fe:a9fe', '::ffff:c0a8:101',   // hex form of the same
    '0:0:0:0:0:ffff:7f00:1', '::FFFF:127.0.0.1',
  ])('IPv4-mapped %s is judged by the address inside it → private', (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });

  it.each(['::ffff:8.8.8.8', '::ffff:808:808', '::ffff:93.184.216.34', '::ffff:172.15.0.1', '::ffff:172.32.0.1'])('IPv4-mapped %s with a PUBLIC address inside is allowed', (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });

  it.each([
    '2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:81b::200e', '2620:fe::fe',
    'fbff::1',  // just below fc00::/7
    'fec0::1',  // just above fe80::/10 (site-local, deprecated but outside the list)
  ])('%s is public', (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });

  it('strips an interface zone id (fe80::1%eth0) before judging', () => {
    expect(isPrivateIp('fe80::1%eth0')).toBe(true);
  });
});

describe('isPrivateIp — not an IP at all is refused (fail closed)', () => {
  it.each(['', 'localhost', 'example.com', '999.1.1.1', '1.2.3', '1.2.3.4.5', '::g', ':::', '1::2::3', 'http://10.0.0.1', null, undefined, 12345])('%j', (v) => {
    expect(isPrivateIp(v)).toBe(true);
  });
});

describe('assertPublicUrl', () => {
  const blocked = (u) => { try { assertPublicUrl(u); } catch (e) { return e; } return null; };

  it('accepts ordinary public http(s) URLs and returns the parsed URL', () => {
    expect(assertPublicUrl('https://example.com/path?q=1').hostname).toBe('example.com');
    expect(assertPublicUrl('http://8.8.8.8/').hostname).toBe('8.8.8.8');
    expect(assertPublicUrl('https://[2606:4700:4700::1111]/').hostname).toBe('[2606:4700:4700::1111]');
  });

  it.each([
    'http://127.0.0.1/', 'http://10.1.2.3/admin', 'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/', 'http://172.16.0.9/', 'http://100.64.0.1/', 'http://[::1]/', 'http://[fe80::1]/', 'http://[fd00::1]/',
    'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/',
    'http://2130706433/',        // 127.0.0.1 as a single decimal number — WHATWG URL normalises it
    'http://0x7f.1/',            // hex/short forms normalise to 127.0.0.1 too
    'http://017700000001/',      // octal
  ])('blocks %s', (u) => {
    const e = blocked(u);
    expect(e && e.blocked).toBe(true);
    expect(e.status).toBe(400);
  });

  it.each([
    'http://localhost/', 'http://LOCALHOST:8080/', 'http://foo.localhost/', 'http://printer.local/', 'http://db.internal/', 'http://x.localdomain/', 'http://router.home.arpa/', 'http://localhost./',
  ])('blocks the reserved name %s', (u) => {
    expect(blocked(u)?.blocked).toBe(true);
  });

  it.each(['ftp://example.com/', 'file:///etc/passwd', 'gopher://example.com', 'javascript:alert(1)', 'data:text/html,x'])('blocks non-http scheme %s', (u) => {
    expect(blocked(u)?.blocked).toBe(true);
  });

  it('blocks embedded credentials and unusual ports, allows the standard web ports', () => {
    expect(blocked('https://user:pw@example.com/')?.blocked).toBe(true);
    expect(blocked('https://user@example.com/')?.blocked).toBe(true);
    for (const port of ['22', '25', '3306', '6379', '9200']) expect(blocked(`http://example.com:${port}/`)?.blocked).toBe(true);
    for (const u of ['http://example.com:80/', 'https://example.com:443/', 'http://example.com:8080/', 'https://example.com:8443/', 'https://example.com/']) expect(blocked(u)).toBeNull();
  });

  it('rejects garbage', () => {
    for (const u of ['', 'not a url', '//example.com', null, undefined]) expect(blocked(u)?.blocked).toBe(true);
  });

  it('a name that merely CONTAINS a reserved word is not blocked', () => {
    expect(blocked('https://localhost.example.com/')).toBeNull();
    expect(blocked('https://mylocal.com/')).toBeNull();
    expect(blocked('https://internal-tools.example.com/')).toBeNull();
  });
});

describe('guardedLookup (connect-time DNS check)', () => {
  const look = (host, opts = {}) => new Promise((resolve) => guardedLookup(host, opts, (err, a, f) => resolve({ err, a, f })));

  it('refuses a literal private address, and a name that resolves to one', async () => {
    const r = await look('127.0.0.1');
    expect(r.err?.blocked).toBe(true);
    const r2 = await look('localhost');
    expect(r2.err?.blocked).toBe(true);
  });

  it('passes a literal public address through (supports the {all:true} form too)', async () => {
    const r = await look('8.8.8.8');
    expect(r.err).toBeNull();
    expect(r.a).toBe('8.8.8.8');
    const all = await look('8.8.8.8', { all: true });
    expect(all.a).toEqual([{ address: '8.8.8.8', family: 4 }]);
  });
});
