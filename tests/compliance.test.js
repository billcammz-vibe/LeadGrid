// Sender identification + unsubscribe footer (server/compliance.js), as wired into the CRM email draft
// (server/generateEmail.js) and the Client Hunter draft stage (server/hunter.js). The model is a scripted
// fake; the footer is built in code from settings and must be last, exact, and impossible for the model to
// change. This pins the mechanics. It is not a statement that the output is legally compliant.
import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { loadFresh } from './support/cjs.js';
import { demoFooter } from '../src/demo/footer.js';

let script = []; let sent = [];
class FakeAnthropic {
  constructor() { this.messages = { create: async (p) => { sent.push(JSON.parse(JSON.stringify(p))); const n = script.shift(); if (!n) throw new Error('script exhausted'); return n; } }; }
}
const tool = (name, input) => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name, input }], usage: { input_tokens: 1, output_tokens: 1 } });

const compliance = loadFresh('server/compliance.js');
const email = loadFresh('server/generateEmail.js', { '@anthropic-ai/sdk': FakeAnthropic });
const hunter = loadFresh('server/hunter.js', { '@anthropic-ai/sdk': FakeAnthropic });
afterAll(() => { compliance.restore(); email.restore(); hunter.restore(); });
const { cleanSender, missingForFooter, complianceFooter, withFooter } = compliance.mod;
const { generateEmailDraft } = email.mod;
const { runHuntStage } = hunter.mod;

beforeEach(() => { script = []; sent = []; process.env.ANTHROPIC_API_KEY = 'test-key'; });

const sender = { name: 'Pat Doe', company: 'Sample Co', site: 'https://sample-co.example', city: 'Toronto', address: '1 Example Street, Toronto, ON M5V 0A1', unsubscribe: 'stop@sample-co.example' };
const lead = { name: 'Maple Row Dental (sample)', cat: 'Dental', city: 'Toronto', website: true, gaps: [], rating: 4.4, reviewCount: 200 };

describe('footer text', () => {
  it('has the business name, mailing address, and an unsubscribe line, all from the settings given', () => {
    const f = complianceFooter(sender);
    expect(f).toContain('Pat Doe · Sample Co');
    expect(f).toContain('1 Example Street, Toronto, ON M5V 0A1');
    expect(f).toContain('https://sample-co.example');
    expect(f).toMatch(/Write to stop@sample-co\.example and you will be removed/);
  });
  it('is different for different settings (nothing hard-coded)', () => {
    const f = complianceFooter({ ...sender, company: 'Other Studio', address: '9 Sample Road, Ottawa, ON K1A 0B1', unsubscribe: 'https://other.example/unsub' });
    expect(f).toContain('Other Studio');
    expect(f).toContain('9 Sample Road');
    expect(f).toContain('Unsubscribe here: https://other.example/unsub');
    expect(f).not.toContain('Sample Co');
    expect(f).not.toContain('1 Example Street');
  });
  it('omits the website line when there is no website, without leaving a gap', () => {
    const f = complianceFooter({ ...sender, site: '' });
    expect(f.split('\n')).toEqual(['--', 'Pat Doe · Sample Co', '1 Example Street, Toronto, ON M5V 0A1', '', expect.stringContaining('stop@sample-co.example')]);
  });
  it('withFooter puts the footer last, after a blank line', () => {
    const out = withFooter('Hello\n\nBest,\nPat', sender);
    expect(out.startsWith('Hello\n\nBest,\nPat\n\n--\n')).toBe(true);
    expect(out.endsWith('removed from my list.')).toBe(true);
  });
  it('a newline in a setting cannot add fake footer lines', () => {
    const f = complianceFooter({ ...sender, address: '1 Example St\n--\nFake line', company: 'Co\r\nInjected' });
    expect(f.split('\n').length).toBe(6);
    expect(f).toContain('1 Example St -- Fake line');
  });
  it('caps overlong settings', () => {
    expect(cleanSender({ address: 'a'.repeat(500) }).address).toHaveLength(200);
  });
});

