# LeadGrid

A client-finding pipeline for freelancers/small agencies: finds local businesses with a fixable problem, enriches them, drafts outreach, and tracks the deal. A multi-agent "Client Hunter" searches the live web for buying signals and tries to prove its own leads wrong before showing them to the user.

Live demo (fictional data, no sign-in): https://leadgrid-demo.vercel.app
Real app (allow-listed accounts only): https://leadgrid-two.vercel.app

## The four stages

1. **Find** — Google Places search across configurable business types; keeps only businesses with a phone number, 50+ reviews, and a review complaining about no reply/can't book. Scored by complaint severity × demand.
2. **Enrich** — Instagram/Facebook discovery (own site first, then web search), PageSpeed/Lighthouse site audit, booking-link scan, Claude review summary (themes must carry a verbatim quote from saved reviews or they're discarded).
3. **Engage** — Claude drafts a first email from facts already saved on the lead. Nothing is ever sent automatically; drafts land in an editable box (Gmail / default mail / copy).
4. **Track** — CRM (table + pipeline views), per-lead history, calendar, reps, dashboard, and follow-ups (a dedicated `tasks` table: title/description/due date+time, open/done/cancelled, surfaced in a Follow-ups view, the CRM table, the lead drawer, and a dashboard "Needs attention" card). Deal values are user-entered, never guessed. An AI assistant answers pipeline, follow-up and attention questions via server-side tool calls against the user's own rows, using the unified opportunity score alongside the legacy one. Beyond the four stages, **Opportunity Monitoring** (Phase 6 — see its own section below) can re-watch leads already in the CRM on a schedule and surface evidence-backed changes as new signals, so the CRM isn't purely a one-time snapshot.

## Universal ICP (ideal customer profile)

LeadGrid is not limited to web design agencies: the brief Client Hunter has always saved (`hunter_settings.brief`) is also the universal ICP — one owner-scoped jsonb row, read by both the Hunter pipeline and the Lead Finder, with no new table and no migration (see "ICP data model" below for why). It carries the long-standing `offer`/`idealClient`/`area`/`proof` fields plus optional targeting fields: `customerType`, `industries` (array), `targetSize`, `problems`, `signals`, `exclusions` (array), `minEvidence`, `customInstructions`. Everything but `offer`/`idealClient`/`area` is optional, and those three doubling as "has this user set up an ICP" means a pre-Phase-5 saved brief already counts as done — no one is re-prompted.

- **Onboarding** (`src/onboarding.js`) — a short, skippable 5-step wizard (welcome → template or start-from-scratch → core details → signals/exclusions → review) that writes into the same brief via `saveICP()`. Templates (web design, marketing/sales agency, local business) are starting points, not fixed categories — every field stays editable. Shown automatically on first login with no ICP yet (`src/main.js`); reachable anytime via the "Guided setup" link in the Client Hunter view or the Dashboard's setup prompt.
- **Editing** happens in one place — the Client Hunter view's "Targeting (ICP)" section — never duplicated across the app. The Dashboard shows a compact, read-only summary card with an Edit link.
- **Hunter integration** — `server/hunter.js`'s `briefText()` is the single compact representation already included in every stage's prompt (scout/teardown/judge/vote/final/ruling/draft); the optional ICP fields are appended there (each line only when set), so no stage needed its own wiring. Exclusions are additionally enforced in code (`excludedByICP()` in `scoutStage` — the only place a Hunter lead is ever created, so every retry round and every downstream stage already inherits it). Custom ICP text only ever reaches the `user` message, never the fixed `system` rules each stage already enforces, so it cannot override proof/evidence/safety requirements. Opportunity scoring (`server/opportunityScore.js`) never reads the brief — matching an ICP industry/template is not evidence and can never move the score. `normalizeICP()` (applied once, in `runHuntStage`, before any stage sees the brief) is the authoritative server-side bound on every ICP field's type/length/array size — never trusts the browser's own validation.
- **Finder integration** — `src/finder.js` pre-fills the Area box from the ICP's area, shows a compact targeting banner, and deterministically drops any business whose name/category matches an exclusion keyword (`filterExcluded()`, case-insensitive substring match, no AI call, normalized the same way as `excludedByICP()`) before scoring. Manual filters (business type, area, category/gap chips) are unchanged.
- **Existing-user compatibility** — `hasICP()` (offer/idealClient/area) gates nothing but whether onboarding blocks a brand-new login; it is independent of `icpReviewed`/`icpPromptDismissedAt` (new `brief` keys), which track whether an already-complete, pre-wizard brief has been through the guided setup. A legacy account gets a small, dismissible Dashboard prompt, never a forced redirect — see `docs/LEADGRID_UPGRADE_PLAN.md`'s Phase 5.1 section.

## Opportunity Monitoring (Phase 6, hardened in Phase 6.1)

An opt-in, per-lead re-check of existing CRM prospects, so LeadGrid can surface a meaningful change (not just a one-time snapshot from Find/Enrich) without the user re-running the Client Hunter. Deliberately deterministic, not AI-driven: every signal is a structured comparison against data LeadGrid already fetches elsewhere, never an unverified model claim, and makes **no Claude call** in v1 — see `server/monitoring.js`'s header for why step 4 of the brief's own ordering (deterministic → cheap comparison → selective deeper research → AI interpretation) is never reached today.

- **Data model** — two new, additive tables, both lead-children scoped via `leads.owner_id` the same way `events`/`lead_history`/`tasks` are (never a direct-owner table like `hunter_settings`): `lead_monitors` (one row per monitored lead — enabled, frequency `daily`/`weekly`, which signal categories to watch, a minimum significance threshold, a cooldown, the last check's deterministic "fingerprint", and schedule/failure state: `last_checked_at`/`last_success_at`/`next_check_at`/`consecutive_failures`/`last_error`) and `lead_signals` (the detected-opportunity log: category, a short summary, optional evidence/source URL, a 0–100 significance, a dedup `fingerprint`, and status `new`→`dismissed`|`converted`). A DB trigger caps each owner at 50 active monitors regardless of what the client sends. See `supabase/migrations/20261213000000_lead_monitoring.sql`.
- **Signals (v1)** — `website_down` / `website_recovered` (a `safeFetch` of the lead's own site transitions reachable↔unreachable; a 401/403/429 response is treated as inconclusive, not "down", since that usually means an automated request got blocked/rate-limited rather than the site actually being offline — Phase 6.1), `website_changed` (the page's normalized content hash differs from the last check — tags/scripts/styles/HTML comments stripped, case/whitespace folded, and only a copyright-year pattern like "© 2026" normalized away; digits are otherwise **kept**, since Phase 6.1 found the original blanket digit-stripping was hiding exactly the changes this signal exists to catch — a price, phone number, address or opening-hours change), `booking_link_added` (the same regex `server/siteAudit.js` uses for its own booking-link check now matches where it didn't), `social_profile_added` (`extractSocials.js`'s lookup finds an Instagram/Facebook the lead didn't already have on file). Each is deterministic, evidence-backed, and significance-scored (`website_down` 60, `booking_link_added` 40, `website_changed` 35, `social_profile_added` 25, `website_recovered` 20) — the default minimum-significance threshold (50) means only `website_down` clears on a lead's default settings, a deliberately conservative out-of-the-box posture. Known, accepted limitation: a single transient network blip (a timeout, a DNS hiccup) at check time is indistinguishable from genuine downtime with this one-shot check — a retry was considered and deliberately not added, since doubling the worst-case latency of every down-site check risks the scheduled batch overrunning its own time limit.
- **Dedup/cooldown** — every candidate signal carries a `fingerprint` naming the exact condition detected (e.g. `down`, `changed:<hash>`, `booking`, `instagram:<handle>`); a signal is only inserted if no row with the same `lead_id`+`category`+`fingerprint` was recorded within the monitor's `cooldown_days` (default 7), regardless of whether that earlier one was dismissed or converted. This is what stops a flapping site or an unchanged condition from re-alerting every cycle, while a genuinely different fingerprint (a different hash, a different handle) is never suppressed by an unrelated signal's cooldown.
- **Scheduling & concurrency** — Vercel Cron (`vercel.json`'s `crons`, once daily — a conservative schedule chosen to stay inside the Hobby plan's cron limits; tighten it if deployed on Pro) hits `GET /api/monitor-run`, gated by a shared secret header (`requireCronSecret` in `server/requireAuth.js`, fails closed if `MONITOR_CRON_SECRET` is unset, constant-time compare) rather than a user session — there is no signed-in user behind a cron trigger. One invocation processes a bounded batch (20 monitors) ordered by `next_check_at`. Each monitor is claimed by an atomic **lease**, not just a flag (Phase 6.1): the claiming `UPDATE` both matches only a row whose `next_check_at` still equals what was just read (so a concurrent/overlapping run can't also claim it) AND, in that same atomic write, advances `next_check_at` forward by `CLAIM_LEASE_MS` (10 minutes) — closing the race for the whole processing window, not just the instant of the write, and letting a crashed worker's claim self-heal once the lease naturally expires (no separate unlock/sweep job). A failed check never calls `markSuccess`, so `last_success_at` can never be advanced by a failed run; one monitor failing never stops the rest of the batch. No AI call and at most one or two deterministic fetches per lead per cycle (one site fetch always; one social lookup only if that monitor watches `social_profile_added`) — never a paid Claude request.
- **Server split** — `server/monitoring.js` is pure detection/orchestration logic (`diffSignals`, `checkLead`, `runMonitoringBatch`) that knows nothing about Supabase; it takes a small `repo` interface so tests can supply a fake one. `server/monitoringRepo.js` is the real Supabase-backed implementation, built with the **service-role key** (never the anon key, since one scheduled run spans every owner's monitors) — the same testing-seam split `server/huntOrchestrator.js` keeps from `server/hunter.js`. `fetchDueMonitors` additionally verifies (Phase 6.1) that each monitor's `owner_id` actually matches its joined lead's `owner_id` before it is ever processed — defense in depth against a future bug elsewhere, since this one query runs with a key that bypasses RLS by design.
- **Client side** — `src/monitoring.js` owns the per-lead toggle/settings (drawer "Opportunity monitoring" section) and the Dashboard's "New opportunity signals" card; both read/write `lead_monitors`/`lead_signals` straight browser→Supabase under RLS, the same optimistic-write-then-persist shape as `src/tasks.js` — no server route needed for config or for dismiss/convert, since neither touches a secret or costs money. "Convert to follow-up" calls `src/tasks.js`'s existing `createTask()` — no parallel task system.
- **Scoring is untouched** — `server/opportunityScore.js` is never called or modified by monitoring, and monitoring never writes `leads.opportunity_score`/`opportunity_breakdown`. A detected signal is evidence a human can act on (or convert into a follow-up); it is not fed back into the score.
- **Deployment** — two new required env vars, **never exposed to the browser**: `MONITOR_CRON_SECRET` (the scheduled endpoint's shared secret) and `SUPABASE_SERVICE_ROLE_KEY` (lets the cron job read/write every owner's monitors, bypassing RLS by design for that one route only). Scheduled production monitoring must not be enabled until both are set — see `docs/LEADGRID_UPGRADE_PLAN.md`'s Phase 6 section for the full deployment checklist.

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
7. **Opportunity score** — a non-AI stage computes each finalist's unified opportunity score (see "Opportunity score" below). No model call.
8. **Drafts** for the winners (<90 words, facts from proof only). Nothing is posted or sent.

Every stage answers through a tool call with a server-validated JSON schema (one retry quoting the validation error), never free-text parsing.

**Research modes** — the browser's Hunter view has a Quick / Standard / Deep selector (Standard by default). A mode never names a model directly; it only picks between the two tiers `server/config.js` already resolves (see `server/researchModes.js`): Quick runs every stage on the cheap tier and skips the extra scout-retry rounds; Standard is the long-standing default (scouts/ruling/drafts on the strong tier, the high-volume checks on the cheap one, up to 2 extra scout rounds); Deep runs every stage on the strong tier. `HUNTER_MODEL`/`HUNTER_CHEAP_MODEL` env overrides apply unchanged in every mode. No mode skips a scout, judge, ballot, the provenance check, or the final confidence check — only model tier and scout-retry budget vary. The mode travels with every stage call (`runId` and `mode` both ride along with each `/api/hunt` request) and the server echoes back the resolved mode on every response.

**Opportunity score** — a unified 0–100 score, alongside (never replacing) the legacy `leads.score`, combining five weighted dimensions (verified opportunity 25, business fit 20, evidence quality 20, commercial potential 20, timing signals 15 — see `server/opportunityScore.js` for the full rationale). One formula, mirrored into `src/opportunityScore.js` the same way `server/researchModes.js`'s round cap is mirrored into `src/hunter.js`, since `server/` (Node) and `src/` (browser) can't share code directly. Finder computes a `preliminary: true` estimate client-side the moment a business is shaped (`src/helpers.js`'s `applyOpportunity()`) — its business-fit and timing dimensions are always reported at zero confidence, since Finder has no ICP model and no freshness signal. Client Hunter computes the real one **server-side**, in a new non-AI `score` stage (`server/hunter.js`) that turns the finalists' already-verified judge scores, proof, and dispute status into the five dimensions — the browser only relays numbers the server already gave it; it can never set the final score to anything of its own choosing. Every dimension carries its own confidence (0–1); a zero-confidence dimension is pulled to the neutral midpoint and can't push the score up or down. Stored in `leads.opportunity_score` / `opportunity_breakdown` (jsonb) / `opportunity_score_version`, all nullable, never backfilled for historical rows.

**What this doesn't prove:** no measured precision/recall yet. Teardown reads at most ~1,800 chars/page and can be fooled. Sites that block automated fetches get removed as unverifiable even if the lead is real. All 12 voters are the same underlying model in different roles, so errors are correlated.

## Security and correctness decisions

| Area | What it actually does | Where |
|---|---|---|
| SSRF protection | `safeFetch` → `assertPublicUrl`: http/https only, no creds in URL, ports 80/443/8080/8443, no localhost/.local/.internal/private/loopback/link-local/metadata/reserved IPs (v4+v6). DNS checked at connect time (no resolve-then-fetch rebind window); redirects followed by hand, max 4, same checks each hop. 134 tests. | `server/safeFetch.js` |
| Proof must come from real search results | Proof URL kept only if (after normalizing tracking params/fragment/trailing slash) it appears in that scout's own `web_search_tool_result`. Enforced in code after the model answers. | `server/hunter.js` |
| Size caps / timeouts | Page fetches: 8s deadline, 400KB (Teardown) / 1MB (site scans) cap post-decompression. Places 15s, Geocoding 10s, Tavily 10s, PageSpeed 45s. **Not covered:** third-party JSON responses have no size cap; Anthropic SDK uses its own default timeout/retry. | `safeFetch.js`, `placesSearch.js`, `geocode.js`, `siteAudit.js`, `extractSocials.js` |
| Per-owner RLS | All tables (`reps`, `leads`, `events`, `lead_history`, `hunter_settings`, `hunts`, `tasks`, `lead_monitors`, `lead_signals`, `workspace_settings`, `api_usage`) scoped to `owner_id = auth.uid()`; `events`/`lead_history`/`tasks`/`lead_monitors`/`lead_signals` additionally scoped via their parent lead's owner. A trigger caps `lead_monitors` at 50 active rows per owner. Migrations are the schema source of truth; CI checks generated `schema.sql` matches. **Not tested:** policies aren't exercised against a live DB. | `supabase/migrations/` |
| Auth gate on paid routes | Needs valid Supabase session, not anonymous, email required and on `LEADGRID_ALLOWED_EMAILS` — unset/blank fails closed. 36 tests. | `server/requireAuth.js` |
| Scheduled monitoring auth | `GET /api/monitor-run` (Vercel Cron) has no user session to check, so it is gated by a shared secret header instead (`requireCronSecret`): fails closed if `MONITOR_CRON_SECRET` is unset, constant-time compare. Uses the Supabase **service-role** key (server-only, never sent to the browser) because one run spans every owner's monitors; `fetchDueMonitors` additionally verifies each monitor's `owner_id` against its joined lead's `owner_id` before processing it (defense in depth, since this query bypasses RLS). A monitor is claimed by an atomic lease (not just a flag), closing the cross-invocation double-processing race for the whole check, not just the claim instant. | `server/requireAuth.js`, `api/monitor-run.js`, `server/monitoringRepo.js` |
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
- **Quality:** Vitest (980+ tests), ESLint, GitHub Actions CI on Node 22 (lint, schema check, tests, build), Dependabot. A separate, non-CI evaluation framework (`eval/`) grades the Client Hunter's qualification decisions against a labelled dataset — see `docs/CLIENT_HUNTER_EVALUATION.md`.

## Layout

- `src/` — SPA modules: `finder.js`, `drawer.js`, `crm.js`, `dashboard.js`, `calendar.js`, `tasks.js` (follow-ups: the `tasks` table, Follow-ups view, drawer section, optimistic create/complete/cancel/reschedule), `monitoring.js` (Phase 6: per-lead monitoring toggle/settings, the Dashboard's new-signals card, dismiss/convert — reads/writes `lead_monitors`/`lead_signals` straight to Supabase), `history.js` (lead activity timeline), `hunter.js` (also owns the universal ICP — see above), `onboarding.js` (the guided ICP wizard), `opportunityScore.js` (Finder's preliminary opportunity score — mirrors `server/opportunityScore.js`), `assistant.js`, `outreach.js`, `compliance.js`, `suppress.js`, `router.js`, `sb.js` (Supabase client), `state.js`, `helpers.js` (escaping), `scrub.js`, `usage.js`.
- `api/` — thin Vercel handlers (one per route) that call into `server/`, plus `monitor-run.js` (Phase 6's Vercel Cron target — the one route gated by `requireCronSecret` instead of `requireAuth`, since it has no signed-in user).
- `server/` — shared backend logic: `safeFetch.js`, `requireAuth.js` (also exports `requireCronSecret` for the scheduled monitoring endpoint), `hunter.js`, `researchModes.js` (Quick/Standard/Deep mode → model-tier mapping), `opportunityScore.js` (unified score formula + Hunter adapter), `monitoring.js` (Phase 6: deterministic signal detection + the repo-agnostic batch orchestrator — no Claude call), `monitoringRepo.js` (the Supabase/service-role-backed implementation of that orchestrator's repo interface), `extractSocials.js`, `siteAudit.js`, `placesSearch.js`, `geocode.js`, `summarizeReviews.js`, `generateEmail.js`, `assistant.js`, `compliance.js`, `suppression.js`, `cache.js`, `usage.js`, `observe.js`, `scrub.js`, `logger.js`, `config.js`, `schema.js`, `huntOrchestrator.js` (Node-side sequencer over `hunter.js`'s real stages — the Client Hunter evaluation framework's testing seam; never used by `api/`).
- `supabase/migrations/` — schema source of truth, numbered/timestamped.
- `tests/` — Vitest; mirrors `server/`/`src/` modules by name (e.g. `safeFetch.test.js`, `requireAuth.test.js`, `hunter.test.js`, `huntOrchestrator.test.js`, `evalHunter.test.js`, `assistant.test.js`, `tasks-migration.test.js`, `icpSettings.test.js`, `monitoring.test.js`, `monitoringRepo.test.js`, `lead-monitoring-migration.test.js`), plus `ui.test.js` (a jsdom harness that boots the real app in demo mode).
- `eval/` — the Client Hunter evaluation framework: `cases/*.json` (labelled dataset), `lib.js` (pure grading/metrics logic), `run.js` (CLI runner — real, paid Claude calls; never run from `npm test`/CI), `out/` (gitignored results). See `docs/CLIENT_HUNTER_EVALUATION.md`.
- `docs/SETUP.md` — credentials, migrations, deployment. `docs/COMPLIANCE.md` — outreach compliance scope. `docs/CLIENT_HUNTER_EVALUATION.md` — the evaluation framework's dataset format, commands and metrics.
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
node eval/run.js                # Client Hunter evaluation — real paid Claude calls, not part of CI; see docs/CLIENT_HUNTER_EVALUATION.md
```

CI (GitHub Actions, Node 22): lint → schema check → test → build.

## Known gaps / what's next

- The Hunter evaluation dataset (`eval/cases/`) has 7 cases, all synthetic — enough to validate the format and runner, not yet enough (or real enough) for a measured precision/recall claim; see `docs/CLIENT_HUNTER_EVALUATION.md`'s "Limitations".
- Rate limiting is per-instance in production until Upstash Redis is provisioned; verified only against mocks and an unreachable endpoint.
- Third-party API JSON responses have no size cap; Anthropic SDK timeouts/retries are its own defaults, not set here.
- Legacy `VITE_GOOGLE_API_KEY` fallback still in server code — should be dropped.
- Compliance gaps: no automatic unsubscribe-mailbox reading, no integrated send provider (suppression list only covers drafting, not delivery).
- RLS policies are exercised against an in-memory Postgres (PGlite) in `tests/*-migration.test.js`, not a live Supabase instance — the policy *logic* is tested, but nothing confirms the deployed database enforces it identically.
- DOM views (`src/*.js`) now have a committed jsdom harness (`tests/ui.test.js`, run in CI via `npm test`) covering navigation, the drawer, optimistic-write rollback, and the Follow-ups view — but coverage is still selective (key flows per view), not exhaustive.
- Opportunity-score weights (`server/opportunityScore.js`) are a reasoned starting point, not fitted to any won/lost outcome data — none exists yet (same root cause as the Hunter eval-set gap above).
- A Finder-origin lead and an independently Hunter-discovered lead for the same real business are not reconciled/merged — each gets its own row and its own opportunity score.
- Opportunity Monitoring (Phase 6/6.1) ships only five deterministic signal types (website up/down, content changed, booking link added, a new social profile) — no "new business location" or "business expansion" signal, since no currently-integrated provider supports those reliably without guessing. No AI interpretation step exists yet (by design — see `server/monitoring.js`'s header); it would slot in after `diffSignals` if a future signal type genuinely needs disambiguation. The Vercel Cron schedule (`vercel.json`) is fixed at once daily, sized to the Hobby plan's limits — a Pro deployment wanting tighter freshness must edit that schedule. Scheduled production monitoring requires `MONITOR_CRON_SECRET` and `SUPABASE_SERVICE_ROLE_KEY` to be set — neither is provided by default, so monitoring simply never runs (next_check_at goes stale, no error) until a deployer sets them. A single transient network blip at check time still can't be told apart from genuine downtime (Phase 6.1 deliberately didn't add a retry, to avoid risking the scheduled batch's own time limit); `website_changed`'s content hash still can't say *what* changed, only that something did; the 50-monitors-per-owner cap and the 10-minute claim lease are both reasoned defaults, not tuned to real usage or real Vercel Cron timing data.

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

## Active assignment: Phase 0 — Repository Audit and Upgrade Plan

This is the current standing assignment for evolving LeadGrid. Follow it exactly; do not start Phase 1 work until the user approves the roadmap it produces.

LeadGrid must remain an independent SaaS product. Do not integrate Anna or any other external app platform.

### Product vision (future phases, not this one)

1. Universal ICP onboarding for different customer types.
2. An improved multi-agent Client Hunter research engine.
3. Evidence-based opportunity scoring.
4. An integrated CRM and sales pipeline.
5. Personalized, evidence-backed outreach.
6. Monitoring of business opportunities and buying signals.
7. AI cost optimization and research modes.
8. Agency workspaces, team accounts, and advanced analytics.

### Phase 0 scope — audit only

Do not implement features, rewrite code, modify database schemas, or install dependencies in this phase.

**1. Understand the architecture** — frontend framework/architecture, backend framework/API structure, database technology and existing schema, authentication and authorization, AI providers and model configuration, existing AI agents and Client Hunter workflow, external APIs/integrations, existing CRM and prospect management functionality, testing infrastructure, deployment and hosting configuration.

**2. Evaluate existing functionality** against each of the eight product-vision goals above: what already exists, what is partially implemented, what is completely missing, which existing components can be reused, what technical limitations could block implementation. Do not assume something is missing without checking the code.

**3. Review Client Hunter specifically** — trace the actual execution flow: how research begins, how agents are selected and executed, how evidence is collected and stored, how verification works, how opportunities are evaluated, how final results are generated, how AI failures/retries are handled, how AI usage/costs are tracked. Identify weaknesses, duplicated logic, unnecessary AI calls, and opportunities to improve reliability.

**4. Review security and reliability** — authentication/authorization, database RLS, API key handling, input validation, rate limiting, SSRF protection, data isolation between users, error handling, logging, AI output validation. Flag concerns without fixing them.

**5. Create an implementation roadmap** at `docs/LEADGRID_UPGRADE_PLAN.md`, including: current architecture overview, existing functionality inventory, feature gap analysis, recommended implementation order, dependencies between features, database changes that may eventually be required, API changes that may eventually be required, testing requirements, potential risks and technical blockers. Prioritize preserving working functionality over introducing new architecture.

**6. Estimate implementation effort** for each phase (universal ICP onboarding, Client Hunter improvements, opportunity scoring, CRM improvements, personalized outreach, opportunity monitoring, AI optimization, agency/team functionality), separating straightforward improvements from major architectural work.

### Rules for this phase

- Do not rewrite the application. Do not replace working technologies. Do not introduce unnecessary dependencies. Do not make assumptions about the database. Do not expose secrets or environment variable values in the report. Do not change existing application behavior. Keep inspection focused; don't dump entire source files into the terminal. Be honest about anything that cannot be verified.

### Final response for this phase

Report: (1) what LeadGrid currently does, (2) what is already implemented from the product vision, (3) the five most important weaknesses, (4) the recommended implementation order, (5) any major technical risks, (6) the exact files that will likely need modification in Phase 1.

Stop after completing the audit and roadmap. Wait for explicit user approval before implementing anything.

**Status:** Phase 0 audit complete (`docs/LEADGRID_UPGRADE_PLAN.md`). Phase 1 (AI research modes and cost optimization — see the "Research modes" note under Client Hunter pipeline above, and `server/researchModes.js`) is complete. Phase 2 (unified opportunity scoring — see the "Opportunity score" note below, and `server/opportunityScore.js`) is complete. Phase 3 (Client Hunter Evaluation and Quality Framework — a labelled dataset, CLI runner and metrics for the Teardown's qualification decision, plus `server/huntOrchestrator.js` as a testing seam for full-discovery mode comparisons; see `docs/CLIENT_HUNTER_EVALUATION.md`) is complete. Phase 4 (CRM, Follow-ups and Sales Pipeline Improvements — a new additive `tasks` table for follow-ups, a Follow-ups view, drawer activity logging, a dashboard "Needs attention" card, and assistant tools `get_follow_ups`/`get_attention` plus opportunity-score-aware `query_leads`/`get_pipeline_summary`; see `docs/LEADGRID_UPGRADE_PLAN.md`'s Phase 4 section) is complete. Phase 5 (Universal ICP Onboarding — see the "Universal ICP" section above, `src/onboarding.js`, and `docs/LEADGRID_UPGRADE_PLAN.md`'s Phase 5 section) is complete, including the Phase 5.1 compatibility/validation hardening pass (server-side `normalizeICP()`, the dismissible legacy-ICP review prompt, and documented exclusion-coverage checks — see `docs/LEADGRID_UPGRADE_PLAN.md`'s Phase 5.1 section). Phase 6 (Opportunity Monitoring — see its own section above, `server/monitoring.js`, `server/monitoringRepo.js`, `api/monitor-run.js`, `src/monitoring.js`, and `docs/LEADGRID_UPGRADE_PLAN.md`'s Phase 6 section) is implemented and tested, including the Phase 6.1 reliability/security hardening pass (preserved-digit content fingerprinting, blocked-vs-down detection, an atomic claim lease closing the cross-invocation concurrency race with self-healing stuck-claim recovery, and a defense-in-depth owner-consistency check in the service-role repo — see `docs/LEADGRID_UPGRADE_PLAN.md`'s Phase 6.1 section). **Scheduled production monitoring is still not enabled** — it requires `MONITOR_CRON_SECRET` and `SUPABASE_SERVICE_ROLE_KEY` to be set in the deployment, which has not been done; see the Phase 6 section's deployment checklist. Outcomes and any deviations for every phase are recorded in `docs/LEADGRID_UPGRADE_PLAN.md`. Phase 7 has not started — wait for explicit approval before starting it.
