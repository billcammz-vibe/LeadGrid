# LeadGrid

A client-finding pipeline for freelancers/small agencies: finds local businesses with a fixable problem, enriches them, drafts outreach, and tracks the deal. A multi-agent "Client Hunter" searches the live web for buying signals and tries to prove its own leads wrong before showing them to the user.

Live demo (fictional data, no sign-in): https://leadgrid-demo.vercel.app
Real app (allow-listed accounts only): https://leadgrid-two.vercel.app

## The four stages

1. **Find** — Google Places search across configurable business types; keeps only businesses with a phone number, 50+ reviews, and a review complaining about no reply/can't book. Scored by complaint severity × demand.
2. **Enrich** — Instagram/Facebook discovery (own site first, then web search), PageSpeed/Lighthouse site audit, booking-link scan, Claude review summary (themes must carry a verbatim quote from saved reviews or they're discarded).
3. **Engage** — Claude drafts a first email from facts already saved on the lead. Nothing is ever sent automatically; drafts land in an editable box (Gmail / default mail / copy).
4. **Track** — CRM (table + pipeline views), per-lead history, calendar, reps, dashboard. Deal values are user-entered, never guessed. An AI assistant answers pipeline questions via server-side tool calls against the user's own rows.

## Architecture

Browser is a static Vite SPA (vanilla ES modules, no framework, delegated events, hand-written CSS). It talks to **Supabase directly** for the user's own data (RLS-protected) and to **Vercel serverless functions** (`api/*`) for anything that costs money or needs a secret.

Every `api/` handler: `observed()` (request id, structured log, clean 500) → `requireAuth` (valid session, not anonymous, email on allow-list) → per-user/per-route `rateLimit` → optional response cache → handler. Secrets (Google, Anthropic, Tavily) never reach the browser; Supabase anon key is public by design, safe because every table is RLS-gated.

Each Claude call reports token usage to a per-request tracker that writes an `api_usage` row under the caller's own session. Prices live in one table in `server/usage.js`; unknown models show as "unpriced" rather than guessed.

### Client Hunter pipeline

Browser drives it stage-by-stage (`src/hunter.js` → `POST /api/hunt`) so each call fits a serverless time limit.

1. **8 scouts** search the live web in parallel (one signal each: new openings, help requests, bad reviews, old websites, freelance briefs, hiring, fast growth, unanswered reviews). Up to 5 leads each with proof URLs.
2. **Provenance check (code, not a prompt)** — a proof URL is kept only if it appeared in that scout's own search results. Personal-phone-number "contacts" are dropped too.
3. **Teardown critic** — server fetches each lead's proof pages itself (SSRF-guarded), then a separate model call tries to break the lead using only the fetched text (not the scout's reasoning). Unreachable proof = removed as unverifiable, no model call. 7 removal reason codes.
4. **3 judges** score survivors 1–10 on budget / fit / timing.
5. **12 ballots** — the 8 scouts + Teardown + 3 judges each cast an independent top-3 (separate calls, shuffled order, a scout's own lead demoted if ranked first). Tallied 3/2/1.
6. **Final confidence check** — all 12 asked "would you stake your name on these three paying?"; any "no" must name the lead + reason, Teardown rules on it, a lead it agrees is weak is swapped (max 3 rounds). Unresolved dissent is shown to the user unedited.
7. **Drafts** for the winners (<90 words, facts from proof only). Nothing is posted or sent.

Every stage answers through a tool call with a server-validated JSON schema (one retry quoting the validation error), never free-text parsing.

**What this doesn't prove:** no measured precision/recall yet. Teardown reads at most ~1,800 chars/page and can be fooled. Sites that block automated fetches get removed as unverifiable even if the lead is real. All 12 voters are the same underlying model in different roles, so errors are correlated.

## Security and correctness decisions

| Area | What it actually does | Where |
|---|---|---|
| SSRF protection | `safeFetch` → `assertPublicUrl`: http/https only, no creds in URL, ports 80/443/8080/8443, no localhost/.local/.internal/private/loopback/link-local/metadata/reserved IPs (v4+v6). DNS checked at connect time (no resolve-then-fetch rebind window); redirects followed by hand, max 4, same checks each hop. 134 tests. | `server/safeFetch.js` |
| Proof must come from real search results | Proof URL kept only if (after normalizing tracking params/fragment/trailing slash) it appears in that scout's own `web_search_tool_result`. Enforced in code after the model answers. | `server/hunter.js` |
| Size caps / timeouts | Page fetches: 8s deadline, 400KB (Teardown) / 1MB (site scans) cap post-decompression. Places 15s, Geocoding 10s, Tavily 10s, PageSpeed 45s. **Not covered:** third-party JSON responses have no size cap; Anthropic SDK uses its own default timeout/retry. | `safeFetch.js`, `placesSearch.js`, `geocode.js`, `siteAudit.js`, `extractSocials.js` |
| Per-owner RLS | All tables (`reps`, `leads`, `events`, `lead_history`, `hunter_settings`, `hunts`, `workspace_settings`, `api_usage`) scoped to `owner_id = auth.uid()`; `events`/`lead_history` scoped via their lead. Migrations are the schema source of truth; CI checks generated `schema.sql` matches. **Not tested:** policies aren't exercised against a live DB. | `supabase/migrations/` |
| Auth gate on paid routes | Needs valid Supabase session, not anonymous, email required and on `LEADGRID_ALLOWED_EMAILS` — unset/blank fails closed. 36 tests. | `server/requireAuth.js` |
| Wrong-business protection | Social-link search result accepted only if its title contains every distinctive word of the business's own name, both directions (longer name won't match shorter business's page, only generic filler/city allowed as extras). Links from the business's own site are used as-is. | `server/extractSocials.js` |
| Rate limiting | Per user, per route, sized to call cost (e.g. 15 assistant req/min, 20 email drafts/40s, 120 hunt-stage calls/2min). `429` + `Retry-After`. Upstash Redis sliding window when configured, else per-instance in-memory token bucket. **Currently per-instance in prod** — Redis not yet provisioned. | `server/cache.js` |
| Output escaping / no inline handlers | Anything from Google/Tavily/Claude/DB is escaped before `innerHTML`; links must be http(s); no inline `on*=` (linter fails build if one appears). | `src/helpers.js`, `scripts/check-inline-handlers.mjs` |
| PII-free observability | Sentry optional, no-op without DSN. Allow-list only (error class, stack frames, route, request id, opaque user id); no bodies/headers/query/console; error message text withheld except known-safe engine messages; no free-text log field. | `server/scrub.js`, `server/observe.js` |

LLM output that drives behavior goes through forced tool use + schema validation, never regex over prose. Claude model names are env config, not literals.

**Outreach compliance:** LeadGrid never sends anything itself. Every draft gets a footer (business name, mailing address, unsubscribe line) built from settings; refuses to draft without them. Server-side suppression list checked before any paid call (fails closed if unreadable). Append-only consent log records basis + source per address. Does **not** verify consent, receive unsubscribe requests, or police what's sent elsewhere, and is not legal advice — see `docs/COMPLIANCE.md`.

## Tech stack

- **Frontend:** Vite, vanilla JS ES modules, no framework, delegated events, hand-written CSS.
- **Backend:** Vercel serverless functions (Node, CommonJS) in `api/`, shared logic in `server/`.
- **Data/auth:** Supabase (Postgres, Auth, RLS); SQL migrations in `supabase/migrations/` are the schema source of truth.
- **AI:** Anthropic Claude — stronger model for scouts/rulings/drafts, cheaper model for high-volume Teardown/judge/ballot calls, both env-configurable. Server-side web search.
- **Other services:** Google Places / Geocoding / PageSpeed Insights, Tavily, Upstash Redis (optional), Sentry (optional).
- **Quality:** Vitest (570+ tests), ESLint, GitHub Actions CI on Node 22 (lint, schema check, tests, build), Dependabot.

## Layout

- `src/` — SPA modules: `finder.js`, `drawer.js`, `crm.js`, `dashboard.js`, `calendar.js`, `hunter.js`, `assistant.js`, `outreach.js`, `compliance.js`, `suppress.js`, `router.js`, `sb.js` (Supabase client), `state.js`, `helpers.js` (escaping), `scrub.js`, `usage.js`.
- `api/` — thin Vercel handlers (one per route) that call into `server/`.
- `server/` — shared backend logic: `safeFetch.js`, `requireAuth.js`, `hunter.js`, `extractSocials.js`, `siteAudit.js`, `placesSearch.js`, `geocode.js`, `summarizeReviews.js`, `generateEmail.js`, `assistant.js`, `compliance.js`, `suppression.js`, `cache.js`, `usage.js`, `observe.js`, `scrub.js`, `logger.js`, `config.js`, `schema.js`.
- `supabase/migrations/` — schema source of truth, numbered/timestamped.
- `tests/` — Vitest; mirrors `server/`/`src/` modules by name (e.g. `safeFetch.test.js`, `requireAuth.test.js`, `hunter.test.js`).
- `docs/SETUP.md` — credentials, migrations, deployment. `docs/COMPLIANCE.md` — outreach compliance scope.
- `scripts/` — `check-inline-handlers.mjs` (lint gate), `build-schema.mjs`, `screenshots.mjs`, `demo-check.mjs`.

## Commands

```bash
npm install
cp .env.example .env.local   # Supabase + API keys; see docs/SETUP.md
npm run dev                  # http://localhost:5173
npm test                     # vitest run
npm run test:watch
npm run test:coverage
npm run lint                 # eslint + check-inline-handlers
npm run schema               # regenerate supabase/schema.sql from migrations
npm run schema:check         # CI: fails if schema.sql is stale
npm run build                # production build
npm run build:demo           # VITE_DEMO_MODE=true build, no live APIs/keys
npm run screenshots
npm run demo:check
```

CI (GitHub Actions, Node 22): lint → schema check → test → build.

## Known gaps / what's next

- No measured precision/recall for the Hunter — no labelled eval set yet.
- Rate limiting is per-instance in production until Upstash Redis is provisioned; verified only against mocks and an unreachable endpoint.
- Third-party API JSON responses have no size cap; Anthropic SDK timeouts/retries are its own defaults, not set here.
- Legacy `VITE_GOOGLE_API_KEY` fallback still in server code — should be dropped.
- Compliance gaps: no automatic unsubscribe-mailbox reading, no integrated send provider (suppression list only covers drafting, not delivery).
- Failed optimistic writes leave the UI ahead of the database instead of rolling back.
- DOM views (`src/*.js`) and RLS policies aren't exercised in CI — a jsdom harness exists only as ad-hoc checks, and policies are untested against a live database.

## Working conventions

- Escape anything from Google/Tavily/Claude/DB before `innerHTML`; never add inline `on*=` handlers — the lint script (`scripts/check-inline-handlers.mjs`) fails the build on them. Use delegated events.
- Any new fetch of a model-chosen or business-chosen URL must go through `safeFetch`/`assertPublicUrl`, not a raw `fetch`.
- New `api/` routes need `observed()` → `requireAuth` → `rateLimit` in that order; add a price entry in `server/usage.js` if the route calls Claude.
- Schema changes go in a new timestamped file under `supabase/migrations/`, then `npm run schema` to regenerate `supabase/schema.sql`; CI's `schema:check` fails if it drifts.
- LLM-driven behavior (hunt stages, email drafts, review themes) must go through forced tool use with server-side schema validation — no regex-over-prose parsing.
- Claude model names are environment configuration (see `server/config.js`), never hardcoded literals.
- Run `npm test && npm run lint && npm run build` before considering a change done.
- **Keep this file current.** Whenever a change to the app adds, removes, or changes a stage, route, table, security decision, dependency, or command, update the relevant section of this CLAUDE.md in the same change — don't let it drift from what the code does.
- **Always commit and push on major updates.** After a major change (a new feature, a stage/pipeline change, a security fix, a schema migration, etc.), commit it and push to GitHub rather than leaving it staged locally.
