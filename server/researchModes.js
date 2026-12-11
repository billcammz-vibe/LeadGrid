// Research modes (quick / standard / deep): a user-facing speed-vs-cost-vs-depth knob for the
// Client Hunter pipeline. A mode never names a model directly — it only picks between the two
// tiers server/config.js already resolves (strongModel/cheapModel), so HUNTER_MODEL and
// HUNTER_CHEAP_MODEL (and their fallbacks) keep working exactly as before in every mode.
//
// Modes never change WHICH or HOW MANY stages run (8 scouts, 3 judges, 12 ballots, the Teardown's
// provenance/verification checks, the final confidence check) — only which model tier each stage
// uses, and how many extra scout rounds a thin survivor pool is allowed to trigger. Evidence
// integrity and verification are identical in every mode.
const MODES = ['quick', 'standard', 'deep'];
const DEFAULT_MODE = 'standard';

// Unknown/missing input safely falls back to the default rather than rejecting the request — a
// hunt already in flight must never fail outright because of a stray or stale mode value.
function resolveMode(raw) {
  const m = String(raw == null ? '' : raw).trim().toLowerCase();
  return MODES.includes(m) ? m : DEFAULT_MODE;
}

// Which tier ('strong' | 'cheap') each stage uses per mode. `standard` is exactly today's
// long-standing behavior (scout/ruling/draft on the strong model, the high-volume checks on the
// cheap one) so existing users and existing API callers that omit `mode` see no change at all.
const STAGE_TIER = {
  quick: { scout: 'cheap', teardown: 'cheap', judge: 'cheap', vote: 'cheap', final: 'cheap', ruling: 'cheap', draft: 'cheap' },
  standard: { scout: 'strong', teardown: 'cheap', judge: 'cheap', vote: 'cheap', final: 'cheap', ruling: 'strong', draft: 'strong' },
  deep: { scout: 'strong', teardown: 'strong', judge: 'strong', vote: 'strong', final: 'strong', ruling: 'strong', draft: 'strong' },
};

// Extra scout rounds allowed when fewer than 3 leads survive the Teardown (see src/hunter.js's
// pipeline()). Re-running all 8 scouts is the single most expensive retry in the pipeline, so
// Quick skips it; Standard and Deep keep today's existing cap of 2 extra rounds unchanged.
const EXTRA_ROUNDS = { quick: 0, standard: 2, deep: 2 };

function tierFor(mode, stage) {
  const stages = STAGE_TIER[mode] || STAGE_TIER[DEFAULT_MODE];
  return stages[stage] || 'strong';
}

function extraRoundsFor(mode) {
  return mode in EXTRA_ROUNDS ? EXTRA_ROUNDS[mode] : EXTRA_ROUNDS[DEFAULT_MODE];
}

module.exports = { MODES, DEFAULT_MODE, resolveMode, tierFor, extraRoundsFor };
