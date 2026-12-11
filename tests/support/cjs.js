// Helpers for testing the CommonJS server modules.
//
// The server code does `require('@anthropic-ai/sdk')` / `require('./safeFetch')` at load time, which
// vi.mock() can't intercept (it only hooks ES imports). So tests pre-seed Node's own require cache
// with a fake and then load a FRESH copy of the module under test; nothing in the app is changed for
// the sake of testing.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const req = createRequire(import.meta.url);
export const abs = (p) => (/^(\.|\/|server\/|api\/|src\/)/.test(p) ? req.resolve(path.resolve(root, p)) : req.resolve(p));

// loadFresh('server/hunter.js', { '@anthropic-ai/sdk': Fake, 'server/safeFetch.js': { safeFetch } })
// Returns the freshly-required module and a restore() that puts the require cache back.
export function loadFresh(target, mocks = {}) {
  const saved = new Map();
  const set = (id, exports) => {
    const k = abs(id);
    if (!saved.has(k)) saved.set(k, req.cache[k]);
    req.cache[k] = { id: k, filename: k, loaded: true, exports, children: [], paths: [] };
  };
  for (const [id, exports] of Object.entries(mocks)) set(id, exports);
  const t = abs(target);
  if (!saved.has(t)) saved.set(t, req.cache[t]);
  delete req.cache[t];
  const mod = req(t);
  return {
    mod,
    restore() { for (const [k, v] of saved) { if (v) req.cache[k] = v; else delete req.cache[k]; } },
  };
}
