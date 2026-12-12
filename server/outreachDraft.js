// Phase 7: Evidence-backed AI Outreach Engine — the generation call itself.
//
// Builds on exactly the same mechanics server/generateEmail.js already established (a forced tool
// call so there is no "Subject:" line to parse, one retry on a validation problem, the compliance
// footer appended in code after the model answers, never inside the model's own text) — this is a
// second, richer generation path alongside that one, not a replacement: the drawer's original
// "Outreach email" quick-angle panel (src/outreach.js, server/generateEmail.js) is untouched and
// still works exactly as before for a fast, angle-only draft. This path exists because the Phase 7
// brief's requirements — a selectable objective, a monitoring-signal connection, an evidence panel,
// persistence and a lifecycle — go beyond what that lighter endpoint was built for.
const Anthropic = require('@anthropic-ai/sdk');
const AnthropicClient = Anthropic.default || Anthropic;
const { validate } = require('./schema');
const { trackUsage } = require('./usage');
const { withFooter } = require('./compliance');
const { strongModel } = require('./config');
const { unsupportedClaims } = require('./outreachQuality');

const MODEL = () => strongModel('OUTREACH_MODEL'); // falls back to EMAIL_MODEL/CLAUDE_MODEL's own default chain if unset — see server/config.js

const OUTREACH_TOOL = {
  name: 'write_outreach',
  description: 'Return the finished outreach email.',
  strict: true,
  input_schema: {
    type: 'object',
    properties: {
      subject: { type: 'string', description: 'Specific subject line, under 60 characters' },
      body: { type: 'string', description: 'The email body, plain text, ending with the sign-off' },
    },
    required: ['subject', 'body'],
    additionalProperties: false,
  },
};

const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n);

function evidenceLines(context) {
  const lines = [];
  for (const v of context.verified) lines.push(`- [VERIFIED] ${v.label}: ${v.detail}`);
  for (const v of context.assessments || []) lines.push(`- [ASSESSMENT — LeadGrid's own internal scoring, NOT a fact about the business or known to the prospect] ${v.label}: ${v.detail}`);
  for (const v of context.interpretations) lines.push(`- [interpretation — the user's own note, not independently checked] ${v.label}: ${v.detail}`);
  for (const u of context.unknown) lines.push(`- [UNKNOWN] ${u}`);
  return lines.join('\n');
}

function buildSystemPrompt(context, sender) {
  const icp = context.icp || {};
  const offerLine = icp.offer ? `Your offer: ${clip(icp.offer, 600)}` : 'No offer has been configured — write generically about helping local businesses with their online presence.';
  const idealLine = icp.idealClient ? `Your ideal client: ${clip(icp.idealClient, 400)}` : null;
  const objectiveLine = context.objective === 'monitoring_signal' && context.signal
    ? `Reason for reaching out NOW: a specific, just-detected change — "${context.signal.summary}"${context.signal.evidence ? ' (' + context.signal.evidence + ')' : ''}. Lead with this change as the reason for the timing of this message; do not generalize it into a different claim.`
    : `Outreach objective: ${context.objectiveLabel}. Frame this lead's own evidence below in terms of this objective and your own offer — do not switch to a different objective.`;
  const caution = context.evidenceQuality < 30
    ? 'IMPORTANT: the evidence for this lead is thin (see the UNKNOWN items below). Write a cautious, modest message that does not assert a confident diagnosis of their problem — it is fine, and preferred, to ask a genuine open question or offer a brief free look rather than asserting you already know what is wrong.'
    : '';

  return [
    `You write short, specific, evidence-grounded B2B outreach emails for ${sender.company}${sender.city ? ', a ' + sender.city + '-based business' : ''}.`,
    offerLine, idealLine, objectiveLine, caution,
    '',
    'RULES (all mandatory):',
    '- Body is 100-160 words. Plain text only: no markdown, no bullet lists, no headings.',
    '- Name the business and, where known, its category/city naturally within the first two sentences.',
    '- Use ONLY the facts listed under EVIDENCE below. Never invent a statistic, a result, a customer name, a competitor claim, or a previous conversation that is not listed there.',
    '- A fact marked [UNKNOWN] must never be asserted as true — if it matters, ask about it instead of claiming it.',
    '- A fact marked [ASSESSMENT] is LeadGrid\'s own internal score/opinion of this lead, not something true about the business or known to the prospect. Never mention a score or "opportunity" number to the recipient, never say or imply an outside party rated or assessed them, and never present it as a fact about their business — you may privately use it only to judge how confidently to write, nothing more.',
    '- An [interpretation] item is the user\'s own note, not something LeadGrid independently verified — you may reference it, but do not present it with more certainty than a [VERIFIED] item.',
    '- Never quote a saved review verbatim and never name a reviewer — paraphrase a review signal in your own words if you use one.',
    '- Never claim to have personally visited, called, or spoken with the business unless a [VERIFIED] item actually says LeadGrid checked something (e.g. a site check) — for those, "noticed" or "checked" is fine; for anything else, do not claim direct inspection.',
    '- Make exactly one ask: a quick call, a free mockup/audit, or a direct question — never more than one.',
    '- No "I hope this email finds you well", no hype words ("game-changer", "revolutionary"), no emoji, no manufactured urgency ("limited spots", "today only").',
    `- Sign off with just this name on its own line, after "Best,": ${sender.name}`,
    '- Do NOT write an address, phone number, website, company footer or unsubscribe line: those are added automatically after your text.',
    '',
    'EVIDENCE (the only facts you may use):',
    evidenceLines(context),
    '',
    'Return the email by calling the write_outreach tool: the subject line in "subject" and the email body (including the sign-off) in "body".',
  ].filter(Boolean).join('\n');
}

