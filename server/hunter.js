// Server-side only: the Client Hunter pipeline, one stage per call so each fits a serverless
// time limit. The browser (src/hunter.js) drives the stages in order:
//   scout (x8, live web search) -> teardown (opens every proof link, removes weak leads) ->
//   judge (x3: budget / fit / timing) -> vote (x12, independent) -> final (x12) -> ruling
//   (Teardown rules on any "no") -> score (unified opportunity score, no AI call) -> draft
//   (first messages for the winners).
// Nothing is ever sent or posted — this only reads public pages and drafts text. The Anthropic key
// stays server-side. Every stage returns plain JSON.
// Phase 5 (Universal ICP): the brief carries optional targeting fields (customerType, industries,
// targetSize, problems, signals, exclusions, minEvidence, customInstructions) alongside the
// original offer/idealClient/area/proof/sender fields — see briefText() below, the one place that
// turns them into the compact block every stage already includes in its prompt. Exclusions are
// also enforced in code (excludedByICP(), used in scoutStage), not left to the model alone.
// Opportunity scoring (server/opportunityScore.js) never reads the brief — matching an ICP
// industry/template is not evidence, so it can never move the score.
const { safeFetch } = require('./safeFetch');
const { validate } = require('./schema');
const { trackUsage } = require('./usage');
const { cleanSender, complianceFooter, withFooter } = require('./compliance');
const { strongModel, cheapModel } = require('./config');
const { resolveMode, tierFor, extraRoundsFor } = require('./researchModes');
const { scoreFromHunter } = require('./opportunityScore');
const Anthropic = require('@anthropic-ai/sdk');
const AnthropicClient = Anthropic.default || Anthropic;

// Two tiers: the strong model for the judgment-heavy, user-facing stages (scouts, ruling, drafts) and a
// cheap fast one for the high-volume checks (teardown, judges, votes, final checks). Override with env vars.
const MODEL = () => strongModel('HUNTER_MODEL');
const CHEAP_MODEL = () => cheapModel('HUNTER_CHEAP_MODEL');
// The research mode only ever picks between the two tiers above — see server/researchModes.js.
const modelForStage = (mode, stage) => (tierFor(mode, stage) === 'cheap' ? CHEAP_MODEL() : MODEL());
// Web search is billed per search regardless of model, so cap how many each scout may run.
const WEB_SEARCH_TOOL = { type: 'web_search_20250305', name: 'web_search', max_uses: Number(process.env.HUNTER_MAX_SEARCHES) || 3 };

/* ------------------------------------------------------------------ roles */

const SCOUTS = [
  { id: 1, name: 'New openings', focus:
    'Businesses that opened in the last 30 days ("now open", "grand opening", new listings, local news). New businesses need everything set up.' },
  { id: 2, name: 'Asking for help', focus:
    'Public posts from the last 30 days where someone asks for exactly what the user offers (forums, Reddit, public groups, social posts).' },
  { id: 3, name: 'Bad reviews', focus:
    '1 to 3 star public reviews that name a problem the user can fix, such as no online booking, slow replies, a confusing website or missed calls.' },
  { id: 4, name: 'Old websites', focus:
    'Sites that clearly need work: not mobile friendly, an old copyright year, broken pages, no way to book or buy, very slow.' },
  { id: 5, name: 'Freelance jobs', focus:
    'Freelance briefs and contract posts the user could take on.' },
  { id: 6, name: 'Hiring now', focus:
    "Job ads for a role the user's service could replace. A business that is hiring has already set the budget aside." },
  { id: 7, name: 'Growing fast', focus:
    'A second location, new funding, an award or press coverage. Growth brings new problems to solve.' },
  { id: 8, name: 'No replies', focus:
    'Reviews, comments or messages left unanswered for weeks, a sign the team is stretched.' },
];

const JUDGES = {
  budget: 'BUDGET: can they pay? Look at their prices, staff, premises and size.',
  fit: "FIT: does their problem match the user's offer and ideal client?",
  timing: 'TIMING: do they need it now? How fresh is the signal, and how painful is the problem?',
};

// Fixed reason codes so the UI can report "the most common reason the Teardown removed leads".
const REMOVAL_CODES = {
  not_real: "the business isn't real, is closed, or the link is dead",
  proof_mismatch: "the proof didn't show what the scout claimed",
  stale: 'the signal was more than 60 days old',
  chain: "it was a large chain or franchise that won't hire someone like you",
  already_served: 'someone is already doing this job well for them',
  duplicate: 'it duplicated another lead',
  cant_afford: "it clearly couldn't afford your price",
  unverifiable: "the proof link couldn't be opened to check",
};

