# Tests

`npm test` (one run) · `npm run test:watch` · `npm run test:coverage`

## How the server modules are tested
`server/` is CommonJS and loads its dependencies with `require`, which `vi.mock` cannot intercept.
`tests/support/cjs.js` `loadFresh()` seeds Node's require cache with fakes (the Anthropic SDK, `safeFetch`,
auth, etc.), then loads a fresh copy of the module under test. No production code is changed for this,
apart from small test-only `internals` exports on `server/hunter.js` and `server/extractSocials.js`.
Time-dependent code (rate limiter, cache TTL) is tested with fake timers so the maths is exact.

## What is covered
| File | Suite |
|---|---|
| `src/helpers.js` (gap detection, scoring, categories, formatting/escaping) | `helpers.test.js` |
| `server/extractSocials.js` | `extractSocials.test.js` |
| `server/safeFetch.js` (`isPrivateIp`, `assertPublicUrl`, DNS guard) | `safeFetch.test.js` |
| `server/hunter.js` (`normUrl`, scout / teardown / vote / structured-output loop) | `hunter.test.js` |
| `server/cache.js` + the 429 / `Retry-After` handler contract | `cache.test.js` |
| `src/suppress.js`, `server/suppression.js` (matching, server/browser parity, fail-closed, the real `/api/generate-email` handler) | `suppress.test.js`, `suppression-server.test.js` |
| The consent log / suppression list tables, run on the real migrations in an in-memory Postgres under real RLS as two users | `consent-migration.test.js` |
| The real app under jsdom: boots `src/main.js` + `index.html` in demo mode, drives the dashboard, CRM, drawer, consent/suppression UI, and checks that every failed optimistic write in `src/data.js` is rolled back | `ui.test.js` |
| `src/demo/` (in-memory Supabase fake, canned `/api/*`, scripted hunt, fixtures are fictional, never uses the network) and the demo kill switch in `server/observe.js` | `demo.test.js`, `observe.test.js` |

## Deliberately not tested (see `vitest.config.js` coverage excludes)
- Anything that needs the live services: Places, Geocoding, PageSpeed, Tavily, Upstash, and the hosted Supabase project (RLS for the consent/suppression tables *is* tested, against the real migrations in an in-memory Postgres).
- Prompt wording and live Claude behaviour (assistant, email drafts, review summaries): a mock only proves
  the plumbing, not the quality of the output.
- Pixel/layout rendering: jsdom has no layout engine, so styling is checked by `npm run demo:check` (headless Chrome), not here. The assistant panel against a real signed-in session is also untested.
- Real network paths in `safeFetch` (redirect following, size caps, connect-time DNS pinning).
