import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { loadFresh } from './support/cjs.js';

/* Same fake-Anthropic-via-require-cache technique as tests/hunter.test.js — nothing here makes a
   real network or Claude call. */
let script = [];
let sent = [];
class FakeAnthropic {
  constructor() {
    this.messages = {
      create: async (params) => {
        sent.push(JSON.parse(JSON.stringify(params)));
        const next = script.shift();
        if (!next) throw new Error('test script exhausted');
        return typeof next === 'function' ? next(params) : next;
      },
    };
  }
}

const loaded = loadFresh('server/outreachDraft.js', { '@anthropic-ai/sdk': FakeAnthropic });
const { generateOutreachDraft, buildSystemPrompt } = loaded.mod;
const ctxLoaded = loadFresh('server/outreachContext.js');
const { buildOutreachContext } = ctxLoaded.mod;
afterAll(() => { loaded.restore(); ctxLoaded.restore(); });

beforeEach(() => {
  script = []; sent = [];
  process.env.ANTHROPIC_API_KEY = 'test-key';
  delete process.env.OUTREACH_MODEL; delete process.env.EMAIL_MODEL; delete process.env.CLAUDE_MODEL;
});

const sender = { name: 'Alex Rivera', company: 'Rivera Web Co', site: 'riverawebco.com', city: 'Toronto', address: '123 Main St, Toronto, ON', unsubscribe: 'unsub@riverawebco.com' };
const lead = (overrides = {}) => ({ id: 'l1', name: "Joe's Plumbing", cat: 'Plumbing', city: 'Toronto', website: true, web: 'joesplumbing.com', reviews: [], notes: '', ...overrides });
const toolUse = (input, id = 'tu1') => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id, name: 'write_outreach', input }], usage: { input_tokens: 10, output_tokens: 5 } });

describe('generateOutreachDraft', () => {
  it('returns a subject/body/model and appends the compliance footer', async () => {
    const context = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    script.push(toolUse({ subject: 'Quick idea for Joe\'s Plumbing', body: 'Hi Joe,\n\nNoticed your website could use a refresh.\n\nBest,\nAlex Rivera' }));
    const draft = await generateOutreachDraft({ context, sender });
    expect(draft.subject).toBe('Quick idea for Joe\'s Plumbing');
    expect(draft.body).toContain('123 Main St, Toronto, ON');
    expect(draft.body).toContain('unsub@riverawebco.com');
    expect(draft.model).toBeTruthy();
  });

  it('rejects when the server has no ANTHROPIC_API_KEY, before any network call', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const context = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    await expect(generateOutreachDraft({ context, sender })).rejects.toThrow(/ANTHROPIC_API_KEY/);
    expect(sent).toHaveLength(0);
  });

  it('rejects with 400 when the context itself is invalid (e.g. no lead)', async () => {
    await expect(generateOutreachDraft({ context: { error: 'No lead given' }, sender })).rejects.toMatchObject({ status: 400 });
  });

  it('retries once, quoting the problem, when the model fabricates a forbidden claim', async () => {
    const context = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    script.push(toolUse({ subject: 'Following up', body: 'As we discussed last week, here is the plan.\n\nBest,\nAlex Rivera' }, 'tu1'));
    script.push(toolUse({ subject: 'Following up', body: 'I noticed your site could use an update.\n\nBest,\nAlex Rivera' }, 'tu2'));
    const draft = await generateOutreachDraft({ context, sender });
    expect(sent).toHaveLength(2);
    expect(draft.body).not.toMatch(/as we discussed/i);
    // The retry fed back is a tool_result naming the problem, not a silent re-ask.
    const retryMsg = sent[1].messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content[0].type === 'tool_result');
    expect(retryMsg.content[0].content).toMatch(/prior conversation/i);
  });

  it('gives up after one retry if the model keeps fabricating a forbidden claim', async () => {
    const context = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    script.push(toolUse({ subject: 'x', body: 'Per our call, here it is.\n\nBest,\nAlex Rivera' }, 'tu1'));
    script.push(toolUse({ subject: 'x', body: 'As we discussed, here it is again.\n\nBest,\nAlex Rivera' }, 'tu2'));
    await expect(generateOutreachDraft({ context, sender })).rejects.toMatchObject({ status: 502 });
  });

  it('refuses a refusal stop_reason as a 422, not a usable draft', async () => {
    const context = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    script.push({ stop_reason: 'refusal', content: [], usage: { input_tokens: 5, output_tokens: 0 } });
    await expect(generateOutreachDraft({ context, sender })).rejects.toMatchObject({ status: 422 });
  });

  it('includes the regeneration instruction only when variant > 0', async () => {
    const context = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    script.push(toolUse({ subject: 'x', body: 'Hi.\n\nBest,\nAlex Rivera' }));
    await generateOutreachDraft({ context, sender, variant: 2 });
    const userMsg = sent[0].messages[0].content;
    expect(userMsg).toMatch(/regeneration #2/);
  });
});