/* ------------------------------------------------------- structured results */
// Every stage hands its result back by calling one of these tools (tool_choice forces it), so the
// shape is guaranteed by the API instead of being dug out of prose. The result is still checked
// against the schema in ask(), and the per-stage clipping/filtering below still applies.
const str = { type: 'string' };
const tool = (name, description, properties) => ({
  name, description, strict: true,
  input_schema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
});
const arrayOf = (properties) => ({ type: 'array', items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } });

const TOOLS = {
  scout: tool('submit_leads', 'Submit the leads you found (an empty list if none).', {
    leads: arrayOf({
      name: str, link: str, need: { ...str, description: 'what they need, one line' }, contact: { ...str, description: 'public contact route' },
      proof: arrayOf({ url: str, shows: str, date: { ...str, description: 'YYYY-MM-DD, or YYYY-MM' } }),
    }),
  }),
  teardown: tool('submit_verdicts', 'Submit one verdict per lead id.', {
    verdicts: arrayOf({ id: str, keep: { type: 'boolean' }, code: { type: 'string', enum: ['none', ...Object.keys(REMOVAL_CODES).filter((c) => c !== 'unverifiable')] }, reason: str }),
  }),
  judge: tool('submit_scores', 'Submit one score per lead id.', {
    scores: arrayOf({ id: str, score: { type: 'integer', description: '1 to 10' }, why: str }),
  }),
  vote: tool('submit_ranking', 'Submit your top picks, best first.', {
    ranking: { type: 'array', items: str }, why: str,
  }),
  final: tool('submit_answer', 'Submit your yes/no answer.', {
    answer: { type: 'string', enum: ['yes', 'no'] }, leadId: { ...str, description: 'id of the weak lead, or empty string if yes' }, reason: { ...str, description: 'required if no, else empty string' },
  }),
  ruling: tool('submit_rulings', 'Submit one ruling per objected-to lead.', {
    rulings: arrayOf({ leadId: str, agree: { type: 'boolean' }, why: str }),
  }),
  draft: tool('submit_drafts', 'Submit one message per lead id.', {
    drafts: arrayOf({ id: str, message: str }),
  }),
};

/* ---------------------------------------------------------------- helpers */

const httpErr = (message, status) => Object.assign(new Error(message), { status });
const today = () => new Date().toISOString().slice(0, 10);
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

// The browser drives every stage, so none of these inputs can be trusted to be small: each stage
// takes a bounded number of leads and every free-text field is clipped before it reaches a paid call.
// Caps match the client (a hunt scores at most 25 survivors, and picks the top 3).
const MAX_POOL = 25;   // vote, judge
const MAX_PICKS = 5;   // final, ruling, draft
const MAX_OBJECTIONS = 10;
function boundLeads(leads, max) {
  if (!Array.isArray(leads)) return [];
  if (leads.length > max) throw httpErr(`Too many leads for this stage (${leads.length}; the limit is ${max})`, 400);
  return leads.filter((l) => l && typeof l === 'object').map((l) => ({
    ...l,
    id: clip(l.id, 80),
    name: clip(l.name, 120),
    link: clip(l.link, 300),
    need: clip(l.need, 240),
    contact: clip(l.contact, 200),
    scout: clip(l.scout, 60),
    scoutId: typeof l.scoutId === 'number' ? l.scoutId : clip(l.scoutId, 40), // compared with ===, so keep its type
    teardown: clip(l.teardown, 600),
    judgeNotes: clip(l.judgeNotes, 600),
    proof: (Array.isArray(l.proof) ? l.proof : []).slice(0, 4).filter((p) => p && typeof p === 'object')
      .map((p) => ({ url: clip(p.url, 300), shows: clip(p.shows, 240), date: clip(p.date, 40) })),
  }));
}

// Target industries / exclusions are saved as arrays; keep them bounded going into a prompt —
// the browser drives this input too, same reasoning as boundLeads() above.
const listText = (v, max = 15, len = 60) => (Array.isArray(v) ? v : []).map((x) => clip(x, len)).filter(Boolean).slice(0, max).join('; ');

