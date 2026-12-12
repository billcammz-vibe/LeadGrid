# LeadGrid Upgrade Plan (Phase 0 Audit)

Status: **Phase 0 audit complete. Phase 1 (AI research modes and cost optimization) complete and awaiting the next approval before Phase 2.** This document started as the output of the Phase 0 assignment in `CLAUDE.md` ("Active assignment: Phase 0 — Repository Audit and Upgrade Plan"); Phase 1's outcome is recorded in a new section at the end.

## 1. Current architecture overview

**Frontend** — Vite SPA, vanilla ES modules, no framework. 24 modules in `src/`. `router.js` is a minimal view switcher; `state.js` holds all shared state as plain exported values; views re-render by replacing `.innerHTML` and re-delegating events (`actions.js`). `hunter.js` (33KB) is the largest module — it's the client-side orchestrator that drives the Hunter pipeline stage-by-stage against `/api/hunt`.

**Backend** — 9 Vercel serverless routes in `api/` (`hunt`, `assistant`, `generate-email`, `geocode`, `health`, `places-search`, `site-audit`, `socials`, `summarize-reviews`), each a thin wrapper that composes `observed() → requireAuth → rateLimit → handler` before delegating to `server/*.js`. `vercel.json` sets longer `maxDuration` (60s) only on the Claude/Google-heavy routes — confirms "one stage per call" is a hard serverless-timeout constraint, not a style choice.

**Database** — Supabase/Postgres, 12 tables (`leads`, `reps`, `events`, `lead_history`, `hunter_settings`, `hunts`, `workspace_settings`, `api_usage`, `consent_records`, `suppressions`), all RLS-enabled and scoped to `owner_id = auth.uid()` (or scoped via their parent lead). `hunter_settings` and `workspace_settings` are **singleton-per-owner**, not team/agency concepts, despite the latter's name. No `organizations`/`teams`/`memberships`/`roles` tables exist anywhere in the schema.

**Auth** — `server/requireAuth.js`: valid Supabase JWT → not anonymous + has email → email present on `LEADGRID_ALLOWED_EMAILS`, fails closed if that env var is unset. Flat allow-list, no roles or plan tiers.

**AI** — `server/config.js`: two-tier model selection (strong/cheap), per-feature env overrides (`HUNTER_MODEL`, `EMAIL_MODEL`, `ASSISTANT_MODEL`, `REVIEW_SUMMARY_MODEL`). Tiering is a fixed backend policy today, not a user-facing "research mode" toggle.

**Testing** — 14 Vitest files, ~380 assertions, concentrated in `server/` (hunter, helpers, extractSocials, usage, cache, observe, safeFetch). Only one DOM-facing test file (`ui.test.js`, jsdom, 14 assertions) — `src/*.js` views are largely unexercised in CI. No RLS test runs against a live/ephemeral Postgres despite `@electric-sql/pglite` being present as a devDependency.

**Deployment** — Vercel, GitHub Actions CI (Node 22: lint → schema check → test → build).

## 2. Existing functionality inventory (by product-vision goal)

| # | Goal | Status | What exists | What's missing |
|---|---|---|---|---|
| 1 | Universal ICP onboarding | **Missing** | `hunter_settings.brief` — one free-text brief (offer/price/idealClient/area) per owner | No structured ICP model, no customer-type templates, no more than one brief per account |
| 2 | Improved Client Hunter | **Substantial, refinable** | Full 7-stage pipeline (scouts → provenance → teardown → judges → ballots → confidence check → drafts), forced-tool-use schema validation, cost tracking on every call | No labelled eval set / regression baseline; stateless-stage design relies on the browser round-tripping full lead state every call |
| 3 | Evidence-based opportunity scoring | **Partial** | `leads.score` (heuristic, client-computed) and Hunter's judge/vote/final stages (evidence-based) exist as two *separate* scoring systems | No unified opportunity score merging Finder-gap scoring and Hunter-evidence scoring |
| 4 | Integrated CRM/pipeline | **Mostly exists (single-user)** | Table + kanban views, per-lead history/drawer, reps, calendar, client-computed dashboard, read-only AI assistant (4 RLS-scoped tools) | No email sync/inbox, no recurring task/reminder system (only a single `next_action`/`next_action_at` pair), no automation beyond explicit app actions, no custom/multiple pipelines |
| 5 | Personalized, evidence-backed outreach | **Exists** | `generateEmail.js` and Hunter's `draftStage` both ground drafts in saved facts/proof, length-capped with retry, compliance footer enforced in code | Not deeply re-audited this pass; appears functional |
| 6 | Opportunity monitoring | **Missing** | Hunt runs are one-shot/on-demand; `hunts` table is a run log, not a watch list | No cron/webhook/polling mechanism anywhere in `vercel.json` or `api/` |
| 7 | AI cost optimization / research modes | **Partial** | Two-tier model selection + solid per-call usage/cost tracking (never guesses unpriced models) | No user-facing "cheap vs. thorough" toggle; tiering is fixed policy |
| 8 | Agency workspaces / team accounts | **Missing** | Nothing — single-owner RLS model throughout; `reps` are just labels, not auth principals | No `organizations`/`memberships`/roles tables; `workspace_settings` name is misleading (single-owner today) |

## 3. Feature gap analysis — detail