describe('buildSystemPrompt', () => {
  it('frames the objective in terms of the attached monitoring signal when objective is monitoring_signal', () => {
    const signals = [{ id: 'sig1', category: 'website_down', summary: 'Their site went down', evidence: null, source_url: null, status: 'new' }];
    const context = buildOutreachContext({ lead: lead(), signals, objective: 'monitoring_signal', signalId: 'sig1' });
    const prompt = buildSystemPrompt(context, sender);
    expect(prompt).toContain('Their site went down');
    expect(prompt).not.toMatch(/Outreach objective:/);
  });

  it('frames a normal objective in terms of the user\'s own offer', () => {
    const context = buildOutreachContext({ lead: lead(), objective: 'booking_capture' });
    const prompt = buildSystemPrompt(context, sender);
    expect(prompt).toMatch(/Outreach objective: Booking or lead-capture improvements/);
  });

  it('adds a caution instruction when evidence is thin', () => {
    const context = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    expect(context.evidenceQuality).toBeLessThan(30);
    expect(buildSystemPrompt(context, sender)).toMatch(/evidence for this lead is thin/i);
  });

  it('never instructs the model to assert an [UNKNOWN] fact as true', () => {
    const context = buildOutreachContext({ lead: lead(), objective: 'website_redesign' });
    const prompt = buildSystemPrompt(context, sender);
    expect(prompt).toMatch(/\[UNKNOWN\] must never be asserted as true/);
  });

  // Phase 7.1 item 1: the opportunity score must be framed as LeadGrid's own internal judgement,
  // never as a fact about the business, and the model must be told not to mention it to the prospect.
  it('frames the opportunity score as an internal assessment, not a verified fact', () => {
    const context = buildOutreachContext({
      lead: lead({ opportunity_score: 80, opportunity_breakdown: { category: 'strong' } }),
      objective: 'website_redesign',
    });
    const prompt = buildSystemPrompt(context, sender);
    expect(prompt).toMatch(/\[ASSESSMENT.*LeadGrid's own internal scoring/);
    expect(prompt).toMatch(/Never mention a score or "opportunity" number to the recipient/);
    expect(prompt).not.toMatch(/\[VERIFIED\] LeadGrid internal opportunity assessment/);
  });
});

describe('generateOutreachDraft — assessment leak guard', () => {
  it('retries when the model leaks the internal opportunity score into the draft', async () => {
    const context = buildOutreachContext({
      lead: lead({ opportunity_score: 85, opportunity_breakdown: { category: 'strong' } }),
      objective: 'website_redesign',
    });
    script.push(toolUse({ subject: 'x', body: 'Your opportunity score is 85/100, so I wanted to reach out.\n\nBest,\nAlex Rivera' }, 'tu1'));
    script.push(toolUse({ subject: 'x', body: 'I noticed your site could use an update.\n\nBest,\nAlex Rivera' }, 'tu2'));
    const draft = await generateOutreachDraft({ context, sender });
    expect(sent).toHaveLength(2);
    expect(draft.body).not.toMatch(/opportunity score/i);
    const retryMsg = sent[1].messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content[0].type === 'tool_result');
    expect(retryMsg.content[0].content).toMatch(/internal LeadGrid score/i);
  });
});