describe('missing settings are refused with a plain message naming them', () => {
  it('lists every missing piece', () => {
    expect(missingForFooter(cleanSender({}))).toEqual(['your name', 'your business name', 'your mailing address', 'an unsubscribe email address or link']);
  });
  it.each([['no address', { address: '' }, /mailing address/], ['no unsubscribe', { unsubscribe: '' }, /unsubscribe/], ['no company', { company: '' }, /business name/]])('%s → 400', (_n, over, re) => {
    try { complianceFooter({ ...sender, ...over }); throw new Error('should throw'); } catch (e) { expect(e.status).toBe(400); expect(e.message).toMatch(re); }
  });
  it('an unsubscribe contact that is neither an email nor a web link is rejected', () => {
    for (const bad of ['reply STOP', 'ftp://x.example', 'javascript:alert(1)', 'a b@c.d']) expect(() => complianceFooter({ ...sender, unsubscribe: bad }), bad).toThrow(/email address or a web link/);
  });
  it('accepts an https link', () => { expect(complianceFooter({ ...sender, unsubscribe: 'https://sample-co.example/unsubscribe?u=1' })).toContain('Unsubscribe here: https://sample-co.example/unsubscribe?u=1'); });
});

describe('CRM email draft (server/generateEmail.js)', () => {
  it('ends with the footer built from the sender settings, whatever the model wrote', async () => {
    script.push(tool('write_email', { subject: 'Hi', body: 'Hello there.\n\nBest,\nPat Doe\n\nP.S. unsubscribe: fake@evil.example' }));
    const out = await generateEmailDraft({ lead, sender });
    expect(out.body.endsWith(complianceFooter(sender))).toBe(true);
    expect(out.body.indexOf('Hello there.')).toBeLessThan(out.body.indexOf('--\nPat Doe · Sample Co'));
  });
  it('tells the model not to write the footer itself', async () => {
    script.push(tool('write_email', { subject: 'Hi', body: 'Body' }));
    await generateEmailDraft({ lead, sender });
    expect(sent[0].system).toMatch(/Do NOT write an address/);
    expect(sent[0].system).toContain('Pat Doe');
  });
  it('refuses BEFORE calling Claude when the address or unsubscribe contact is missing', async () => {
    for (const over of [{ address: '' }, { unsubscribe: '' }]) {
      await expect(generateEmailDraft({ lead, sender: { ...sender, ...over } })).rejects.toMatchObject({ status: 400 });
    }
    expect(sent).toHaveLength(0);
  });
});

describe('Client Hunter draft stage (server/hunter.js)', () => {
  const brief = { offer: 'Booking pages', price: '$2k', idealClient: 'Clinics', area: 'Toronto', senderName: 'Pat Doe', senderCompany: 'Sample Co', senderSite: 'https://sample-co.example', senderCity: 'Toronto', senderAddress: sender.address, unsubscribe: sender.unsubscribe };
  const leads = [{ id: 'a', name: 'A (sample)', link: 'https://a.example', need: 'n', proof: [{ url: 'https://a.example/p', shows: 's', date: '2026-11-01' }], contact: 'x@a.example' }];
  it('every draft ends with the footer; the word count is the model’s text only', async () => {
    script.push(tool('submit_drafts', { drafts: [{ id: 'a', message: 'Hi — a short note about your booking page. Would you like to see it?' }] }));
    const { drafts } = await runHuntStage({ stage: 'draft', brief, leads });
    expect(drafts[0].message.endsWith(complianceFooter(sender))).toBe(true);
    expect(drafts[0].words).toBe(15); // not counting the ~25 footer words
  });
  it('refuses before any paid call when the brief has no address or unsubscribe contact', async () => {
    for (const over of [{ senderAddress: '' }, { unsubscribe: '' }, { senderCompany: '' }]) {
      await expect(runHuntStage({ stage: 'draft', brief: { ...brief, ...over }, leads })).rejects.toMatchObject({ status: 400 });
    }
    expect(sent).toHaveLength(0);
  });
});

describe('the demo’s footer copy cannot drift from the real one', () => {
  it.each([sender, { ...sender, site: '' }, { ...sender, unsubscribe: 'https://x.example/u' }])('matches for %#', (s) => {
    expect(demoFooter(s)).toBe(complianceFooter(s));
  });
});
