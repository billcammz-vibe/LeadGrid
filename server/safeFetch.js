// Server-side only: fetch a URL that someone else chose (a business's website, a link Claude found)
// without letting it point this server at internal addresses (SSRF).
//
// What it enforces, on every request and every redirect hop:
//   * http/https only, no user:pass@ in the URL, and only ports 80, 443, 8080, 8443;
//   * no localhost / .local / .internal names and no literal private/loopback/link-local/metadata IPs
//     (WHATWG URL parsing already normalises 2130706433, 0x7f.1, [::ffff:7f00:1] etc. to canonical form);
//   * DNS is checked AT CONNECT TIME, by a lookup function handed to the socket — the address that was
//     validated is the address that is connected to. Resolving first and fetching second would leave a
//     window for DNS rebinding (a name that answers "public" once, then "169.254.169.254").
//   * redirects are followed by hand, up to a limit, with the same checks on each hop;
//   * the response body is size-capped (after decompression) and the whole call has a deadline.
// It deliberately uses node:http/https instead of fetch(), because fetch() offers no hook into the
// connection's DNS lookup without adding a dependency.
const dns = require('node:dns');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');

const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443']);
const BLOCKED_NAME = /(^|\.)(localhost|local|internal|localdomain|home\.arpa)$/;

const BLOCKED = new net.BlockList();
[
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], // 224/3 = multicast, reserved, broadcast
].forEach(([a, p]) => BLOCKED.addSubnet(a, p, 'ipv4'));
[
  ['::', 96], ['64:ff9b::', 96], ['100::', 64], ['2001::', 32], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
].forEach(([a, p]) => BLOCKED.addSubnet(a, p, 'ipv6'));

const blockedError = (message) => Object.assign(new Error(message), { blocked: true, status: 400 });

// IPv6 text -> eight 4-digit hex groups (handles "::" and a trailing dotted IPv4), or null if malformed.
function expandV6(ip) {
  let s = String(ip).toLowerCase().split('%')[0];
  const dotted = s.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    s = s.slice(0, -dotted[0].length) + ((a << 8) | b).toString(16) + ':' + ((c << 8) | d).toString(16);
  }
  const parts = s.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  let groups;
  if (parts.length === 1) groups = head;
  else {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill('0'), ...tail];
  }
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, '0'));
}

// true for any address that is not a normal public unicast address — and for anything that is not an IP.
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return BLOCKED.check(ip, 'ipv4');
  if (net.isIPv6(ip)) {
    const g = expandV6(ip);
    if (!g) return true;
    // IPv4-mapped (::ffff:a.b.c.d, in either spelling): judge the embedded IPv4 address.
    if (g.slice(0, 5).every((x) => x === '0000') && g[5] === 'ffff') {
      const a = parseInt(g[6], 16), b = parseInt(g[7], 16);
      return BLOCKED.check(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`, 'ipv4');
    }
    return BLOCKED.check(g.map((x) => x.replace(/^0+(?=.)/, '')).join(':'), 'ipv6');
  }
  return true;
}

// Synchronous checks on the URL itself. Returns the parsed URL or throws a `blocked` error.
function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw blockedError('Not a valid URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw blockedError('Only http and https URLs are allowed');
  if (u.username || u.password) throw blockedError('URLs with credentials are not allowed');
  if (!ALLOWED_PORTS.has(u.port)) throw blockedError('That port is not allowed');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host || BLOCKED_NAME.test(host)) throw blockedError('That host is not allowed');
  if (net.isIP(host) && isPrivateIp(host)) throw blockedError('That address is not allowed');
  return u;
}

// The socket's DNS lookup: every address the name resolves to must be public, or the connection fails.
function guardedLookup(hostname, options, cb) {
  if (typeof options === 'function') { cb = options; options = {}; }
  if (typeof options === 'number') options = { family: options };
  options = options || {};
  dns.lookup(hostname, { family: options.family, hints: options.hints, all: true, verbatim: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs || !addrs.length || addrs.some((a) => isPrivateIp(a.address))) {
      return cb(blockedError('That host resolves to a private address'));
    }
    if (options.all) return cb(null, addrs);
    cb(null, addrs[0].address, addrs[0].family);
  });
}

// Async pre-flight for callers that hand a URL to someone else's service (e.g. PageSpeed): fail fast
// if it is not public, including a DNS check. safeFetch does NOT depend on this — it re-checks at connect.
async function checkPublicUrl(raw) {
  const u = assertPublicUrl(raw);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(host)) {
    const addrs = await dns.promises.lookup(host, { all: true, verbatim: true }).catch(() => []);
    if (!addrs.length) throw blockedError('That host does not resolve');
    if (addrs.some((a) => isPrivateIp(a.address))) throw blockedError('That host resolves to a private address');
  }
  return u;
}

function once(u, { headers, signal, maxBytes }) {
  return new Promise((resolve, reject) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, {
      method: 'GET',
      headers: { ...headers, 'Accept-Encoding': 'gzip, deflate, br' },
      lookup: guardedLookup,
      agent: false,
      signal,
    }, (res) => {
      const status = res.statusCode;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        return resolve({ status, headers: res.headers, redirect: res.headers.location });
      }
      if (status < 200 || status >= 300) {
        res.resume();
        return resolve({ status, headers: res.headers, text: '' });
      }
      const enc = String(res.headers['content-encoding'] || '').toLowerCase();
      let stream = res;
      if (enc === 'gzip' || enc === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (enc === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      else if (enc && enc !== 'identity') { res.resume(); return reject(new Error('Unsupported content encoding')); }

      const chunks = [];
      let size = 0, finished = false;
      const finish = (truncated) => {
        if (finished) return;
        finished = true;
        resolve({ status, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), truncated });
        res.destroy(); // stop downloading; the cap is on decompressed bytes, so a zip bomb is cut off too
      };
      stream.on('data', (c) => {
        if (finished) return;
        size += c.length;
        if (size > maxBytes) { chunks.push(c.subarray(0, c.length - (size - maxBytes))); finish(true); }
        else chunks.push(c);
      });
      stream.on('end', () => finish(false));
      stream.on('error', (e) => { if (!finished) { finished = true; reject(e); } });
      res.on('error', (e) => { if (!finished) { finished = true; reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
}

// Returns { ok, status, headers, text, truncated, url } for the final response. Throws on a blocked
// URL/address (error.blocked === true), a timeout, a network error, or too many redirects.
async function safeFetch(raw, { headers = {}, timeoutMs = 8000, maxBytes = 1000000, maxRedirects = 4 } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    let cur = assertPublicUrl(raw);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const r = await once(cur, { headers, signal: ac.signal, maxBytes });
      if (r.redirect) { cur = assertPublicUrl(new URL(r.redirect, cur).toString()); continue; }
      return { ok: r.status >= 200 && r.status < 300, status: r.status, headers: r.headers, text: r.text || '', truncated: !!r.truncated, url: cur.toString() };
    }
    throw new Error('too many redirects');
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('timed out');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { safeFetch, checkPublicUrl, assertPublicUrl, isPrivateIp, guardedLookup };
