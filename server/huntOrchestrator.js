// Server-side, offline-safe sequencer over the REAL Client Hunter stages (server/hunter.js) — built
// for Phase 3's evaluation tool (scripts/eval-hunter.mjs) because the actual orchestration (the loop
// over scout rounds, judge/ballot aggregation, the final-check swap logic) lives only in
// src/hunter.js, which is browser-only ESM tightly coupled to the DOM (`document`, `crypto`, paint()
// calls throughout) and cannot run in Node. That coupling is a real architectural limitation — see
// docs/CLIENT_HUNTER_EVALUATION.md's "Limitations" section — and this file is the smallest seam
// that works around it: it calls `runHuntStage()` for every single stage (scout/teardown/judge/
// vote/final/ruling/score/draft) exactly as src/hunter.js does, so every prompt, schema, removal
// code, scoring formula and validation rule is the one real implementation. Only the mechanical
// sequencing glue below is new, and it deliberately mirrors src/hunter.js's pipeline()/runScouts()/
// runJudges()/runVotes()/runFinalChecks()/runScoring() step for step (see the comment on each
// function) so the two cannot silently drift into different behavior without it being obvious in
// a diff.
//
// Never touches Supabase: server/hunter.js's stage functions have no DB calls of their own, and the
// usage tracker here is created with `db: null`, so no row is written to `api_usage`, `leads` or
// `hunts` — nothing in this file can modify a production record. There is no HTTP layer here either
// (no api/hunt.js, no requireAuth, no rateLimit) to bypass: this calls the same business logic
// api/hunt.js calls, in-process, the way a trusted internal tool is expected to.
const { runHuntStage, SCOUTS, REMOVAL_CODES, extraRoundsFor, internals } = require('./hunter');
const { createTracker } = require('./usage');

const JUDGE_IDS = ['budget', 'fit', 'timing'];
// Mirrors src/hunter.js's VOTERS exactly: the 8 scouts + the Teardown critic + the 3 judges = 12.
const VOTERS = [
  ...SCOUTS.map((s) => ({ id: 'scout' + s.id, label: `Scout ${s.id} (${s.name})`, scoutId: s.id })),
  { id: 'teardown', label: 'the Teardown critic' },
  ...JUDGE_IDS.map((j) => ({ id: 'judge-' + j, label: `the ${j} judge` })),
];

