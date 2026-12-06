// Sender identification + unsubscribe footer for every generated outreach message (CRM email drafts and
// Client Hunter first messages). The footer is built here, in code, from the user's saved settings (the
// Client Hunter brief) and appended AFTER the model has written the message, so a model can neither
// forget it nor reword it. Nothing in this file is hard-coded to a person or business.
//
// This supports the mechanics only. It does not check consent, send anything, keep a suppression list or
// process unsubscribe requests, and it is not legal advice — see docs/COMPLIANCE.md.
const httpErr = (message, status) => Object.assign(new Error(message), { status });

// Single-line, length-capped strings only: a newline in a setting must not be able to fake extra footer lines.
const line = (v, n) => (typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, n) : '');

function cleanSender(sender) {
  const o = sender && typeof sender === 'object' ? sender : {};
  return {
    name: line(o.name, 80), company: line(o.company, 80), site: line(o.site, 120), city: line(o.city, 80),
    address: line(o.address, 200), unsubscribe: line(o.unsubscribe, 200),
  };
}

const isEmail = (s) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s);
const isUrl = (s) => { try { const u = new URL(s); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; } };

// Which footer ingredients are absent or unusable, as the labels of the fields the user fills in.
function missingForFooter(s) {
  const out = [];
  if (!s.name) out.push('your name');
  if (!s.company) out.push('your business name');
  if (!s.address) out.push('your mailing address');
  if (!s.unsubscribe) out.push('an unsubscribe email address or link');
  else if (!isEmail(s.unsubscribe) && !isUrl(s.unsubscribe)) out.push('an unsubscribe contact that is an email address or a web link (that is not one)');
  return out;
}

function footerLines(s) {
  const unsub = isEmail(s.unsubscribe)
    ? `Don't want emails like this? Write to ${s.unsubscribe} and you will be removed from my list.`
    : `Don't want emails like this? Unsubscribe here: ${s.unsubscribe}`;
  const lines = ['--', `${s.name} · ${s.company}`, s.address];
  if (s.site) lines.push(s.site);
  lines.push('', unsub);
  return lines;
}

// The footer text, or a 400 naming exactly what is missing — before any paid model call is made.
function complianceFooter(sender) {
  const s = cleanSender(sender);
  const missing = missingForFooter(s);
  if (missing.length) {
    throw httpErr(`Before drafting outreach, add ${missing.join(', ')} — Client Hunter → "Who messages and emails are written as". Every message ends with your identity, address and an unsubscribe line.`, 400);
  }
  return footerLines(s).join('\n');
}

// The message the user sees: the model's text, then a blank line, then the footer. Any footer-looking
// tail the model added itself is not stripped (it is told not to write one); ours is always last.
function withFooter(body, sender) {
  return `${String(body || '').trim()}\n\n${complianceFooter(sender)}`;
}

module.exports = { cleanSender, missingForFooter, complianceFooter, withFooter, isEmail, isUrl };
