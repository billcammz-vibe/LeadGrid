[![CI](https://github.com/billcammz-vibe/LeadGrid/actions/workflows/ci.yml/badge.svg)](https://github.com/billcammz-vibe/LeadGrid/actions/workflows/ci.yml)
[![Node 22](https://img.shields.io/badge/node-22-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License](https://img.shields.io/badge/license-see%20LICENSE-lightgrey)](LICENSE)

# LeadGrid — local setup

A client-finding pipeline: **Find** local businesses whose own reviews say customers can't get
through (no reply, no answer, can't book) via Google Places → **Enrich** and score them →
**Engage** with AI-drafted outreach → **Track** them through the pipeline to won/lost. **Client
Hunter** also runs a multi-agent web search for businesses showing a public buying signal.

Markup lives in `index.html`, styles in `styles.css`, app logic in ES modules under `src/`
(entry: `src/main.js`), bundled by Vite. Data persists to Supabase (Postgres + Auth). The paid
Google/Tavily calls are proxied through `api/` so no third-party key ever reaches the browser.

```bash
npm install
npm run dev     # open the printed http://localhost:5173
npm run build   # static bundle in dist/
npm run lint
```

## Credentials — copy `.env.example` to `.env.local` and fill in

### Supabase
Project Settings → API for `VITE_SUPABASE_URL` + `VITE_SUPABASE_ANON_KEY` (anon key is public by
design — every table is row-level-secured so a signed-in user only ever sees their own rows).
For local dev, create one confirmed Auth user and set `VITE_DEV_EMAIL` / `VITE_DEV_PASSWORD` so the
app signs in silently and skips the login screen.

**Database setup — migrations are the source of truth.** `supabase/migrations/` is the full,
ordered history of the database; every change goes in as a new migration file.

- **New project (recommended):** `supabase link --project-ref <ref>` then `supabase db push`. This
  builds the whole database from the migrations, and it is also how you apply any later change to
  an existing project. Run migrations only this way — never paste them into the SQL editor one by one.
- **New project, no CLI:** paste `supabase/schema.sql` into the SQL editor and run it once. It is
  a *generated* snapshot of the end state (header says so) and must not be edited by hand. Don't
  use it on a project that already has tables, and don't run it *and* `db push` on the same project.
- **After adding a migration:** run `npm run schema` to regenerate `schema.sql` and commit both.
  `npm run schema:check` fails if the snapshot is stale. The generator applies every migration to
  an empty in-memory Postgres, so it also proves a fresh database builds cleanly.

### Google (server-side only — one key)
In [console.cloud.google.com](https://console.cloud.google.com): create a project, **enable
billing**, and enable **Places API (New)**, **Geocoding API**, and **PageSpeed Insights API**.
Create an API key with **no** application/referrer restriction (server-to-server calls can't send
one), API-restricted to those three. Put it in `GOOGLE_PLACES_API_KEY`. There is no client-side
map, so no Maps JavaScript API key or Map ID is required. (PageSpeed Insights also works
unauthenticated at a much lower quota if you skip this — useful for a quick local test.)

### Claude
`ANTHROPIC_API_KEY` from [console.anthropic.com](https://console.anthropic.com) — server-side only.
Drafts the per-lead outreach email (`api/generate-email`). Nothing sends automatically; drafts land in
an editable box with copy / Gmail-compose actions.

Models are configuration, not code (`server/config.js`): `CLAUDE_MODEL` (default `claude-sonnet-5`) and
`CLAUDE_CHEAP_MODEL` (default `claude-haiku-5-5`) set the two tiers, and `HUNTER_MODEL`,
`HUNTER_CHEAP_MODEL`, `EMAIL_MODEL`, `ASSISTANT_MODEL`, `REVIEW_SUMMARY_MODEL` override a single
feature. Add any new model's price to `server/usage.js` too.

**Your details and Finder lists are settings, not code.** The email sign-off (name, company, site,
city) comes from the saved Client Hunter brief — there is no built-in default, so set it there before
drafting emails. The Finder's business types, the area suggestions and the gap severity weights are
edited in the app's **Settings** view and stored per user in Supabase (`workspace_settings`), starting
from the values the app always used.

### Tavily
`TAVILY_API_KEY` from [tavily.com](https://tavily.com) — social-link enrichment only.

### Observability (Sentry, logs, health)
**Logs.** Every `api/` handler is wrapped in `observed(route, handler)` (`server/observe.js`). Each
request writes one JSON line to stdout: `requestId`, `route`, `method`, `userId`, `status`,
`durationMs`, `outcome` (`ok` / `client_error` / `denied` / `rate_limited` / `server_error` /
`unhandled`) and, on errors, the error class, status and `file:line`. The logger is an allow-list
with no free-text field, so lead data and secrets cannot be logged. Every response carries an
`X-Request-Id` header, and error bodies include `requestId`, so a user report maps to a log line.

**Crashes.** A throw or rejected promise inside a handler returns `500 {"error":"Internal server
error","requestId":…}` — never a message or stack. Unexpected errors (anything without a deliberate
`.status`) never reach the client with their message either.

**Sentry** is optional. `SENTRY_DSN` (Vercel, server-side) covers the functions; `VITE_SENTRY_DSN`
covers the browser — it is read at **build time**, so set it in Vercel before deploying. With no DSN
nothing is initialised, nothing is sent, and the browser SDK isn't even in the bundle. Events are
built from an allow-list (`server/scrub.js`, `src/scrub.js`): error type, stack frames, route,
request id, opaque user id. Never sent: request bodies, headers, cookies, query strings, console
output, click/input breadcrumbs, local variables, source context, email/name/IP, and error message
text (only the engine's own `TypeError`/`ReferenceError` templates are kept, redacted). Tracing and
session replay are off.

**`GET /api/health`** (needs a signed-in, allow-listed user like every other route) returns the
app version, commit, environment, region, and a `configured: true|false` for Supabase, Google,
Anthropic, Tavily, Upstash, Sentry and the allow-list — never a value.

### Upstash Redis (rate limits + response cache)
`UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` from the REST API tab of a database at
[console.upstash.com](https://console.upstash.com) — server-side only. Every paid `/api/*` route
uses them for a per-user **sliding-window rate limit** and for the **response cache**
(`server/cache.js`), so both are shared across Vercel's serverless instances and survive cold starts.

Set both in the Vercel project (Production + Preview). Without them the server falls back to
per-process in-memory versions and logs one warning — fine for `npm run dev`, but on Vercel every
instance would count separately, so the real limit would be unbounded. If Redis is configured but
temporarily unreachable, requests are not blocked: the cache is skipped and the limiter drops back
to the in-memory one.

Rate limits are per user, **per route** (each route has its own budget). Each is written as a burst
size and a sustained rate, which as a sliding window means *burst requests per burst ÷ rate seconds*:

| Route | Limit | Why |
|---|---|---|
| `assistant` | 15 per 60 s | one question can trigger up to 8 Claude calls |
| `generate-email` | 20 per 40 s | one Claude call per draft |
| `summarize-reviews` | 20 per 40 s | one Claude call per summary (also cached 30 days) |
| `hunt` | 120 per 120 s | a hunt is ~50 calls across stages, several with web search |
| `site-audit` | 30 per 30 s | PageSpeed is slow per call but cheap to burst |
| `places-search` | 60 per 60 s | an area search fires ~9 Places calls |
| `geocode`, `socials` | 60 per 60 s | cheap lookups |

When a limit is hit the API answers `429` with a `Retry-After` header (seconds). Cache lifetimes:
Places search 6 h, geocode 24 h, site audit 24 h, socials 24 h, review summaries 30 days.

## Deploy
`npx vercel` (the `api/` handlers are Vercel serverless functions; `vite.config.js` mirrors them
for `npm run dev`). Set the same env vars in the Vercel project.

## Files
- `index.html` — markup + login / drawer / modal shells
- `styles.css` — all styling
- `src/` — `main.js` (entry), `state.js` (shared state), then one module per feature: `crm.js`,
  `finder.js`, `calendar.js`, `reps.js`, `drawer.js`, `outreach.js`, `assistant.js`,
  `dashboard.js`, plus `router.js`, `data.js` (Supabase layer), `history.js` (activity log),
  `sb.js`, `helpers.js`, `icons.js`
- `api/` — auth-gated proxies: `places-search.js`, `geocode.js`, `socials.js`, `generate-email.js`,
  `summarize-reviews.js`, `assistant.js`, `site-audit.js`, `hunt.js`
- `server/` — the shared server-side code those handlers use (Places, Claude email drafting, Client Hunter, auth, caching). It lives outside `api/` on purpose: Vercel's Hobby plan allows 12 serverless functions and counts every `.js` file under `api/`
- `supabase/` — `migrations/` (source of truth) and `schema.sql` (generated snapshot, `npm run schema`)
- `scripts/build-schema.mjs` — regenerates `supabase/schema.sql` from the migrations