async function generateOutreachDraft({ context, sender, variant = 0 } = {}) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw Object.assign(new Error('ANTHROPIC_API_KEY not configured on the server'), { status: 500 });
  if (!context || context.error || !context.leadId) throw Object.assign(new Error((context && context.error) || 'Missing outreach context'), { status: 400 });

  const system = buildSystemPrompt(context, sender);
  const userMsg = 'Draft the outreach email.' + (variant > 0
    ? ` This is regeneration #${variant} — use a clearly different opening line, subject, and structure than an obvious first attempt, while still obeying every rule above.`
    : '');

  const client = new AnthropicClient({ apiKey: key });
  const messages = [{ role: 'user', content: userMsg }];
  let result;
  for (let attempt = 0; ; attempt++) {
    let msg;
    try {
      msg = await client.messages.create({
        model: MODEL(), max_tokens: 1024, output_config: { effort: 'low' },
        system, tools: [OUTREACH_TOOL], tool_choice: { type: 'tool', name: OUTREACH_TOOL.name }, messages,
      });
    } catch (err) {
      throw Object.assign(new Error(err && err.message ? err.message : 'Claude request failed'), { status: (err && err.status) || 502 });
    }
    trackUsage(MODEL(), msg);
    if (msg.stop_reason === 'refusal') throw Object.assign(new Error('Claude declined to draft this outreach'), { status: 422 });
    const use = (msg.content || []).find((b) => b.type === 'tool_use' && b.name === OUTREACH_TOOL.name);
    let problem = !use ? 'no tool result' : msg.stop_reason === 'max_tokens' ? 'the reply was cut off' : validate(OUTREACH_TOOL.input_schema, use.input);
    if (!problem && !(String(use.input.subject).trim() && String(use.input.body).trim())) problem = 'subject and body must not be empty';
    if (!problem) {
      const claims = unsupportedClaims(use.input.body);
      if (claims.length) problem = `the draft ${claims.join('; ')} — rewrite those sentences without that claim, using only the EVIDENCE given`;
    }
    if (!problem) { result = use.input; break; }
    if (attempt >= 1 || !use) throw Object.assign(new Error(`Claude did not return a usable outreach draft (${problem})`), { status: 502 });
    messages.push({ role: 'assistant', content: msg.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, is_error: true, content: `Invalid result: ${problem}.` }] });
  }

  const subject = result.subject.trim().slice(0, 200);
  const body = withFooter(result.body, sender);
  return { subject, body, model: MODEL() };
}

module.exports = { generateOutreachDraft, buildSystemPrompt, OUTREACH_TOOL };