- **ICP onboarding**: today's "brief" is unstructured free text consumed by Hunter's scout prompts. A real ICP model (industry, size, geography, buying triggers, disqualifiers) would need new structured fields, likely replacing or extending `hunter_settings`, and support for more than one brief per account if agencies are to run multiple ICPs.
- **Client Hunter improvements**: the stage/tool-call/schema-validation architecture is solid and reusable. The main technical debt is (a) no eval set, so any prompt/scoring change is unverifiable against a baseline, and (b) the browser is the only place that holds in-progress hunt state across stages — a bug or malicious payload there is trusted more than ideal, though mitigated by server-side re-validation (`boundLeads()`, provenance re-checks).
- **Opportunity scoring**: unifying `leads.score` with Hunter's evidence stages would likely mean moving scoring logic server-side and writing a single `opportunity_score` (and its rationale) back onto the lead row.
- **CRM**: the data model (`leads`, `events`, `lead_history`, `reps`) is a reasonable foundation; automation (reminders, recurring tasks, inbox sync) would be additive, not a rewrite.
- **Outreach**: already evidence-grounded; future work here is more about delivery integration (the compliance doc already flags that LeadGrid doesn't send anything itself) than architecture.
- **Monitoring**: requires a new scheduling/queue layer — nothing in the current Vercel-functions-only deployment handles recurring background work.
- **AI cost optimization**: the usage-tracking foundation (`server/usage.js`, `api_usage` table) is strong and could directly underpin a user-facing mode toggle without rearchitecting.
- **Agency/team workspaces**: the largest gap. Every table and every RLS policy assumes exactly one owner. Supporting teams means a new membership layer and rewriting RLS across most tables — this is the one goal that is architectural, not incremental.

## 4. Recommended implementation order

1. **AI cost optimization / research modes** — lowest risk, builds directly on existing `server/usage.js` and `server/config.js`; mostly additive (a mode flag threaded through existing model-selection logic plus a UI control).
2. **Evidence-based opportunity scoring (unification)** — moderate risk; consolidates two existing systems rather than building new ones; benefits everything downstream (CRM sorting, monitoring prioritization).
3. **Client Hunter improvements** — build the eval set first (unblocks safe iteration), then refine prompts/stages. Should happen before monitoring, since monitoring will run Hunter repeatedly and inherit any quality issues at scale.
4. **CRM/pipeline improvements** (reminders, automation) — incremental, no schema upheaval, improves daily usability.
5. **Universal ICP onboarding** — needs design work (what fields matter across business types) before schema changes; benefits from scoring unification being in place first so ICP fit can feed the opportunity score.
6. **Opportunity monitoring** — depends on Hunter being trustworthy enough to run unattended and on a scheduling layer that doesn't exist yet; higher technical risk (new infra).
7. **Personalized outreach enhancements** — already functional; revisit once scoring/ICP changes exist, so drafts can reference richer context.
8. **Agency workspaces / team accounts** — last, because it's the only goal requiring a new multi-tenant data model and a rewrite of RLS policies across nearly every table. Attempting it earlier would force every other feature built in the meantime to be retrofitted for multi-tenancy.

## 5. Dependencies between features

- Opportunity scoring unification should land before ICP onboarding (ICP fit becomes a scoring input) and before monitoring (monitoring needs to prioritize/rank what it finds).
- Hunter's eval set should exist before any Hunter prompt/stage changes ship, and before monitoring is built on top of Hunter.
- Agency/team workspaces touch RLS on nearly every table; any feature built before it (ICP fields, scoring columns, reminder fields) will need its new columns/tables re-scoped to membership-based RLS when teams land — doing agency work last minimizes that rework, but it is not avoidable entirely.
- AI cost/research modes have no dependencies and can proceed immediately.

## 6. Database changes that may eventually be required

- `hunter_settings` → likely needs to become multi-row per owner (named briefs/ICPs) rather than a single `id='default'` row, or a new `icp_profiles` table.
- `leads` → a unified `opportunity_score` (+ rationale) column if scoring is consolidated.
- New table(s) for recurring monitoring: something like `watches` (what to monitor, cadence, last-run) plus a way to log monitoring runs distinct from on-demand `hunts`.
- New reminder/task fields or a `tasks` table if CRM automation goes beyond the current single `next_action` pair.
- For agency/team workspaces: new `organizations` and `memberships` (or similar) tables, and a rewrite of RLS policies from `owner_id = auth.uid()` to a membership-join check across `leads`, `reps`, `events`, `lead_history`, `hunter_settings`, `hunts`, `workspace_settings`, `api_usage`, `consent_records`, `suppressions`. This is the single largest schema change under consideration.

All of the above are **possible future changes to evaluate in their own design step** — none are being made now.

## 7. API changes that may eventually be required

- A cost/mode parameter on `/api/hunt` (and possibly `/api/generate-email`, `/api/summarize-reviews`) if research modes are exposed.
- New read/write routes for a monitoring/watch feature (create/list/pause a watch; a route or cron entry point to execute scheduled runs).
- Possible new routes for ICP CRUD if `hunter_settings` becomes multi-profile.
- If agency workspaces land, `requireAuth` and most `server/*.js` modules would need a workspace/membership context threaded through alongside the current single `owner_id`.

## 8. Testing requirements

- A labelled eval set (fixed set of real or synthetic leads with known good/bad verdicts) before any Hunter quality work, so prompt/stage changes can be regression-tested.
- RLS policy tests against a live or ephemeral Postgres (the `@electric-sql/pglite` devDependency is present but not currently wired into such a test) — especially critical before any RLS rewrite for team workspaces.
- Broader jsdom coverage for `src/*.js` views beyond the current single `ui.test.js`, particularly before CRM/dashboard changes.
- New tests for any new rate-limited route, new schema-validated tool call, and any new table's RLS policies, consistent with existing conventions.

## 9. Potential risks and technical blockers

- **Agency/team workspaces** is the dominant structural risk: it requires rewriting RLS across nearly every table, which is invasive and must be done carefully to avoid data leaks between tenants.
- **Opportunity monitoring** needs a scheduling/queue mechanism that doesn't exist in the current Vercel-functions-only deployment; introducing one (cron, queue, or external scheduler) is new infrastructure, not just new code.
- **No Hunter eval set** means any "improvement" to the Hunter pipeline currently can't be objectively measured — a real regression risk for feature 2 and a prerequisite risk for feature 6.
- **Stateless Hunter stages**: the browser is the sole holder of in-progress hunt state; monitoring (running Hunter unattended) will need that state moved server-side, which touches the core pipeline design.
- **Rate limiting is per-instance in production** (Redis not yet provisioned) — scaling up usage (e.g., via monitoring running many hunts automatically) makes this gap more consequential sooner.
- Possible stale test-count claim in `CLAUDE.md` (states "134 tests" for `safeFetch`; the test file itself has 7 top-level assertions — likely reconciled by nested `expect()` calls, not re-verified in this pass, flagged for anyone revisiting that number).

## 10. Effort estimates

| Phase | Nature | Rough effort |
|---|---|---|
| AI cost optimization / research modes | Straightforward — builds on existing usage/config code | Small (days) |
| Opportunity scoring unification | Moderate — consolidates existing logic, one schema column | Small–medium (days to ~1 week) |
| Client Hunter improvements (incl. eval set) | Moderate, but eval-set creation itself is labor-intensive (needs real labelled data) | Medium (1–2+ weeks, ongoing) |
| CRM/pipeline improvements (reminders, automation) | Straightforward, incremental, no major schema upheaval | Small–medium (days to ~1 week) |
| Universal ICP onboarding | Needs design + schema change (multi-profile) | Medium (~1 week design + build) |
| Personalized outreach enhancements | Straightforward, mostly consumes richer upstream data | Small (days) |
| Opportunity monitoring | Major — new scheduling infra, new tables, unattended Hunter runs | Large (major architectural work, multi-week) |
| Agency workspaces / team accounts | Major — new multi-tenant data model, RLS rewrite across ~10 tables, auth model change | Large (the single biggest architectural effort in this plan, likely multi-week to multi-month depending on scope) |

Straightforward/incremental: cost optimization, scoring unification, CRM automation, outreach enhancements, ICP onboarding (schema is additive, not a rewrite).
Major architectural work: opportunity monitoring (new infra), agency/team workspaces (new data model + RLS rewrite), and — to a lesser extent — Client Hunter improvements once an eval set is factored in as a prerequisite.

---

## Phase 1 — AI Research Modes and Cost Optimization (complete)

**Scope delivered:** three user-selectable research modes (Quick / Standard / Deep) for the Client Hunter pipeline, controlling model tier per stage and how many extra scout rounds a thin survivor pool may trigger. Standard is unchanged from pre-Phase-1 behavior and is the default for every existing caller that omits the parameter.

**What was added:**
- `server/researchModes.js` — new, centralized mode config: `resolveMode()` (validates/defaults), `tierFor(mode, stage)` (which of the two existing model tiers — strong/cheap — each stage uses per mode), `extraRoundsFor(mode)` (scout-retry budget per mode). No model id is ever named outside `server/config.js`; modes only choose between the two tiers it already resolves, so `HUNTER_MODEL`/`HUNTER_CHEAP_MODEL` env overrides keep working unchanged in every mode.
- `server/hunter.js` — every stage (`scout`, `teardown`, `judge`, `vote`, `final`, `ruling`, `draft`) now resolves its model via `modelForStage(mode, stage)` instead of a stage-hardcoded tier; `runHuntStage()` resolves and threads `mode` into every stage call. A small efficiency fix: `teardownStage` now fetches each distinct proof URL once per batch instead of once per lead referencing it.
- `api/hunt.js` — echoes back the server-resolved mode (`resolveMode(stageBody.mode)`) in every response, so the browser's run record always reflects what the server actually did, not whatever it sent.
- `src/hunter.js` — a "Research mode" selector (Quick/Standard/Deep, segmented-button pattern already used elsewhere in the app) in the Hunter brief card, defaulting to Standard, with a one-line explanation per mode. The selected mode is stored on the in-progress run (`r.mode`) and sent with every stage call alongside the existing `runId`; the pipeline's extra-scout-round cap now reads from the same mode-aware table as the server.
- No schema change, no new table, no new dependency, no new npm package.

**Verification:** `npm test` (735 tests, including 19 new ones across `tests/researchModes.test.js` and a new "research modes" block in `tests/hunter.test.js` covering valid/invalid modes, default behavior, per-stage model selection in all three modes, env-override compatibility, cross-stage persistence, and usage/cost attribution under the actual model used) · `npm run lint` · `npm run build` — all green.

**Deviations from the brief / notes:**
- The brief's "avoid repeated AI calls for identical inputs where existing caching can be reused" was evaluated against `server/cache.js`'s `cached()` helper and deliberately **not** applied to any Hunter AI call: Hunter's evidence must stay fresh (teardown explicitly requires signals within 60 days), so caching a scout/teardown/judge response across requests would risk serving stale "evidence." The one safe, non-caching efficiency win taken instead was de-duplicating proof-page *fetches* (not Claude calls) within a single teardown batch.
- Quick mode's "lighter research strategy" is implemented as two independent levers (cheap-tier models on every stage, zero extra scout rounds) rather than reducing the number of scouts/judges/voters or skipping any verification stage — the 8 scouts, 3 judges, 12 ballots, provenance check, and final confidence check run identically in all three modes, per the brief's instruction not to bypass verification.
- `HUNTER_MAX_SEARCHES` (web-search cap per scout) was left untouched and mode-independent, to keep this phase's surface area to model tier + round count only, as scoped.
- No usage-table schema change was made to persist `mode` on `api_usage` rows; the actual model used (which differs by mode) is already recorded per call, so cost reporting is accurate without a new column. The run's own `mode` is visible in the Hunter UI and is carried in the `hunts.result` JSONB blob for free (no migration needed) since the whole run object is already stored there.

---

## Phase 2 — Unified Opportunity Scoring (complete)

**What was found (audit):** LeadGrid had two unconnected scoring systems. (1) Finder's `scoreFor()` (`src/helpers.js`) — a deterministic `gap-severity × demand-signal` heuristic, computed client-side the instant a Google Places result is shaped into a business object (`placeToBusiness()`), persisted to `leads.score` on insert. (2) Client Hunter's judge/vote/final pipeline — three judges score 1-10 on budget/fit/timing, 12 ballots rank top-3, a final confidence check runs — all ephemeral run state (`src/hunter.js`'s `r`), never written to `leads` until a winning lead is added to the CRM, at which point `addHunterLead()` computed `score: Math.round(avg*10)` from the judges' average — a third, ad hoc formula, on the SAME `score` column, with no relation to Finder's formula or to the judges' own budget/fit/timing breakdown. `score` was read by: CRM table sort (`src/crm.js`), Finder's sort (`src/finder.js`), the drawer's "Sales score" row (`src/drawer.js`), the outreach draft prompt (`src/outreach.js`), and the CRM assistant's `min_score`/`max_score` filters and `average_score` reporting (`server/assistant.js`). Nothing else persisted a score breakdown; no table besides `leads` was involved.

**Scoring dimensions and weights (`server/opportunityScore.js`, mirrored in `src/opportunityScore.js` for Finder's client-side preliminary estimate — the same mirroring pattern as `server/researchModes.js` / Phase 1):**

| Dimension | Weight | Why |
|---|---|---|
| Verified opportunity | 25 | The strongest single predictor available: is there a real, specific, fixable problem, confirmed rather than merely claimed? Weighted highest because an unverified "opportunity" is worth little regardless of everything else. |
| Business fit | 20 | Does this match what the user actually offers and wants to serve? A great problem at a business outside the user's ideal client is still a weak lead for this user. |
| Evidence quality | 20 | Equal to fit, deliberately: a confident score built on one weak, unconfirmed source should not outrank a lower score built on solid, independent evidence. |
| Commercial potential | 20 | Can they plausibly pay? Weighted with fit/evidence rather than above them, since it is usually estimated from proxies (ratings, volume, a budget judge's call), never a revenue guess. |
| Timing signals | 15 | Freshness/urgency matters, but least of the five — a strong-fit, verified problem that isn't urgent this week is still worth pursuing. |

Weights sum to 100 and are **a reasoned starting point, not a statistically fitted model** — there is no labelled won/lost outcome data yet to fit against (the same gap noted for the Hunter eval set). They are a single constant table, easy to retune later.

**How missing/contradictory/duplicate evidence is handled:** every dimension carries its own `confidence` (0-1) alongside its `value` (0-100). A dimension's value is blended toward the neutral midpoint 50 by `50 + (value-50)*confidence` before weighting — so a dimension with **zero confidence contributes nothing either way**: missing data can never push the score up or down on its own, in either direction. Hunter's `verifiedOpportunity` confidence is halved when a lead has an unresolved "no" from an earlier final-check round (`r.disagreement`) — genuine, traceable contradictory evidence, not a guess. Duplicate evidence is handled by deduping Hunter's proof URLs to **distinct domains** before counting independent sources, so citing the same page twice scores no higher than citing it once.

**Database changes:** one new, additive migration, `supabase/migrations/20261211000000_opportunity_score.sql`: `leads.opportunity_score` (int, nullable), `leads.opportunity_breakdown` (jsonb, nullable), `leads.opportunity_score_version` (int, nullable). **`leads.score` is untouched** — same column, same two legacy formulas, same meaning, read by every pre-existing sort/filter/assistant query unchanged. No backfill: a pre-existing row has `opportunity_score = NULL` until it is next re-saved through the new code path (Finder's gap recompute, a site re-audit, or a Hunter lead being added) — nothing is fabricated for historical leads. RLS needed no change: `leads`' existing owner-scoped policies apply per row, not per column.

**Architecture — never a frontend-submitted final score:** the combining formula (`scoreOpportunity()`) is one pure, dependency-free function, present in two files only because `server/` (Node/CJS) and `src/` (browser/ESM) cannot share code directly in this project (the same constraint Phase 1 hit with `EXTRA_ROUNDS`). Finder's estimate runs client-side exactly where `scoreFor()` already ran (deterministic, on server-sourced Places data, same trust level as the pre-existing `score` field) and is always tagged `preliminary: true`. Hunter's score runs **server-side**, in a new non-AI `score` stage added to `server/hunter.js`'s existing per-stage dispatch — it takes the finalists' already-verified judge scores, proof, and dispute status (numbers the server itself produced in earlier stages, only being relayed back, not invented) and returns the formula's result; the browser never gets to set `opportunity_score` to anything of its own choosing. Zero new Claude calls.

**Files modified:**
- New: `server/opportunityScore.js` (canonical formula + Hunter adapter), `src/opportunityScore.js` (mirrored formula + Finder adapter), `supabase/migrations/20261211000000_opportunity_score.sql`, `tests/opportunityScore.test.js`, `tests/opportunityScoreClient.test.js`, `tests/opportunityScore-migration.test.js`.
- Modified: `server/hunter.js` (new `score` stage), `src/hunter.js` (`runScoring()` step between the final check and drafting; `addHunterLead` carries the result), `src/helpers.js` (`applyOpportunity()`, `scorePill()` gains an optional tooltip, new `opportunityLine()`/`opportunityDims()`), `src/data.js` (DB column mapping, recompute alongside the existing legacy-gap recompute and site-audit recompute), `src/crm.js` / `src/finder.js` (sort prefers the unified score when present; "Opportunity" column replaces "Sales score"/"Score"), `src/drawer.js` (expanded "Opportunity score" row + new breakdown row), `tests/hunter.test.js` / `tests/helpers.test.js` (new test blocks), `supabase/schema.sql` (regenerated).

**Tests added and results:** 48 new tests (`opportunityScore.test.js` 26, `opportunityScoreClient.test.js` 7, `opportunityScore-migration.test.js` 5, plus new blocks in `hunter.test.js` and `helpers.test.js`) covering weight normalization, missing/low-confidence data, contradictory and duplicate evidence, low-quality/unverifiable evidence, Finder's preliminary flag and zero-confidence fit/timing, Hunter's judge-to-dimension mapping and clamping, score persistence and RLS isolation across two simulated users, and backward compatibility (a pre-existing row's `score` and `NULL` opportunity columns are untouched). **783 of 783 tests pass** (735 pre-existing + 48 new), none weakened.

**Build/lint results:** `npm test`, `npm run lint`, `npm run schema:check`, `npm run build` all pass.

**Remaining limitations:**
- The weights are reasoned, not fitted — there is still no labelled won/lost outcome data to validate them against (same root gap as the Hunter eval set from Phase 0/1).
- CRM table/kanban and Finder table sorting changes are not exercised by an automated UI test beyond the existing jsdom demo-mode smoke test (`tests/ui.test.js`), which was re-run and still passes — this is the same pre-existing "DOM views aren't exercised in CI" gap noted in `CLAUDE.md`, not something this phase closes.
- A Finder-origin lead that is later independently discovered by Client Hunter is NOT automatically merged/reconciled (no matching logic exists for "is this the same business"); each produces its own opportunity score on its own lead row, same as today's `addedProspects`/`sourceId` de-duplication (or lack of it) across Finder and Hunter.
- `server/assistant.js`'s `min_score`/`max_score` filters and `average_score` reporting were deliberately left reading the legacy `score` field only (per "do not start CRM improvements yet") — a future phase could extend the assistant to reason over the unified breakdown.

---

## Phase 3 — Client Hunter Evaluation and Quality Framework (complete)

**Architecture:** the real Hunter pipeline discovers leads itself (8 scouts search the live web),
so there is no fixed set of "real businesses" to re-run full discovery against for a repeatable
score. What is stable and gradable is the step right after discovery — given one candidate lead
(name, need, proof URL, and the text that proof page contains), does `teardownStage` (and, if
kept, the 3 judges + the non-AI `score` stage) correctly call it `qualified` / `not_qualified` /
`insufficient_evidence`? The framework grades exactly that, by calling `server/hunter.js`'s own
`runHuntStage()` per case — no stage logic, prompt, schema or scoring formula is reimplemented.
Full multi-lead discovery (8 scouts → 12 ballots → final check) is not graded against labels
(there is no fixed ground truth for "what today's live web contains"), but a new, minimal
sequencer, `server/huntOrchestrator.js`, was added so that discovery CAN be run and compared
descriptively across research modes — it is the "smallest necessary testing seam" the architecture
required (see its file header and `docs/CLIENT_HUNTER_EVALUATION.md`'s "What is actually being
evaluated"): the real orchestration loop (scout rounds, ballot tallying, the final-check
swap-on-agreed-objection loop) lives only in `src/hunter.js`, which is irreducibly coupled to the
browser (DOM, `crypto.randomUUID()`, `paint()` calls throughout) and cannot run in Node, so this
module reuses every real stage function and only adds the mechanical sequencing glue, mirrored
step-for-step from `src/hunter.js`'s `pipeline()`/`runVotes()`/`runFinalChecks()`. It never writes
to Supabase (`createTracker({ db: null })`) and never crosses `api/hunt.js`'s HTTP boundary, so
there is nothing to "bypass" — `requireAuth`/`rateLimit` exist only at that boundary.

**Dataset contents and label sources:** `eval/cases/*.json`, 7 hand-authored cases, **all marked
`synthetic: true`** — fabricated businesses, reviews and job postings, never presented as real.
3 `qualified`, 3 `not_qualified` (one each for `proof_mismatch`, `stale`, `chain`), 1
`insufficient_evidence` (proof page blocked). Each case's `fetchedPages` supplies the exact proof
text instead of a live fetch — a reuse of the require-cache swap `tests/hunter.test.js` already
uses for `safeFetch`, not a new mechanism — so these cases cost real Claude calls when run but
touch no network. `eval/lib.js`'s `validateCase()` enforces the schema (unique id, one of the
three verdict labels, non-empty `notes`, `fetchedPages` present iff `synthetic: true`) and is
itself checked by `tests/evalHunter.test.js` against every file in the dataset on every `npm
test` run. No `synthetic: false` case exists yet — adding real, personally-reviewed ones is future
work, deliberately left for whoever reviews a real lead by hand, not fabricated here.

**Evaluation commands:** `node eval/run.js` (every case, mode=standard, needs a real
`ANTHROPIC_API_KEY`, costs money), `--mode=quick|deep`, `--case=<id>`, `--repeat=N` (score
consistency across N runs of the same case), `--compare-modes` (every case under quick/standard/
deep, prints and saves a side-by-side table). Never run from `npm test` or CI. Results land under
`eval/out/*.json` (gitignored).

**Metrics implemented (`eval/lib.js`'s `computeMetrics`):** precision/recall/FPR/FNR (positive
class = `qualified`), insufficient-evidence rate (both measured and expected), evidence-provenance
validity, cost per business, average time per business, plus `scoreConsistency()` (mean/stdDev/
min/max of the opportunity score across `--repeat` runs of one case). Below 10 graded cases,
precision/recall/FPR/FNR come back `null` with an explicit `sampleSizeWarning` rather than a
number implying more confidence than the sample supports; `null` ("unavailable") is always kept
distinct from a real, measured `0`. The checked-in dataset has 7 cases — deliberately below that
threshold, so running it today will itself show the withheld-metrics message. That is intentional:
this phase ships a validated format and a working runner, not a claim of measured accuracy.

**Mode comparison:** implemented (`--compare-modes`) but not run for this report — it requires a
real `ANTHROPIC_API_KEY` and spends real money, which this audit-only writeup did not do. The
report format itself (per-case verdict/cost/time/score across all three modes, plus a count of
cases whose verdict changed by mode) deliberately does not assume Deep is better than Standard or
Quick; it only prints what each mode actually did, for a human to read.

**Tests added:** 28 new tests, $0 cost, no network, no live external site:
- `tests/evalHunter.test.js` (24 tests) — pure grading/metrics logic (`verdictFromTeardown`,
  `computeMetrics`'s sample-size guard and confusion-matrix math, `scoreConsistency`) and dataset
  schema validation against every file in `eval/cases/`.
- `tests/huntOrchestrator.test.js` (4 tests) — a full scripted scout → teardown → judges → votes →
  final-check (including the swap-on-agreed-objection path) → score → draft run against the same
  `FakeAnthropic`/fake-`safeFetch` fixtures `tests/hunter.test.js` already uses, plus a
  zero-survivor run and the 12-voter roster shape.

**Files added:** `server/huntOrchestrator.js`, `eval/lib.js`, `eval/run.js`, `eval/cases/*.json`
(7 files), `tests/evalHunter.test.js`, `tests/huntOrchestrator.test.js`,
`docs/CLIENT_HUNTER_EVALUATION.md`. **Files modified:** `.gitignore` (`eval/out/`). Nothing in
`server/hunter.js`, `src/hunter.js`, any Hunter prompt, any removal code, or Phase 2's scoring
weights was changed.

**Build/lint/test results:** `npm test` (811/811, up from 783 pre-Phase-3), `npm run lint`,
`npm run schema:check` (no drift — no schema change this phase), `npm run build` all pass.

**Remaining limitations:**
- 7 cases, all synthetic — not yet a real-world accuracy measurement; see
  `docs/CLIENT_HUNTER_EVALUATION.md`'s "Limitations" for the full list (grades admission only, not
  ranking/voting; cases use absolute dates that will eventually need bumping forward to keep
  testing "stale" rather than drifting into testing something else; a case's `fetchedPages` text
  is truncated at the same ~1,800-char limit the real Teardown uses, by design).
- The mode-comparison report has not been run against real cases in this phase (no spend was
  authorized for an audit/implementation report); `eval/run.js` was syntax-checked and its dataset
  loader/validation path smoke-tested, and its pure grading logic is unit-tested, but it has not
  yet been exercised end-to-end against live Claude calls.
- `server/huntOrchestrator.js`'s sequencing logic (round looping, vote tallying, the final-check
  swap loop) is new code, mirrored by hand from `src/hunter.js` — it is covered by
  `tests/huntOrchestrator.test.js` today, but, like every hand-mirrored pair in this codebase
  (`EXTRA_ROUNDS`, `scoreOpportunity`), it can silently drift from the browser's real behavior if
  one side is changed without the other.

---

## Phase 4 — CRM, Follow-ups and Sales Pipeline Improvements (implemented)

**Audit findings (why a new table, not reuse):** `events` rows are fixed-time calendar meetings
with no status concept — right for "a meeting at 3pm," wrong for "something to do by Friday."
`leads.next_action`/`next_action_at` is a single freeform text field plus one date per lead, with
no status, no description, and no way to have more than one outstanding item or to mark one done
vs. cancelled vs. rescheduled. Neither fits "create a follow-up with a title, description, due
date+time, that can be completed, rescheduled, or cancelled, with an overdue/upcoming/completed
view." A new, additive `tasks` table is therefore the minimal correct answer — not a duplicate
system, since `events` and `next_action` keep their existing jobs unchanged; `lead_history`
(`src/history.js`) was reused as-is for the activity timeline rather than replaced.

**Existing functionality reused:** `lead_history`'s append-only log and its `HISTORY_KINDS`/
`historyFor()`/`addHistory()` machinery (only extended with `call`/`email`/`meeting`/`follow_up`
kinds and a `LOGGABLE_KINDS` list for the drawer's manual-log control); the optimistic-write-then-
persist-then-rollback pattern from `src/data.js`; the "via parent lead's owner" RLS policy shape
already used by `events`/`lead_history`; the existing CRM table and Kanban views (left structurally
unchanged, one column added); the existing calendar (`src/calendar.js`, untouched); the assistant's
existing tool-call loop and RLS-scoped `db` parameter in `server/assistant.js` (extended with new
tools, not replaced).

**New CRM functionality:**
- A `tasks` table = **follow-ups**: create (title, description, due date + optional time), mark
  done, cancel, reschedule — all with optimistic UI and rollback-on-failure, mirroring
  `src/data.js`'s established pattern.
- A new **Follow-ups** sidebar view (`src/tasks.js`'s `renderTasks()`) with Overdue/Upcoming/
  Completed tabs and a sidebar badge showing the overdue count.
- The lead **drawer** gained a Follow-ups section (per-lead task list with Done/reschedule/Cancel
  controls) and a small activity-logging control (kind + text + "Log" button) above the existing
  history list, so call/email/meeting/note entries can be recorded without leaving the drawer.
- The **CRM table** gained a "Follow-up" column showing each lead's one open task's due date, in
  red/bold when overdue.
- The **dashboard** gained a "Needs attention" card: overdue follow-ups, high-opportunity-score
  leads with no next action (no open task *and* no legacy `next_action` text) and *not* already
  being tracked, and stale open leads with no activity in 14 days — each entry links straight to
  the lead.
- The **assistant** (`server/assistant.js`) now reads `opportunity_score` alongside the legacy
  `score` throughout (`query_leads` gained `min/max_opportunity_score` and an `opportunity_score`
  sort option; `get_pipeline_summary` reports `average_opportunity_score` and how many leads have
  one; `get_lead_detail` returns the lead's open tasks and opportunity breakdown) and gained two
  new read-only tools: `get_follow_ups` (status/overdue/due-window/lead filters) and `get_attention`
  (overdue follow-ups, high-score-no-next-action, stale leads, recently-moved-stage leads — the six
  question categories the brief asked for are all answerable from these two tools plus the
  existing `query_leads`).

**Database changes:** one additive migration, `supabase/migrations/20261212000000_tasks.sql` — new
`tasks` table (`owner_id`, `lead_id` FK `on delete cascade`, `title`, `description`, `due_at`,
`status` ∈ `open/done/cancelled`, `completed_at`), a check constraint tying `completed_at` to
`status`, a `set_updated_at` trigger (reusing the function `events`/`leads` already use), and two
indexes (`(owner_id,status,due_at)` for date/status queries, `(lead_id)` for per-lead lookups). No
existing table, column, or constraint was altered or removed. `npm run schema`/`schema:check` both
pass with no drift.

**RLS/security:** `tasks` follows the exact "via parent lead's owner" pattern already established
for `events`/`lead_history` — select/insert/update/delete all require
`exists(select 1 from leads l where l.id = tasks.lead_id and l.owner_id = auth.uid())`, with
insert/update additionally checking `owner_id = auth.uid()` in the `WITH CHECK` clause. Verified
with 10 new PGlite tests (`tests/tasks-migration.test.js`) simulating two separate users: cross-
owner select/update/delete are all blocked, and deleting a lead cascades its tasks away. The
assistant's two new tools take the same caller-token-scoped `db` parameter every existing runner
uses — no new unrestricted access was introduced.

**Files modified/added:** `supabase/migrations/20261212000000_tasks.sql` (new),
`tests/tasks-migration.test.js` (new, 10 tests), `src/tasks.js` (new — data + UI module),
`tests/assistant.test.js` (new, 16 tests), `src/state.js`, `src/history.js`, `index.html`,
`src/router.js`, `src/data.js`, `src/main.js`, `src/drawer.js`, `src/crm.js`, `src/dashboard.js`,
`styles.css`, `src/demo/fixtures.mjs`, `src/demo/client.js`, `server/assistant.js`,
`tests/ui.test.js` (12 new DOM tests for the Follow-ups view and the drawer's new section).

**Tests added and results:** 10 migration/RLS tests + 16 assistant-runner tests + 12 DOM tests =
38 new tests. Full suite: `npm test` → **849/849 passing** (up from 821 pre-Phase-4), no existing
test weakened. The DOM tests caught one real pre-existing bug in the new code before it shipped:
`openNewTaskFromView()` set the lead-picker visible and then called `openTaskModal()`, which
unconditionally hides that picker — so the "New follow-up" button's lead dropdown never actually
appeared. Fixed by reordering the two calls in `src/tasks.js`.

**Build/lint results:** `npm run lint` clean (no inline handlers), `npm run schema:check` clean (no
drift), `npm run build` succeeds (399 modules). All four required checks (`test`, `lint`,
`schema:check`, `build`) pass together.

**Remaining limitations:**
- No recurring follow-ups (not requested; the brief said "no recurring tasks unless trivial" and a
  recurrence model is not trivial).
- "Stale" (14 days) and the attention dashboard's score threshold (70) are hardcoded constants, not
  yet user-configurable — same category of reasoned-but-unfitted default as Phase 2's opportunity-
  score weights.
- In-app notification is passive (badge counts, dashboard card) — there is no toast/push the moment
  a follow-up becomes overdue while the app is open; the brief scoped notifications to in-app only
  and this satisfies that without new infrastructure.
- A Finder-origin lead's `next_action` field and its new `tasks` list are two separate signals the
  UI treats consistently (both count as "has a next step") but are not merged into one field — kept
  deliberately, per the brief's "do not remove legacy fields."
- `src/tasks.js`'s client-side task shape and `server/assistant.js`'s tool schemas are maintained by
  hand in two places (same pattern, same risk, as `server/opportunityScore.js`/`src/opportunityScore.js`
  and `server/researchModes.js`/`src/hunter.js`): they can drift if one side changes without the
  other.

---

## Phase 5 — Universal ICP Onboarding (implemented)

**Audit findings:** `hunter_settings.brief` (one owner-scoped jsonb row, loaded unconditionally at
startup, read by every single Client Hunter stage via `briefText()`) was already, in miniature,
exactly the ICP this phase asked for: `offer` ("what you sell"), `idealClient`, `area`, `proof`.
`workspace_settings` holds Finder's own configuration (business-type search terms, area
suggestions, gap weights) — a different concern (which searches to run) from the ICP (who you're
trying to reach), and already per-owner. No onboarding flow of any kind existed; the Hunter view's
brief form was the only way to set targeting, and nothing connected it to the Finder at all.

**ICP data model and why it fits:** rather than a new table, the existing `brief` jsonb gained
eight optional keys — `customerType`, `industries` (array), `targetSize`, `problems`, `signals`,
`exclusions` (array), `minEvidence`, `customInstructions` — alongside its original `offer`/
`idealClient`/`area`/`proof`/sender fields. **No migration was written**: `hunter_settings.brief`
is already an unconstrained `jsonb` column (`create table ... brief jsonb not null default '{}'`),
so a new client-supplied key needs no schema change, the same reason `tasks`/`leads`/every other
jsonb column in this app can grow new fields without one. `offer`/`idealClient`/`area` remain the
practical minimum (the server's `requireBrief` already demanded them to run a hunt); their presence
now doubles as "has this user completed an ICP," so an account that already had a saved brief
before this phase shipped is automatically treated as onboarded — no one is re-prompted, and no
`onboarded` flag needed to be invented and migrated in. This is the one row, one owner, one
consumer-of-many-views model the brief asked for: Hunter and Finder both read it from `src/hunter.js`
(`icp()`/`hasICP()`/`icpSummary()`/`icpExclusions()`), nothing is duplicated into `workspace_settings`
or anywhere else.

**Onboarding experience** (`src/onboarding.js`, routed as a normal view, `go('onboarding')`): a
5-step wizard — welcome (plain-language explanation) → template-or-scratch picker (web design,
marketing/sales agency, local business, or start from scratch — all four fully editable, none
forced) → core details (business type, offer, ideal client, area, target industries, target size)
→ signals & exclusions (problems/opportunities, buying signals, exclusions, minimum evidence,
custom instructions, proof) → review (every filled field shown back, nothing hidden). Every
optional field can be left blank at any step; "Skip for now" on the welcome step and "Save & finish
later" on the two editing steps both exit without forcing completion (the latter persists whatever
is filled in so far). Shown automatically on first login when `hasICP()` is false
(`src/main.js`); reachable again anytime via the "Guided setup" link in the Hunter view's brief
card or the Dashboard's setup prompt — re-opening it starts from whatever is already saved, not
from scratch. Visual language (`.card`/`.flbl`/`.btn`/`.hinput`) is entirely reused from the
existing Hunter brief form; no new CSS classes were added, no existing screen was redesigned.

**Hunter integration:** `server/hunter.js`'s `briefText()` — already the one place every stage's
prompt pulls the brief from — gained the new optional lines, each included only when the user set
it (so a brief with no ICP fields produces byte-for-byte the same prompt text as before this
phase). This means scout, teardown, judge, vote, final, ruling and draft all received the ICP
automatically, with zero per-stage wiring. Exclusions are additionally enforced in code
(`excludedByICP()`, called from `scoutStage` right where contact/proof/phone-number checks already
happen) — a lead whose name or stated need contains an exclusion keyword is dropped deterministically,
not left to the model's judgment, which is both cheaper (no extra Claude call) and more reliable
than prompt text alone. The scout's `system` prompt also gained one line asking it to respect
target industries/exclusions when searching. Research modes, the provenance check, the Teardown's
independent page-fetch verification, and the 12-ballot/final-check process are all untouched.
`customInstructions` and every other ICP field are clipped and only ever reach the `user` message
(`briefText()`'s output), never the fixed `system` rules each stage already enforces — the existing
system/user separation this pipeline already had is what keeps custom ICP text from being able to
override proof, evidence or safety requirements, with no new enforcement code required.
**`server/opportunityScore.js` was not touched** — it still only reads judge scores, proof and
dispute status, so matching an ICP industry or template can never move the opportunity score.

**Finder integration:** `src/finder.js` now pre-fills the Area box from `icp().area` (falling back
to the old hardcoded default when no ICP is set — a user who never touches onboarding sees exactly
the old behavior), shows a one-line "Targeting: …" banner with an Edit link (or a setup prompt if
no ICP exists), and runs a new deterministic, non-AI filter (`filterExcluded()`) over the Places
results — dropping any business whose name or category contains an exclusion keyword, before the
existing phone/reviews/complaint filter runs. Every existing manual control (business-type box,
area box, category/gap chips, sort) is unchanged.

**Visibility:** the Dashboard gained a "Your targeting" card — `icpSummary()`'s plain-text summary
plus an Edit link when an ICP exists, or a one-line setup prompt plus a "Set it up" button
(launching the same wizard) when it doesn't. The wizard itself is not duplicated anywhere else;
every other entry point links to this one editor or this one wizard.

**RLS/security:** no change to RLS at all — `hunter_settings`'s existing owner-scoped policies
(unchanged since Phase 0) already cover the new jsonb keys, since RLS operates on the row, not its
contents. Verified by 9 new PGlite tests (`tests/icpSettings.test.js`) that insert ICP-shaped
briefs as two different simulated users and confirm cross-owner select/update/delete are all
blocked, that an upsert only ever touches the caller's own row, that an old-style brief with zero
ICP fields still round-trips unchanged, and that the column stays genuinely schema-less (no
constraint rejects an arbitrarily-shaped jsonb value). Client-side `sanitizeBrief()`/`parseList()`
(mirroring `src/settings.js`'s existing defensive parsing of its own list fields) bound array
length/item length and coerce anything malformed back to `[]`, so a corrupted or hand-edited row
can't blow up the UI; server-side, `briefText()`'s `clip()`/`listText()` calls bound every field's
length and the industries/exclusions list size before any of it reaches a paid Claude call —
genuine server-side validation, independent of whatever the browser's onboarding form already did.

**Files added:** `src/onboarding.js`, `tests/icpSettings.test.js`. **Files modified:**
`server/hunter.js` (brief/ICP text + deterministic exclusion filter), `src/hunter.js` (ICP fields,
getters, form section, `saveICP`), `src/finder.js` (pre-fill, banner, exclusion filter), `src/
dashboard.js` ("Your targeting" card), `src/router.js` (the `onboarding` view), `src/main.js`
(await the brief load, route new users into onboarding), `index.html` (the onboarding view
section), `tests/hunter.test.js` (8 new tests), `tests/ui.test.js` (13 new tests). No migration
file — see "ICP data model" above.

**Tests added and results:** 30 new tests (8 server-side `briefText`/exclusion-filter tests in
`tests/hunter.test.js`, 9 PGlite RLS/backward-compatibility tests in `tests/icpSettings.test.js`,
13 jsdom tests in `tests/ui.test.js` covering the wizard's full flow — welcome/skip, template
pre-fill then edit, finish-and-persist, save-and-exit-early, revisit-with-saved-state — plus
Finder's exclusion filter and ICP banner, and the Dashboard's targeting card in both states). Full
suite: `npm test` → **879/879 passing** (up from 849 pre-Phase-5), no existing test weakened, no
real/paid AI calls anywhere in the new tests.

**Build/lint/schema-check results:** `npm run lint` clean, `npm run schema:check` clean (14
migrations, unchanged — confirming no migration was needed), `npm run build` succeeds (400
modules). All four required checks pass together.

**Remaining limitations:**
- Exclusions are enforced in code only at the scout stage (where leads are first created); a lead
  that slips past an imprecise exclusion keyword could still in principle survive to the Teardown,
  though in practice the Teardown's own independent verification and the judges' fit scoring give
  a second and third chance to catch an obvious mismatch.
- `icpSummary()`'s one-line format is a reasonable default, not something a user can customize;
  it's read-only display text, not a saved preference.
- Industries/exclusions are free-text lists typed by the user, not matched against any controlled
  vocabulary or Google Places category taxonomy — a typo in an exclusion keyword silently does
  nothing (same class of limitation as any keyword-matching filter).
- The brief's required-fields check (`hasICP()`) is a reasonable proxy for "onboarded" but is a
  proxy — a user who fills in `offer`/`idealClient`/`area` with placeholder text is indistinguishable
  from one who filled them in thoughtfully; there's no way to measure ICP quality, by design (that
  would need either AI judgment this phase deliberately avoided adding, or outcome data that, like
  Phase 2's opportunity-score weights, doesn't exist yet).
- No usage data yet exists to tell whether any one template actually produces better hunts than
  starting from scratch — same root cause as the Hunter eval-set and opportunity-score-weights gaps
  noted in earlier phases.

---

## Phase 5.1 — ICP Compatibility and Validation Hardening (implemented)

A narrowly scoped follow-up to Phase 5, not a new phase of the roadmap: fixes three gaps found on
review, with no new feature surface.

**1. Existing-user onboarding compatibility.** `hasICP()` is unchanged (still just offer/idealClient/
area, preserving every account's existing behavior — no one is newly forced into onboarding).
Added a second, independent signal: `icpReviewed` (set only when the guided wizard's Finish or
Save-&-exit path runs) and `icpPromptDismissedAt`, both new keys in the same `hunter_settings.brief`
jsonb — no new table, per the brief's own restriction. A legacy account (`hasICP()` true,
`icpReviewed()` false) now sees a small, dismissible banner on the Dashboard's existing "Your
targeting" card — "This profile hasn't been reviewed with the guided setup yet. Review now ·
Dismiss" — never a redirect, never a modal. Opening the wizard from it pre-fills from whatever is
already saved (`startOnboarding()` already worked this way since Phase 5) and changes nothing
until Finish/Save-&-exit. Dismissing sets `icpPromptDismissedAt` and persists it through the same
`saveICP()`/`persistBrief()` path every other ICP write already uses — the banner then stays gone
across re-renders and navigation, never reappearing once dismissed.

**2. Server-side ICP validation.** `server/hunter.js` gained `normalizeICP(brief)`, applied once in
`runHuntStage()` — the single server entry point every `/api/hunt` call reaches — before any stage
function sees the brief. It bounds every ICP string field to a fixed max length (`customInstructions`
kept shortest, at 500 chars, since it's the field most exposed to injection attempts), forces
`industries`/`exclusions` to arrays of non-empty, length-capped strings (≤20 items, ≤80 chars
each), and never throws: a non-object `brief`, a wrong-typed field, or a malformed list all
normalize to a safe, bounded shape rather than erroring — the same "normalize, don't throw on
optional input" convention this codebase already uses everywhere else (`clip()`, `boundLeads()`,
`src/settings.js`'s `parseSearchTypes`/`parseAreas`). The three originally-required fields
(`offer`/`idealClient`/`area`) still throw a 400 via the unchanged `requireBrief()` if missing —
that behavior was never in question. `scoreStage` never receives `brief` at all (unchanged),
structurally guaranteeing the opportunity score still can't read the ICP.

**3. Exclusion consistency.** Confirmed (and documented in both files, since Node/browser code
can't be shared) that `excludedByICP()` is the *only* place a Hunter lead is ever created
(`scoutStage`), so every discovery path — including every extra retry round the browser's
`pipeline()` loop runs — already passed through it before this review, and nothing downstream
(teardown/judge/vote/final/ruling/draft/score, or "Add to CRM") has an alternate creation path.
Finder's `filterExcluded()` is applied before scoring and before anything reaches
`state.finderResults`, so `addFromFinder` likewise has no path around it. Both functions already
used identical keyword normalization (lowercase, trim, case-insensitive substring match) — now
cross-referenced in comments so a future edit to one is a prompt to check the other. Confirmed by
test that an empty/missing exclusion list is a no-op in both, and added a test documenting the
accepted limitation that substring matching can over-match a longer word containing a short
keyword (e.g. "spa" matching "Spacecraft") — per the brief's restriction, no fuzzy-matching or
extra AI call was added to "fix" this; it is a known, bounded trade-off of a cheap, deterministic
filter.

**Files changed:** `server/hunter.js` (`normalizeICP`, wired into `runHuntStage`; comments on
`excludedByICP`), `src/hunter.js` (`icpReviewed`/`icpPromptDismissed`/`dismissICPPrompt`, new
`DEFAULT_BRIEF` keys), `src/onboarding.js` (`finishOnboarding`/`saveAndExit` now set
`icpReviewed:true`), `src/dashboard.js` (dismissible review banner + delegate), `src/finder.js`
(comment cross-reference only), `styles.css` (`.link` style broadened beyond `.card h3` so the new
banner's inline links render correctly — also fixes the same latent styling gap in Phase 5's Finder
banner). **Tests:** 24 new (17 in `tests/hunter.test.js` — `normalizeICP` shape/type/bounds
coverage, exclusion-across-retries, empty-list no-op; 7 in `tests/ui.test.js` — legacy-prompt
visibility, non-destructive wizard entry, dismissal persistence across re-render/navigation,
review-marks-reviewed, minimal-brief compatibility, Finder/Hunter normalization agreement). Full
suite: **903/903 passing** (up from 879). `npm run lint`, `npm run schema:check` (still 14
migrations — no new one needed), and `npm run build` all pass.

---

## Phase 6 — Opportunity Monitoring (implemented, not yet deployed)

**1. Monitoring architecture.** Inspected every candidate for reuse first (`hunts`, `events`,
`lead_history`, `tasks`, `workspace_settings`) and none fits: none has a per-row enable/disable
flag, a check frequency, a `next_check_at` schedule, failure/retry counters, or a dedup-capable
evidence log with a status lifecycle. Added two new, additive tables
(`supabase/migrations/20261213000000_lead_monitoring.sql`):

- `lead_monitors` — one row per monitored lead (`unique(lead_id)`): `enabled`, `frequency`
  (`daily`/`weekly`, default `weekly`), `signal_types` (jsonb array, default all five), `min_significance`
  (default 50), `cooldown_days` (default 7), `fingerprint` (jsonb — the last check's deterministic
  findings), and schedule/failure state: `last_checked_at`, `last_success_at`, `next_check_at`,
  `consecutive_failures`, `last_error`. A partial index `(next_check_at) where enabled` is exactly the
  scheduler's own query. A `before insert or update` trigger (`enforce_lead_monitor_cap`) refuses more
  than 50 *enabled* monitors per owner — a DB-level invariant, not just a client-side nicety, so a
  scheduled run's per-owner cost stays bounded no matter what the client sends.
- `lead_signals` — the detected-opportunity log: `category` (constrained to the five supported types),
  `summary`, optional `evidence`/`source_url`, `significance` (0–100), a dedup `fingerprint`, and
  `status` (`new`→`dismissed`|`converted`, with a `resolved_at` that's set exactly when status leaves
  `new` — the same shape as `tasks.completed_at`).

Both are lead-children, RLS-scoped through `leads.owner_id` the same way `events`/`lead_history`/`tasks`
already are (confirmed by reading those tables' actual policy bodies, not just their names — every
`_via_lead`-style policy really does join through `leads`, never trusting its own `owner_id` column
alone) — never the direct-owner shape `hunter_settings`/`hunts` use, since a monitor or signal with no
corresponding owned lead should never be visible or writable. Concurrent/duplicate execution is handled
by an optimistic claim: the scheduler's first write to a due monitor is
`UPDATE … WHERE next_check_at = <the value just read>`, so a second overlapping run (a manual trigger
racing the cron, or two cron firings close together) finds zero rows updated and skips it.

**2. Monitoring controls.** Per-lead, in the drawer's new "Opportunity monitoring" section
(`src/monitoring.js`'s `monitoringSectionHtml`): an on/off toggle (defaults to off — monitoring only
ever starts for a lead the user explicitly turns it on for, never automatically for the whole CRM),
and, once on, a frequency selector and a minimum-significance number input. Turning monitoring on for
the first time inserts the conservative defaults above; turning it back off after turning it on again
does not reset the stored fingerprint or schedule state, so re-enabling doesn't force an immediate
re-check or lose history.

**3. Opportunity detection — five deterministic signal types**, chosen because they're the only ones
current providers can support without inventing a source: `website_down` / `website_recovered` (a
`safeFetch` of the lead's own `web` URL transitions reachable↔unreachable between checks),
`website_changed` (the fetched page's normalized-content hash differs from the stored fingerprint —
normalization strips tags/scripts/styles, lower-cases, and **drops all digits** specifically so a
copyright year or a view counter can never cause a false "changed" signal), `booking_link_added` (the
exact regex `server/siteAudit.js` already uses for its own booking-link check now matches where it
didn't on the previous check — exported from `siteAudit.js` rather than duplicated), and
`social_profile_added` (`extractSocials.js`'s existing Instagram/Facebook lookup finds a profile the
lead didn't already have recorded in `leads.socials`, compared against both that saved baseline and
the monitor's own fingerprint so an already-known profile is never reported as "new"). Every signal
row carries a lead reference, category, short summary, detection timestamp, evidence text, (for
website signals) a source URL, a 0–100 significance, and a dedup fingerprint — exactly the fields the
brief required. **No AI call is made anywhere in this pipeline.** The brief's own preference ordering
(deterministic → cheap comparison → selective deeper research → AI interpretation only when it
materially improves confidence) is satisfied by simply never reaching step 4: every v1 signal is
confident enough on its own structured evidence that an LLM's read of it wouldn't change the
significance score. A future signal type needing real disambiguation would plug in as an extra step
after `diffSignals` in `server/monitoring.js` — deliberately not built now, since nothing today needs
it.

**4. Avoiding duplicate/low-value alerts.** Every candidate signal carries a `fingerprint` naming the
exact condition (`down`, `up:<hash>`, `changed:<hash>`, `booking`, `instagram:<handle>`,
`facebook:<handle>`). Before a candidate is inserted, `hasRecentSignal` checks whether a row with the
same `lead_id`+`category`+`fingerprint` was already recorded within the monitor's `cooldown_days`
(default 7) — regardless of whether that earlier row is still `new`, was `dismissed`, or was
`converted`, so a user dismissing a signal doesn't cause it to reappear the very next cycle, and a
flapping site (down → up → down within the cooldown window) doesn't spam two "down" alerts.
`min_significance` is a second, independent filter applied before the dedup check, so a lead's own
threshold setting controls noise even for genuinely-new conditions. Reachability-transition signals
(`website_down`/`website_recovered`/`website_changed`) only ever fire once a prior fingerprint exists —
the very first check on a newly-monitored lead silently establishes a baseline instead of reporting
"changed" against nothing. A genuine check failure (a thrown error — the stored URL fails `safeFetch`'s
own validation, or a database error) is distinct from "the site is down" (which is itself a
successfully-detected, valid signal): failures increment `consecutive_failures`, record `last_error`,
and back off exponentially (capped at the monitor's normal interval, so a persistently broken monitor
never falls further behind than "check every week" already would).

**5. Dashboard and notifications.** The Dashboard gained a "New opportunity signals" card
(`src/dashboard.js`, next to the existing "Needs attention" card) listing every undismissed,
unconverted signal across all monitored leads, newest/highest-significance first, each row linking to
its lead and offering "Follow up" or "Dismiss". The drawer's own "Opportunity monitoring" section shows
the same actions scoped to one lead, plus when it was last checked and (if any) how many checks have
failed in a row. "Follow up" calls `src/tasks.js`'s existing `createTask()` (due tomorrow, titled from
the signal's summary) — no parallel task system, no new notification channel; this **is** the in-app
notification surface the brief asked for (no email/SMS exists anywhere in LeadGrid to reuse or add to).

**6. Opportunity scoring integration — deliberately none.** `server/opportunityScore.js` is never
imported by, called by, or written to by any Phase 6 file. A detected signal is evidence for a human
to act on (open the lead, read it, convert it to a follow-up); it is never fed back into
`leads.opportunity_score`/`opportunity_breakdown`, and no Phase 6 code recomputes or touches either
column. This keeps the two systems structurally separate rather than merely "currently not wired
together."

**7. Scheduling and cost control.** `vercel.json` had no `crons` entry before this phase; added one
(`GET /api/monitor-run`, once daily) — chosen deliberately conservative to stay inside the Vercel
Hobby plan's cron limits; a Pro-tier deployment wanting tighter freshness can simply edit the schedule
string, nothing else depends on its exact value. One invocation processes a bounded batch (20 monitors,
`BATCH_LIMIT` in `api/monitor-run.js`) ordered oldest-due-first; monitors beyond the batch are simply
still due at the next invocation, since their `next_check_at` was never advanced. Per lead, at most one
deterministic site fetch always, plus one social-profile lookup only when that lead's monitor actually
watches `social_profile_added` — **zero Claude calls**, so there is nothing to track in `server/usage.js`
and no `api_usage` cost from this feature at all. `maxDuration: 60` mirrors the existing budget already
used for `hunt.js`/`site-audit.js`.

**8. Security.** The scheduled endpoint has no user session to check, so it is gated by a new
`requireCronSecret` (`server/requireAuth.js`) comparing a header against `MONITOR_CRON_SECRET` in
constant time, failing closed if that variable is unset — mirroring the existing
`LEADGRID_ALLOWED_EMAILS` fail-closed pattern. It uses the Supabase **service-role** key
(`SUPABASE_SERVICE_ROLE_KEY`, server-only, read only in `api/monitor-run.js`, never sent to the
browser) because one run legitimately spans every owner's monitors — RLS is bypassed by design for
this one route, the same trust boundary a service-role key always represents. Every other monitoring
read/write (config, dismiss, convert) goes browser→Supabase under the normal per-user anon-key session,
so ordinary ownership checks (RLS) still apply there untouched. Lead ownership is verified structurally,
not just by convention: `fetchDueMonitors`'s join to `leads` means a monitor can never be processed for
a lead that no longer exists or belongs to someone else. The optimistic claim (see "Monitoring
architecture" above) prevents duplicate concurrent processing without a separate queue or lock table.

**9. Testing — 61 new tests, no paid AI calls.** `tests/monitoring.test.js` (36 tests): hashing/
normalization (digit-stripping, tag-stripping), every `diffSignals` transition and non-transition,
`checkWebsite`'s down/error/blocked-vs-ordinary-failure distinction, `checkLead`'s conditional socials
lookup, backoff/interval math, and `runMonitoringBatch` against a fake repo covering claim-skipped,
category-filtered, significance-filtered, cooldown-filtered, and genuine-failure-with-backoff paths.
`tests/monitoringRepo.test.js` (13 tests): the Supabase-backed repo's row-shape mapping and error
propagation against a small fake chainable client. `tests/lead-monitoring-migration.test.js` (14 tests,
PGlite): constraint shape, the per-owner cap trigger, and owner-scoped RLS (cross-owner read/write
denial, lead-delete cascade) for both new tables. `tests/requireAuth.test.js` gained 6 tests for
`requireCronSecret` (accepts the right secret, rejects missing/wrong/mismatched-length, fails closed
when unset). No signal-detection or scheduling test makes a network call or a Claude call — everything
is exercised through fakes/mocks or an in-memory Postgres.

**10. Documentation.** `CLAUDE.md` gained a dedicated "Opportunity Monitoring (Phase 6)" section
(architecture, signals, dedup, scheduling, server split, client side, scoring non-interference,
deployment requirements), a security-table row for the cron-secret gate, updated the per-owner-RLS row
and the `src`/`api`/`server`/`tests` layout bullets, and added a "Known gaps" entry for monitoring's own
limitations. This file records the full design rationale.

**11. Final verification.** `npm test`: **963/963 passing** (up from 903; the 61 new tests above plus
the existing suite, all still green). `npm run lint`: clean (no inline-handler violations). `npm run
schema:check`: `supabase/schema.sql` regenerated and matches (15 migrations, up from 14). `npm run
build`: succeeds.

**Files changed:** `supabase/migrations/20261213000000_lead_monitoring.sql` (new),
`supabase/schema.sql` (regenerated), `server/monitoring.js` (new — detection + orchestration, no
Supabase/Claude dependency), `server/monitoringRepo.js` (new — Supabase/service-role adapter),
`server/requireAuth.js` (`requireCronSecret`), `server/siteAudit.js` (exports `BOOKING_PATTERNS`),
`api/monitor-run.js` (new), `vercel.json` (`crons`, `monitor-run.js` maxDuration), `src/monitoring.js`
(new — client config/signals/rendering), `src/state.js` (`LEAD_MONITORS`/`LEAD_SIGNALS` arrays),
`src/data.js` (load + delete-cascade wiring), `src/drawer.js` (monitoring section + actions),
`src/dashboard.js` (signals card + actions), `tests/monitoring.test.js`, `tests/monitoringRepo.test.js`,
`tests/lead-monitoring-migration.test.js`, `tests/requireAuth.test.js` (cron-secret tests), `CLAUDE.md`,
`docs/LEADGRID_UPGRADE_PLAN.md`.

**Deployment checklist before enabling scheduled production monitoring** (deliberately **not** done as
part of this phase — the brief's own instruction): set `MONITOR_CRON_SECRET` (a long random value) and
`SUPABASE_SERVICE_ROLE_KEY` (from the Supabase project's API settings — **server environment only,
never `VITE_`-prefixed, never committed**) in the Vercel project's environment variables; confirm the
`20261213000000_lead_monitoring.sql` migration has actually been applied to the production database;
decide whether the once-daily `vercel.json` cron schedule is tight enough or needs a Pro-tier increase;
and have at least one real user turn monitoring on for a lead before trusting the schedule end-to-end,
since no automated test exercises the real Vercel Cron trigger itself (only `requireCronSecret` and the
batch logic it calls are tested).

**Known limitations, stated plainly:** only five signal types, all website/social-based — no business-
registry, review-platform, or location-expansion signal exists because no integrated provider supports
one reliably. No AI interpretation anywhere in the pipeline (a deliberate v1 scope choice, not an
oversight — see point 3 above). The once-daily cron schedule means a signal can be up to ~24 hours
stale before it's even checked, let alone surfaced. `website_changed`'s digit-stripped hash still can't
tell "they changed their hours" from "they changed their homepage copy" — it only proves *something*
textual changed, not what. The 50-monitors-per-owner cap is a flat number, not tuned to any real usage
data. Converting a signal to a follow-up copies its summary into the task title verbatim rather than
offering to edit it first.

---

## Phase 6.1 — Monitoring Reliability and Security Hardening (implemented)

A narrowly scoped follow-up to Phase 6, not a new phase of the roadmap: fixes four gaps found on
review of the deterministic detection logic and the scheduled batch runner's concurrency/security
posture. No new signal type, no new dependency, no schema change, no dashboard redesign, no change
to Phase 2 scoring, and scheduled production monitoring remains disabled throughout.

**1. Content fingerprint accuracy.** The original `normalizeForHash` (`server/monitoring.js`)
stripped every digit before hashing, reasoning that digits were "almost always a copyright year, a
view counter, or a cache-busting query string." That reasoning was wrong in an important way: it
also stripped prices, phone numbers, street addresses and opening hours — exactly the content a
monitoring feature exists to catch changing. Fixed by normalizing away only the one well-known,
narrowly-identifiable volatile numeric pattern — a copyright year or year range ("© 2026",
"copyright 2020-2026") — via a specific regex, while leaving every other digit in the hashed text
untouched. HTML comments are now also stripped (often carry build timestamps, another source of
pure noise). The hash is otherwise unchanged: tags/scripts/styles removed, case/whitespace folded.
**Regression tests** (`tests/monitoring.test.js`, "Phase 6.1: meaningful numeric content is
preserved") demonstrate a price change, a phone-number change, an address change and an
opening-hours change each now produce a different hash, while a copyright-year bump with everything
else identical still does not — and the existing "ignores tags/scripts/styles, case/whitespace"
tests were extended to cover HTML comments too. No page-structure analysis was added — this is still
a single regex pass over the same already-fetched text, same cost as before.

**2. Monitoring concurrency and partial failures.** Reviewed `claimMonitor` (`server/monitoringRepo.js`)
against the four reliability requirements:

- *Two simultaneous cron requests cannot process the same monitor concurrently* — the ORIGINAL claim
  (`UPDATE … WHERE next_check_at = <value just read>`) only protected the instant of that one
  UPDATE. `next_check_at` stayed unchanged for the whole remaining check (a site fetch, maybe a
  social lookup — real wall-clock seconds), so a second overlapping worker reading the same stale
  snapshot could still successfully claim the same monitor a moment later — a real race window, not
  a hypothetical one. **Fixed**: the claiming update now also advances `next_check_at` forward by a
  new `CLAIM_LEASE_MS` (10 minutes) in the SAME atomic write that checks the old value — so a second
  claim attempt built from the same stale snapshot now finds zero matching rows, for the entire
  processing window, not just the write instant.
- *A monitor cannot be claimed by two workers at once* — the same atomic `UPDATE … WHERE …` fix above;
  Postgres's own row-level locking inside one UPDATE statement was already atomic, the bug was that
  the WHERE condition stayed true for too long afterward.
- *Failed monitors do not prevent other monitors in the batch from being processed* — already true in
  `runMonitoringBatch`'s per-monitor `try`/`catch` inside its loop; added an explicit regression test
  (two monitors, one fails, one succeeds, both processed with correct counts) since this was asserted
  but never actually demonstrated with more than one monitor in the batch.
- *Processing failures are recorded accurately* / *a failed run does not incorrectly advance a
  monitor's successful-check timestamp* — already correct (`markFailure` never touches
  `last_success_at`; only `markSuccess` does), confirmed by a new explicit test and by making
  `markSuccess` take its timestamp from the injected `now` rather than the wall clock (a
  determinism/testability fix, not a behavior change — it already always ran with real data in
  production).
- *Stuck or abandoned processing claims can eventually be recovered safely* — this is what the lease
  in the claim fix above buys for free: if a worker crashes or is killed after claiming a monitor but
  before calling `markSuccess`/`markFailure`, `next_check_at` is left at `now + CLAIM_LEASE_MS`
  rather than the real schedule — once that lease naturally elapses, the monitor becomes due again
  and gets picked up by a future run with no separate unlock, sweep, or distributed-lock service
  needed, exactly matching the brief's "avoid a complex distributed queue" instruction.

**Regression tests**: `tests/monitoringRepo.test.js` ("Phase 6.1: the claim is a lease, not just a
flag") confirms the claiming update advances `next_check_at` into the future while still matching
against the OLD value, and that a stale claim attempt against an already-moved row fails cleanly.
`tests/monitoring.test.js` ("Phase 6.1: partial batch failures") confirms a two-monitor batch with
one failure still processes both, that a failed check never calls `markSuccess`, and that a cooldown
only suppresses the SAME fingerprint — a genuinely different, materially new condition on the same
lead still fires even while an unrelated earlier signal on that lead is within its own cooldown.

**3. Service-role security audit.** Walked every `monitoringRepo.js` query against the checklist:

- The service-role key is read only in `api/monitor-run.js`, from an env var, and never passed to or
  reachable by the browser — unchanged from Phase 6, reconfirmed.
- Every user-facing monitoring action (toggle, settings, dismiss, convert) still goes
  browser→Supabase under the normal per-user anon-key session — `monitoringRepo.js`'s service-role
  client is used ONLY inside `api/monitor-run.js`, never for anything a signed-in user triggers
  directly.
- `fetchDueMonitors`'s join to `leads` already meant a monitor could never be processed for a lead
  that no longer exists (dropped, not crashed). Added a second, previously-missing check
  (Phase 6.1): the row is now also dropped, with a logged warning, if `lead_monitors.owner_id` does
  not match the joined `leads.owner_id` — a defense-in-depth check against a future bug elsewhere
  (a bad migration, a policy regression) ever letting this service-role query process, and write
  signals for, a lead-monitor pair that doesn't actually belong to the same owner. RLS already
  guarantees this invariant at write time; this is the one remaining check for the one query that
  bypasses RLS by design.
- Signal creation (`insertSignals`) only ever uses `ownerId`/`leadId` values that originated from
  `fetchDueMonitors`'s own server-side read (never from a client-provided parameter anywhere in this
  module) — confirmed by re-reading every call site; no client-provided owner ID is trusted
  anywhere in the monitoring pipeline.
- Signal dismissal/conversion cross-user isolation was already enforced by `lead_signals`' RLS
  `update`/`delete` policies (via the parent lead's owner, same as `select`) — but the Phase 6
  migration test suite only ever tested `select` isolation and cascade-delete for this table, never
  `update`/`delete` rejection. **Added** (`tests/lead-monitoring-migration.test.js`): owner A cannot
  dismiss, convert, or delete owner B's signal; owner A cannot change owner B's monitor settings
  either (a second gap in the same category — only `select` isolation had a test).
- Cron authorization failing closed when the secret is missing/invalid was already implemented and
  tested in Phase 6; re-verified, unchanged.

**4. Detection quality.** No new signal types added, per the brief's restriction. Reviewed the five
existing ones against the five quality bullets:

- *Website downtime distinguished from temporary network failures and blocked requests* — the
  ORIGINAL `checkWebsite` (`server/monitoring.js`) treated ANY non-2xx response as "down", including
  401/403/429 — which usually means an automated request got blocked or rate-limited by ordinary bot
  protection, not that the business's site is actually offline. **Fixed**: 401/403/429 now map to
  `reachable: null` (inconclusive — the existing, pre-established convention for "couldn't tell",
  never reported as a signal either way), while only a genuine server error (5xx) or a network-level
  exception still maps to `reachable: false` ("down"). A single transient network blip (a timeout, a
  DNS hiccup) remains indistinguishable from genuine downtime with this one-shot check — a retry was
  considered and explicitly rejected: it would double the worst-case latency of every down-site
  check, risking the scheduled batch (processed sequentially, bounded by the function's own time
  limit) overrunning that limit, which is a worse reliability trade-off than an occasional false
  "down" on a genuinely transient blip. **Documented as an accepted limitation**, not solved.
- *Recovery is only recorded after a previously detected outage* — already correctly implemented
  (`website_recovered` requires `prev.reachable === false`, strictly, which `null`/inconclusive never
  satisfies); added a regression test making this explicit (a prior inconclusive/blocked check must
  not be reported as a "recovery" once the site responds normally again).
- *Website changes are not triggered by irrelevant formatting changes* — already true (hash
  normalization folds case/whitespace/tags) and now additionally strips HTML comments; see point 1's
  regression tests for both directions (formatting changes ignored, numeric content changes caught).
- *Booking and social signals are deduplicated* — already true via the fingerprint+cooldown mechanism
  (unchanged in this pass); reconfirmed by the existing `diffSignals` dedup tests.
- *Cooldowns do not suppress genuinely new, materially different signals* — true by construction
  (`hasRecentSignal` matches on the exact `category`+`fingerprint` tuple, so a different hash/handle
  is never treated as a duplicate of an unrelated earlier one); added an explicit regression test
  (see point 2's test list) rather than relying on that being merely implied by the existing tests.

**Limitations that cannot be solved reliably with the current deterministic checks, stated
plainly**: a single transient network failure at check time is indistinguishable from genuine
downtime (see above — a deliberate cost/latency trade-off, not an oversight). `website_changed`
still only proves *something* in the text changed, not what — it cannot say "this was a price
change" versus "this was a typo fix" without reading the actual diff, which this deterministic check
does not do. A live visitor counter or similarly volatile numeric widget elsewhere on the page is
not specially handled (only the copyright-year pattern is) and could still occasionally cause a
`website_changed` signal with nothing a human would call a real change behind it; handling that
reliably would require page-structure analysis, which this phase's brief explicitly asked to avoid.

**5. Tests and verification.** 21 new/changed tests across three files (all server-side, all fakes/
mocks/in-memory Postgres — no network call, no Claude call, no live Supabase):
- `tests/monitoring.test.js`: 5 numeric-content-preservation tests, 2 digit/comment-normalization
  updates, 5 blocked-vs-down tests, 1 recovery-requires-prior-outage test, 3 partial-batch-failure/
  cooldown-independence tests.
- `tests/monitoringRepo.test.js`: 1 owner-mismatch-filtering test, 2 claim-lease tests, 1
  deterministic-`now` test for `markSuccess`.
- `tests/lead-monitoring-migration.test.js`: 2 new cross-owner UPDATE/DELETE rejection tests
  (`lead_signals` dismiss/convert/delete, `lead_monitors` settings).

`npm test`: **984/984 passing** (up from 963 after Phase 6; 21 new, none removed). `npm run lint`:
clean. `npm run schema:check`: unchanged, still 15 migrations (no schema change in this pass — the
hardening is entirely in `server/monitoring.js`/`server/monitoringRepo.js` and tests). `npm run
build`: succeeds.

**Files changed:** `server/monitoring.js` (`normalizeForHash` preserves digits except copyright
years, strips HTML comments; `checkWebsite` distinguishes blocked/rate-limited from down; updated
`website_changed` evidence text), `server/monitoringRepo.js` (`claimMonitor` lease, `fetchDueMonitors`
owner-consistency filter + warning, `markSuccess` takes `now`), `tests/monitoring.test.js`,
`tests/monitoringRepo.test.js`, `tests/lead-monitoring-migration.test.js`, `CLAUDE.md`,
`docs/LEADGRID_UPGRADE_PLAN.md`.

**Deployment requirements: unchanged from Phase 6.** This is a logic-only hardening pass — no new
migration, no new env var, no new dependency. The same Phase 6 checklist still applies before
enabling scheduled production monitoring (`MONITOR_CRON_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, confirm
the `20261213000000_lead_monitoring.sql` migration is applied in production, decide on the cron
schedule). No cron activation and no production deployment were performed as part of this pass.

---

## Phase 7 — Evidence-backed AI Outreach Engine (implemented)

**Objective.** Turn existing lead research, ICP, opportunity scoring, monitoring and CRM data into a
coherent outreach workflow: pick a prospect, see why it's worth contacting, generate a personalized,
evidence-grounded draft, review/edit it, and track it through a lifecycle in the CRM — without adding
a second AI evaluator, a new provider, or an email inbox.

**1. Existing outreach architecture, and what was reused.** `api/generate-email.js` /
`server/generateEmail.js` (the drawer's "Outreach email" panel, `src/outreach.js`) already did one
thing well: a forced-tool-call draft (`subject`+`body`, never free-text parsed), a single gap-based
angle, and a compliance footer (name/company/address/unsubscribe) appended in code after the model
answers, never trusted to the model itself. That endpoint, its angle logic, and its UI panel are
**completely unchanged** — Phase 7 does not rewrite it, because nothing about it was broken; it simply
doesn't have an objective picker, an evidence panel, ICP/opportunity-score/monitoring-signal
awareness, or any persistence beyond a `lead_history` line. Reused directly, unmodified: `compliance.js`
(`cleanSender`/`withFooter`/`complianceFooter`), `suppression.js` (`assertNotSuppressed`),
`usage.js` (`createTracker`/`trackUsage`/`tokenOf`), `schema.js` (`validate`), the
forced-tool-call + one-retry generation shape, and (client-side) `hunter.js`'s `hunterSender()`/`icp()`,
`tasks.js`'s `createTask()`, and `history.js`'s activity log.

**2. New outreach architecture.** Two new server modules plus two new routes, mirroring the
`server/monitoring.js` / `server/monitoringRepo.js` testing-seam split used in Phase 6:
- `server/outreachContext.js` — pure (no Supabase, no network, no Claude) context assembly:
  `buildOutreachContext()` turns a `leads` row + its history/tasks/signals/prior-drafts/ICP brief into
  a `{verified[], interpretations[], unknown[], evidence[], signal, icp, priorOutreach,
  evidenceQuality, suggestedObjectives}` bundle, tagging every fact by where it actually came from —
  never by the model's say-so. `fetchOutreachContext()` is the thin Supabase adapter (caller's own
  token + anon key, same `dbFor()` pattern as `server/assistant.js` — never the service-role key).
- `server/outreachQuality.js` — deterministic quality controls: `unsupportedClaims()` (regex patterns
  for invented prior conversations, unsupported competitor claims, manufactured urgency, invented
  statistics — checked against the model's own output before it's ever shown), and
  `duplicateWarnings()`/`identicalMessageWarning()` (recent-contact and near-identical-resend checks
  against the lead's own prior **sent** outreach). No second AI call anywhere in this file.
- `server/outreachDraft.js` — the one Claude call (`generateOutreachDraft()`), structurally identical
  to `generateEmail.js`'s forced-tool-call + one-retry shape, except the retry can also be triggered by
  `unsupportedClaims()` finding a forbidden phrase (the model is told exactly which rule it broke and
  asked to rewrite, not discarded silently).
- `api/outreach-context.js` (no AI call, cheap, generously rate-limited) and `api/outreach-draft.js`
  (one Claude call, rate-limited the same as `generate-email`) — both `requireAuth` → `rateLimit`,
  the draft route additionally running the same `assertNotSuppressed()` check `generate-email` already
  runs, before any paid call.
- `src/outreachDrafts.js` — the drawer's new "Outreach" section: an objective picker, an optional
  "ground this in a detected signal" row, the evidence panel, the active draft's editor + lifecycle
  buttons, and a compact list of the lead's other outreach. Persistence (insert/update of the
  `outreach_drafts` row itself) is a plain browser→Supabase write under RLS — the same
  optimistic-write-then-persist shape `src/tasks.js`/`src/monitoring.js` already use, since saving,
  editing or closing a draft touches no secret and costs nothing.

**3. Evidence collection and use.** Every fact offered to the model is tagged in code, before the
model ever sees it: `verified` (a fetched site-audit result, a saved review flagged as a complaint, a
Client Hunter lead's own Teardown-confirmed proof URLs — parsed back out of the exact note block
`addHunterLead()` already writes into `leads.notes`, since there is no separate structured proof
column on `leads`, by design — a detected monitoring signal, LeadGrid's own opportunity score) versus
`interpretation` (the user's own freeform CRM note or next-action — real, but never independently
checked by LeadGrid) versus an explicit `unknown` list (no confirmed problem found yet, no monitoring
enabled, no opportunity score computed). The system prompt (`buildSystemPrompt` in
`server/outreachDraft.js`) hands the model ONLY this tagged list, forbids asserting an `[UNKNOWN]`
item as true, forbids quoting a review verbatim or naming a reviewer (same rule `generateEmail.js`
already enforces), and forbids claiming to have personally inspected anything beyond what a
`[VERIFIED]` item actually says LeadGrid checked. A deterministic `evidenceQuality` score (0–100,
built from complaint count, Hunter proof count, a site audit, an attached signal — never the model's
self-rating) adds an explicit "write cautiously" instruction when evidence is thin, satisfying the
brief's "produce a cautious message... when evidence is weak" without an AI evaluator.

**4. ICP and opportunity-score influence.** The context builder reads the user's saved ICP (`offer`,
`idealClient`, `problems`, `industries`, `customerType` — the same `hunter_settings.brief` the
Universal ICP already writes) and includes it in the prompt so whichever objective is picked gets
framed in terms of the user's own offer, never a guessed-at one ("do not assume every user sells web
design services"). `suggestedObjectives()` (deterministic keyword matching against the ICP's own text,
same substring technique as `excludedByICP()`) only **reorders** the objective picker — every
objective stays selectable regardless, so nothing is ever hidden, only steered. The lead's unified
opportunity score and breakdown explanation (Phase 2, untouched) are included as a verified fact when
present; `server/opportunityScore.js` is never called or modified by this phase, matching Phase 6's
own rule.

**5. Monitoring-to-outreach connection.** A "Draft outreach" button on an undismissed signal row
(`src/monitoring.js`'s `signalRow`, shown in both the drawer and the Dashboard card) jumps to that
lead's drawer with the objective pre-set to `monitoring_signal` and that exact signal attached —
never generating or sending anything on its own. When attached, the signal's summary/evidence/
source URL become the lead-in verified fact and the system prompt's objective line names the
detected change directly ("their site went down" / "their site is back online" / "a booking link
appeared" / "their content changed") rather than a generic angle. The user still explicitly clicks
Generate; nothing fires automatically from a signal landing in `lead_signals`.

**6. Database changes and RLS.** One new, additive migration,
`supabase/migrations/20261214000000_outreach_drafts.sql`: `outreach_drafts` — a lead-child table, RLS
scoped through the parent lead's `owner_id` exactly like `tasks`/`lead_monitors`/`lead_signals`
(`outreach_drafts_select_own`/`_insert_own`/`_update_own`/`_delete_own`), with `objective`/`status`
check constraints, a `sent_at`/`replied_at`/`closed_at` consistency check (a row can never claim
`sent`/`replied`/`follow_up_due` without an actual `sent_at`, and `draft`/`reviewed` can never carry
one), and — the one DB-enforced correctness guarantee beyond RLS — a **partial unique index** on
`(lead_id, objective, coalesce(objective_label,''))` where `status <> 'closed'`, so a lead can only
ever have one *active* draft per objective (a custom objective is distinguished by its own label).
`signal_id` references `lead_signals` `on delete set null` (the draft survives if the signal is
later cleaned up some other way). `npm run schema` regenerated `supabase/schema.sql` (16 migrations).

**7. Lifecycle and UI.** `draft → reviewed → sent (manually) → replied (manually) → follow_up_due →
closed`, all explicit user actions (no automatic transition): Mark reviewed, Mark sent manually, Mark
replied, Create follow-up (calls `tasks.js`'s existing `createTask()` and flips the draft to
`follow_up_due` in the same action — no parallel task system), Close. Every transition, and the
initial draft, writes one `lead_history` row (`addHistory(...,'outreach',...)` — a new history kind,
`src/history.js`, kept distinct from the older `email_drafted` kind the quick panel still uses). The
drawer gained one new section ("Outreach") following the exact visual language (`.dsec`, `.emsubj`,
`.embody`, `.btn ghost`, `.compwarn`, `.enrichnote`, `.histrow`) every other section already uses — no
new CSS, no new screens, no redesign of anything else in the drawer or Dashboard.

**8. AI model and cost controls.** One Claude call per draft generation (plus one free retry only if
`unsupportedClaims()` finds a problem) — never two calls for one draft. `OUTREACH_MODEL` env override
falls back through the same chain `EMAIL_MODEL`/`CLAUDE_MODEL` already use (`server/config.js`,
unmodified). Usage is tracked through the existing `createTracker`/`api_usage` mechanism, identical to
`generate-email`. The context-building route (`/api/outreach-context`) makes no Claude call at all, so
reviewing evidence or switching objectives repeatedly costs nothing. No new AI provider, no separate
billing path.

**9. Suppression and compliance safeguards.** `api/outreach-draft.js` runs the exact same
`assertNotSuppressed()` check `generate-email` runs, before any paid call, using the lead's own
email/website from the freshly-built context (never a client-supplied value). The generated body
still gets the same compliance footer (`withFooter`/`complianceFooter`) appended in code, so sender
identification, mailing address and an unsubscribe line are never left to the model. AI-generated text
is never treated as verified evidence — it is the thing the evidence grounds, not a source of it — and
every evidence item keeps its own `sourceUrl` (or `null`) separate from the generated prose, down to
the stored `outreach_drafts.evidence` jsonb snapshot. This supports the mechanics only, same caveat
`compliance.js`'s own header already states: no legal-compliance claim is made beyond what the code
actually does — see `docs/COMPLIANCE.md`.

**10. Files changed.**
`supabase/migrations/20261214000000_outreach_drafts.sql`, `supabase/schema.sql` (regenerated),
`server/outreachContext.js`, `server/outreachQuality.js`, `server/outreachDraft.js`,
`server/outreachContextRoute.js` (shared request-parsing/caller-scoped-client plumbing for the two
routes below), `api/outreach-context.js`, `api/outreach-draft.js`, `vercel.json` (added
`api/outreach-draft.js`'s `maxDuration`), `src/outreachDrafts.js`, `src/state.js` (added
`OUTREACH_DRAFTS`), `src/data.js` (load + delete-cascade wiring), `src/history.js` (added the
`outreach` kind), `src/drawer.js` (new "Outreach" section + action wiring), `src/monitoring.js` /
`src/dashboard.js` (the signal row's new "Draft outreach" action), `tests/outreachContext.test.js`,
`tests/outreachQuality.test.js`, `tests/outreachDraft.test.js`,
`tests/outreach-drafts-migration.test.js`, `CLAUDE.md`, `docs/LEADGRID_UPGRADE_PLAN.md`.

**11. Tests and results.** 58 new tests across four files (all server-side fakes/mocks/in-memory
Postgres — no network call, no real Claude call, no live Supabase): evidence tagging and provenance
(verified vs. interpretation vs. unknown), Hunter-note parsing, monitoring-signal attachment,
`evidenceQuality` scoring, ICP-aware objective suggestion, the generation retry-on-forbidden-claim
loop, a refusal path, variant/regeneration text, system-prompt framing (signal-led vs. objective-led,
the thin-evidence caution line), schema constraints (status/sent-consistency checks, the
one-active-draft-per-objective unique index, custom-objective-label disambiguation), owner-scoped RLS
(cross-owner SELECT/UPDATE/DELETE rejection, lead-ownership on insert, cascade delete, `signal_id`
`set null` on signal deletion). `npm test`: **1042/1042 passing** (up from 984 before this phase).

**12. Build/lint/schema-check results.** `npm run lint`: clean (no inline handlers, no unused/undefined
bindings). `npm run schema:check`: up to date, 16 migrations. `npm run build`: succeeds (402 modules).

**13. Remaining limitations and deployment requirements.** No new environment variable, no new
dependency, no new AI provider — `OUTREACH_MODEL` is an optional override with the same fallback chain
every other model config already has. The one new migration must be applied before this phase's tables
exist in a given environment (same as every other phase's migration). Known, accepted limitations:
(a) `unsupportedClaims()` is a fixed, necessarily incomplete regex list — it catches the specific
fabrication styles named in the brief, not every conceivable one; (b) `suggestedObjectives()` is a
keyword match against the ICP's own free text, not a semantic understanding of the user's business —
a user whose offer text doesn't happen to contain a matching keyword simply sees the fixed default
order, never a wrong objective removed or forced; (c) this phase was verified with the full automated
test suite and a jsdom harness (`tests/ui.test.js`, unchanged scope) plus manual code review; it was
**not** exercised against a running dev server in an actual browser (no browser-driving tool is
available in this environment) — the drawer's new "Outreach" section should be spot-checked in the
real app (objective picker, evidence panel, generate/edit/lifecycle buttons, the signal→outreach jump)
before relying on it in production. No production deployment or cron activation was performed or is
needed for this phase (it adds no scheduled job). Phase 8 has not been started.

## Phase 7.1 — Outreach Evidence and Lifecycle Hardening (implemented)

A narrowly scoped review/correction pass over Phase 7, not new functionality.

**1. Evidence classification.** `buildOutreachContext()` (`server/outreachContext.js`) now returns four
buckets, not three: `verified` (externally observed/fetched facts about the business), **`assessments`**
(LeadGrid's own internal scoring/opinion — currently just the opportunity score/breakdown), `interpretations`
(the user's own note), `unknown`. The opportunity score moved out of `verified` into `assessments`, worded
as "LeadGrid's own internal scoring of this lead, not something verified about the business." `evidence`
(the combined list the drawer renders) now tags those items `kind: 'assessment'`, never `'verified'`.
`server/outreachDraft.js`'s prompt adds a fourth evidence tier, `[ASSESSMENT — LeadGrid's own internal
scoring, NOT a fact about the business or known to the prospect]`, with an explicit rule: never mention a
score to the recipient, never imply an outside party rated them. `server/outreachQuality.js` gained a
deterministic backstop — `unsupportedClaims()` now also flags a leaked score (`"opportunity score"`, `"lead
score"`, or an `NN/100` pattern) in the model's own output, triggering the existing one-retry path. The other
`verified` items were reviewed and left as-is: each already cites a specific, code-detected fact (a site-audit
issue, a paraphrased review complaint, a Hunter-Teardown-confirmed proof URL, a monitoring signal) — no
fabricated or under-specific evidence was found.

**2. Lifecycle transition validation.** A new migration,
`supabase/migrations/20261215000000_outreach_drafts_lifecycle_guard.sql`, adds a `BEFORE UPDATE` trigger
(`outreach_drafts_validate_transition()`) enforcing a fixed transition table — `draft → {reviewed, closed}`,
`reviewed → {draft, sent, closed}`, `sent → {replied, follow_up_due, closed}`, `replied → {follow_up_due,
closed}`, `follow_up_due → {closed}`, and **`closed → {}`** (terminal: a closed draft can never reopen; a
lead that wants another try gets a fresh row for that objective, which the existing partial unique index
already allows since it excludes closed rows). The same trigger makes `sent_at`/`replied_at`/`closed_at`
immutable once set — none can be backdated or cleared by a later UPDATE. This is server-side (a Postgres
trigger, not just application code), since every outreach write is an ordinary RLS-scoped browser→Supabase
UPDATE with no server route in front of it. `src/outreachDrafts.js`'s `setStatus()` mirrors the same
transition table client-side (`ALLOWED_TRANSITIONS`) purely so an invalid or already-applied click shows a
specific message immediately instead of round-tripping to a raw DB error; the UI already only ever triggered
the allowed transitions, so this changes no normal-use behaviour. A same-status call (a double-click) is now
a silent no-op — no duplicate `lead_history` row.

**3. Duplicate-operation protection.** Three independent gaps closed, none relying on client-side button
disabling alone: (a) a module-level `inFlightGenerations` set in `src/outreachDrafts.js` makes a second
"Generate"/"Regenerate" click for the same lead+objective+label a no-op while one is already in flight — the
Generate/Regenerate buttons also render disabled and read "Drafting…" while busy; (b) `upsertDraft()`'s
insert path now handles a Postgres `23505` (the partial unique index firing, e.g. two tabs racing) by
re-fetching the row that won and adopting it into local state instead of surfacing a raw DB error; (c)
`createFollowUpFromDraft()` is now a no-op once the draft is already `follow_up_due`, so a double-click can
never create two follow-up tasks from the same draft. The partial unique index itself (Phase 7) was already
the authoritative backstop against two different clients racing to create the first draft for an objective;
these three changes are the application-level handling the brief asked be layered on top of it.

**4. Suppression and compliance audit.** Confirmed, unchanged: every outreach-generation route resolves the
suppression check against the lead's own saved contact (never a value the client supplies), fails closed on
a suppression-list read error, and is never affected by which (if any) monitoring signal is attached — a
signal only supplies the message's own evidence, not the recipient address. Both outreach routes build their
Supabase client from the caller's own token + the anon key (`server/outreachContextRoute.js`'s `dbFor()`),
never the service-role key. The compliance footer is still appended in code after the model answers and
cannot be overridden by model text (unchanged architecture, per the brief's "do not change ... unnecessarily"
instruction). Two gaps closed instead, both in `server/outreachQuality.js`: the score-leak pattern above, and
a new pattern catching a fabricated legal-compliance guarantee ("100% compliant", "complies with CASL/GDPR/
CAN-SPAM") — the model must never assert what COMPLIANCE.md is explicit LeadGrid itself does not guarantee.
`docs/COMPLIANCE.md` was updated to name `server/outreachDraft.js`/`/api/outreach-draft` alongside the two
routes it already documented, and to state explicitly that a monitoring signal never changes which address
is checked.

**5. UI and usability review.** The drawer's Outreach section and the original quick-email panel were
reviewed side by side — they render in separate, clearly labelled sections and touch no shared DOM state.
Fixes applied: the objective `<select>`, the custom-objective `<input>`, the subject `<input>` and the body
`<textarea>` gained `aria-label`s (previously relying only on visible, non-`<label>` text); the
Generate/Regenerate buttons now show a disabled, "Drafting…" busy state instead of silently accepting a
second click; the evidence panel now renders the new assessments group in its own labelled section, visually
distinct from verified facts. The public demo deployment's `/api/outreach-context` and `/api/outreach-draft`
routes were found to be completely unhandled (falling through to a generic 404, "Not available in the
demo") — an integration gap that broke the entire new Outreach section on the live demo link in CLAUDE.md.
Fixed with a compact demo-fixture stand-in (`src/demo/client.js`'s `outreachContextFor()`), mirroring the
same four-bucket evidence classification and the same suppression check, so the demo now exercises the real
feature rather than erroring. No redesign was made to either panel.

**6. Tests.** 21 new/extended tests, all deterministic (fakes/mocks/in-memory Postgres — no network, no real
Claude call): evidence-classification tests confirming the opportunity score is tagged `assessment` never
`verified` and that a score alone still leaves "no independently confirmed problem" in `unknown`
(`tests/outreachContext.test.js`); a prompt-framing test and a full retry-on-score-leak generation test
(`tests/outreachDraft.test.js`); two new `unsupportedClaims()` pattern tests for the score-leak and
compliance-guarantee phrasings (`tests/outreachQuality.test.js`); seven new PGlite migration tests covering
the full valid lifecycle path, an out-of-order rejection, the closed-is-terminal guarantee, an explicitly
disallowed step, a legitimate `reviewed → draft` correction, timestamp immutability, and a same-status no-op
(`tests/outreach-drafts-migration.test.js`); six new jsdom tests in the existing `tests/ui.test.js` harness
covering end-to-end draft generation with the demo backend, the invalid-transition rejection, the
same-status no-op, the full lifecycle walk with the duplicate-follow-up guard, the closed-is-terminal
guarantee, and the evidence panel's assessment grouping. The existing quick-email panel and its tests
(`tests/generateEmail.test.js`, `tests/compliance.test.js`, and `tests/ui.test.js`'s own quick-email
assertion) were not touched by this phase and remain passing, confirming no regression. `npm test`:
**1063/1063 passing** (up from 1042).

**7. Build/lint/schema-check results.** `npm run lint`: clean. `npm run schema:check`: up to date, 17
migrations. `npm run build` and `npm run build:demo`: both succeed.

---

*This plan is an audit-stage estimate based on static code inspection, not a committed schedule. Phases 1 through 5 (plus the 5.1 hardening pass), Phase 6 (plus the 6.1 hardening pass), and Phase 7 (plus the 7.1 hardening pass) above have been implemented as described. Scheduled production monitoring (Phase 6) is still not enabled — see Phase 6's deployment checklist. Await explicit approval before starting Phase 8.*
