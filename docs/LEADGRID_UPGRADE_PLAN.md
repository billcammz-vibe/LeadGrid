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

*This plan is an audit-stage estimate based on static code inspection, not a committed schedule. Phases 1, 2, 3 and 4 have been implemented as described above. Await explicit approval before starting Phase 5.*
