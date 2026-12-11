# Client Hunter Evaluation Framework

Phase 3 of `docs/LEADGRID_UPGRADE_PLAN.md`. Gives the Client Hunter pipeline a repeatable,
labelled way to measure whether it makes the right qualification call on a lead, instead of
relying on reading transcripts by eye. It does **not** measure real-world precision/recall yet —
see "What this does and doesn't prove" below.

## What is actually being evaluated

Client Hunter discovers leads itself (8 scouts search the live web from scratch), so there is no
fixed, reusable set of "real businesses" to re-run the whole discovery pipeline against — the live
web changes under you. What *is* stable and gradable is the step right after discovery: given one
candidate lead (a name, a need, a proof URL and the text that proof page actually contains), does
the pipeline correctly decide **qualified** / **not qualified** / **insufficient evidence**?

That decision is made by the Teardown critic (`teardownStage` in `server/hunter.js`) — its entire
job is exactly this: "is the evidence good enough to keep this lead?" So the evaluation framework
feeds one lead at a time through the REAL teardown stage (and, if kept, the real 3 judges and the
real non-AI scoring stage), and compares the result to a human-written label. Nothing here
re-implements Hunter's judgment — every call is `server/hunter.js`'s own `runHuntStage()`,
unmodified.

Full, multi-lead discovery runs (8 scouts → ballots → final check) are **not** graded against
labels, because there is no fixed ground truth for "what the live web currently contains." They
remain available for descriptive, non-graded comparisons — see "Mode comparison" below — via
`server/huntOrchestrator.js`, the sequencer already covered by `tests/huntOrchestrator.test.js`.

## The case format (`eval/cases/*.json`)

One JSON file per case:

```json
{
  "id": "clinic-booking-01",
  "synthetic": true,
  "source": "hand-authored for the initial Phase 3 dataset",
  "verdict": "qualified",
  "notes": "Why a human reviewer picked this label.",
  "brief": { "offer": "...", "price": "...", "idealClient": "...", "area": "..." },
  "lead": {
    "name": "...", "link": "https://...", "need": "...", "contact": "...",
    "proof": [{ "url": "https://...", "shows": "...", "date": "YYYY-MM-DD" }]
  },
  "fetchedPages": {
    "https://...": { "ok": true, "text": "exactly what that page contains" }
  }
}
```

- `verdict` is one of `qualified`, `not_qualified`, `insufficient_evidence` — see "How a verdict
  is derived" above: `qualified` = Teardown would keep it; `insufficient_evidence` = Teardown
  would remove it only because the proof couldn't be opened/checked (`unverifiable`);
  `not_qualified` = Teardown would remove it for any other real reason (stale, mismatched,
  a chain, already served, etc.).
- `synthetic: true` means the business, review and proof text are fabricated for testing and must
  never be described in `notes` as a real, verified business. Synthetic cases ship `fetchedPages`
  — the exact text the runner serves instead of a live fetch (see "Why `fetchedPages` exists"
  below) — and the runner never touches the network for them.
- `synthetic: false` means a real business a human has personally reviewed. These must NOT ship
  `fetchedPages` — the runner fetches the real, live proof URL for real. There are none in the
  dataset yet (see "Adding a real case" below); don't add one without reviewing it yourself.
- Every case, synthetic or not, still makes **real, paid Claude calls** when run — `synthetic`
  only controls the web fetch, never the model calls. That is deliberate: the whole point is to
  measure the real pipeline's real behavior, including its cost.

`eval/lib.js`'s `validateCase()` enforces this shape; `tests/evalHunter.test.js` runs it against
every checked-in case as part of the normal, free test suite.

### Why `fetchedPages` exists (the testing seam)

