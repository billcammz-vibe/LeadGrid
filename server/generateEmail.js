// Server-side only: drafts a personalized outreach email for one flagged lead via Claude.
// Never cached — every call (including "Regenerate") should produce fresh copy. The API key
// stays server-side; the browser only ever hits /api/generate-email. Returns { subject, body,
// angle, model }. The draft comes back through a forced tool call (subject + body as separate
// fields), so there is no "Subject:" line to parse out of prose.
const Anthropic = require('@anthropic-ai/sdk');
const AnthropicClient = Anthropic.default || Anthropic;
const { validate } = require('./schema');
const { trackUsage } = require('./usage');
const { cleanSender, withFooter, complianceFooter } = require('./compliance');

const { strongModel, DEFAULT_GAP_WEIGHTS, cleanGapWeights } = require('./config');
const MODEL = () => strongModel('EMAIL_MODEL');

const EMAIL_TOOL = {
  name: 'write_email',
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

// A distinct pitch angle per primary gap. The low_rating angle is deliberately tactful — never
// criticise their rating. weak_site references the specific issues passed in `facts` rather than
// enumerating them here, since which combination of speed/mobile/HTTPS/booking varies per lead.
const ANGLES = {
  no_website:
    'Primary gap: NO WEBSITE LINKED. Lead with the plain fact that no website is linked on their ' +
    'Google profile, and that a simple booking-ready site would give people somewhere to book and ' +
    'check details. State only that — do not claim customers are leaving, being lost, or going to ' +
    'competitors, and do not say they have no way to book (they may take bookings by phone or ' +
    'social media). Ask: offer a free one-page mockup so they can see it, no obligation.',
  weak_site:
    'Primary gap: WEAK WEBSITE. They already have a site, so lead with that — then mention only ' +
    'the specific issues listed under "Website issues found" below (do not invent or assume any ' +
    'issue not listed). Frame it as something that can put visitors off, not as a criticism of the ' +
    'business itself, and do not claim any customers have actually been lost. Ask: offer a free ' +
    'assessment or mockup of the fix.',
  few_reviews:
    'Primary gap: FEW REVIEWS despite a good rating. Lead with — the rating is strong but too few ' +
    'people see it to build trust; a simple site plus a review-ask flow turns Google traffic into ' +
    'booked customers and more reviews.',
  low_rating:
    'Primary gap: RATING BELOW 4.0 — be tactful, do not criticise it. Lead with — helping more of ' +
    'their happy customers actually leave a review, plus a site that shows their best work and ' +
    'makes booking easy, so the online picture matches the real business.',
  odd_status:
    'Primary gap: GOOGLE LISTING STATUS PROBLEM (marked closed / unclear). Lead with — customers ' +
    'searching for them may think they have shut down; fixing the listing and adding a basic ' +
    'always-on site recovers that lost traffic.',
  unanswered:
    'Primary gap: CUSTOMERS CAN\'T GET THROUGH. Some of their public Google reviews (summarised under ' +
    '"What reviewers say" below) say people got no reply, nobody answered, or they could not book. Lead ' +
    'with that — tactfully, as an opportunity and never as criticism: the review count shows they have ' +
    'real demand, and those reviews suggest some enquiries go unanswered. Paraphrase the issue in ' +
    'your own words; never quote a reviewer verbatim or name them. Offer instant replies and easy ' +
    'booking (follow-up automation plus online booking). Make the single ask.',
  hunter:
    'Reason for reaching out: a specific public signal found by Client Hunter, described under ' +
    '"Flagged for" below. Lead with that exact thing — do not generalise it, and do not invent ' +
    'details beyond it. Offer one useful idea for free that relates to it, then make the single ask.',
};

// Who the email is from comes from the user's saved Client Hunter brief (the browser sends it with the
// request). There is deliberately no built-in default: without a name, company, mailing address and
// unsubscribe contact we refuse (before any paid call) rather than send an unsigned or unidentifiable
// email. The footer itself is built in code — see compliance.js.
function senderFrom(sender) {
  const out = cleanSender(sender);
  if (!out.name || !out.company) {
    throw Object.assign(new Error('Add your name and company first — Client Hunter → the "Your name / Company" fields — so emails are signed correctly.'), { status: 400 });
  }
  complianceFooter(out); // throws a 400 that lists any missing address / unsubscribe contact
  return out;
}

// `weights` are the user's configured severities (Settings); gaps normally carry their own `sev`.
function primaryGap(gaps, weights) {
  if (!Array.isArray(gaps) || !gaps.length) return null;
  const w = { ...DEFAULT_GAP_WEIGHTS, ...cleanGapWeights(weights) };
  return [...gaps].sort((a, b) => (b.sev ?? w[b.type] ?? 0) - (a.sev ?? w[a.type] ?? 0))[0];
}

async function generateEmailDraft({ lead, variant = 0, sender, gapWeights } = {}) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw Object.assign(new Error('ANTHROPIC_API_KEY not configured on the server'), { status: 500 });
  if (!lead || !lead.name) throw Object.assign(new Error('Missing lead'), { status: 400 });
  const SENDER_ = senderFrom(sender);

  const gap = primaryGap(lead.gaps, gapWeights);
  const angleKey = gap ? gap.type : (lead.website ? 'few_reviews' : 'no_website');
  const angle = ANGLES[angleKey] || ANGLES.no_website;

  const facts = [
    `Business: ${lead.name}`,
    `Category: ${lead.cat || 'local business'}`,
    lead.city ? `Location: ${lead.city}${lead.province ? ', ' + lead.province : ''}` : null,
    `Google rating: ${lead.rating ? lead.rating + '★' : 'no rating yet'}` +
      (lead.reviewCount != null ? ` from ${lead.reviewCount} reviews` : ''),
    `Website: ${lead.website ? (lead.web || 'yes') : 'none'}`,
    lead.gapSummary ? `Flagged for: ${lead.gapSummary}` : null,
    Array.isArray(lead.complaints) && lead.complaints.length
      ? `What reviewers say (paraphrase, never quote or name them): ${lead.complaints.slice(0, 3).map((c) => String(c).slice(0, 220)).join(' | ')}` : null,
    lead.siteAuditIssues && lead.siteAuditIssues.length ? `Website issues found: ${lead.siteAuditIssues.join(', ')}` : null,
  ].filter(Boolean).join('\n');

  const system =
    `You write short, specific B2B outreach emails for ${SENDER_.company}, ${SENDER_.city ? 'a ' + SENDER_.city + '-based' : 'a'} digital ` +
    `agency that builds booking-ready websites and review / follow-up automation for local ` +
    `businesses. You are writing to a business found on Google Places.\n\n` +
    `RULES:\n` +
    `- Body is 110-150 words. Plain text only: no markdown, no bullet lists, no headings.\n` +
    `- Name the business, its category, and its city naturally within the first two sentences.\n` +
    `- Use the specific gap below as the reason for reaching out; use the rating / review count as ` +
    `a credibility hook where it helps.\n` +
    `- Make exactly one ask: either a quick 10-minute call this week OR a free mockup — never both.\n` +
    `- Never invent facts, names, numbers, or claims. Use only what is given below.\n` +
    `- No "I hope this email finds you well", no hype words ("game-changer", "revolutionary"), no emoji.\n` +
    `- Sign off with just this name on its own line, after "Best,": ${SENDER_.name}\n` +
    `- Do NOT write an address, phone number, website, company footer or unsubscribe line: those are added automatically after your text.\n\n` +
    `ANGLE FOR THIS LEAD:\n${angle}\n\n` +
    `Return the email by calling the write_email tool: the subject line in "subject" and the email ` +
    `body (including the sign-off) in "body".`;

  const userMsg =
    `Draft the outreach email.\n\n${facts}` +
    (variant > 0
      ? `\n\nThis is regeneration #${variant} — use a clearly different opening line, subject, and ` +
        `structure than an obvious first attempt.`
      : '');

  const client = new AnthropicClient({ apiKey: key });

  const messages = [{ role: 'user', content: userMsg }];
  let result;
  for (let attempt = 0; ; attempt++) {
    let msg;
    try {
      msg = await client.messages.create({
        model: MODEL(),
        max_tokens: 1024,
        output_config: { effort: 'low' },
        system,
        tools: [EMAIL_TOOL],
        tool_choice: { type: 'tool', name: EMAIL_TOOL.name },
        messages,
      });
    } catch (err) {
      throw Object.assign(new Error(err && err.message ? err.message : 'Claude request failed'), {
        status: (err && err.status) || 502,
      });
    }
    trackUsage(MODEL(), msg);
    if (msg.stop_reason === 'refusal') {
      throw Object.assign(new Error('Claude declined to draft this email'), { status: 422 });
    }
    const use = (msg.content || []).find((b) => b.type === 'tool_use' && b.name === EMAIL_TOOL.name);
    let problem = !use ? 'no tool result' : msg.stop_reason === 'max_tokens' ? 'the reply was cut off' : validate(EMAIL_TOOL.input_schema, use.input);
    if (!problem && !(String(use.input.subject).trim() && String(use.input.body).trim())) problem = 'subject and body must not be empty';
    if (!problem) { result = use.input; break; }
    if (attempt >= 1 || !use) throw Object.assign(new Error(`Claude did not return a usable email (${problem})`), { status: 502 });
    messages.push({ role: 'assistant', content: msg.content },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: use.id, is_error: true, content: `Invalid result: ${problem}. Call the tool again with a complete subject and body.` }] });
  }

  const subject = result.subject.trim().slice(0, 200);
  const body = withFooter(result.body, SENDER_); // identity, mailing address and unsubscribe line, from settings

  return { subject, body, angle: angleKey, model: MODEL() };
}

module.exports = { generateEmailDraft };