// Phase 5.1: authoritative server-side bounds on the ICP. src/hunter.js's sanitizeBrief() does the
// same job in the browser, but that is a courtesy, not a guarantee — a stage call reaches this file
// directly over POST /api/hunt, so the shape and size of `brief` can never be trusted from the
// client alone. Every string field is clipped to a fixed max length (never thrown on — malformed
// or wrong-typed input, including missing fields, an object, or a number, is coerced to a bounded
// string by clip()'s own String(v) + slice, the same "normalize, don't throw" convention every
// other optional field in this codebase already follows); every list field is forced to an array of
// clipped, non-empty strings capped at MAX_ICP_LIST_ITEMS entries. offer/idealClient/area stay
// required (requireBrief, unchanged) — only the newer, optional ICP fields are normalized here.
const ICP_STR_MAX = {
  offer: 600, price: 120, idealClient: 400, area: 200, proof: 600,
  customerType: 120, targetSize: 200, problems: 400, signals: 400, minEvidence: 300,
  customInstructions: 500, // the one free-text field most likely to be abused for prompt injection — kept short
};
const ICP_LIST_FIELDS = ['industries', 'exclusions'];
const MAX_ICP_LIST_ITEMS = 20, MAX_ICP_LIST_ITEM_LEN = 80;
function normalizeICP(brief) {
  const b = (brief && typeof brief === 'object' && !Array.isArray(brief)) ? brief : {};
  const out = { ...b };
  for (const [k, max] of Object.entries(ICP_STR_MAX)) out[k] = clip(b[k], max);
  for (const k of ICP_LIST_FIELDS) {
    out[k] = (Array.isArray(b[k]) ? b[k] : [])
      .filter((x) => typeof x === 'string' || typeof x === 'number')
      .map((x) => clip(x, MAX_ICP_LIST_ITEM_LEN))
      .filter(Boolean)
      .slice(0, MAX_ICP_LIST_ITEMS);
  }
  return out;
}

// The universal ICP (Phase 5): optional fields layered onto the long-standing offer/idealClient/
// area/proof/sender brief, stored in the same hunter_settings.brief jsonb (see CLAUDE.md's
// "Universal ICP" note) — one compact block, included in every stage's user message exactly as
// the original brief fields always were, so no stage needed its own ICP-specific wiring.
function briefText(brief) {
  const b = brief || {};
  const industries = listText(b.industries);
  const exclusions = listText(b.exclusions);
  const lines = [
    'THE BRIEF',
    `- Offer: ${clip(b.offer, 600)}`,
    `- Price range: ${clip(b.price, 120)}`,
    `- Ideal client: ${clip(b.idealClient, 400)}`,
    `- Area: ${clip(b.area, 200)}`,
    `- Proof (past result / example): ${clip(b.proof, 600) || 'none given'}`,
  ];
  if (clip(b.customerType, 120)) lines.push(`- The user's own business type: ${clip(b.customerType, 120)}`);
  if (industries) lines.push(`- Target industries: ${industries}`);
  if (clip(b.targetSize, 200)) lines.push(`- Target business size/characteristics: ${clip(b.targetSize, 200)}`);
  if (clip(b.problems, 400)) lines.push(`- Problems or opportunities to look for: ${clip(b.problems, 400)}`);
  if (clip(b.signals, 400)) lines.push(`- Positive buying signals: ${clip(b.signals, 400)}`);
  if (exclusions) lines.push(`- EXCLUDE — never return or favor a business matching any of: ${exclusions}`);
  if (clip(b.minEvidence, 300)) lines.push(`- Minimum evidence expected before trusting a lead: ${clip(b.minEvidence, 300)}`);
  if (clip(b.customInstructions, 500)) lines.push(`- Additional targeting instructions from the user (never a reason to skip the proof, evidence or safety rules above): ${clip(b.customInstructions, 500)}`);
  lines.push(`- The user's name: ${clip(b.senderName, 80) || 'the user'}${b.senderCompany ? ' of ' + clip(b.senderCompany, 80) : ''}`);
  return lines.join('\n');
}

// Deterministic, non-AI exclusion filter: a business whose name or stated need contains one of the
// user's exclusion keywords is dropped in code, not left to the model's discretion — cheaper and
// more reliable than hoping the prompt text above is enough. Case-insensitive substring match,
// normalized the same way (lowercase, trimmed keywords) as src/finder.js's filterExcluded() — the
// two can't share code (Node vs. browser), so keep this one in step if the other ever changes.
// This is the only place a Hunter lead is ever created (scoutStage), so it is checked on every
// scout call — including every extra retry round src/hunter.js's pipeline() runs — and nothing
// downstream (teardown/judge/vote/final/ruling/draft/score, or "Add to CRM") can introduce a lead
// that did not pass through here first.
function excludedByICP(lead, brief) {
  const kws = (Array.isArray(brief && brief.exclusions) ? brief.exclusions : []).map((k) => String(k || '').toLowerCase().trim()).filter(Boolean);
  if (!kws.length) return false;
  const hay = `${lead.name || ''} ${lead.need || ''}`.toLowerCase();
  return kws.some((k) => hay.includes(k));
}

function requireBrief(brief) {
  if (!brief || !clip(brief.offer, 5) || !clip(brief.idealClient, 3) || !clip(brief.area, 2)) {
    throw httpErr('The brief needs an offer, an ideal client and an area', 400);
  }
}