const host = (u) => { try { return new URL(u).host.replace(/^www\./, ''); } catch { return u || ''; } };
const leadKey = (l) => { try { return host(l.link) + '|' + new URL(l.link).pathname.replace(/\/+$/, ''); } catch { return host(l.link); } };
const nameKey = (l) => (l.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const slim = (l) => ({ id: l.id, scoutId: l.scoutId, scout: l.scout, name: l.name, link: l.link, need: l.need, proof: l.proof, contact: l.contact, teardown: l.teardownNote || '', judgeNotes: l.judgeNotes || '' });

// Mirrors src/hunter.js's runScouts(): fires all 8 scouts in parallel, tolerates individual
// failures, de-duplicates within this batch and against everything already found this run.
async function runScoutsRound(brief, mode, round, state, lessons) {
  const avoid = state.leads.map((l) => l.name);
  const out = [];
  await Promise.all(SCOUTS.map(async (s) => {
    try {
      const d = await runHuntStage({ stage: 'scout', brief, scoutId: s.id, avoid, lessons, mode });
      (d.leads || []).forEach((l) => out.push({ ...l, id: `r${round}-${l.id}` }));
    } catch (err) {
      state.notes.push(`Scout ${s.id} failed (${err.message})`);
    }
  }));
  const seenLink = new Set(state.leads.map(leadKey)), seenName = new Set(state.leads.map(nameKey));
  const unique = [];
  for (const l of out) {
    const lk = leadKey(l), nk = nameKey(l);
    if (seenLink.has(lk) || seenName.has(nk)) { state.removed.push({ lead: l, code: 'duplicate', reason: 'Found by more than one scout.' }); continue; }
    seenLink.add(lk); seenName.add(nk); unique.push(l);
  }
  return unique;
}

// Mirrors src/hunter.js's runTeardown(): batches of 8, keeps survivors, logs removals.
async function runTeardownRound(brief, mode, leads, state) {
  const chunks = []; for (let i = 0; i < leads.length; i += 8) chunks.push(leads.slice(i, i + 8));
  for (const chunk of chunks) {
    try {
      const d = await runHuntStage({ stage: 'teardown', brief, leads: chunk.map(slim), mode });
      const byId = new Map((d.verdicts || []).map((v) => [v.id, v]));
      chunk.forEach((l) => {
        const v = byId.get(l.id);
        if (v && v.keep) state.survivors.push({ ...l, teardownNote: v.reason || '' });
        else state.removed.push({ lead: l, code: (v && v.code) || 'unverifiable', reason: (v && v.reason) || 'No verdict returned.' });
      });
    } catch (err) {
      chunk.forEach((l) => state.removed.push({ lead: l, code: 'unverifiable', reason: 'Teardown batch failed: ' + err.message }));
    }
  }
}

function lessonsFrom(state) {
  const counts = {}; state.removed.forEach((x) => { counts[x.code] = (counts[x.code] || 0) + 1; });
  const [code, n] = Object.entries(counts).sort((a, b) => b[1] - a[1])[0] || [];
  return code ? `${n} of ${state.removed.length} removed leads: ${REMOVAL_CODES[code] || code}.` : '';
}

// Mirrors src/hunter.js's runJudges(): one call per judge, aggregates onto each survivor.
async function runJudges(brief, mode, state) {
  const leads = state.survivors.map(slim);
  state.survivors.forEach((l) => { l.scores = {}; l.why = {}; });
  for (const judge of JUDGE_IDS) {
    try {
      const d = await runHuntStage({ stage: 'judge', brief, leads, judge, mode });
      (d.scores || []).forEach((s) => { const l = state.survivors.find((x) => x.id === s.id); if (l) { l.scores[judge] = s.score; l.why[judge] = s.why; } });
    } catch (err) {
      state.notes.push(`The ${judge} judge failed (${err.message})`);
    }
  }
  state.survivors.forEach((l) => {
    const v = Object.values(l.scores); l.total = v.reduce((a, b) => a + b, 0); l.avg = v.length ? l.total / v.length : 0;
    l.judgeNotes = JUDGE_IDS.filter((j) => l.scores[j] != null).map((j) => `${j} ${l.scores[j]}/10 (${l.why[j]})`).join('; ');
  });
}

// Mirrors src/hunter.js's runVotes(): one ballot per voter, tallies 3/2/1 points server-answers-only
// (the per-ballot ranking itself, including the own-lead demotion, is computed by voteStage; this
// loop only sums the points the server already returned — no new judgment is made here).
async function runVotes(brief, mode, state) {
  const pack = state.survivors.map(slim);
  const points = {}; state.survivors.forEach((l) => { points[l.id] = { id: l.id, points: 0, firsts: 0 }; });
  for (const voter of VOTERS) {
    try {
      const d = await runHuntStage({ stage: 'vote', brief, leads: pack, voter, mode });
      (d.ranking || []).forEach((id, i) => { if (points[id]) { points[id].points += 3 - i; if (i === 0) points[id].firsts++; } });
    } catch (err) {
      state.notes.push(`${voter.label} could not vote (${err.message})`);
    }
  }
  state.tally = Object.values(points).sort((a, b) => b.points - a.points || b.firsts - a.firsts || ((state.survivors.find((x) => x.id === b.id) || {}).total || 0) - ((state.survivors.find((x) => x.id === a.id) || {}).total || 0));
}

// Mirrors src/hunter.js's runFinalChecks(): up to 3 rounds, swapping any lead the Teardown agrees is weak.
async function runFinalChecks(brief, mode, state) {
  const leadOf = (id) => state.survivors.find((x) => x.id === id);
  let top = state.tally.slice(0, 3).map((t) => t.id);
  const tried = new Set(top);
  let lastRound = null;
  for (let round = 1; round <= 3; round++) {
    const pack = top.map((id) => slim(leadOf(id)));
    const answers = [];
    for (const voter of VOTERS) {
      try { answers.push({ ...(await runHuntStage({ stage: 'final', brief, leads: pack, voter, mode })), label: voter.label }); }
      catch (err) { state.notes.push(`${voter.label} could not answer the final check (${err.message})`); }
    }
    const noes = answers.filter((a) => a.answer === 'no');
    lastRound = { round, top: [...top], responded: answers.length, noes };
    if (!noes.length) break;
    const objections = noes.filter((n) => n.leadId).map((n) => ({ leadId: n.leadId, reason: n.reason }));
    let rulings = [];
    if (objections.length) {
      try { rulings = (await runHuntStage({ stage: 'ruling', brief, leads: pack, objections, mode })).rulings || []; }
      catch (err) { state.notes.push('The Teardown could not rule on the objections (' + err.message + ')'); }
    }
    lastRound.rulings = rulings;
    const agreed = rulings.filter((x) => x.agree).map((x) => x.leadId);
    if (!agreed.length || round === 3) break;
    top = top.filter((id) => !agreed.includes(id));
    for (const t of state.tally) { if (top.length >= 3) break; if (!tried.has(t.id)) { top.push(t.id); tried.add(t.id); } }
    if (!top.length) break;
  }
  state.top = top.map((id) => {
    const l = leadOf(id), t = state.tally.find((x) => x.id === id) || { points: 0 };
    const against = lastRound ? lastRound.noes.filter((n) => !n.leadId || n.leadId === id).length : 0;
    return { ...l, points: t.points, yes: lastRound ? lastRound.responded - against : 0, of: lastRound ? lastRound.responded : 0 };
  });
  state.disagreement = lastRound ? lastRound.noes.map((n) => ({ ...n, leadId: n.leadId, leadName: (leadOf(n.leadId) || {}).name || 'the picks overall', ruling: ((lastRound.rulings || []).find((x) => x.leadId === n.leadId) || {}).why || '' })) : [];
}

// Mirrors src/hunter.js's runScoring(): the unified opportunity score for the finalists (no AI call).
async function runScoring(mode, state) {
  if (!state.top.length) return;
  const disputed = new Set(state.disagreement.map((d) => d.leadId).filter(Boolean));
  const payload = state.top.map((l) => ({ id: l.id, need: l.need, proof: l.proof, scores: l.scores || {}, disputed: disputed.has(l.id) }));
  try {
    const d = await runHuntStage({ stage: 'score', leads: payload, mode });
    (d.scores || []).forEach((s) => { const l = state.top.find((x) => x.id === s.id); if (l) l.opportunity = s; });
  } catch (err) {
    state.notes.push('Could not compute the opportunity score (' + err.message + ')');
  }
}

// Mirrors src/hunter.js's runDrafts(): drafts the first message for each finalist. draftStage()
// already retries internally on an over-length message, so there is nothing to duplicate here.
async function runDrafts(brief, mode, state) {
  try {
    const d = await runHuntStage({ stage: 'draft', brief, leads: state.top.map(slim), mode });
    (d.drafts || []).forEach((x) => { state.drafts[x.id] = { message: x.message, words: x.words }; });
  } catch (err) {
    state.draftError = err.message;
  }
}

// Runs one full hunt for `brief` under `mode` ('quick' | 'standard' | 'deep'), end to end, and
// returns the same shape of result Phase 2's scoring and the UI both already understand. Never
// writes to Supabase (see the file header); every Claude call still goes through the real
// ANTHROPIC_API_KEY and is still billed — this is what makes the usage/cost numbers real.
async function runHunt({ brief, mode = 'standard', runId } = {}) {
  const t0 = Date.now();
  const tracker = createTracker({ token: null, route: 'eval', stage: null, runId: runId || null, db: null });
  const state = { leads: [], survivors: [], removed: [], notes: [], tally: [], top: [], drafts: {}, disagreement: [], outcome: 'none' };
  await tracker.run(async () => {
    let lessons = '';
    const maxExtra = extraRoundsFor(mode);
    for (let round = 0; round <= maxExtra; round++) {
      const found = await runScoutsRound(brief, mode, round, state, lessons);
      state.leads.push(...found);
      if (found.length) await runTeardownRound(brief, mode, found, state);
      if (state.survivors.length >= 3) break;
      lessons = lessonsFrom(state);
    }
    if (!state.survivors.length) { state.outcome = 'none'; return; }
    if (state.survivors.length < 3) state.notes.push(`Only ${state.survivors.length} lead${state.survivors.length === 1 ? '' : 's'} survived the Teardown after the extra rounds.`);
    if (state.survivors.length > 25) { state.notes.push(`${state.survivors.length} leads survived — scored the first 25.`); state.survivors = state.survivors.slice(0, 25); }
    await runJudges(brief, mode, state);
    await runVotes(brief, mode, state);
    await runFinalChecks(brief, mode, state);
    await runScoring(mode, state);
    await runDrafts(brief, mode, state);
    state.outcome = state.top.length ? 'found' : 'none';
  });
  return { ...state, mode, usage: tracker.totals, durationMs: Date.now() - t0 };
}

module.exports = { runHunt, internals: { ...internals, leadKey, nameKey, slim, VOTERS, JUDGE_IDS } };