`server/hunter.js`'s own safety design is that Teardown fetches proof pages itself, through
`safeFetch`'s SSRF guard — which also means a synthetic case's fictional URL (`*.example.test`)
could never be fetched for real, and shouldn't be, since it isn't real. So for a `synthetic: true`
case, `eval/run.js` swaps a fake in for `server/safeFetch.js` in Node's own require cache before
loading a fresh copy of `server/hunter.js` — **the exact same technique `tests/hunter.test.js`
already uses** (see `tests/support/cjs.js`'s `loadFresh`), reused here rather than invented fresh.
Everything downstream of that swap — the prompts, the schemas, the removal codes, the scoring
formula — is the one real implementation; only the page-fetch call is substituted, and only for
cases that say so. This is the "smallest necessary testing seam" called for by the Phase 3 brief,
and it is the same seam already in use for `npm test`, not a new one.

### Adding a case

1. Copy an existing file in `eval/cases/` as a starting point.
2. Decide the label by asking: would the Teardown keep this, with this exact fetched text, as
   written? Pick `qualified` / `not_qualified` / `insufficient_evidence` accordingly and write
   `notes` explaining why.
3. For a synthetic case: invent a clearly-fictional business (name it `(fictional)` and/or use an
   `.example.test` domain) and write out the exact text every proof URL and the business's own
   page would contain.
4. For a real case (`synthetic: false`): verify the business is real and the proof URL is one you
   are comfortable this tool fetching on a schedule, omit `fetchedPages`, and say in `notes` how
   you confirmed it.
5. Run `npm test` — `tests/evalHunter.test.js` checks the new file's shape, that its id is unique,
   and that the dataset still covers all three verdicts.

## Running an evaluation

```bash
export ANTHROPIC_API_KEY=...        # real key — this makes real, billed Claude calls
node eval/run.js                     # every case, mode=standard
node eval/run.js --mode=quick
node eval/run.js --case=clinic-booking-01
node eval/run.js --repeat=3          # re-run each case 3x to measure score consistency
node eval/run.js --compare-modes     # every case under quick, standard AND deep
```

Never run this from `npm test` or CI — it costs money and, for any future `synthetic: false`
case, touches the live web. Results (per-case rows, metrics, and — with `--compare-modes` — the
side-by-side comparison) are written as JSON under `eval/out/` (gitignored; local only).

## Metrics (`eval/lib.js`'s `computeMetrics`)

Computed over one row per case (the *last* run, if `--repeat` was used):

| Metric | Meaning |
|---|---|
| precision / recall | treating `qualified` as the positive class |
| false positive rate / false negative rate | same positive class |
| insufficient-evidence rate | how often the system (and, separately, the dataset) landed on `insufficient_evidence` |
| evidence provenance validity | fraction of cases where the lead was admitted on a proof page that was actually, really opened |
| cost / business, avg time / business | from the real per-call usage the tracker recorded |

**Sample-size guard:** below 10 graded cases, `precision`, `recall`, `falsePositiveRate` and
`falseNegativeRate` come back `null` with a `sampleSizeWarning` explaining why, rather than a
number that implies more confidence than a handful of cases can support. Confusion counts, the
insufficient-evidence rate, and cost/time figures are still reported at any sample size, since
those are raw counts or measured totals, not claimed rates. `null` always means "not available,"
never "measured as zero" — a genuine 0% rate is reported as `0`, distinctly.

The checked-in dataset has 7 cases — deliberately below the 10-case guard, so a first run of
`eval/run.js` on it will itself show the withheld-metrics message. That is working as intended:
this ships a validated format and a CLI runner, not a claim of measured accuracy. Growing past 10
real-reviewed cases is the next real milestone, not a target this file reaches on its own.

### Score consistency

With `--repeat N` (N ≥ 2), the same case's unified opportunity score (Phase 2) is computed N
times and `eval/lib.js`'s `scoreConsistency()` reports its mean/stdDev/min/max across those runs.
Without `--repeat`, this is reported as "unavailable" rather than guessed from one data point.

## Mode comparison

`--compare-modes` runs every case under Quick, Standard and Deep and prints/saves a side-by-side
table (verdict, cost, time, opportunity score) plus which cases got a *different* verdict
depending on mode. It never assumes Deep is "better" — it only reports what each mode actually
did; read the per-mode metrics yourself before drawing that conclusion, and expect it to need a
real-reviewed dataset (not just the 7 synthetic cases shipped here) before it means much.

## Regression tests (free, run in `npm test`)

- `tests/evalHunter.test.js` — pure logic only (`verdictFromTeardown`, `computeMetrics`,
  `scoreConsistency`, and dataset-shape validation). No Claude call, no network.
- `tests/huntOrchestrator.test.js` — exercises `server/huntOrchestrator.js` (the full-discovery
  sequencer used for mode comparison) against the scripted `FakeAnthropic`/`safeFetch` fixtures
  already used by `tests/hunter.test.js`: a full scout → teardown → judges → votes → final-check
  (including the swap-on-agreed-objection path) → score → draft run, deterministically, for $0.

Neither test file, nor anything else `npm test` runs, makes a real or paid AI call, or depends on
a live external site — exactly as required.

## Limitations

- **7 cases, all synthetic.** This validates the format and the runner, not real-world accuracy.
  No `synthetic: false` case exists yet; adding real, personally-reviewed ones is the natural next
  step before any number here is treated as a performance claim.
- **Grades admission, not ranking.** The framework checks whether Teardown correctly keeps or
  removes a single lead. It does not grade the 12-ballot voting/ranking step, the final
  stake-your-name check, or full multi-lead discovery, because there is no fixed ground truth for
  "which of today's live-web leads should have won" — see "What is actually being evaluated"
  above. `huntOrchestrator.test.js` proves that sequencing logic works correctly against scripted
  fixtures, but that is a behavioral/regression check, not a quality metric.
- **Dates are absolute, not relative.** `gym-stale-01` is written to be "more than 60 days old"
  as of when it was authored (late 2026); it will eventually need its dates bumped forward (or be
  rewritten with a relative offset) to keep testing the "stale" removal code rather than drifting
  into testing something else by accident.
- **Teardown reads at most ~1,800 characters per page** (same limit as production, see
  `CLAUDE.md`), so a case's `fetchedPages` text longer than that is truncated the same way a real
  fetch would be — write cases with that in mind.
- **Real evaluation runs cost money and hit the live web** for any future non-synthetic case.
  There is no caching or rate-limiting in `eval/run.js` beyond what `server/hunter.js` already
  does — don't loop it unattended.

## How this should gate future Hunter changes

Before changing a Teardown/judge/scoring prompt or removal-code rule in `server/hunter.js`, run
`node eval/run.js` on the current dataset first and save its `eval/out/*.json`, then run it again
after the change and diff the two: any case that flips verdict is a real behavior change to
explain, not just a side-effect to shrug off. This dataset is too small today to block a change on
a metric regression alone, but the same workflow is exactly how a future, larger, real-reviewed
dataset would be used that way.