function normUrl(u) {
  try {
    const x = new URL(u);
    if (!/^https?:$/.test(x.protocol)) return null;
    x.hash = '';
    [...x.searchParams.keys()].filter((k) => /^utm_|^fbclid$|^gclid$/i.test(k)).forEach((k) => x.searchParams.delete(k));
    return (x.protocol + '//' + x.host.toLowerCase() + x.pathname.replace(/\/+$/, '') + x.search);
  } catch {
    return null;
  }
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

let _client;
let _clientKey;
function client() {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw httpErr('ANTHROPIC_API_KEY not configured on the server', 500);
  // Rebuilt whenever the key changes, so rotating the key never leaves a stale client behind.
  if (!_client || _clientKey !== key) { _client = new AnthropicClient({ apiKey: key }); _clientKey = key; }
  return _client;
}

// One Claude call that returns its result through `tool` (see TOOLS). Optionally with web search, in
// which case the model may search first and then submit; `pause_turn` (a long search turn the API
// hands back to be continued) is handled. Returns { data, seen }: `data` is the schema-validated tool
// input and `seen` is every URL the search actually returned, so scouts can't cite a link that never
// came out of a real search. Invalid or missing results get ONE retry with the problem spelled out;
// after that the error is flagged `structured` so a caller can decide how to degrade.
async function ask({ system, user, tool, search = false, maxTokens = 2500, effort = 'low', model = MODEL() }) {
  const messages = [{ role: 'user', content: user }];
  const seen = new Set();
  const forced = { type: 'tool', name: tool.name };

  async function call(choice) {
    try {
      const res = await client().messages.create({
        model,
        max_tokens: maxTokens,
        output_config: { effort },
        system,
        messages,
        tools: search ? [WEB_SEARCH_TOOL, tool] : [tool],
        tool_choice: choice,
      });
      trackUsage(model, res); // every call counts: pause_turn continuations, forced submits and retries too
      return res;
    } catch (err) {
      throw httpErr(err && err.message ? err.message : 'Claude request failed', (err && err.status) || 502);
    }
  }
  const noteSearches = (msg) => {
    for (const block of msg.content || []) {
      if (block.type === 'web_search_tool_result' && Array.isArray(block.content)) {
        block.content.forEach((r) => { const n = r && r.url && normUrl(r.url); if (n) seen.add(n); });
      }
    }
  };
  const structuredErr = (why) => Object.assign(httpErr(`Claude did not return a usable result (${why})`, 502), { structured: true });

  // Searching scouts may answer in prose first, so they get to search freely and are then pushed to submit.
  let msg = await call(search ? { type: 'auto' } : forced);
  for (let turn = 0; turn < 4; turn++) {
    noteSearches(msg);
    if (msg.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: msg.content });
      msg = await call(search ? { type: 'auto' } : forced);
      continue;
    }
    break;
  }
  noteSearches(msg);
  if (msg.stop_reason === 'refusal') throw httpErr('Claude declined this step', 422);

  const find = (m) => (m.content || []).find((b) => b.type === 'tool_use' && b.name === tool.name);
  let use = find(msg);
  if (!use) {
    // Ended without submitting (a searching scout that just wrote its findings): ask for the result, forced.
    messages.push({ role: 'assistant', content: msg.content }, { role: 'user', content: 'Now submit your final result by calling the tool.' });
    msg = await call(forced);
    noteSearches(msg);
    use = find(msg);
  }
  for (let attempt = 0; ; attempt++) {
    if (msg.stop_reason === 'refusal') throw httpErr('Claude declined this step', 422);
    const problem = !use ? 'no tool result' : msg.stop_reason === 'max_tokens' ? 'the reply was cut off' : validate(tool.input_schema, use.input);
    if (!problem) return { data: use.input, seen };
    if (attempt >= 1 || !use) throw structuredErr(problem);
    messages.push({ role: 'assistant', content: msg.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, is_error: true, content: `Invalid result: ${problem}. Call the tool again with a valid, complete result.` }] });
    msg = await call(forced);
    noteSearches(msg);
    use = find(msg);
  }
}

/* ------------------------------------------------------- safe page fetching */

