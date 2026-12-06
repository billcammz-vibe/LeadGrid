// The demo's copy of server/compliance.js (the real one is CommonJS and server-only). The real app appends this
// footer on the server; the demo's canned drafts get the same one so what you see matches what ships.
// tests/demo.test.js fails if the two ever produce different text.
const one = (v) => String(v || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
const isEmail = (s) => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s);

export function demoFooter(sender) {
  const s = sender || {};
  const name = one(s.name) || 'Alex Morgan', company = one(s.company) || 'Sample Studio';
  const address = one(s.address) || '100 Example Street, Toronto, ON M5V 0A1';
  const unsub = one(s.unsubscribe) || 'unsubscribe@sample-studio.example';
  const site = one(s.site);
  const tail = isEmail(unsub) ? `Don't want emails like this? Write to ${unsub} and you will be removed from my list.` : `Don't want emails like this? Unsubscribe here: ${unsub}`;
  return ['--', `${name} · ${company}`, address, ...(site ? [site] : []), '', tail].join('\n');
}