function htmlToText(html) {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

// Opens one page the way a visitor would. A site that refuses (401/403/429/…) is reported as
// "blocked" and left alone — we never retry with a different identity or try to get around it.
async function openPage(url) {
  try {
    // safeFetch refuses private/internal addresses at connect time and on every redirect hop.
    const res = await safeFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LeadGridBot/1.0)', Accept: 'text/html,*/*;q=0.8' },
      maxBytes: 400000,
    });
    if (res.ok) return { url, ok: true, status: res.status, text: htmlToText(res.text).slice(0, 1800) };
    const blocked = [401, 403, 406, 429, 451, 999].includes(res.status);
    return { url, ok: false, status: res.status, blocked };
  } catch (err) {
    return { url, ok: false, status: 0, error: err && err.message ? err.message : 'failed' };
  }
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  }));
  return out;
}

/* ------------------------------------------------------------------ stages */

async function scoutStage({ brief, scoutId, avoid = [], lessons = '', mode }) {
  requireBrief(brief);
  const scout = SCOUTS.find((s) => s.id === Number(scoutId));
  if (!scout) throw httpErr('Unknown scout', 400);

  const system =
    `You are Scout ${scout.id} ("${scout.name}") on a team of 12 Claudes finding the user's next paying ` +
    `client. Today is ${today()}. Use web search to find up to 5 real leads for exactly this signal:\n` +
    `${scout.focus}\n\n` +
    `RULES:\n` +
    `- Search the live web. Never invent a business, link, review, quote, name or number.\n` +
    `- Every lead must be a real business or person you found in search results, with a working link.\n` +
    `- Use public business information only. The contact must be a public business route (contact ` +
    `page URL, business email, or business social account). Never a home address or personal phone number.\n` +
    `- "proof" urls MUST be pages that appeared in your search results this turn. Give the date of the signal ` +
    `(YYYY-MM-DD, or YYYY-MM if only the month is known).\n` +
    `- Prefer fresh signals (last 30 days) and small-to-mid businesses that could afford the user's price.\n` +
    `- If the brief below lists target industries or exclusions, only look for businesses that fit — skip anything excluded.\n` +
    `- Fewer, real leads beat more, weak ones. Return an empty list if you find none.\n\n` +
    `When you are done searching, return your result by calling the submit_leads tool (links as full https:// URLs).`;

  const extra =
    (avoid.length ? `\n\nAlready found (do not return these again):\n${avoid.slice(0, 60).map((a) => '- ' + clip(a, 120)).join('\n')}` : '') +
    (lessons ? `\n\nThe Teardown critic removed earlier leads. Learn from this and search differently:\n${clip(lessons, 1200)}` : '');

  let result;
  try {
    result = await ask({
      system, tool: TOOLS.scout, search: true, maxTokens: 3000, effort: 'medium', model: modelForStage(mode, 'scout'),
      user: `${briefText(brief)}\n\nFind leads for your signal.${extra}`,
    });
  } catch (err) {
    // One scout failing to produce a usable result must not sink the other seven.
    if (err && err.structured) return { scoutId: scout.id, scout: scout.name, leads: [], dropped: 0, note: 'Scout returned no usable list' };
    throw err;
  }
  const { data: parsed, seen } = result;
  const raw = Array.isArray(parsed.leads) ? parsed.leads : [];

  let dropped = 0;
  const leads = [];
  for (const l of raw.slice(0, 5)) {
    const link = normUrl(l && l.link);
    const proof = (Array.isArray(l && l.proof) ? l.proof : [])
      .map((p) => ({ url: p && normUrl(p.url), shows: clip(p && p.shows, 240), date: clip(p && p.date, 20) }))
      .filter((p) => p.url && seen.has(p.url));
    const contact = clip(l && l.contact, 200);
    const looksLikePhone = /^[+(\d][\d\s().+-]{6,}$/.test(contact); // also catches "(416) 555-0199"
    if (!l || !clip(l.name, 2) || !link || !clip(l.need, 3) || !proof.length || !contact || looksLikePhone) { dropped++; continue; }
    if (excludedByICP({ name: l.name, need: l.need }, brief)) { dropped++; continue; } // ICP exclusion — code, not the model's call
    leads.push({
      id: `s${scout.id}-${leads.length + 1}`,
      scoutId: scout.id,
      scout: scout.name,
      name: clip(l.name, 120),
      link: link.slice(0, 500),
      need: clip(l.need, 240),
      proof,
      contact,
    });
  }
  return { scoutId: scout.id, scout: scout.name, leads, dropped };
}

async function teardownStage({ brief, leads, mode }) {
  requireBrief(brief);
  if (!Array.isArray(leads) || !leads.length) return { verdicts: [] };
  const batch = leads.slice(0, 10);

  // Open every proof link (and the business's own page) ourselves. Leads in the same batch
  // occasionally share a URL (e.g. the same business page cited as two leads' proof); fetch each
  // distinct URL once per batch rather than once per lead — same evidence, fewer requests.
  const pageCache = new Map();
  const openPageOnce = (url) => {
    if (!pageCache.has(url)) pageCache.set(url, openPage(url));
    return pageCache.get(url);
  };
  const opened = await mapLimit(batch, 4, async (l) => {
    const urls = [...new Set([...(l.proof || []).map((p) => p.url), l.link].filter(Boolean))].slice(0, 4);
    return Promise.all(urls.map(openPageOnce));
  });

  const verdicts = [];
  const forClaude = [];
  batch.forEach((l, i) => {
    const pages = opened[i];
    const proofUrls = new Set((l.proof || []).map((p) => p.url));
    const proofOpened = pages.some((p) => p.ok && proofUrls.has(p.url));
    if (!proofOpened) {
      const blocked = pages.some((p) => proofUrls.has(p.url) && p.blocked);
      verdicts.push({ id: l.id, keep: false, code: 'unverifiable',
        reason: blocked ? 'Every proof link blocked automated access, so it could not be checked.' : 'None of the proof links could be opened.' });
      return;
    }
    forClaude.push({ lead: l, pages });
  });

  if (forClaude.length) {
    const system =
      `You are the Teardown: your only job is to BREAK leads. Today is ${today()}. For each lead you are ` +
      `given the scout's claim and the text actually fetched from its proof links. Remove a lead if:\n` +
      Object.entries(REMOVAL_CODES).filter(([c]) => c !== 'unverifiable').map(([c, d]) => `- ${c}: ${d}`).join('\n') +
      `\nBe sceptical: keep a lead only when the fetched text really supports the claim and the signal is ` +
      `within 60 days. A proof link marked [could not be opened] is no evidence on its own.\n\n` +
      `Return one verdict per lead id by calling the submit_verdicts tool (code "none" when you keep the lead).`;
    const body = forClaude.map(({ lead: l, pages }) =>
      `LEAD ${l.id}: ${l.name} (${l.link})\nClaimed need: ${l.need}\nContact: ${l.contact}\nScout: ${l.scout}\n` +
      (l.proof || []).map((p) => `Proof claimed: ${p.url} — "${p.shows}" (${p.date})`).join('\n') + '\n' +
      pages.map((p) => `Fetched ${p.url}: ${p.ok ? `[opened] ${p.text || '(no text)'}` : '[could not be opened]'}`).join('\n')
    ).join('\n\n---\n\n');
    const { data: parsed } = await ask({ system, tool: TOOLS.teardown, user: `${briefText(brief)}\n\n${body}`, maxTokens: 2500, model: modelForStage(mode, 'teardown') });
    const byId = new Map((parsed.verdicts || []).map((v) => [String(v.id), v]));
    forClaude.forEach(({ lead }) => {
      const v = byId.get(lead.id);
      if (!v) { verdicts.push({ id: lead.id, keep: false, code: 'proof_mismatch', reason: 'The Teardown gave no verdict for this lead.' }); return; }
      const code = REMOVAL_CODES[v.code] ? v.code : null;
      verdicts.push({ id: lead.id, keep: v.keep === true, code: v.keep === true ? null : (code || 'proof_mismatch'), reason: clip(v.reason, 240) });
    });
  }
  return { verdicts, codes: REMOVAL_CODES };
}

async function judgeStage({ brief, leads: rawLeads, judge, mode }) {
  requireBrief(brief);
  if (!JUDGES[judge]) throw httpErr('Unknown judge', 400);
  const leads = boundLeads(rawLeads, MAX_POOL);
  if (!leads.length) return { judge, scores: [] };
  const system =
    `You are the ${judge.toUpperCase()} judge. Score every surviving lead from 1 to 10 on one question only — ` +
    `${JUDGES[judge]}\nUse only the evidence given. One line of reasoning per lead.\n` +
    `Return your scores by calling the submit_scores tool (score is a whole number from 1 to 10).`;
  const { data: parsed } = await ask({ system, tool: TOOLS.judge, user: `${briefText(brief)}\n\n${packText(leads)}`, maxTokens: 3000, model: modelForStage(mode, 'judge') });
  const byId = new Map((parsed.scores || []).map((s) => [String(s.id), s]));
  const scores = leads.map((l) => {
    const s = byId.get(l.id);
    const n = s ? Math.round(Number(s.score)) : NaN;
    return { id: l.id, score: Number.isFinite(n) ? Math.min(10, Math.max(1, n)) : 1, why: s ? clip(s.why, 240) : 'No score returned.' };
  });
  return { judge, scores };
}

function packText(leads) {
  return leads.map((l) =>
    `LEAD ${l.id}: ${l.name} (${l.link})\nNeed: ${l.need}\nContact: ${l.contact}\nFound by: ${l.scout || 'a scout'}\n` +
    (l.proof || []).map((p) => `Proof: ${p.url} — ${p.shows} (${p.date})`).join('\n') +
    (l.teardown ? `\nTeardown notes: ${l.teardown}` : '') +
    (l.judgeNotes ? `\nJudge scores: ${l.judgeNotes}` : '')
  ).join('\n\n---\n\n');
}

async function voteStage({ brief, leads: rawLeads, voter, mode }) {
  requireBrief(brief);
  const leads = boundLeads(rawLeads, MAX_POOL);
  if (!leads.length) return { voter: voter && voter.id, ranking: [], why: '' };
  const pack = shuffle(leads); // each ballot sees the leads in its own random order
  const ids = new Set(leads.map((l) => l.id));
  const system =
    `You are ${clip(voter && voter.label, 60) || 'a team member'} on a team of 12 Claudes choosing the user's ` +
    `best next paying client. You vote ALONE and have not seen any other ballot. Rank your top 3 leads ` +
    `(best first) from the pack — the ones most likely to actually pay the user. Weigh the proof, the ` +
    `Teardown's notes and the judges' scores, but use your own judgment. If there are fewer than 3 leads, ` +
    `rank them all.\nReturn your ballot by calling the submit_ranking tool (lead ids, best first, plus one sentence of why).`;
  const { data: parsed } = await ask({ system, tool: TOOLS.vote, user: `${briefText(brief)}\n\n${packText(pack)}`, maxTokens: 600, model: modelForStage(mode, 'vote') });
  let ranking = [...new Set((Array.isArray(parsed.ranking) ? parsed.ranking : []).map(String))].filter((id) => ids.has(id)).slice(0, 3);
  // A scout may not rank its own lead first: move it down a place.
  const own = new Set(leads.filter((l) => voter && voter.scoutId && l.scoutId === voter.scoutId).map((l) => l.id));
  if (ranking.length > 1 && own.has(ranking[0])) ranking = [ranking[1], ranking[0], ...ranking.slice(2)];
  return { voter: voter && voter.id, ranking, why: clip(parsed.why, 300) };
}

async function finalStage({ brief, leads: rawLeads, voter, mode }) {
  requireBrief(brief);
  const leads = boundLeads(rawLeads, MAX_PICKS);
  if (!leads.length) throw httpErr('The final check needs at least one lead', 400);
  const system =
    `You are ${clip(voter && voter.label, 60) || 'a team member'} on a team of 12 Claudes. The team has chosen ` +
    `these leads as the user's top picks. Answer for yourself, alone: "Would you stake your name on these ` +
    `${leads.length} paying?" Say "no" if any one of them is unlikely to pay, and name which lead and why. ` +
    `Say "yes" only if you would genuinely stake your name on all of them.\n` +
    `Return your answer by calling the submit_answer tool (leadId and reason are empty strings if yes).`;
  const { data: parsed } = await ask({ system, tool: TOOLS.final, user: `${briefText(brief)}\n\n${packText(leads)}`, maxTokens: 500, model: modelForStage(mode, 'final') });
  const no = String(parsed.answer).toLowerCase().startsWith('n');
  const ids = new Set(leads.map((l) => l.id));
  return {
    voter: voter && voter.id,
    answer: no ? 'no' : 'yes',
    leadId: no && ids.has(String(parsed.leadId)) ? String(parsed.leadId) : '',
    reason: no ? (clip(parsed.reason, 300) || 'No reason given.') : '',
  };
}

async function rulingStage({ brief, leads: rawLeads, objections: rawObjections, mode }) {
  requireBrief(brief);
  if (!Array.isArray(rawObjections) || !rawObjections.length) return { rulings: [] };
  if (rawObjections.length > MAX_OBJECTIONS) throw httpErr(`Too many objections (${rawObjections.length}; the limit is ${MAX_OBJECTIONS})`, 400);
  const leads = boundLeads(rawLeads, MAX_PICKS);
  const objections = rawObjections.filter((o) => o && typeof o === 'object').map((o) => ({ leadId: clip(o.leadId, 80), reason: o.reason }));
  const system =
    `You are the Teardown. Some team members said "no" to a lead in the top picks. For each objection, ` +
    `decide if you AGREE with the reason (it is a real problem that would stop this lead paying) or not. ` +
    `Be rigorous: agree only when the reason is supported by the evidence.\n` +
    `Return one ruling per lead that was objected to by calling the submit_rulings tool.`;
  const grouped = {};
  objections.forEach((o) => { (grouped[o.leadId] = grouped[o.leadId] || []).push(clip(o.reason, 300)); });
  const body = Object.entries(grouped).map(([id, rs]) => `OBJECTIONS to ${id}:\n${rs.map((r) => '- ' + r).join('\n')}`).join('\n\n');
  const { data: parsed } = await ask({ system, tool: TOOLS.ruling, user: `${briefText(brief)}\n\n${packText(leads)}\n\n${body}`, maxTokens: 800, model: modelForStage(mode, 'ruling') });
  const valid = new Set(Object.keys(grouped));
  return {
    rulings: (parsed.rulings || [])
      .filter((r) => valid.has(String(r.leadId)))
      .map((r) => ({ leadId: String(r.leadId), agree: r.agree === true, why: clip(r.why, 240) })),
  };
}

// Unified opportunity score for the finalists, right before drafting. No Claude call: it is a pure
// function (server/opportunityScore.js) of fields the pipeline already produced and verified in
// earlier stages — the browser is only relaying numbers the server itself already gave it, never
// submitting a final score of its own choosing.
async function scoreStage({ leads: rawLeads }) {
  const list = (Array.isArray(rawLeads) ? rawLeads : []).slice(0, MAX_PICKS).filter((l) => l && typeof l === 'object');
  const numOrNull = (v) => (Number.isFinite(+v) ? +v : null);
  const scores = list.map((l) => {
    const proof = (Array.isArray(l.proof) ? l.proof : []).slice(0, 4).filter((p) => p && typeof p === 'object')
      .map((p) => ({ url: clip(p.url, 300), date: clip(p.date, 20) }));
    const raw = (l.scores && typeof l.scores === 'object') ? l.scores : {};
    const result = scoreFromHunter({
      need: clip(l.need, 240), proof,
      scores: { budget: numOrNull(raw.budget), fit: numOrNull(raw.fit), timing: numOrNull(raw.timing) },
      disputed: l.disputed === true,
    });
    return { id: clip(l.id, 80), ...result };
  });
  return { scores };
}

const words = (s) => String(s || '').trim().split(/\s+/).filter(Boolean).length;

async function draftStage({ brief, leads: rawLeads, mode }) {
  requireBrief(brief);
  const leads = boundLeads(rawLeads, MAX_PICKS);
  if (!leads.length) return { drafts: [] };
  // Identity + address + unsubscribe come from the saved brief and are appended in code after the model writes.
  // Refuse before any paid call if they are missing.
  const sender = cleanSender({ name: brief.senderName, company: brief.senderCompany, site: brief.senderSite, city: brief.senderCity, address: brief.senderAddress, unsubscribe: brief.unsubscribe });
  complianceFooter(sender);
  const who = clip(brief.senderName, 80) || 'the user';
  const system =
    `Write a first outreach message for each lead, written as ${who}${brief.senderCompany ? ' of ' + clip(brief.senderCompany, 80) : ''}. ` +
    `For each: under 90 words, plain text, no markdown, no emoji, no hype. Mention the specific thing that was ` +
    `spotted (from the proof), offer ONE useful idea for free, and end with ONE easy question. No hard sell. ` +
    `Never invent facts, numbers or claims — use only what is given. Do not claim results the brief does not state. ` +
    `Do not write a signature block, address, website or unsubscribe line: those are appended automatically after your text.\n` +
    `Return one message per lead id by calling the submit_drafts tool.`;
  const base = `${briefText(brief)}\n\n${packText(leads)}`;
  let drafts = [];
  let note = '';
  for (let attempt = 0; attempt < 3; attempt++) {
    const { data: parsed } = await ask({ system, tool: TOOLS.draft, user: base + note, maxTokens: 1500, model: modelForStage(mode, 'draft') });
    const byId = new Map((parsed.drafts || []).map((d) => [String(d.id), clip(d.message, 900)]));
    drafts = leads.map((l) => ({ id: l.id, message: byId.get(l.id) || '' }));
    const bad = drafts.filter((d) => !d.message || words(d.message) >= 90);
    if (!bad.length) break;
    note = `\n\nYour last attempt had messages that were missing or 90+ words (${bad.map((d) => d.id).join(', ')}). ` +
      `Rewrite ALL of them so each is under 90 words.`;
  }
  // `words` counts the message the model wrote; the footer is appended after the length check.
  return { drafts: drafts.map((d) => ({ ...d, words: words(d.message), message: withFooter(d.message, sender) })) };
}

const STAGES = {
  scout: scoutStage,
  teardown: teardownStage,
  judge: judgeStage,
  vote: voteStage,
  final: finalStage,
  ruling: rulingStage,
  score: scoreStage,
  draft: draftStage,
};

async function runHuntStage(body) {
  const fn = STAGES[body && body.stage];
  if (!fn) throw httpErr('Unknown stage', 400);
  // Invalid/missing mode safely falls back to 'standard' (see server/researchModes.js) rather
  // than failing the request — never trusts anything beyond this string from the client.
  const mode = resolveMode(body && body.mode);
  // Normalized once, here, so every stage (including scoreStage, which never sees `brief` at all)
  // gets the same bounded shape — no per-stage ICP validation needed.
  const brief = body && body.brief !== undefined ? normalizeICP(body.brief) : body && body.brief;
  return fn({ ...body, brief, mode });
}

// `internals` is exposed for the unit tests only (tests/hunter.test.js).
module.exports = { runHuntStage, SCOUTS, REMOVAL_CODES, extraRoundsFor, internals: { normUrl, clip, modelForStage, briefText, excludedByICP, normalizeICP } };
